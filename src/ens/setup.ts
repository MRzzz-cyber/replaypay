import { createHash } from 'node:crypto';
import { encodeFunctionData, getAddress, parseAbi, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { normalize, packetToBytes } from 'viem/ens';
import { recordFromTexts } from './records.js';
import type { RegistrationTransaction, RegistrationWallet } from './register.js';
import { DEFAULT_ENS_MAX_FEE_PER_GAS, SETUP_GAS, SETUP_MAX_GAS } from './gas.js';

export const ENS_V2_SETUP_CHAIN_ID = 11155111;
export const ENS_V2_FACTORY = '0xDa70306C98E97eCe36F997a21368e53298572991' as const;
export const ENS_V2_PROXY_LOGIC = '0xC41576B4B809B99CF0fF2e5B41b4F147cd9b6BDd' as const;
export const ENS_V2_USER_REGISTRY_IMPL = '0x0822d199699f0a9D378617817a1439663234a126' as const;
export const ENS_V2_PERMISSIONED_RESOLVER_IMPL = '0x115eb53F0c60696633855F90b138178Fb40b2b2C' as const;
export const ENS_V2_SETUP_ETH_REGISTRY = '0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4' as const;
export const ROOT_ALL = BigInt('0x' + '1'.repeat(64));
export const TOKEN_OPS = (1n << 12n) | (1n << 20n) | (1n << 24n);
export const TOKEN_ROLES = TOKEN_OPS | (TOKEN_OPS << 128n) | (1n << 156n);
export const ENS_V2_SETUP_FACTORY_ABI = parseAbi([
  'function predictProxyAddress(address deployer,uint256 salt) view returns (address)',
  'function deployProxy(address implementation,uint256 salt,bytes data) returns (address)',
]);
export const ENS_V2_SETUP_REGISTRY_ABI = parseAbi([
  'function initialize((address account,uint256 roleBitmap)[] grants)',
  'function setParent(address parent,string label)',
  'function register(string label,address owner,address registry,address resolver,uint256 roleBitmap,uint64 expiry)',
]);
export const ENS_V2_SETUP_RESOLVER_ABI = parseAbi([
  'function initialize((address account,uint256 roleBitmap)[] grants,bytes[] calls)',
  'function setText(bytes name,string key,string value)',
]);
export interface SetupInput {
  name: string; owner: Address; records: { name: string; texts: Record<string, string> }[];
  salts: { resolver: bigint; rootRegistry: bigint; skillsRegistry: bigint };
  registryExpiry: bigint; maxFeePerGas?: bigint;
}
export interface NormalizedSetupInput extends Required<SetupInput> { label: string }
export type SetupPhase = 'deployResolver' | 'deployRootRegistry' | 'deploySkillsRegistry' | 'setRootParent' | 'setSkillsParent' | 'registerSkills' | 'registerNews' | 'registerTarget';
export type SetupTransaction = RegistrationTransaction;
export type SetupWallet = RegistrationWallet;
export type SetupStatus = 'needed' | 'complete' | 'conflict';
export interface SetupEnvironment { chainId: number; timestamp: bigint; gasBalance: bigint; factoryValid: boolean }
export interface SetupReader {
  /** Predictions must use the publisher as factory deployer. */
  predict(salt: bigint): Promise<Address>;
  environment(): Promise<SetupEnvironment>;
  /** Complete means exact implementations, grants, records, parents and entries. */
  status(phase: SetupPhase, plan: SetupPlan): Promise<SetupStatus>;
  simulate(tx: SetupTransaction): Promise<void>;
}
export interface SetupPlan {
  version: 1; chainId: number; publisher: Address;
  intent: Omit<NormalizedSetupInput, 'salts' | 'registryExpiry' | 'maxFeePerGas'> & {
    salts: { resolver: string; rootRegistry: string; skillsRegistry: string }; registryExpiry: string; maxFeePerGas: string;
  };
  addresses: { resolver: Address; rootRegistry: Address; skillsRegistry: Address };
  steps: { phase: SetupPhase; transaction: SetupTransaction }[];
  expiresAt: string; maxGasCost: string; ready: boolean; prerequisites: string[]; approvalDigest: string;
}
export interface SetupResult { transactions: { phase: SetupPhase; hash: Hex }[] }
const uint256 = (v: bigint) => typeof v === 'bigint' && v >= 0n && v < 1n << 256n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function address(value: Address): Address {
  try { const a = getAddress(value.toLowerCase()); if (a !== zeroAddress) return a; } catch { /* sanitized below */ }
  throw new Error('Setup requires valid nonzero addresses.');
}
export function normalizeSetupInput(input: SetupInput): NormalizedSetupInput {
  let name: string;
  try { name = normalize(input.name); } catch { throw new Error('Setup requires a canonical second-level .eth name.'); }
  if (name !== input.name || name.split('.').length !== 2 || !name.endsWith('.eth')) throw new Error('Setup requires a canonical second-level .eth name.');
  const owner = address(input.owner);
  if (!input.salts || !Object.values(input.salts).every(uint256) || Object.values(input.salts).length !== 3 || new Set(Object.values(input.salts)).size !== 3) throw new Error('Setup salts must be distinct uint256 values.');
  const salts = { resolver: input.salts.resolver, rootRegistry: input.salts.rootRegistry, skillsRegistry: input.salts.skillsRegistry };
  if (!Object.values(salts).every(uint256)) throw new Error('Setup salts must be distinct uint256 values.');
  const maxFeePerGas = input.maxFeePerGas ?? DEFAULT_ENS_MAX_FEE_PER_GAS;
  if (!uint256(maxFeePerGas) || maxFeePerGas === 0n) throw new Error('Setup maxFeePerGas must be positive uint256.');
  if (typeof input.registryExpiry !== 'bigint' || input.registryExpiry <= 0n || input.registryExpiry >= 1n << 64n) throw new Error('Setup registry expiry must be an absolute uint64 timestamp.');
  if (!Array.isArray(input.records) || input.records.length !== 2) throw new Error('Setup requires exactly news and target skill records.');
  const records = input.records.map(record => {
    if (!['news', 'target'].some(id => record.name === `${id}.skills.${name}`)) throw new Error('Setup record must be news or target within the requested skills hierarchy.');
    const texts = Object.fromEntries(Object.entries(record.texts).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => {
      if (typeof value !== 'string') throw new Error('Setup text values must be strings.');
      return [key, value.trim()];
    }));
    recordFromTexts(record.name, texts);
    return { name: record.name, texts };
  }).sort((a, b) => a.name.localeCompare(b.name));
  if (new Set(records.map(record => record.name)).size !== 2) throw new Error('Duplicate setup record names.');
  return { name, label: name.split('.')[0], owner, records, salts, registryExpiry: input.registryExpiry, maxFeePerGas };
}
async function predict(input: NormalizedSetupInput, reader: SetupReader): Promise<SetupPlan['addresses']> {
  try {
    const [resolver, rootRegistry, skillsRegistry] = await Promise.all(Object.values(input.salts).map(salt => reader.predict(salt)));
    const addresses = { resolver: address(resolver), rootRegistry: address(rootRegistry), skillsRegistry: address(skillsRegistry) };
    if (new Set(Object.values(addresses).map(a => a.toLowerCase())).size !== 3) throw new Error();
    return addresses;
  } catch { throw new Error('Setup address prediction failed or collided.'); }
}
function immutable(input: NormalizedSetupInput, addresses: SetupPlan['addresses'], expiresAt: string) {
  const { owner, salts, registryExpiry, maxFeePerGas } = input;
  const grants = [{ account: owner, roleBitmap: ROOT_ALL }];
  const registryInit = encodeFunctionData({ abi: ENS_V2_SETUP_REGISTRY_ABI, functionName: 'initialize', args: [grants] });
  const calls = input.records.flatMap(record => Object.entries(record.texts).map(([key, value]) => encodeFunctionData({
    abi: ENS_V2_SETUP_RESOLVER_ABI, functionName: 'setText', args: [toHex(packetToBytes(record.name)), key, value],
  })));
  const resolverInit = encodeFunctionData({ abi: ENS_V2_SETUP_RESOLVER_ABI, functionName: 'initialize', args: [grants, calls] });
  const tx = (phase: SetupPhase, to: Address, data: Hex, gas: number): SetupPlan['steps'][number] => ({ phase, transaction: { to, data, value: '0x0', gas: String(gas), maxFeePerGas: String(maxFeePerGas) } });
  const deploy = (phase: SetupPhase, implementation: Address, salt: bigint, data: Hex, gas: number) => tx(phase, ENS_V2_FACTORY, encodeFunctionData({ abi: ENS_V2_SETUP_FACTORY_ABI, functionName: 'deployProxy', args: [implementation, salt, data] }), gas);
  const parent = (phase: SetupPhase, registry: Address, parentAddress: Address, label: string) => tx(phase, registry, encodeFunctionData({ abi: ENS_V2_SETUP_REGISTRY_ABI, functionName: 'setParent', args: [parentAddress, label] }), SETUP_GAS[phase]);
  const register = (phase: SetupPhase, to: Address, label: string, registry: Address) => tx(phase, to, encodeFunctionData({ abi: ENS_V2_SETUP_REGISTRY_ABI, functionName: 'register', args: [label, owner, registry, addresses.resolver, TOKEN_ROLES, registryExpiry] }), SETUP_GAS[phase]);
  const steps = [deploy('deployResolver', ENS_V2_PERMISSIONED_RESOLVER_IMPL, salts.resolver, resolverInit, SETUP_GAS.deployResolver),
    deploy('deployRootRegistry', ENS_V2_USER_REGISTRY_IMPL, salts.rootRegistry, registryInit, SETUP_GAS.deployRootRegistry),
    deploy('deploySkillsRegistry', ENS_V2_USER_REGISTRY_IMPL, salts.skillsRegistry, registryInit, SETUP_GAS.deploySkillsRegistry),
    parent('setRootParent', addresses.rootRegistry, ENS_V2_SETUP_ETH_REGISTRY, input.label),
    parent('setSkillsParent', addresses.skillsRegistry, addresses.rootRegistry, 'skills'),
    register('registerSkills', addresses.rootRegistry, 'skills', addresses.skillsRegistry),
    register('registerNews', addresses.skillsRegistry, 'news', zeroAddress), register('registerTarget', addresses.skillsRegistry, 'target', zeroAddress)];
  const intent: SetupPlan['intent'] = { ...input, salts: { resolver: String(salts.resolver), rootRegistry: String(salts.rootRegistry), skillsRegistry: String(salts.skillsRegistry) }, registryExpiry: String(registryExpiry), maxFeePerGas: String(maxFeePerGas) };
  const fixed = { version: 1 as const, chainId: ENS_V2_SETUP_CHAIN_ID, publisher: owner, intent, addresses, steps, expiresAt };
  return { ...fixed, maxGasCost: String(SETUP_MAX_GAS * maxFeePerGas), approvalDigest: createHash('sha256').update(JSON.stringify(fixed)).digest('hex') };
}
export function computeSetupApprovalDigest(input: SetupInput, addresses: SetupPlan['addresses'], expiresAt: string): string {
  if (!/^[0-9]+$/.test(expiresAt)) throw new Error('Invalid setup approval expiry.');
  const canonical = { resolver: address(addresses.resolver), rootRegistry: address(addresses.rootRegistry), skillsRegistry: address(addresses.skillsRegistry) };
  return immutable(normalizeSetupInput(input), canonical, expiresAt).approvalDigest;
}
async function environment(reader: SetupReader) {
  try { return await reader.environment(); } catch { throw new Error('Setup environment read failed.'); }
}
function blockers(input: NormalizedSetupInput, env: Awaited<ReturnType<SetupReader['environment']>>) {
  const reasons: string[] = [];
  if (env.chainId !== ENS_V2_SETUP_CHAIN_ID) reasons.push('Setup requires Sepolia (11155111).');
  if (!env.factoryValid) reasons.push('Setup factory or proxy logic is invalid.');
  if (typeof env.timestamp !== 'bigint' || env.timestamp < 0n || typeof env.gasBalance !== 'bigint' || env.gasBalance < 0n) reasons.push('Invalid setup environment.');
  if (input.registryExpiry <= env.timestamp) reasons.push('Setup registry expiry must be later than chain time.');
  return reasons;
}
async function status(reader: SetupReader, phase: SetupPhase, plan: SetupPlan): Promise<SetupStatus> {
  try { const value = await reader.status(phase, plan); if (['needed', 'complete', 'conflict'].includes(value)) return value; } catch { /* sanitized below */ }
  throw new Error(`Setup ${phase} status read failed; reconcile state before trying again.`);
}
export async function buildSetupPlan(input: SetupInput, reader: SetupReader): Promise<SetupPlan> {
  const normalized = normalizeSetupInput(input);
  const env = await environment(reader);
  const fixed = immutable(normalized, await predict(normalized, reader), String(env.timestamp + 1800n));
  const plan: SetupPlan = { ...fixed, ready: false, prerequisites: blockers(normalized, env) };
  const statuses = await Promise.all(plan.steps.map(step => status(reader, step.phase, plan)));
  statuses.forEach((state, index) => { if (state === 'conflict') plan.prerequisites.push(`Setup ${plan.steps[index].phase} conflicts with desired state.`); });
  if (statuses.some(state => state !== 'complete') && env.gasBalance < BigInt(plan.maxGasCost)) plan.prerequisites.push('Fund the owner with the full maximum setup gas budget.');
  plan.ready = plan.prerequisites.length === 0;
  return plan;
}
/** All writes are injected, simulated once, submitted once and verified before continuing. */
export async function executeApprovedSetup(saved: SetupPlan, digest: string, reader: SetupReader, wallet: SetupWallet, onSubmitted?: (phase: SetupPhase, hash: Hex) => void): Promise<SetupResult> {
  if (saved.version !== 1 || saved.chainId !== ENS_V2_SETUP_CHAIN_ID) throw new Error('Unsupported setup version or chain.');
  if (!saved.publisher || !same(saved.publisher, wallet.address)) throw new Error('Setup wallet must match approved publisher.');
  if (!/^[0-9]+$/.test(saved.expiresAt)) throw new Error('Invalid setup approval expiry.');
  let input: NormalizedSetupInput;
  try { input = normalizeSetupInput({ ...saved.intent, salts: { resolver: BigInt(saved.intent.salts.resolver), rootRegistry: BigInt(saved.intent.salts.rootRegistry), skillsRegistry: BigInt(saved.intent.salts.skillsRegistry) }, registryExpiry: BigInt(saved.intent.registryExpiry), maxFeePerGas: BigInt(saved.intent.maxFeePerGas) }); }
  catch { throw new Error('Invalid saved setup intent.'); }
  const fixed = immutable(input, await predict(input, reader), saved.expiresAt);
  if (fixed.approvalDigest !== digest || saved.approvalDigest !== digest || !same(fixed.publisher, saved.publisher) || JSON.stringify(saved.addresses) !== JSON.stringify(fixed.addresses)) throw new Error('Setup approval digest does not match immutable intent.');
  let chain: number;
  try { chain = await wallet.getChainId(); } catch { throw new Error('Unable to check setup wallet chain.'); }
  if (chain !== ENS_V2_SETUP_CHAIN_ID) throw new Error('Setup wallet must use Sepolia (11155111).');
  const env = await environment(reader);
  const reasons = blockers(input, env);
  if (env.timestamp >= BigInt(saved.expiresAt)) reasons.push('Setup approval expired.');
  if (reasons.length) throw new Error(reasons.join(' '));
  const plan: SetupPlan = { ...fixed, ready: true, prerequisites: [] };
  const initial = await Promise.all(plan.steps.map(step => status(reader, step.phase, plan)));
  if (initial.includes('conflict')) throw new Error('Setup conflicts with desired state.');
  if (initial.some(state => state !== 'complete') && env.gasBalance < BigInt(plan.maxGasCost)) throw new Error('Insufficient gas balance for full maximum setup gas budget.');
  const result: SetupResult = { transactions: [] };
  for (const { phase, transaction } of plan.steps) {
    const state = await status(reader, phase, plan);
    if (state === 'conflict') throw new Error(`Setup ${phase} conflicts with desired state.`);
    if (state === 'complete') continue;
    try { await reader.simulate(transaction); } catch { throw new Error(`Setup ${phase} simulation failed; no transaction submitted.`); }
    let hash: Hex;
    try { hash = await wallet.send(transaction); } catch { throw new Error(`Setup ${phase} submission failed; reconcile wallet activity before trying again.`); }
    result.transactions.push({ phase, hash });
    try { onSubmitted?.(phase, hash); } catch { throw new Error('Setup submission callback failed; reconcile submitted transaction.'); }
    let receipt: { status: 'success' | 'reverted' };
    try { receipt = await wallet.wait(hash); } catch { throw new Error(`Setup ${phase} receipt check failed; reconcile submitted transaction.`); }
    if (receipt.status !== 'success') throw new Error(`Setup ${phase} transaction reverted.`);
    if (await status(reader, phase, plan) !== 'complete') throw new Error(`Setup ${phase} exact state readback failed.`);
  }
  for (const { phase } of plan.steps) if (await status(reader, phase, plan) !== 'complete') throw new Error(`Setup ${phase} final readback failed.`);
  return result;
}
