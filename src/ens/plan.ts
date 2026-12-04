import { createHash } from 'node:crypto';
import { createPublicClient, encodeFunctionData, http, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import { sepolia } from 'viem/chains';
import { namehash, normalize } from 'viem/ens';
import { recordFromTexts } from './records.js';

export const ENS_REGISTRY = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e' as const;
export const SEPOLIA_PUBLIC_RESOLVER = '0xE99638b40E4Fff0129D56f03b55b6bbC4BBE49b5' as const;
export const ENS_REGISTRY_ABI = parseAbi(['function owner(bytes32 node) view returns (address)', 'function resolver(bytes32 node) view returns (address)']);
export const ENS_RESOLVER_ABI = parseAbi([
  'function text(bytes32 node, string key) view returns (string)',
  'function setText(bytes32 node, string key, string value)',
  'function multicall(bytes[] data) returns (bytes[] results)',
]);

export interface EnsPublicationReader {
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
  owner: Address;
  prerequisites: string[];
  simulation: 'not-requested' | 'blocked' | 'passed' | 'failed';
  ready: boolean;
  transaction?: { to: Address; data: Hex; value: '0x0' };
}
export interface PublicationPlan {
  version: 1;
  chainId: 11155111;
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
  const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl, { timeout: 15_000, retryCount: 1 }) });
  return {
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
    const resolver = configured ? leaf.resolver : SEPOLIA_PUBLIC_RESOLVER;
    if (!configured) prerequisites.push(`Set the exact-node resolver for ${name} to ${resolver}.`);
    const hasCode = await rpc(() => reader.hasCode(resolver), `checking resolver code for ${name}`);
    if (!hasCode) prerequisites.push(`Deploy or select a resolver with contract code for ${name}.`);
    const current: Record<string, string | null> = {};
    for (const key of Object.keys(texts)) {
      current[key] = !isZero(leaf.owner) && configured && hasCode
        ? await rpc(() => reader.text(leaf.resolver, name, key), `reading resolver text for ${name}`)
        : null;
    }
    const changes = Object.entries(texts).filter(([key, value]) => (current[key] ?? '') !== value)
      .map(([key, proposed]) => ({ key, current: current[key], proposed }));
    const entry: PublicationPlanEntry = {
      name, current, proposed: texts, changes, resolver, owner: leaf.owner, prerequisites,
      simulation: prerequisites.length ? 'blocked' : 'not-requested', ready: false,
    };
    if (changes.length) {
      const calls = changes.map(({ key, proposed }) => encodeFunctionData({ abi: ENS_RESOLVER_ABI, functionName: 'setText', args: [namehash(name), key, proposed] }));
      entry.transaction = { to: resolver, data: encodeFunctionData({ abi: ENS_RESOLVER_ABI, functionName: 'multicall', args: [calls] }), value: '0x0' };
      if (input.publisher && !prerequisites.length) {
        try {
          await reader.simulate(resolver, entry.transaction.data, input.publisher);
          entry.simulation = 'passed';
        } catch {
          entry.simulation = 'failed';
          prerequisites.push(`Resolver simulation failed for ${name}; verify publisher authorization and resolver configuration.`);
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
  return { version: 1, chainId: 11155111, backend: input.backend, publisher, entries, ready: entries.every(entry => entry.ready), approvalDigest };
}
