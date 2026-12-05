import { createPublicClient, decodeAbiParameters, encodeFunctionData, http, parseAbi, toHex, zeroAddress, type Address } from 'viem';
import { sepolia } from 'viem/chains';
import { labelhash, namehash, packetToBytes } from 'viem/ens';
import { ENS_V2_FACTORY, ENS_V2_PROXY_LOGIC, ENS_V2_USER_REGISTRY_IMPL, ENS_V2_PERMISSIONED_RESOLVER_IMPL, ENS_V2_SETUP_ETH_REGISTRY, ENS_V2_SETUP_FACTORY_ABI, ROOT_ALL, TOKEN_ROLES, type SetupReader, type SetupPlan, type SetupPhase, type SetupStatus } from './setup.js';
import { ENS_V2_ROOT_REGISTRY, ENS_V2_REGISTRY_ABI } from './v2.js';

const FACTORY_READ_ABI = parseAbi(['function proxyLogic() view returns(address)', 'function verifyContract(address proxy) view returns(address implementation)']);
const REGISTRY_READ_ABI = parseAbi([
  'function roles(uint256 resource,address account) view returns(uint256)',
  'function getParent() view returns(address parent,string label)',
  'function getState(uint256 anyId) view returns((uint8 status,uint64 expiry,address latestOwner,uint256 tokenId,uint256 resource))',
  'function getSubregistry(string label) view returns(address)',
  'function getResolver(string label) view returns(address)',
]);
const RESOLVER_ABI = parseAbi(['function resolve(bytes name,bytes data) view returns(bytes)', 'function text(bytes32 node,string key) view returns(string)']);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Public factory predictions, exact readbacks, and eth_call. No signer or secret wallet material. */
export function createSetupReader(rpcUrl: string, payer: Address): SetupReader {
  const client = createPublicClient({ chain: sepolia, cacheTime: 0, transport: http(rpcUrl, { timeout: 20_000, retryCount: 1 }) });
  const proxy = async (address: Address, implementation: Address): Promise<SetupStatus> => {
    const code = await client.getCode({ address });
    if (!code || code === '0x') return 'needed';
    const [actual, roles] = await Promise.all([
      client.readContract({ address: ENS_V2_FACTORY, abi: FACTORY_READ_ABI, functionName: 'verifyContract', args: [address] }),
      client.readContract({ address, abi: REGISTRY_READ_ABI, functionName: 'roles', args: [0n, payer] }),
    ]);
    return same(actual, implementation) && (roles & ROOT_ALL) === ROOT_ALL ? 'complete' : 'conflict';
  };
  const parent = async (address: Address, expectedParent: Address, label: string): Promise<SetupStatus> => {
    const state = await proxy(address, ENS_V2_USER_REGISTRY_IMPL);
    if (state !== 'complete') return state;
    const actual = await client.readContract({ address, abi: REGISTRY_READ_ABI, functionName: 'getParent' });
    if (same(actual[0], expectedParent) && actual[1] === label) return 'complete';
    return same(actual[0], zeroAddress) && actual[1] === '' ? 'needed' : 'conflict';
  };
  const entry = async (address: Address, label: string, subregistry: Address, plan: SetupPlan): Promise<SetupStatus> => {
    const proxyState = await proxy(address, ENS_V2_USER_REGISTRY_IMPL);
    if (proxyState !== 'complete') return proxyState;
    const state = await client.readContract({ address, abi: REGISTRY_READ_ABI, functionName: 'getState', args: [BigInt(labelhash(label))] });
    if (same(state.latestOwner, zeroAddress)) return 'needed';
    const [registry, resolver, roles] = await Promise.all([
      client.readContract({ address, abi: REGISTRY_READ_ABI, functionName: 'getSubregistry', args: [label] }),
      client.readContract({ address, abi: REGISTRY_READ_ABI, functionName: 'getResolver', args: [label] }),
      client.readContract({ address, abi: REGISTRY_READ_ABI, functionName: 'roles', args: [state.resource, payer] }),
    ]);
    return same(state.latestOwner, payer) && same(registry, subregistry) && same(resolver, plan.addresses.resolver) && state.expiry >= BigInt(plan.intent.registryExpiry) && (roles & TOKEN_ROLES) === TOKEN_ROLES ? 'complete' : 'conflict';
  };
  const resolver = async (plan: SetupPlan): Promise<SetupStatus> => {
    const state = await proxy(plan.addresses.resolver, ENS_V2_PERMISSIONED_RESOLVER_IMPL);
    if (state !== 'complete') return state;
    // Read only this resolver, including before the public root points to the private tree.
    for (const record of plan.intent.records) {
      for (const [key, expected] of Object.entries(record.texts)) {
        const data = await client.readContract({ address: plan.addresses.resolver, abi: RESOLVER_ABI, functionName: 'resolve', args: [toHex(packetToBytes(record.name)), encodeFunctionData({ abi: RESOLVER_ABI, functionName: 'text', args: [namehash(record.name), key] })] });
        if (decodeAbiParameters([{ type: 'string' }], data)[0] !== expected) return 'conflict';
      }
    }
    return 'complete';
  };
  return {
    predict: salt => client.readContract({ address: ENS_V2_FACTORY, abi: ENS_V2_SETUP_FACTORY_ABI, functionName: 'predictProxyAddress', args: [payer, salt] }),
    environment: async () => {
      const chainId = await client.getChainId();
      if (chainId !== sepolia.id) throw new Error('Expected Sepolia');
      const [block, gasBalance, logic, eth, regCode, resCode] = await Promise.all([
        client.getBlock({ blockTag: 'latest' }), client.getBalance({ address: payer }),
        client.readContract({ address: ENS_V2_FACTORY, abi: FACTORY_READ_ABI, functionName: 'proxyLogic' }),
        client.readContract({ address: ENS_V2_ROOT_REGISTRY, abi: ENS_V2_REGISTRY_ABI, functionName: 'getSubregistry', args: ['eth'] }),
        client.getCode({ address: ENS_V2_USER_REGISTRY_IMPL }), client.getCode({ address: ENS_V2_PERMISSIONED_RESOLVER_IMPL }),
      ]);
      return { chainId, timestamp: block.timestamp, gasBalance, factoryValid: same(logic, ENS_V2_PROXY_LOGIC) && same(eth, ENS_V2_SETUP_ETH_REGISTRY) && !!regCode && regCode !== '0x' && !!resCode && resCode !== '0x' };
    },
    status: (phase: SetupPhase, plan: SetupPlan) => {
      if (!same(plan.publisher, payer)) throw new Error('Setup payer mismatch');
      switch (phase) {
        case 'deployResolver': return resolver(plan);
        case 'deployRootRegistry': return proxy(plan.addresses.rootRegistry, ENS_V2_USER_REGISTRY_IMPL);
        case 'deploySkillsRegistry': return proxy(plan.addresses.skillsRegistry, ENS_V2_USER_REGISTRY_IMPL);
        case 'setRootParent': return parent(plan.addresses.rootRegistry, ENS_V2_SETUP_ETH_REGISTRY, plan.intent.label);
        case 'setSkillsParent': return parent(plan.addresses.skillsRegistry, plan.addresses.rootRegistry, 'skills');
        case 'registerSkills': return entry(plan.addresses.rootRegistry, 'skills', plan.addresses.skillsRegistry, plan);
        case 'registerNews': return entry(plan.addresses.skillsRegistry, 'news', zeroAddress, plan);
        case 'registerTarget': return entry(plan.addresses.skillsRegistry, 'target', zeroAddress, plan);
      }
    },
    simulate: async transaction => { await client.call({ account: payer, to: transaction.to, data: transaction.data, value: 0n, gas: BigInt(transaction.gas), maxFeePerGas: BigInt(transaction.maxFeePerGas) }); },
  };
}
