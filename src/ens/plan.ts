import { createHash } from 'node:crypto';
import { createPublicClient, encodeFunctionData, http, parseAbi, zeroAddress, toHex, type Address, type Hex } from 'viem';
import { sepolia } from 'viem/chains';
import { namehash, normalize, packetToBytes } from 'viem/ens';
import { recordFromTexts } from './records.js';
import { createEnsV2PublicationReader } from './v2.js';

export const ENS_REGISTRY = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e' as const;
export const SEPOLIA_PUBLIC_RESOLVER = '0xE99638b40E4Fff0129D56f03b55b6bbC4BBE49b5' as const;
export const ENS_REGISTRY_ABI = parseAbi(['function owner(bytes32 node) view returns (address)', 'function resolver(bytes32 node) view returns (address)']);
export const ENS_RESOLVER_ABI = parseAbi([
  'function text(bytes32 node, string key) view returns (string)',
  'function setText(bytes32 node, string key, string value)',
  'function multicall(bytes[] data) returns (bytes[] results)',
]);

export const ENS_V2_RESOLVER_WRITE_ABI = parseAbi([
  'function setText(bytes name, string key, string value)',
  'function multicall(bytes[] data) returns (bytes[] results)',
]);

export interface EnsPublicationReader {
  protocol?: 'v1' | 'v2';
  getChainId(): Promise<number>;
  owner(name: string): Promise<Address>;
  resolver(name: string): Promise<Address>;
  hasCode(address: Address): Promise<boolean>;
  text(resolver: Address, name: string, key: string): Promise<string | null>;
  simulate(resolver: Address, data: Hex, publisher: Address): Promise<void>;
}
export interface PublicationPlanEntry {
  name: string;
  current: Record<string, string | null>;
  proposed: Record<string, string>;
  changes: { key: string; current: string | null; proposed: string }[];
  resolver: Address;
  resolverVersion: 'v1' | 'v2';
  owner: Address;
  prerequisites: string[];
  simulation: 'not-requested' | 'blocked' | 'passed' | 'failed';
  ready: boolean;
  transaction?: { to: Address; data: Hex; value: '0x0' };
}
export interface PublicationPlan {
  version: 1;
  chainId: 11155111;
  protocol?: 'v1' | 'v2';
  backend: string;
  publisher: Address | null;
  entries: PublicationPlanEntry[];
  ready: boolean;
  approvalDigest: string;
}
export interface PublicationPlanInput {
  records: { name: string; texts: Record<string, string> }[];
  publisher?: Address;
  backend: string;
}

/** Public reads and eth_call only: this client has no signer or write capability. */
export function createPublicationReader(rpcUrl: string): EnsPublicationReader {
  return createEnsV2PublicationReader(rpcUrl);
}

/** Explicit legacy diagnostics; the active Sepolia default is ENSv2. */
export function createLegacyPublicationReader(rpcUrl: string): EnsPublicationReader {
  const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl, { timeout: 15_000, retryCount: 1 }) });
  return {
    protocol: 'v1',
    getChainId: () => client.getChainId(),
    owner: name => client.readContract({ address: ENS_REGISTRY, abi: ENS_REGISTRY_ABI, functionName: 'owner', args: [namehash(name)] }),
    resolver: name => client.readContract({ address: ENS_REGISTRY, abi: ENS_REGISTRY_ABI, functionName: 'resolver', args: [namehash(name)] }),
    hasCode: async address => { const code = await client.getCode({ address }); return !!code && code !== '0x'; },
    text: (resolver, name, key) => client.readContract({ address: resolver, abi: ENS_RESOLVER_ABI, functionName: 'text', args: [namehash(name), key] }),
    simulate: async (resolver, data, publisher) => { await client.call({ to: resolver, data, account: publisher }); },
  };
}

const isZero = (address: Address) => address.toLowerCase() === zeroAddress;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
async function rpc<T>(operation: () => Promise<T>, context: string): Promise<T> {
  try { return await operation(); }
  catch { throw new Error(`ENS RPC request failed while ${context}.`); }
}

