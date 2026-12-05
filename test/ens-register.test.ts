import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REGISTRATION_GAS, REGISTRATION_MAX_GAS, DEFAULT_ENS_MAX_FEE_PER_GAS } from '../src/ens/gas.js';
import { decodeFunctionData, encodeAbiParameters, keccak256, zeroAddress, type Address, type Hex } from 'viem';
import {
  buildRegistrationPlan, computeRegistrationCommitment, executeApprovedRegistration, ENS_V2_REGISTRAR, ENS_V2_USDC,
  ENS_V2_REGISTRAR_ABI, ENS_V2_USDC_ABI,
  type RegistrationInput, type RegistrationSnapshot, type RegistrationReader, type RegistrationWallet,
} from '../src/ens/register.js';

const owner = '0x1111111111111111111111111111111111111111' as Address;
const other = '0x2222222222222222222222222222222222222222' as Address;
const secret = `0x${'ab'.repeat(32)}` as Hex;
const input: RegistrationInput = { name: 'replaypay.eth', owner, secret };
const snapshot = (): RegistrationSnapshot => ({ chainId: 11155111, timestamp: 1000n, authorized: true,
  available: true, owner: zeroAddress, quote: 8000000n, tokenBalance: 0n, allowance: 0n,
  gasBalance: 1000000000000000000n, commitmentTimestamp: 0n, minCommitmentAge: 60n, maxCommitmentAge: 86400n });
function fixture(patch: Partial<RegistrationSnapshot> = {}) {
  const state = { ...snapshot(), ...patch };
  const plan = buildRegistrationPlan(input, state);
  const expectedCommitment = plan.commitment;
  const expectedSteps = structuredClone(plan.steps);
  const events: string[] = [];
  const sent: Parameters<RegistrationWallet['send']>[0][] = [];
  const reader: RegistrationReader = {
    snapshot: async (intent, commitment) => {
      assert.equal(intent.label, 'replaypay'); assert.equal(commitment, expectedCommitment);
      events.push('read'); return { ...state };
    },
    simulate: async tx => { const step = expectedSteps.find(step => step.transaction.data === tx.data); events.push(`simulate:${step?.phase}`); },
    waitUntil: async timestamp => { events.push('age'); state.timestamp = timestamp > state.timestamp ? timestamp : state.timestamp; },
  };
  const wallet: RegistrationWallet = {
    address: owner, getChainId: async () => 11155111,
    send: async tx => {
      sent.push(tx);
      const call = tx.to === ENS_V2_USDC
        ? decodeFunctionData({ abi: ENS_V2_USDC_ABI, data: tx.data })
        : decodeFunctionData({ abi: ENS_V2_REGISTRAR_ABI, data: tx.data });
      const phase = call.functionName === 'approve' && call.args[1] === 0n ? 'revoke' : call.functionName;
      events.push(`send:${phase}`);
      if (call.functionName === 'mint') state.tokenBalance += call.args[1];
      if (call.functionName === 'approve') state.allowance = call.args[1];
      if (call.functionName === 'commit') { assert.equal(call.args[0], expectedCommitment); state.commitmentTimestamp = state.timestamp; }
      if (call.functionName === 'register') {
        assert.equal(call.args[1].toLowerCase(), owner); assert.equal(call.args[6], ENS_V2_USDC);
        state.owner = owner; state.available = false; state.allowance -= state.quote; state.tokenBalance -= state.quote;
      }
      return `0x${String(sent.length).padStart(64, '0')}` as Hex;
    },
    wait: async () => { events.push('receipt'); return { status: 'success' }; },
  };
  const execute = (digest = plan.approvalDigest) => executeApprovedRegistration(plan, digest, reader, wallet, phase => events.push(`submitted:${phase}`));
  return { state, plan, events, sent, reader, wallet, execute };
}

