import { createHash } from 'node:crypto';
import type { Address, Hex } from 'viem';
import { publicationBackend } from './catalog.js';
import { SETUP_MAX_GAS, REGISTRATION_MAX_GAS, REGISTRATION_GAS } from './gas.js';
import {
  computeSetupApprovalDigest, executeApprovedSetup, normalizeSetupInput,
  type SetupPlan, type SetupReader, type SetupResult, type SetupPhase,
} from './setup.js';
import {
  buildRegistrationPlan, computeRegistrationApprovalDigest, computeRegistrationCommitment,
  executeApprovedRegistration, normalizeRegistrationInput,
  type RegistrationPlan, type RegistrationReader, type RegistrationResult, type RegistrationWallet,
} from './register.js';

export interface BootstrapPlan {
  version: 1; chainId: 11155111; publisher: Address; backend: string;
  setup: SetupPlan; registration: RegistrationPlan; maxGasCost: string; expiresAt: string;
  ready: boolean; prerequisites: string[]; approvalDigest: string;
}
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const phases: SetupPhase[] = ['deployResolver', 'deployRootRegistry', 'deploySkillsRegistry', 'setRootParent', 'setSkillsParent', 'registerSkills', 'registerNews', 'registerTarget'];
function inputs(setup: SetupPlan, registration: RegistrationPlan) {
  try {
    return {
      setup: normalizeSetupInput({ ...setup.intent, salts: {
        resolver: BigInt(setup.intent.salts.resolver), rootRegistry: BigInt(setup.intent.salts.rootRegistry), skillsRegistry: BigInt(setup.intent.salts.skillsRegistry),
      }, registryExpiry: BigInt(setup.intent.registryExpiry), maxFeePerGas: BigInt(setup.intent.maxFeePerGas) }),
      registration: normalizeRegistrationInput({ ...registration.intent, durationSeconds: BigInt(registration.intent.durationSeconds),
        maxRent: BigInt(registration.intent.maxRent), maxFeePerGas: BigInt(registration.intent.maxFeePerGas) }),
    };
  } catch { throw new Error('Invalid saved bootstrap intent.'); }
}
/** Pure composition; aggregate funding is previewed only with a supplied balance, never hashed. */
export function buildBootstrapPlan(backend: string, setup: SetupPlan, registration: RegistrationPlan, gasBalance?: bigint): BootstrapPlan {
  if (setup.version !== 1 || registration.version !== 1 || setup.chainId !== 11155111 || registration.chainId !== 11155111) throw new Error('Unsupported bootstrap version or chain.');
  const input = inputs(setup, registration);
  if (!same(input.setup.owner, input.registration.owner) || !same(setup.publisher, input.setup.owner) || !same(registration.publisher, input.registration.owner) || input.setup.name !== input.registration.name) throw new Error('Bootstrap owner and root name must match.');
  if (!same(input.registration.subregistry, setup.addresses.rootRegistry) || !same(input.registration.resolver, setup.addresses.resolver)) throw new Error('Bootstrap root pointers must match the setup graph.');
  const setupDigest = computeSetupApprovalDigest(input.setup, setup.addresses, setup.expiresAt);
  const registrationDigest = computeRegistrationApprovalDigest(input.registration, registration.expiresAt);
  if (setup.approvalDigest !== setupDigest || registration.approvalDigest !== registrationDigest) throw new Error('Bootstrap inner approval digest does not match immutable intent.');
  if (input.setup.registryExpiry > BigInt(registration.expiresAt) - 1800n + input.registration.durationSeconds) throw new Error('Bootstrap child expiry exceeds the earliest root lease.');
  const fixed = {
    version: 1 as const, chainId: 11155111 as const, publisher: input.setup.owner, backend: publicationBackend(backend),
    setupDigest, registrationDigest,
    maxGasCost: String(SETUP_MAX_GAS * input.setup.maxFeePerGas + REGISTRATION_MAX_GAS * input.registration.maxFeePerGas),
    expiresAt: String(BigInt(setup.expiresAt) < BigInt(registration.expiresAt) ? BigInt(setup.expiresAt) : BigInt(registration.expiresAt)),
  };
  const { setupDigest: _setupDigest, registrationDigest: _registrationDigest, ...publicFields } = fixed;
  const underfunded = gasBalance !== undefined && gasBalance < BigInt(fixed.maxGasCost);
  const prerequisites = [...new Set([...setup.prerequisites, ...registration.prerequisites])];
  if (underfunded) prerequisites.push('Fund the owner with the combined maximum bootstrap gas budget.');
  return { ...publicFields, setup, registration, ready: setup.ready && registration.ready && !underfunded, prerequisites,
    approvalDigest: createHash('sha256').update(JSON.stringify(fixed)).digest('hex') };
}
/** One reviewed approval; setup remains private until the root registration attaches it. */
export async function executeApprovedBootstrap(
  saved: BootstrapPlan, digest: string, setupReader: SetupReader, registrationReader: RegistrationReader,
  wallet: RegistrationWallet, verifyPublic: (plan: BootstrapPlan) => Promise<void>,
  onSubmitted?: (scope: 'setup' | 'registration', phase: string, hash: Hex) => void,
): Promise<{ setup: SetupResult; registration: RegistrationResult }> {
  if (saved.version !== 1 || saved.chainId !== 11155111) throw new Error('Unsupported bootstrap version or chain.');
  const approved = buildBootstrapPlan(saved.backend, saved.setup, saved.registration);
  if (digest !== approved.approvalDigest || saved.approvalDigest !== digest || !same(saved.publisher, approved.publisher) || saved.backend !== approved.backend || saved.maxGasCost !== approved.maxGasCost || saved.expiresAt !== approved.expiresAt) throw new Error('Bootstrap approval digest does not match immutable intent.');
  if (!same(wallet.address, approved.publisher)) throw new Error('Bootstrap wallet must match approved publisher.');
  if (typeof verifyPublic !== 'function') throw new Error('Bootstrap public verification is required.');
  let chain: number;
  try { chain = await wallet.getChainId(); } catch { throw new Error('Unable to check bootstrap wallet chain.'); }
  if (chain !== 11155111) throw new Error('Bootstrap wallet must use Sepolia (11155111).');
  const input = inputs(approved.setup, approved.registration);
  let snapshot: Awaited<ReturnType<RegistrationReader['snapshot']>>;
  try { snapshot = await registrationReader.snapshot(input.registration, computeRegistrationCommitment(input.registration)); }
  catch { throw new Error('Bootstrap registration preflight read failed.'); }
  const guard = buildRegistrationPlan(input.registration, snapshot);
  if (!guard.ready) throw new Error(guard.prerequisites.join(' '));
  if (snapshot.timestamp >= BigInt(approved.setup.expiresAt) || snapshot.timestamp >= BigInt(approved.registration.expiresAt)) throw new Error('Bootstrap approval expired.');
  if (input.setup.registryExpiry <= snapshot.timestamp || input.setup.registryExpiry > snapshot.timestamp + input.registration.durationSeconds) throw new Error('Bootstrap child expiry must fit within the live root lease.');
  if (!snapshot.available && (!snapshot.subregistry || !snapshot.resolver || !same(snapshot.subregistry, approved.setup.addresses.rootRegistry) || !same(snapshot.resolver, approved.setup.addresses.resolver))) throw new Error('Already-owned root pointers do not match the approved setup graph.');
  let env: Awaited<ReturnType<SetupReader['environment']>>;
  let statuses: Awaited<ReturnType<SetupReader['status']>>[];
  try {
    env = await setupReader.environment();
    statuses = await Promise.all(phases.map(phase => setupReader.status(phase, approved.setup)));
  } catch { throw new Error('Bootstrap setup preflight read failed.'); }
  if (statuses.some(status => !['needed', 'complete', 'conflict'].includes(status))) throw new Error('Invalid bootstrap setup status.');
  if (statuses.includes('conflict')) throw new Error('Bootstrap setup conflicts with desired state.');
  const budget = (statuses.includes('needed') ? SETUP_MAX_GAS * input.setup.maxFeePerGas : 0n)
    + (snapshot.available ? REGISTRATION_MAX_GAS : snapshot.allowance > 0n ? BigInt(REGISTRATION_GAS.revoke) : 0n) * input.registration.maxFeePerGas;
  if (typeof env.gasBalance !== 'bigint' || env.gasBalance < budget || snapshot.gasBalance < budget) throw new Error('Insufficient gas balance for combined bootstrap gas budget.');
  const setup = await executeApprovedSetup(approved.setup, approved.setup.approvalDigest, setupReader, wallet,
    (phase, hash) => onSubmitted?.('setup', phase, hash));
  const registration = await executeApprovedRegistration(approved.registration, approved.registration.approvalDigest, registrationReader, wallet,
    (phase, hash) => onSubmitted?.('registration', phase, hash));
  try { await verifyPublic(approved); } catch { throw new Error('Bootstrap public verification failed; reconcile published state before trying again.'); }
  return { setup, registration };
}
