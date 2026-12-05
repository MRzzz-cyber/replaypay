import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETUP_MAX_GAS, REGISTRATION_MAX_GAS, REGISTRATION_GAS } from '../src/ens/gas.js';
import { zeroAddress, type Address, type Hex } from 'viem';
import { buildBootstrapPlan, executeApprovedBootstrap, type BootstrapPlan } from '../src/ens/bootstrap.js';
import { buildSetupPlan, type SetupInput, type SetupReader, type SetupPhase, type SetupStatus } from '../src/ens/setup.js';
import { buildRegistrationPlan, type RegistrationSnapshot, type RegistrationReader, type RegistrationWallet, type RegistrationTransaction } from '../src/ens/register.js';

const owner = '0x1111111111111111111111111111111111111111' as Address;
const backend = 'https://replaypay.workers.dev';
const texts = { url: `${backend}/skill`, 'x402.network': 'hedera:testnet', 'x402.payTo': '0.0.123', 'x402.asset': '0.0.0', 'x402.price': '42' };
async function fixture(registryExpiry = 100000n) {
  const env = { chainId: 11155111, timestamp: 1000n, gasBalance: 10n ** 18n, factoryValid: true };
  const snapshot: RegistrationSnapshot = { chainId: 11155111, timestamp: 1000n, authorized: true, available: true,
    owner: zeroAddress, quote: 100n, tokenBalance: 0n, allowance: 0n, gasBalance: env.gasBalance,
    commitmentTimestamp: 0n, minCommitmentAge: 60n, maxCommitmentAge: 86400n };
  const states = new Map<SetupPhase, SetupStatus>();
  const sent: string[] = [];
  const events: string[] = [];
  let pending: string;
  let failSetup = false;
  let failPublic = false;
  let walletChain = 11155111;
  const setupReader: SetupReader = {
    predict: async salt => `0x${salt.toString(16).padStart(40, '0')}` as Address,
    environment: async () => ({ ...env }), status: async phase => states.get(phase) ?? 'needed',
    simulate: async () => { if (failSetup) throw new Error('private SDK dump'); },
  };
  const setupInput: SetupInput = { name: 'replaypay.eth', owner, salts: { resolver: 1n, rootRegistry: 2n, skillsRegistry: 3n },
    registryExpiry, maxFeePerGas: 2n, records: ['news', 'target'].map(id => ({ name: `${id}.skills.replaypay.eth`, texts: { ...texts } })) };
  const setup = await buildSetupPlan(setupInput, setupReader);
  const registration = buildRegistrationPlan({ name: setupInput.name, owner, secret: `0x${'11'.repeat(32)}`,
    resolver: setup.addresses.resolver, subregistry: setup.addresses.rootRegistry, maxFeePerGas: 3n }, snapshot);
  const plan = buildBootstrapPlan(backend, setup, registration);
  const templates = [...setup.steps.map(step => ({ ...step, scope: 'setup' })), ...registration.steps.map(step => ({ ...step, scope: 'registration' }))];
  const registrationReader: RegistrationReader = {
    snapshot: async () => ({ ...snapshot }), waitUntil: async timestamp => { snapshot.timestamp = timestamp; }, simulate: async () => {},
  };
  const wallet: RegistrationWallet = { address: owner, getChainId: async () => walletChain,
    send: async (tx: RegistrationTransaction) => {
      const step = templates.find(step => step.transaction.to === tx.to && step.transaction.data === tx.data);
      assert.ok(step); pending = `${step.scope}:${step.phase}`; sent.push(pending); events.push(`send:${pending}`);
      return `0x${sent.length.toString(16).padStart(64, '0')}` as Hex;
    },
    wait: async () => {
      const [scope, phase] = pending.split(':');
      if (scope === 'setup') states.set(phase as SetupPhase, 'complete');
      else if (phase === 'mint') snapshot.tokenBalance = BigInt(registration.intent.maxRent);
      else if (phase === 'approve') snapshot.allowance = BigInt(registration.intent.maxRent);
      else if (phase === 'commit') snapshot.commitmentTimestamp = snapshot.timestamp;
      else if (phase === 'register') { snapshot.available = false; snapshot.owner = owner; snapshot.subregistry = setup.addresses.rootRegistry; snapshot.resolver = setup.addresses.resolver; }
      else if (phase === 'revoke') snapshot.allowance = 0n;
      return { status: 'success' };
    },
  };
  const verifyPublic = async (approved: BootstrapPlan) => {
    events.push('verifyPublic'); assert.equal(approved.approvalDigest, plan.approvalDigest);
    assert.equal(snapshot.available, false); assert.equal(snapshot.allowance, 0n);
    assert.ok(setup.steps.every(step => states.get(step.phase) === 'complete'));
    if (failPublic) throw new Error('private RPC dump');
  };
  const execute = (digest = plan.approvalDigest) => executeApprovedBootstrap(plan, digest, setupReader, registrationReader, wallet, verifyPublic,
    (scope, phase) => events.push(`submitted:${scope}:${phase}`));
  return { plan, env, snapshot, states, sent, events, setupReader, registrationReader, wallet, execute,
    failSetup: () => { failSetup = true; }, failPublic: () => { failPublic = true; }, wrongChain: () => { walletChain = 1; } };
}