test('pure serializable plan fixes actual commitment ABI, zero ETH templates, gas budget, and defaults', () => {
  const plan = buildRegistrationPlan(input, snapshot());
  assert.equal(plan.intent.durationSeconds, '31536000'); assert.equal(plan.intent.maxRent, '9000000');
  assert.equal(plan.intent.maxFeePerGas, String(DEFAULT_ENS_MAX_FEE_PER_GAS)); assert.equal(plan.expiresAt, '2800');
  assert.equal(plan.maxGasCost, String(REGISTRATION_MAX_GAS * DEFAULT_ENS_MAX_FEE_PER_GAS));
  assert.equal(computeRegistrationCommitment({
    name: 'ensv2-readonly-research-1796428128.eth', owner: '0x2164814Cc7340396e3790795Bc58e6f11E7D188B',
    secret: `0x${'00'.repeat(32)}`, durationSeconds: 2419200n,
  }), '0xb6d2ae5c4805dcfb9c44209d500a37a795b154482cbc69aabc322f5605d56573');
  assert.equal(plan.commitment, keccak256(encodeAbiParameters([
    { type: 'string' }, { type: 'address' }, { type: 'bytes32' }, { type: 'address' },
    { type: 'address' }, { type: 'uint64' }, { type: 'bytes32' },
  ], ['replaypay', owner, secret, zeroAddress, zeroAddress, 31536000n, `0x${'00'.repeat(32)}`])));
  assert.deepEqual(plan.steps.map(step => step.phase), ['mint', 'approve', 'commit', 'register', 'revoke']);
  assert.ok(plan.steps.every(step => step.transaction.value === '0x0'));
  const registration = decodeFunctionData({ abi: ENS_V2_REGISTRAR_ABI, data: plan.steps[3].transaction.data });
  assert.equal(registration.functionName, 'register');
  assert.ok(JSON.stringify(plan).includes(secret));
  const changed = buildRegistrationPlan(input, { ...snapshot(), quote: 7000000n, tokenBalance: 5n, allowance: 8n });
  assert.equal(changed.approvalDigest, plan.approvalDigest);
  assert.notEqual(buildRegistrationPlan({ ...input, resolver: other }, snapshot()).approvalDigest, plan.approvalDigest);
});

test('canonical name, addresses, secret and positive bounds are validated', () => {
  for (const change of [
    { name: 'Replaypay.eth' }, { name: 'sub.replaypay.eth' }, { name: 'replaypay.com' },
    { name: ' replaypay.eth' }, { owner: zeroAddress }, { owner: '0xbad' as Address },
    { secret: '0x12' as Hex }, { durationSeconds: 0n }, { durationSeconds: 1n << 64n },
    { maxRent: 0n }, { maxFeePerGas: -1n },
  ]) assert.throws(() => buildRegistrationPlan({ ...input, ...change }, snapshot()));
  const explicit = buildRegistrationPlan({ ...input, resolver: other, subregistry: other, durationSeconds: 2419200n }, snapshot());
  assert.equal(explicit.intent.resolver, other); assert.equal(explicit.intent.subregistry, other);
});

test('preview works without funds and exposes blocking prerequisites', () => {
  const plan = buildRegistrationPlan(input, { ...snapshot(), gasBalance: 0n });
  assert.equal(plan.ready, false); assert.match(plan.prerequisites.join(' '), /gas/);
  for (const patch of [{ chainId: 1 }, { authorized: false }, { available: false, owner: other }, { quote: 9000001n }]) {
    const blocked = buildRegistrationPlan(input, { ...snapshot(), ...patch });
    assert.equal(blocked.ready, false); assert.ok(blocked.prerequisites.length);
  }
});

