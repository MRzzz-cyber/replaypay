import { createPublicClient, decodeAbiParameters, encodeFunctionData, http, parseAbi, toHex, zeroAddress, type Address } from 'viem';
import { sepolia } from 'viem/chains';
import { namehash, normalize, packetToBytes } from 'viem/ens';
import type { EnsPublicationReader } from './plan.js';

export const ENS_V2_ROOT_REGISTRY = '0xB458D6a3a77919449d03e7A6903C26827c1eC43f' as const;
export const ENS_V2_ETH_REGISTRY = '0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4' as const;
export const ENS_V2_UNIVERSAL_HELPER = '0xd453e5Bdb62CC3beA84341B1e306319C8Ffd7DFe' as const;
export const ENS_V2_REGISTRY_ABI = parseAbi([
  'function getSubregistry(string label) view returns (address)',
  'function getResolver(string label) view returns (address)',
]);
export const ENS_V2_UNIVERSAL_HELPER_ABI = parseAbi([
  'function findExactOwner(bytes dnsName) view returns (address)',
]);
export const ENS_V2_RESOLVER_ABI = parseAbi([
  'function supportsInterface(bytes4 interfaceID) view returns (bool)',
  'function resolve(bytes name, bytes data) view returns (bytes)',
  'function text(bytes32 node, string key) view returns (string)',
]);
export const ENS_V2_EXTENDED_RESOLVER_INTERFACE_ID = '0x9061b923' as const;

/** Resolve only the named leaf's configured resolver, without ancestor fallback. */
export async function resolveV2ExactResolver(name: string, gateway: {
  getSubregistry(registry: Address, label: string): Promise<Address>;
  getResolver(registry: Address, label: string): Promise<Address>;
}): Promise<Address> {
  const labels = normalize(name.trim()).split('.');
  let registry: Address = ENS_V2_ROOT_REGISTRY;
  for (let index = labels.length - 1; index > 0; index--) {
    registry = await gateway.getSubregistry(registry, labels[index]);
    if (registry.toLowerCase() === zeroAddress) return zeroAddress;
  }
  return gateway.getResolver(registry, labels[0]);
}

/** Public reads and eth_call only; this client has no signer or write capability. */
export function createEnsV2PublicationReader(rpcUrl: string): EnsPublicationReader & { protocol: 'v2' } {
  const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl, { timeout: 15_000, retryCount: 1 }) });
  const gateway = {
    getSubregistry: (registry: Address, label: string) => client.readContract({
      address: registry, abi: ENS_V2_REGISTRY_ABI, functionName: 'getSubregistry', args: [label],
    }),
    getResolver: (registry: Address, label: string) => client.readContract({
      address: registry, abi: ENS_V2_REGISTRY_ABI, functionName: 'getResolver', args: [label],
    }),
  };
  return {
    protocol: 'v2',
    getChainId: () => client.getChainId(),
    owner: name => client.readContract({
      address: ENS_V2_UNIVERSAL_HELPER,
      abi: ENS_V2_UNIVERSAL_HELPER_ABI,
      functionName: 'findExactOwner',
      args: [toHex(packetToBytes(normalize(name.trim())))],
    }),
    resolver: name => resolveV2ExactResolver(name, gateway),
    hasCode: async address => { const code = await client.getCode({ address }); return !!code && code !== '0x'; },
    text: async (resolver, name, key) => {
      const normalizedName = normalize(name.trim());
      const args = [namehash(normalizedName), key] as const;
      const extended = await client.readContract({
        address: resolver, abi: ENS_V2_RESOLVER_ABI, functionName: 'supportsInterface',
        args: [ENS_V2_EXTENDED_RESOLVER_INTERFACE_ID],
      });
      if (!extended) return client.readContract({
        address: resolver, abi: ENS_V2_RESOLVER_ABI, functionName: 'text', args,
      });
      const result = await client.readContract({
        address: resolver, abi: ENS_V2_RESOLVER_ABI, functionName: 'resolve',
        args: [toHex(packetToBytes(normalizedName)), encodeFunctionData({ abi: ENS_V2_RESOLVER_ABI, functionName: 'text', args })],
      });
      return decodeAbiParameters([{ type: 'string' }], result)[0];
    },
    simulate: async (resolver, data, publisher) => { await client.call({ to: resolver, data, account: publisher }); },
  };
}