test('pure composition binds normalized backend and immutable intent, recomputes costs and merges observations', async () => {
  const f = await fixture();
  assert.equal(f.plan.maxGasCost, String(SETUP_MAX_GAS * 2n + REGISTRATION_MAX_GAS * 3n));
  assert.equal(f.plan.expiresAt, '2800'); assert.equal(f.plan.ready, true);
  const setup = structuredClone(f.plan.setup), root = structuredClone(f.plan.registration);
  setup.maxGasCost = '0'; root.maxGasCost = '0'; root.observedQuote = '999';
  setup.ready = false; setup.prerequisites = ['fund', 'fund']; root.prerequisites = ['fund', 'authorize'];
  const composed = buildBootstrapPlan(`${backend}/`, setup, root);
  assert.equal(composed.approvalDigest, f.plan.approvalDigest); assert.equal(composed.ready, false);
  assert.deepEqual(composed.prerequisites, ['fund', 'authorize']);
  assert.notEqual(buildBootstrapPlan('https://other.workers.dev', setup, root).approvalDigest, composed.approvalDigest);
  assert.doesNotThrow(() => JSON.stringify(composed));
  for (const url of ['http://public.org', 'https://localhost', 'https://user:secret@public.org']) assert.throws(() => buildBootstrapPlan(url, setup, root));
});

test('optional balance blocks combined funding even when each individual budget is funded without changing approval', async () => {
  const f = await fixture();
  const balance = SETUP_MAX_GAS * 2n + 1n;
  assert.ok(balance >= BigInt(f.plan.setup.maxGasCost)); assert.ok(balance >= BigInt(f.plan.registration.maxGasCost));
  assert.ok(balance < BigInt(f.plan.maxGasCost)); assert.ok(f.plan.setup.ready && f.plan.registration.ready);
  const unfunded = buildBootstrapPlan(backend, f.plan.setup, f.plan.registration, balance);
  assert.equal(unfunded.ready, false); assert.match(unfunded.prerequisites.join(' '), /combined maximum bootstrap gas budget/);
  assert.equal(unfunded.approvalDigest, f.plan.approvalDigest);
  const funded = buildBootstrapPlan(backend, f.plan.setup, f.plan.registration, BigInt(f.plan.maxGasCost));
  assert.equal(funded.ready, true); assert.deepEqual(funded.prerequisites, []);
  assert.equal(funded.approvalDigest, unfunded.approvalDigest);
  assert.equal(buildBootstrapPlan(backend, f.plan.setup, f.plan.registration).ready, true);
});

test('finite child expiry fits the earliest lease and must remain later than live chain time', async () => {
  assert.ok((await fixture(1000n + 31536000n)).plan.ready);
  await assert.rejects(fixture(1001n + 31536000n), /earliest root lease/);
  const f = await fixture(1000n);
  await assert.rejects(f.execute(), /child expiry/); assert.deepEqual(f.sent, []);
});

test('composition rejects mismatched owners, names, pointers, chains and invalid child lease', async t => {
  const cases: [string, (f: Awaited<ReturnType<typeof fixture>>) => void][] = [
    ['owner', f => { f.plan.registration.intent.owner = zeroAddress; }],
    ['publisher', f => { f.plan.registration.publisher = zeroAddress; }],
    ['root name', f => { f.plan.registration.intent.name = 'other.eth'; }],
    ['canonical name', f => { f.plan.registration.intent.name = 'Replaypay.eth'; }],
    ['subregistry', f => { f.plan.registration.intent.subregistry = owner; }],
    ['resolver', f => { f.plan.registration.intent.resolver = owner; }],
    ['chain', f => { f.plan.registration.chainId = 1; }],
    ['version', f => { (f.plan.setup as { version: number }).version = 2; }],
    ['child lease', f => { f.plan.setup.intent.registryExpiry = String(1n << 64n); }],
  ];
  for (const [name, change] of cases) await t.test(name, async () => {
    const f = await fixture(); change(f); assert.throws(() => buildBootstrapPlan(backend, f.plan.setup, f.plan.registration));
  });
});