test('approval, chain, wallet, funding, price, expiry, authority and foreign owner gates send nothing', async t => {
  const cases: { name: string; change: (f: ReturnType<typeof fixture>) => void; digest?: string }[] = [
    { name: 'wrong approval', change: () => {}, digest: 'wrong' },
    { name: 'wrong wallet', change: f => { f.wallet.address = other; } },
    { name: 'wrong wallet chain', change: f => { f.wallet.getChainId = async () => 1; } },
    { name: 'wrong saved version', change: f => { Object.assign(f.plan, { version: 2 }); } },
    { name: 'wrong saved chain', change: f => { f.plan.chainId = 1; } },
    { name: 'wrong snapshot chain', change: f => { f.state.chainId = 1; } },
    { name: 'no gas', change: f => { f.state.gasBalance = 0n; } },
    { name: 'price exceeds cap', change: f => { f.state.quote = 9000001n; } },
    { name: 'expired', change: f => { f.state.timestamp = 2800n; } },
    { name: 'unauthorized', change: f => { f.state.authorized = false; } },
    { name: 'foreign owner', change: f => { f.state.available = false; f.state.owner = other; } },
    { name: 'expired commitment', change: f => { f.state.commitmentTimestamp = 1n; f.state.maxCommitmentAge = 900n; } },
    { name: 'changed intent', change: f => { f.plan.intent.maxRent = '10000000'; } },
    { name: 'changed expiry', change: f => { f.plan.expiresAt = '999999'; } },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const f = fixture(); scenario.change(f); await assert.rejects(f.execute(scenario.digest)); assert.equal(f.sent.length, 0);
  });
});

test('success submits in order, emits hash before receipt, and reads exact owner and final zero allowance', async () => {
  const f = fixture(); const result = await f.execute();
  assert.equal(result.status, 'registered');
  assert.deepEqual(result.transactions.map(tx => tx.phase), ['mint', 'approve', 'commit', 'register', 'revoke']);
  assert.deepEqual(f.events, [
    'read', 'simulate:mint', 'send:mint', 'submitted:mint', 'receipt', 'read',
    'simulate:approve', 'send:approve', 'submitted:approve', 'receipt', 'read',
    'simulate:commit', 'send:commit', 'submitted:commit', 'receipt', 'read', 'age', 'read',
    'simulate:register', 'send:register', 'submitted:register', 'receipt', 'read',
    'simulate:revoke', 'send:revoke', 'submitted:revoke', 'receipt', 'read',
  ]);
  assert.equal(f.state.owner, owner); assert.equal(f.state.available, false); assert.equal(f.state.allowance, 0n);
  assert.equal(f.sent[3].to, ENS_V2_REGISTRAR);
});

test('valid existing commitment resumes without duplicate commit and funded balances skip mint and approval', async () => {
  const f = fixture({ commitmentTimestamp: 980n, tokenBalance: 9000000n, allowance: 9000000n });
  await f.execute();
  assert.deepEqual(f.events.filter(event => event.startsWith('send:')), ['send:register', 'send:revoke']);
  assert.equal(f.state.timestamp, 1040n);
});

test('already owned skips rent, mint and commitment, only revoking remaining allowance', async () => {
  const f = fixture({ available: false, owner, allowance: 25n, quote: 999999999n });
  const result = await f.execute(); assert.equal(result.status, 'already-owned');
  assert.deepEqual(result.transactions.map(tx => tx.phase), ['revoke']);
  const clean = fixture({ available: false, owner }); assert.equal((await clean.execute()).transactions.length, 0);
});

test('saved calldata, commitment, quote, gas budget and ready flags are ignored in favor of rebuilt approval', async () => {
  const f = fixture();
  for (const step of f.plan.steps) step.transaction = { to: other, data: '0xdead', gas: '1', maxFeePerGas: '1', value: '0x0' };
  f.plan.commitment = '0xdead'; f.plan.maxGasCost = '0'; f.plan.observedQuote = '0'; f.plan.ready = false;
  await f.execute(); assert.ok(f.sent.every(tx => tx.to !== other)); assert.equal(f.sent[3].gas, String(REGISTRATION_GAS.register));
});

