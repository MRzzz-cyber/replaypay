import { createPublicClient, http, parseAbi, toHex, type Address } from 'viem';
import { sepolia } from 'viem/chains';
import { packetToBytes } from 'viem/ens';
import { setTimeout as pause } from 'node:timers/promises';
import { ENS_V2_REGISTRATION_CHAIN_ID, ENS_V2_REGISTRAR, ENS_V2_ETH_REGISTRY, ENS_V2_USDC, type RegistrationReader } from './register.js';
import { ENS_V2_ROOT_REGISTRY, ENS_V2_UNIVERSAL_HELPER, ENS_V2_REGISTRY_ABI, ENS_V2_UNIVERSAL_HELPER_ABI } from './v2.js';

const READ_ABI = parseAbi([
  'function ETH_REGISTRY() view returns(address)',
  'function rentPriceOracle() view returns(address)',
  'function MIN_COMMITMENT_AGE() view returns(uint64)',
  'function MAX_COMMITMENT_AGE() view returns(uint64)',
  'function MIN_REGISTER_DURATION() view returns(uint64)',
  'function commitmentAt(bytes32 commitment) view returns(uint64)',
  'function isAvailable(string label) view returns(bool)',
  'function getRegisterPrice(string label,uint64 duration,address paymentToken) view returns(uint256 base,uint256 premium)',
]);
const TOKEN_ABI = parseAbi([
  'function decimals() view returns(uint8)',
  'function balanceOf(address owner) view returns(uint256)',
  'function allowance(address owner,address spender) view returns(uint256)',
]);

/** No signer: snapshots and simulations use one explicit public payer and the active ENSv2 contracts. */
export function createRegistrationReader(rpcUrl: string, payer: Address): RegistrationReader {
  const client = createPublicClient({ chain: sepolia, cacheTime: 0, transport: http(rpcUrl, { timeout: 20_000, retryCount: 1 }) });
  return {
    snapshot: async (input, commitment) => {
      if (input.owner.toLowerCase() !== payer.toLowerCase()) throw new Error('Registration snapshot payer mismatch');
      try {
        const chainId = await client.getChainId();
        if (chainId !== ENS_V2_REGISTRATION_CHAIN_ID) throw new Error('Wrong network');
        const block = await client.getBlock({ blockTag: 'latest' });
        if (block.number === null) throw new Error('No mined block');
        const blockNumber = block.number;
        const [rootEth, controllerEth, roles, oracle, minAge, maxAge, minDuration, available, owner, balance, allowance, decimals, gasBalance, committed, subregistry, resolver] = await Promise.all([
          client.readContract({ address: ENS_V2_ROOT_REGISTRY, abi: ENS_V2_REGISTRY_ABI, functionName: 'getSubregistry', args: ['eth'], blockNumber }),
          client.readContract({ address: ENS_V2_REGISTRAR, abi: READ_ABI, functionName: 'ETH_REGISTRY', blockNumber }),
          client.readContract({ address: ENS_V2_ETH_REGISTRY, abi: parseAbi(['function roles(uint256 resource,address account) view returns(uint256)']), functionName: 'roles', args: [0n, ENS_V2_REGISTRAR], blockNumber }),
          client.readContract({ address: ENS_V2_REGISTRAR, abi: READ_ABI, functionName: 'rentPriceOracle', blockNumber }),
          client.readContract({ address: ENS_V2_REGISTRAR, abi: READ_ABI, functionName: 'MIN_COMMITMENT_AGE', blockNumber }),
          client.readContract({ address: ENS_V2_REGISTRAR, abi: READ_ABI, functionName: 'MAX_COMMITMENT_AGE', blockNumber }),
          client.readContract({ address: ENS_V2_REGISTRAR, abi: READ_ABI, functionName: 'MIN_REGISTER_DURATION', blockNumber }),
          client.readContract({ address: ENS_V2_REGISTRAR, abi: READ_ABI, functionName: 'isAvailable', args: [input.label], blockNumber }),
          client.readContract({ address: ENS_V2_UNIVERSAL_HELPER, abi: ENS_V2_UNIVERSAL_HELPER_ABI, functionName: 'findExactOwner', args: [toHex(packetToBytes(input.name))], blockNumber }),
          client.readContract({ address: ENS_V2_USDC, abi: TOKEN_ABI, functionName: 'balanceOf', args: [payer], blockNumber }),
          client.readContract({ address: ENS_V2_USDC, abi: TOKEN_ABI, functionName: 'allowance', args: [payer, ENS_V2_REGISTRAR], blockNumber }),
          client.readContract({ address: ENS_V2_USDC, abi: TOKEN_ABI, functionName: 'decimals', blockNumber }),
          client.getBalance({ address: payer, blockNumber }),
          client.readContract({ address: ENS_V2_REGISTRAR, abi: READ_ABI, functionName: 'commitmentAt', args: [commitment], blockNumber }),
          client.readContract({ address: ENS_V2_ETH_REGISTRY, abi: ENS_V2_REGISTRY_ABI, functionName: 'getSubregistry', args: [input.label], blockNumber }),
          client.readContract({ address: ENS_V2_ETH_REGISTRY, abi: ENS_V2_REGISTRY_ABI, functionName: 'getResolver', args: [input.label], blockNumber }),
        ]);
        const supported = await client.readContract({ address: oracle, abi: parseAbi(['function isPaymentToken(address paymentToken) view returns(bool)']), functionName: 'isPaymentToken', args: [ENS_V2_USDC], blockNumber });
        const price = available ? await client.readContract({ address: ENS_V2_REGISTRAR, abi: READ_ABI, functionName: 'getRegisterPrice', args: [input.label, input.durationSeconds, ENS_V2_USDC], blockNumber }) : [0n, 0n] as const;
        return { chainId, timestamp: block.timestamp, authorized: rootEth.toLowerCase() === ENS_V2_ETH_REGISTRY.toLowerCase() && controllerEth.toLowerCase() === ENS_V2_ETH_REGISTRY.toLowerCase() && (roles & 1n) !== 0n && supported && decimals === 6 && input.durationSeconds >= minDuration,
          available, owner, quote: price[0] + price[1], tokenBalance: balance, allowance, gasBalance, commitmentTimestamp: committed, minCommitmentAge: minAge, maxCommitmentAge: maxAge, subregistry, resolver };
      } catch (error) {
        const failure = new Error('ENSv2 registration RPC snapshot failed; verify the Sepolia endpoint and current contract configuration.');
        const detail = error as { name?: string; shortMessage?: string };
        Object.defineProperty(failure, 'diagnosticDetail', { value: `${detail.name ?? 'RPCError'}: ${detail.shortMessage ?? 'request failed'}`.replace(/https?:\/\/[^\s)]+/g, '[RPC]') });
        throw failure;
      }
    },
    simulate: async transaction => {
      try { await client.call({ account: payer, to: transaction.to, data: transaction.data, value: 0n, gas: BigInt(transaction.gas), maxFeePerGas: BigInt(transaction.maxFeePerGas) }); }
      catch { throw new Error('ENSv2 transaction simulation failed; no transaction was submitted by this simulation.'); }
    },
    waitUntil: async timestamp => {
      const start = await client.getBlock({ blockTag: 'latest' });
      if (timestamp - start.timestamp > 300n) throw new Error('Commitment wait exceeds the supported bound');
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        const block = await client.getBlock({ blockTag: 'latest' });
        if (block.timestamp >= timestamp) return;
        await pause(4_000);
      }
      throw new Error('Sepolia commitment maturity wait timed out; inspect the existing commitment before resuming.');
    },
  };
}