export async function buildPublicationPlan(input: PublicationPlanInput, reader: EnsPublicationReader): Promise<PublicationPlan> {
  if (!input.records.length) throw new Error('Publication plan requires at least one skill');
  const seen = new Set<string>();
  const records = input.records.map(record => {
    const name = normalize(record.name.trim());
    if (seen.has(name)) throw new Error(`Duplicate normalized ENS name: ${name}`);
    seen.add(name);
    recordFromTexts(name, record.texts);
    return { name, texts: Object.fromEntries(Object.entries(record.texts).sort(([a], [b]) => compare(a, b))) };
  });
  const chainId = await rpc(() => reader.getChainId(), 'checking the Sepolia chain');
  if (chainId !== sepolia.id) throw new Error(`ENS RPC is on chain ${chainId}; expected Sepolia (${sepolia.id}).`);
  const entries: PublicationPlanEntry[] = [];
  for (const { name, texts } of records) {
    const labels = name.split('.');
    const hierarchy = Array.from({ length: Math.max(1, labels.length - 1) }, (_, i) => labels.slice(i).join('.'));
    const nodes = await Promise.all(hierarchy.map(async node => ({
      name: node,
      owner: await rpc(() => reader.owner(node), `reading registry owner for ${node}`),
      resolver: await rpc(() => reader.resolver(node), `reading registry resolver for ${node}`),
    })));
    const leaf = nodes[0];
    const prerequisites = nodes.filter(node => isZero(node.owner)).reverse().map(node =>
      node.name.split('.').length === 2 ? `Register ${node.name} on Sepolia.` : `Create subname ${node.name} on Sepolia.`);
    const configured = !isZero(leaf.resolver);
    const protocol = reader.protocol ?? 'v1';
    const resolver = configured ? leaf.resolver : protocol === 'v2' ? zeroAddress : SEPOLIA_PUBLIC_RESOLVER;
    if (!configured) prerequisites.push(protocol === 'v2'
      ? `Configure an ENSv2-compatible exact-node resolver for ${name}.`
      : `Set the exact-node resolver for ${name} to ${resolver}.`);
    const hasCode = !isZero(resolver) && await rpc(() => reader.hasCode(resolver), `checking resolver code for ${name}`);
    if (!isZero(resolver) && !hasCode) prerequisites.push(`Deploy or select a resolver with contract code for ${name}.`);
    const current: Record<string, string | null> = {};
    for (const key of Object.keys(texts)) {
      current[key] = !isZero(leaf.owner) && configured && hasCode
        ? await rpc(() => reader.text(leaf.resolver, name, key), `reading resolver text for ${name}`)
        : null;
    }
    const changes = Object.entries(texts).filter(([key, value]) => (current[key] ?? '') !== value)
      .map(([key, proposed]) => ({ key, current: current[key], proposed }));
    const entry: PublicationPlanEntry = {
      name, current, proposed: texts, changes, resolver, resolverVersion: protocol, owner: leaf.owner, prerequisites,
      simulation: prerequisites.length ? 'blocked' : 'not-requested', ready: false,
    };
    if (changes.length && !isZero(resolver)) {
      const transaction = (version: 'v1' | 'v2'): NonNullable<PublicationPlanEntry['transaction']> => {
        const abi = version === 'v2' ? ENS_V2_RESOLVER_WRITE_ABI : ENS_RESOLVER_ABI;
        const node = version === 'v2' ? toHex(packetToBytes(name)) : namehash(name);
        const calls = changes.map(({ key, proposed }) => encodeFunctionData({ abi, functionName: 'setText', args: [node, key, proposed] }));
        return { to: resolver, data: encodeFunctionData({ abi, functionName: 'multicall', args: [calls] }), value: '0x0' };
      };
      entry.transaction = transaction(protocol);
      if (input.publisher && !prerequisites.length) {
        try {
          await reader.simulate(resolver, entry.transaction.data, input.publisher);
          entry.simulation = 'passed';
        } catch {
          // Migrated names may still use a legacy resolver. Compatibility is checked with
          // eth_call before approval; no write is submitted to discover the ABI.
          if (protocol === 'v2') {
            try {
              const legacy = transaction('v1');
              await reader.simulate(resolver, legacy.data, input.publisher);
              entry.transaction = legacy;
              entry.resolverVersion = 'v1';
              entry.simulation = 'passed';
            } catch { entry.simulation = 'failed'; }
          } else entry.simulation = 'failed';
          if (entry.simulation === 'failed') prerequisites.push(`Resolver simulation failed for ${name}; verify publisher authorization and resolver configuration.`);
        }
      }
    }
    entry.ready = !prerequisites.length && (!changes.length || entry.simulation === 'passed');
    entries.push(entry);
  }
  const publisher = input.publisher ?? null;
  const transactions = entries.filter(entry => entry.transaction).map(entry => ({
    name: entry.name, to: entry.transaction!.to.toLowerCase(), data: entry.transaction!.data,
  })).sort((a, b) => compare(a.name, b.name));
  const approvalDigest = createHash('sha256').update(JSON.stringify({ chainId, publisher: publisher?.toLowerCase() ?? null, transactions })).digest('hex');
  return { version: 1, chainId: 11155111, protocol: reader.protocol ?? 'v1', backend: input.backend, publisher, entries, ready: entries.every(entry => entry.ready), approvalDigest };
}
