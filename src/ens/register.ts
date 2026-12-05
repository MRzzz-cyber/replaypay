import { createHash } from 'node:crypto';
import { encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import { normalize } from 'viem/ens';
import { DEFAULT_ENS_MAX_FEE_PER_GAS, REGISTRATION_GAS, REGISTRATION_MAX_GAS } from './gas.js';

export const ENS_V2_REGISTRATION_CHAIN_ID = 11155111;
export const ENS_V2_MIN_REGISTRATION_DURATION = 2419200n;
export const ENS_V2_REGISTRAR = '0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3' as const;
export const ENS_V2_ETH_REGISTRY = '0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4' as const;
export const ENS_V2_USDC = '0x240b0316Df57887DBBE58b586508b19e633a14aa' as const;
export const ENS_V2_REGISTRAR_ABI = parseAbi([
  'function register(string label,address owner,bytes32 secret,address subregistry,address resolver,uint64 duration,address paymentToken,bytes32 referrer)',
  'function makeCommitment(string label,address owner,bytes32 secret,address subregistry,address resolver,uint64 duration,bytes32 referrer) pure returns (bytes32)',
  'function commit(bytes32 commitment)',
]);
export const ENS_V2_USDC_ABI = parseAbi(['function mint(address to,uint256 amount)', 'function approve(address spender,uint256 amount) returns (bool)']);
const REFERRER = `0x${'00'.repeat(32)}` as Hex;
const UINT256_MAX = (1n << 256n) - 1n;

export interface RegistrationInput {
  name: string; owner: Address; secret: Hex; durationSeconds?: bigint;
  subregistry?: Address; resolver?: Address; maxRent?: bigint; maxFeePerGas?: bigint;
}
export interface NormalizedRegistrationInput extends Required<RegistrationInput> { label: string }
export interface RegistrationSnapshot {
  chainId: number; timestamp: bigint; authorized: boolean; available: boolean; owner: Address;
  quote: bigint; tokenBalance: bigint; allowance: bigint; gasBalance: bigint;
  commitmentTimestamp: bigint; minCommitmentAge: bigint; maxCommitmentAge: bigint;
  subregistry?: Address; resolver?: Address;
}
export interface RegistrationReader {
  snapshot(input: NormalizedRegistrationInput, commitment: Hex): Promise<RegistrationSnapshot>;
  waitUntil(timestamp: bigint): Promise<void>;
  simulate(transaction: RegistrationTransaction): Promise<void>;
}
export interface RegistrationTransaction { to: Address; data: Hex; value: '0x0'; gas: string; maxFeePerGas: string }
export interface RegistrationWallet {
  address: Address; getChainId(): Promise<number>; send(tx: RegistrationTransaction): Promise<Hex>;
  wait(hash: Hex): Promise<{ status: 'success' | 'reverted' }>;
}
export type RegistrationPhase = 'mint' | 'approve' | 'commit' | 'register' | 'revoke';
type SerializedIntent = Omit<NormalizedRegistrationInput, 'durationSeconds' | 'maxRent' | 'maxFeePerGas'> & {
  durationSeconds: string; maxRent: string; maxFeePerGas: string;
};
export interface RegistrationPlan {
  version: 1; chainId: number; publisher: Address; intent: SerializedIntent; commitment: Hex;
  expiresAt: string; observedQuote: string; maxGasCost: string;
  steps: { phase: RegistrationPhase; transaction: RegistrationTransaction }[];
  ready: boolean; prerequisites: string[]; approvalDigest: string;
}
export interface RegistrationResult { status: 'registered' | 'already-owned'; transactions: { phase: RegistrationPhase; hash: Hex }[] }
const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
export function normalizeRegistrationInput(input: RegistrationInput): NormalizedRegistrationInput {
  let name: string;
  try { name = normalize(input.name); } catch { throw new Error('Registration requires a canonical second-level .eth name.'); }
  if (name !== input.name || name.split('.').length !== 2 || !name.endsWith('.eth')) throw new Error('Registration requires a canonical second-level .eth name.');
  const address = (value: Address): Address => {
    try { return getAddress(value.toLowerCase()); } catch { throw new Error('Invalid registration address.'); }
  };
  const owner = address(input.owner);
  if (same(owner, zeroAddress)) throw new Error('Registration owner must be nonzero.');
  if (!/^0x[0-9a-fA-F]{64}$/.test(input.secret)) throw new Error('Registration secret must be bytes32.');
  const durationSeconds = input.durationSeconds ?? 31536000n;
  const maxRent = input.maxRent ?? 9000000n;
  const maxFeePerGas = input.maxFeePerGas ?? DEFAULT_ENS_MAX_FEE_PER_GAS;
  if (typeof durationSeconds !== 'bigint' || durationSeconds < ENS_V2_MIN_REGISTRATION_DURATION || durationSeconds >= 1n << 64n) throw new Error('Registration duration must be uint64 and at least 2419200 seconds.');
  if (typeof maxRent !== 'bigint' || maxRent <= 0n || maxRent > UINT256_MAX) throw new Error('Registration maxRent must be positive uint256.');
  if (typeof maxFeePerGas !== 'bigint' || maxFeePerGas <= 0n || maxFeePerGas > UINT256_MAX) throw new Error('Registration maxFeePerGas must be positive uint256.');
  return { name, label: name.split('.')[0], owner, secret: input.secret.toLowerCase() as Hex, durationSeconds,
    subregistry: address(input.subregistry ?? zeroAddress), resolver: address(input.resolver ?? zeroAddress), maxRent, maxFeePerGas };
}
export function computeRegistrationCommitment(input: RegistrationInput): Hex {
  const { label, owner, secret, subregistry, resolver, durationSeconds } = normalizeRegistrationInput(input);
  return keccak256(encodeAbiParameters([
    { type: 'string' }, { type: 'address' }, { type: 'bytes32' }, { type: 'address' },
    { type: 'address' }, { type: 'uint64' }, { type: 'bytes32' },
  ], [label, owner, secret, subregistry, resolver, durationSeconds, REFERRER]));
}
function immutable(input: NormalizedRegistrationInput, expiresAt: string) {
  const { label, owner, secret, subregistry, resolver, durationSeconds, maxRent, maxFeePerGas } = input;
  const commitment = computeRegistrationCommitment(input);
  const intent: SerializedIntent = { ...input, durationSeconds: durationSeconds.toString(), maxRent: maxRent.toString(), maxFeePerGas: maxFeePerGas.toString() };
  const tx = (to: Address, data: Hex, gas: number): RegistrationTransaction => ({ to, data, value: '0x0', gas: String(gas), maxFeePerGas: maxFeePerGas.toString() });
  const approve = (amount: bigint) => encodeFunctionData({ abi: ENS_V2_USDC_ABI, functionName: 'approve', args: [ENS_V2_REGISTRAR, amount] });
  const steps: RegistrationPlan['steps'] = [
    { phase: 'mint', transaction: tx(ENS_V2_USDC, encodeFunctionData({ abi: ENS_V2_USDC_ABI, functionName: 'mint', args: [owner, maxRent] }), REGISTRATION_GAS.mint) },
    { phase: 'approve', transaction: tx(ENS_V2_USDC, approve(maxRent), REGISTRATION_GAS.approve) },
    { phase: 'commit', transaction: tx(ENS_V2_REGISTRAR, encodeFunctionData({ abi: ENS_V2_REGISTRAR_ABI, functionName: 'commit', args: [commitment] }), REGISTRATION_GAS.commit) },
    { phase: 'register', transaction: tx(ENS_V2_REGISTRAR, encodeFunctionData({ abi: ENS_V2_REGISTRAR_ABI, functionName: 'register', args: [label, owner, secret, subregistry, resolver, durationSeconds, ENS_V2_USDC, REFERRER] }), REGISTRATION_GAS.register) },
    { phase: 'revoke', transaction: tx(ENS_V2_USDC, approve(0n), REGISTRATION_GAS.revoke) },
  ];
  const fixed = { version: 1 as const, chainId: ENS_V2_REGISTRATION_CHAIN_ID, publisher: owner, intent, commitment, expiresAt, steps };
  return { ...fixed, maxGasCost: (REGISTRATION_MAX_GAS * maxFeePerGas).toString(), approvalDigest: createHash('sha256').update(JSON.stringify(fixed)).digest('hex') };
}
export function computeRegistrationApprovalDigest(input: RegistrationInput, expiresAt: string): string {
  if (!/^[0-9]+$/.test(expiresAt)) throw new Error('Invalid registration approval expiry.');
  return immutable(normalizeRegistrationInput(input), expiresAt).approvalDigest;
}
function blockers(input: NormalizedRegistrationInput, snapshot: RegistrationSnapshot): string[] {
  const reasons: string[] = [];
  if (snapshot.chainId !== ENS_V2_REGISTRATION_CHAIN_ID) reasons.push('Registration requires Sepolia (11155111).');
  if (!snapshot.authorized) reasons.push('Registration authority is unavailable.');
  if (!snapshot.available && !same(snapshot.owner, input.owner)) reasons.push('Name is unavailable and owned by another address.');
  if (snapshot.available && snapshot.quote > input.maxRent) reasons.push('Registration quote exceeds maxRent.');
  if (snapshot.timestamp < 0n || snapshot.quote < 0n || snapshot.tokenBalance < 0n || snapshot.allowance < 0n || snapshot.gasBalance < 0n || snapshot.commitmentTimestamp < 0n || snapshot.minCommitmentAge < 0n || snapshot.maxCommitmentAge <= snapshot.minCommitmentAge) reasons.push('Invalid registration snapshot.');
  if (snapshot.timestamp + input.durationSeconds >= 1n << 64n) reasons.push('Registration expiry overflows uint64.');
  if (snapshot.available && snapshot.commitmentTimestamp !== 0n && (snapshot.commitmentTimestamp > snapshot.timestamp || snapshot.timestamp >= snapshot.commitmentTimestamp + snapshot.maxCommitmentAge)) reasons.push('Existing commitment is invalid or too old.');
  return reasons;
}
/** Pure local preview. Secret is intentionally retained; callers must redact it for display. */
export function buildRegistrationPlan(input: RegistrationInput, snapshot: RegistrationSnapshot): RegistrationPlan {
  const normalized = normalizeRegistrationInput(input);
  const fixed = immutable(normalized, (snapshot.timestamp + 1800n).toString());
  const prerequisites = blockers(normalized, snapshot);
  const requiredGas = snapshot.available ? BigInt(fixed.maxGasCost) : snapshot.allowance === 0n ? 0n : BigInt(REGISTRATION_GAS.revoke) * normalized.maxFeePerGas;
  if (snapshot.gasBalance < requiredGas) prerequisites.push('Fund the owner with the maximum gas budget before execution.');
  return { ...fixed, observedQuote: snapshot.quote.toString(), ready: prerequisites.length === 0, prerequisites };
}

/** Explicit approval gates all injected IO; there is no signer, network client, retry, or logging here. */
export async function executeApprovedRegistration(
  saved: RegistrationPlan, approvedDigest: string, reader: RegistrationReader, wallet: RegistrationWallet,
  onSubmitted?: (phase: RegistrationPhase, hash: Hex) => void,
): Promise<RegistrationResult> {
  if (saved.version !== 1) throw new Error('Unsupported registration plan version.');
  if (saved.chainId !== ENS_V2_REGISTRATION_CHAIN_ID) throw new Error('Registration requires Sepolia (11155111).');
  if (!saved.publisher || !same(saved.publisher, wallet.address)) throw new Error('Registration wallet must match approved publisher.');
  if (!/^[0-9]+$/.test(saved.expiresAt)) throw new Error('Invalid registration expiry.');
  let input: NormalizedRegistrationInput;
  try { input = normalizeRegistrationInput({ ...saved.intent, durationSeconds: BigInt(saved.intent.durationSeconds), maxRent: BigInt(saved.intent.maxRent), maxFeePerGas: BigInt(saved.intent.maxFeePerGas) }); }
  catch { throw new Error('Invalid saved registration intent.'); }
  const fresh = immutable(input, saved.expiresAt);
  if (fresh.approvalDigest !== approvedDigest || saved.approvalDigest !== approvedDigest || !same(fresh.publisher, saved.publisher)) throw new Error('Registration approval digest does not match immutable intent.');
  let chain: number;
  try { chain = await wallet.getChainId(); } catch { throw new Error('Unable to check registration wallet chain.'); }
  if (chain !== ENS_V2_REGISTRATION_CHAIN_ID) throw new Error('Registration wallet must use Sepolia (11155111).');
  const read = async () => {
    let snapshot: RegistrationSnapshot;
    try { snapshot = await reader.snapshot(input, fresh.commitment); } catch { throw new Error('Registration readback failed; reconcile state before trying again.'); }
    const reasons = blockers(input, snapshot);
    if (reasons.length) throw new Error(reasons.join(' '));
    if (snapshot.timestamp >= BigInt(fresh.expiresAt)) throw new Error('Registration approval expired.');
    return snapshot;
  };
  let state = await read();
  const requiredGas = state.available ? BigInt(fresh.maxGasCost) : state.allowance === 0n ? 0n : BigInt(REGISTRATION_GAS.revoke) * input.maxFeePerGas;
  if (state.gasBalance < requiredGas) throw new Error('Insufficient gas balance for maximum registration gas budget.');
  const result: RegistrationResult = { status: state.available ? 'registered' : 'already-owned', transactions: [] };
  const send = async (phase: RegistrationPhase) => {
    const transaction = fresh.steps.find(step => step.phase === phase)!.transaction;
    try { await reader.simulate(transaction); } catch { throw new Error(`Registration ${phase} simulation failed; no transaction submitted.`); }
    let hash: Hex;
    try { hash = await wallet.send(transaction); } catch { throw new Error(`Registration ${phase} submission failed; reconcile wallet activity before trying again.`); }
    result.transactions.push({ phase, hash });
    try { onSubmitted?.(phase, hash); } catch { throw new Error('Registration submission callback failed; reconcile submitted transaction.'); }
    let receipt: { status: 'success' | 'reverted' };
    try { receipt = await wallet.wait(hash); } catch { throw new Error(`Registration ${phase} receipt check failed; reconcile submitted transaction.`); }
    if (receipt.status !== 'success') throw new Error(`Registration ${phase} transaction reverted.`);
    state = await read();
  };
  const revoke = async () => {
    if (state.allowance !== 0n) {
      await send('revoke');
      if (state.allowance !== 0n) throw new Error('Registration allowance revocation readback failed.');
    }
  };
  if (!state.available) { await revoke(); return result; }
  if (state.tokenBalance < input.maxRent) {
    await send('mint');
    if (state.tokenBalance < input.maxRent) throw new Error('Registration mint balance readback failed.');
  }
  if (!state.available) throw new Error('Name was claimed during registration preparation.');
  if (state.allowance !== input.maxRent) {
    await send('approve');
    if (state.allowance !== input.maxRent) throw new Error('Registration approval allowance readback failed.');
  }
  if (!state.available) throw new Error('Name was claimed during registration preparation.');
  if (state.commitmentTimestamp === 0n) {
    await send('commit');
    if (state.commitmentTimestamp === 0n || state.commitmentTimestamp > state.timestamp) throw new Error('Registration commitment timestamp readback failed.');
  }
  const commitmentTimestamp = state.commitmentTimestamp;
  try { await reader.waitUntil(commitmentTimestamp + state.minCommitmentAge); } catch { throw new Error('Registration commitment wait failed.'); }
  state = await read();
  if (!state.available) throw new Error('Name was claimed before registration.');
  if (state.commitmentTimestamp !== commitmentTimestamp || state.timestamp < commitmentTimestamp + state.minCommitmentAge || state.timestamp >= commitmentTimestamp + state.maxCommitmentAge) throw new Error('Registration commitment is too early, too old, or changed.');
  if (state.tokenBalance < state.quote || state.allowance < state.quote || state.allowance > input.maxRent) throw new Error('Registration payment balance or bounded allowance is insufficient.');
  await send('register');
  if (state.available || !same(state.owner, input.owner)) throw new Error('Registration exact owner readback failed.');
  await revoke();
  if (state.available || !same(state.owner, input.owner)) throw new Error('Registration exact owner readback failed.');
  return result;
}