test('approval tampering and all fresh preflight failures abort before any setup send', async t => {
  const cases: [string, (f: Awaited<ReturnType<typeof fixture>>) => void][] = [
    ['registration intent', f => { f.plan.registration.intent.maxRent = '999'; }],
    ['registration digest', f => { f.plan.registration.approvalDigest = 'wrong'; }],
    ['setup intent', f => { f.plan.setup.intent.records[0].texts.url = 'https://evil.org'; }],
    ['outer digest', f => { f.plan.approvalDigest = 'wrong'; }],
    ['outer publisher', f => { f.plan.publisher = zeroAddress; }],
    ['outer cost', f => { f.plan.maxGasCost = '0'; }],
    ['wallet', f => { f.wallet.address = zeroAddress; }],
    ['wallet chain', f => f.wrongChain()],
    ['aggregate funds', f => { f.env.gasBalance = SETUP_MAX_GAS * 2n; f.snapshot.gasBalance = f.env.gasBalance; }],
    ['foreign claim', f => { f.snapshot.available = false; f.snapshot.owner = zeroAddress; }],
    ['price increase', f => { f.snapshot.quote = BigInt(f.plan.registration.intent.maxRent) + 1n; }],
    ['authorization', f => { f.snapshot.authorized = false; }],
    ['expired commitment', f => { f.snapshot.commitmentTimestamp = 1n; f.snapshot.maxCommitmentAge = 100n; }],
    ['chain', f => { f.snapshot.chainId = 1; }],
    ['expired setup approval', f => { f.snapshot.timestamp = 2800n; }],
    ['child expired', f => { f.snapshot.timestamp = 100000n; }],
    ['conflict', f => { f.states.set('registerTarget', 'conflict'); }],
    ['already owned without pointers', f => { f.snapshot.available = false; f.snapshot.owner = owner; }],
    ['already owned wrong graph', f => { f.snapshot.available = false; f.snapshot.owner = owner; f.snapshot.subregistry = owner; f.snapshot.resolver = f.plan.setup.addresses.resolver; }],
    ['factory', f => { f.env.factoryValid = false; }],
  ];
  for (const [name, change] of cases) await t.test(name, async () => {
    const f = await fixture(); change(f); await assert.rejects(f.execute()); assert.deepEqual(f.sent, []); assert.ok(!f.events.includes('verifyPublic'));
  });
});

test('real executors perform all setup phases before root registration, then public verification', async () => {
  const f = await fixture();
  // Saved transaction arrays and inner gas observations are never authority for a write.
  f.plan.setup.steps = []; f.plan.registration.steps = []; f.plan.setup.maxGasCost = '0'; f.plan.registration.maxGasCost = '0';
  const result = await f.execute();
  assert.equal(result.setup.transactions.length, 8); assert.equal(result.registration.status, 'registered');
  assert.deepEqual(f.sent, ['setup:deployResolver', 'setup:deployRootRegistry', 'setup:deploySkillsRegistry',
    'setup:setRootParent', 'setup:setSkillsParent', 'setup:registerSkills', 'setup:registerNews', 'setup:registerTarget',
    'registration:mint', 'registration:approve', 'registration:commit', 'registration:register', 'registration:revoke']);
  assert.equal(f.events.at(-1), 'verifyPublic');
  for (const phase of f.sent) assert.equal(f.events[f.events.indexOf(`send:${phase}`) + 1], `submitted:${phase}`);
});

test('complete setup requires only the pending registration gas budget', async () => {
  const f = await fixture();
  for (const step of f.plan.setup.steps) f.states.set(step.phase, 'complete');
  f.env.gasBalance = f.snapshot.gasBalance = REGISTRATION_MAX_GAS * 3n;
  const result = await f.execute(); assert.deepEqual(result.setup.transactions, []);
  assert.equal(result.registration.status, 'registered'); assert.ok(f.sent.every(phase => phase.startsWith('registration:')));
});

test('already-owned matching graph and complete setup can verify with zero gas; allowance cleanup costs only revoke', async () => {
  for (const allowance of [0n, 1n]) {
    const f = await fixture(); f.snapshot.available = false; f.snapshot.owner = owner;
    f.snapshot.subregistry = f.plan.setup.addresses.rootRegistry; f.snapshot.resolver = f.plan.setup.addresses.resolver;
    for (const step of f.plan.setup.steps) f.states.set(step.phase, 'complete');
    f.snapshot.allowance = allowance; f.env.gasBalance = f.snapshot.gasBalance = allowance === 0n ? 0n : BigInt(REGISTRATION_GAS.revoke) * 3n;
    const result = await f.execute(); assert.equal(result.registration.status, 'already-owned');
    assert.deepEqual(f.sent, allowance === 0n ? [] : ['registration:revoke']); assert.equal(f.events.at(-1), 'verifyPublic');
  }
});

test('setup failure prevents registration and verification; public failure cannot report success or leak SDK errors', async () => {
  const f = await fixture(); f.failSetup();
  await assert.rejects(f.execute(), error => error instanceof Error && /simulation failed/.test(error.message) && !error.message.includes('private'));
  assert.deepEqual(f.sent, []); assert.deepEqual(f.events, []);
  const g = await fixture(); g.failPublic();
  await assert.rejects(g.execute(), error => error instanceof Error && /public verification failed/.test(error.message) && !error.message.includes('private'));
  assert.equal(g.sent.length, 13); assert.equal(g.events.at(-1), 'verifyPublic');
  const h = await fixture();
  await assert.rejects(executeApprovedBootstrap(h.plan, h.plan.approvalDigest, h.setupReader, h.registrationReader, h.wallet, undefined as never), /verification is required/);
  assert.deepEqual(h.sent, []);
});