test('submission, receipt, readback and callback failures stop immediately and conceal SDK details', async t => {
  for (const failure of ['send', 'receipt', 'revert', 'read', 'callback']) await t.test(failure, async () => {
    const f = fixture();
    if (failure === 'send') f.wallet.send = async () => { throw new Error('SDK secret'); };
    if (failure === 'receipt') f.wallet.wait = async () => { throw new Error('SDK secret'); };
    if (failure === 'revert') f.wallet.wait = async () => ({ status: 'reverted' });
    if (failure === 'read') { const original = f.reader.snapshot; f.reader.snapshot = async (...args) => { if (f.sent.length) throw new Error('SDK secret'); return original(...args); }; }
    const execute = failure === 'callback'
      ? () => executeApprovedRegistration(f.plan, f.plan.approvalDigest, f.reader, f.wallet, () => { throw new Error('SDK secret'); }) : f.execute;
    await assert.rejects(execute(), error => { assert.doesNotMatch((error as Error).message, /SDK secret/); return true; });
    assert.ok(f.sent.length <= 1);
  });
});

test('incorrect readbacks stop before the next transaction', async t => {
  for (const phase of ['mint', 'approve', 'commit', 'register', 'revoke']) await t.test(phase, async () => {
    const f = fixture(); const original = f.wallet.send;
    f.wallet.send = async tx => {
      const hash = await original(tx);
      const last = f.events.at(-1);
      if (last === `send:${phase}`) {
        if (phase === 'mint') f.state.tokenBalance = 0n;
        if (phase === 'approve') f.state.allowance = 1n;
        if (phase === 'commit') f.state.commitmentTimestamp = 0n;
        if (phase === 'register') f.state.available = true;
        if (phase === 'revoke') f.state.allowance = 1n;
      }
      return hash;
    };
    await assert.rejects(f.execute(), /readback/);
    assert.equal(f.sent.length, ['mint', 'approve', 'commit', 'register', 'revoke'].indexOf(phase) + 1);
  });
});

test('failed phase simulation stops before that phase sends and masks underlying errors', async t => {
  for (const phase of ['mint', 'approve', 'commit', 'register', 'revoke']) await t.test(phase, async () => {
    const f = fixture(); const original = f.reader.simulate;
    f.reader.simulate = async tx => {
      await original(tx);
      if (f.events.at(-1) === `simulate:${phase}`) throw new Error('SDK secret');
    };
    await assert.rejects(f.execute(), error => {
      assert.match((error as Error).message, /simulation failed/); assert.doesNotMatch((error as Error).message, /SDK secret/); return true;
    });
    assert.equal(f.sent.length, ['mint', 'approve', 'commit', 'register', 'revoke'].indexOf(phase));
  });
});

test('duration respects deployed minimum and timestamp plus uint64 bounds', () => {
  assert.throws(() => buildRegistrationPlan({ ...input, durationSeconds: 2419199n }, snapshot()), /at least/);
  const plan = buildRegistrationPlan({ ...input, durationSeconds: (1n << 64n) - 1n }, snapshot());
  assert.equal(plan.ready, false); assert.match(plan.prerequisites.join(' '), /overflows uint64/);
});

test('fresh state after commitment wait rejects early, old, over budget, claimed and authority changes', async t => {
  const scenarios: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ['early', f => { f.state.timestamp = 1000n; }],
    ['old', f => { f.state.timestamp = 90000n; }],
    ['price', f => { f.state.quote = 9000001n; }],
    ['claimed', f => { f.state.available = false; f.state.owner = other; }],
    ['authority', f => { f.state.authorized = false; }],
    ['allowance', f => { f.state.allowance = 1n; }],
    ['unbounded allowance', f => { f.state.allowance = 10000000n; }],
  ];
  for (const [name, change] of scenarios) await t.test(name, async () => {
    const f = fixture(); f.reader.waitUntil = async () => { f.state.timestamp = 1060n; change(f); };
    await assert.rejects(f.execute()); assert.equal(f.sent.length, 3);
  });
});
