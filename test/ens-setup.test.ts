import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETUP_MAX_GAS, DEFAULT_ENS_MAX_FEE_PER_GAS } from '../src/ens/gas.js';
import { decodeFunctionData, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { packetToBytes } from 'viem/ens';
import {
  buildSetupPlan, executeApprovedSetup, normalizeSetupInput, ROOT_ALL, TOKEN_OPS, TOKEN_ROLES,
  ENS_V2_FACTORY, ENS_V2_PERMISSIONED_RESOLVER_IMPL, ENS_V2_USER_REGISTRY_IMPL, ENS_V2_SETUP_ETH_REGISTRY,
  ENS_V2_SETUP_FACTORY_ABI, ENS_V2_SETUP_REGISTRY_ABI, ENS_V2_SETUP_RESOLVER_ABI,
  type SetupInput, type SetupReader, type SetupWallet, type SetupPhase, type SetupStatus, type SetupTransaction,
} from '../src/ens/setup.js';

const owner = '0x1111111111111111111111111111111111111111' as Address;
const texts = { url: 'https://example.com/skill', 'x402.network': 'hedera:testnet', 'x402.payTo': '0.0.123', 'x402.asset': '0.0.0', 'x402.price': '42' };
const input: SetupInput = { name: 'replaypay.eth', owner,
  records: ['news', 'target'].map(id => ({ name: `${id}.skills.replaypay.eth`, texts: { ...texts } })),
  salts: { resolver: 1n, rootRegistry: 2n, skillsRegistry: 3n }, registryExpiry: 100000n };
async function fixture() {
  const env = { chainId: 11155111, timestamp: 1000n, gasBalance: 10n ** 18n, factoryValid: true };
  const states = new Map<SetupPhase, SetupStatus>();
  const events: string[] = [];
  const sent: SetupTransaction[] = [];
  let readback = true;
  let reverted = false;
  let simulationFailure = false;
  let walletChain = 11155111;
  let pending: SetupPhase | undefined;
  const reader: SetupReader = {
    predict: async salt => `0x${salt.toString(16).padStart(40, '0')}` as Address,
    environment: async () => ({ ...env }),
    status: async phase => { events.push(`status:${phase}`); return states.get(phase) ?? 'needed'; },
    simulate: async tx => { events.push('simulate'); if (simulationFailure) throw new Error('private SDK payload'); assert.equal(tx.value, '0x0'); },
  };
  const plan = await buildSetupPlan(input, reader);
  const expected = structuredClone(plan.steps);
  const wallet: SetupWallet = { address: owner, getChainId: async () => walletChain,
    send: async tx => {
      pending = expected.find(step => step.transaction.data === tx.data && step.transaction.to === tx.to)?.phase;
      assert.ok(pending); events.push(`send:${pending}`); sent.push(tx);
      return `0x${sent.length.toString(16).padStart(64, '0')}` as Hex;
    },
    wait: async () => { events.push('wait'); if (readback && !reverted) states.set(pending!, 'complete'); return { status: reverted ? 'reverted' : 'success' }; },
  };
  const execute = (digest = plan.approvalDigest) => executeApprovedSetup(plan, digest, reader, wallet, phase => events.push(`submitted:${phase}`));
  events.length = 0;
  return { env, states, events, sent, reader, wallet, plan, execute,
    failReadback: () => { readback = false; }, revert: () => { reverted = true; }, failSimulation: () => { simulationFailure = true; }, wrongChain: () => { walletChain = 1; } };
}

test('plan encodes live factory ABI, grants, DNS records, parents and role-bearing entries', async () => {
  const { plan } = await fixture();
  assert.equal(plan.ready, true); assert.equal(plan.expiresAt, '2800');
  assert.equal(plan.maxGasCost, String(SETUP_MAX_GAS * DEFAULT_ENS_MAX_FEE_PER_GAS));
  assert.equal(plan.intent.maxFeePerGas, String(DEFAULT_ENS_MAX_FEE_PER_GAS));
  assert.deepEqual(plan.steps.map(s => s.phase), ['deployResolver', 'deployRootRegistry', 'deploySkillsRegistry', 'setRootParent', 'setSkillsParent', 'registerSkills', 'registerNews', 'registerTarget']);
  assert.doesNotThrow(() => JSON.stringify(plan));
  for (const [index, step] of plan.steps.slice(0, 3).entries()) {
    assert.equal(step.transaction.to, ENS_V2_FACTORY);
    const call = decodeFunctionData({ abi: ENS_V2_SETUP_FACTORY_ABI, data: step.transaction.data });
    assert.equal(call.functionName, 'deployProxy'); if (call.functionName !== 'deployProxy') throw new Error();
    assert.equal(call.args[0], index === 0 ? ENS_V2_PERMISSIONED_RESOLVER_IMPL : ENS_V2_USER_REGISTRY_IMPL);
    assert.equal(call.args[1], BigInt(index + 1));
    if (index === 0) {
      const init = decodeFunctionData({ abi: ENS_V2_SETUP_RESOLVER_ABI, data: call.args[2] });
      assert.equal(init.functionName, 'initialize'); if (init.functionName !== 'initialize') throw new Error();
      assert.deepEqual(init.args[0], [{ account: owner, roleBitmap: ROOT_ALL }]);
      assert.equal(init.args[1].length, 10);
      const decoded = init.args[1].map(data => decodeFunctionData({ abi: ENS_V2_SETUP_RESOLVER_ABI, data }));
      for (const record of input.records) for (const [key, value] of Object.entries(record.texts)) {
        assert.ok(decoded.some(c => c.functionName === 'setText' && c.args[0] === toHex(packetToBytes(record.name)) && c.args[1] === key && c.args[2] === value));
      }
    } else {
      const init = decodeFunctionData({ abi: ENS_V2_SETUP_REGISTRY_ABI, data: call.args[2] });
      assert.equal(init.functionName, 'initialize'); assert.deepEqual(init.args, [[{ account: owner, roleBitmap: ROOT_ALL }]]);
    }
  }
  const registryCalls = plan.steps.slice(3).map(step => decodeFunctionData({ abi: ENS_V2_SETUP_REGISTRY_ABI, data: step.transaction.data }));
  assert.deepEqual(registryCalls[0].args, [ENS_V2_SETUP_ETH_REGISTRY, 'replaypay']);
  assert.equal(plan.steps[3].transaction.to, plan.addresses.rootRegistry);
  assert.deepEqual(registryCalls[1].args, [plan.addresses.rootRegistry, 'skills']);
  assert.equal(plan.steps[4].transaction.to, plan.addresses.skillsRegistry);
  assert.equal(TOKEN_OPS, (1n << 12n) | (1n << 20n) | (1n << 24n));
  for (let i = 2; i < 5; i++) assert.deepEqual(registryCalls[i].args,
    [['skills', 'news', 'target'][i - 2], owner, i === 2 ? plan.addresses.skillsRegistry : zeroAddress, plan.addresses.resolver, TOKEN_ROLES, input.registryExpiry]);
  assert.equal(plan.steps[5].transaction.to, plan.addresses.rootRegistry);
  assert.ok(plan.steps.slice(6).every(s => s.transaction.to === plan.addresses.skillsRegistry));
});

test('validation confines records and bounds salts, owner, fee and absolute expiry', () => {
  for (const patch of [
    { name: 'Replaypay.eth' }, { name: 'child.replaypay.eth' }, { owner: zeroAddress },
    { salts: { ...input.salts, resolver: 2n } }, { salts: { ...input.salts, resolver: -1n } },
    { salts: { ...input.salts, resolver: 1n << 256n } }, { registryExpiry: 1n << 64n },
    { registryExpiry: 0n }, { maxFeePerGas: 0n }, { records: [input.records[0], input.records[0]] },
    { records: [{ ...input.records[0], name: 'news.skills.foreign.eth' }, input.records[1]] },
    { records: [{ ...input.records[0], name: 'nested.news.skills.replaypay.eth' }, input.records[1]] },
    { records: [{ ...input.records[0], texts: { ...texts, 'x402.price': '0' } }, input.records[1]] },
  ]) assert.throws(() => normalizeSetupInput({ ...input, ...patch }));
});

test('approval digest binds records, fees, salts, child expiry and predicted addresses; excludes observations', async () => {
  const f = await fixture();
  f.env.gasBalance = 0n;
  const unfunded = await buildSetupPlan(input, f.reader);
  assert.equal(unfunded.ready, false); assert.equal(unfunded.approvalDigest, f.plan.approvalDigest);
  f.states.set('registerNews', 'complete');
  assert.equal((await buildSetupPlan(input, f.reader)).approvalDigest, f.plan.approvalDigest);
  for (const patch of [{ maxFeePerGas: 1n }, { registryExpiry: 100001n }, { salts: { ...input.salts, resolver: 4n } },
    { records: [{ ...input.records[0], texts: { ...texts, 'x402.price': '43' } }, input.records[1]] }]) {
    assert.notEqual((await buildSetupPlan({ ...input, ...patch }, f.reader)).approvalDigest, f.plan.approvalDigest);
  }
  f.reader.predict = async () => owner;
  await assert.rejects(buildSetupPlan(input, f.reader), /collided/);
});

test('all approval and environment guards abort before any send', async t => {
  const cases: { name: string; change: (f: Awaited<ReturnType<typeof fixture>>) => void; digest?: string }[] = [
    { name: 'digest', change: () => {}, digest: 'wrong' },
    { name: 'version', change: f => { (f.plan as { version: number }).version = 2; } },
    { name: 'saved chain', change: f => { f.plan.chainId = 1; } },
    { name: 'environment chain', change: f => { f.env.chainId = 1; } },
    { name: 'wallet chain', change: f => f.wrongChain() },
    { name: 'wallet address', change: f => { f.wallet.address = zeroAddress; } },
    { name: 'factory', change: f => { f.env.factoryValid = false; } },
    { name: 'funds', change: f => { f.env.gasBalance = 0n; } },
    { name: 'approval expiry', change: f => { f.env.timestamp = 2800n; } },
    { name: 'child expiry', change: f => { f.env.timestamp = input.registryExpiry; } },
    { name: 'last step conflict', change: f => { f.states.set('registerTarget', 'conflict'); } },
    { name: 'modified intent', change: f => { f.plan.intent.records[0].texts.url = 'https://evil.example'; } },
    { name: 'modified addresses', change: f => { f.plan.addresses.resolver = owner; } },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const f = await fixture(); item.change(f); await assert.rejects(f.execute(item.digest)); assert.equal(f.sent.length, 0);
  });
});

test('executor skips complete phases, simulates, emits before wait, and is idempotent without funds', async () => {
  const f = await fixture(); f.states.set('deployResolver', 'complete');
  const result = await f.execute();
  assert.deepEqual(result.transactions.map(t => t.phase), f.plan.steps.slice(1).map(s => s.phase));
  assert.equal(f.events.filter(e => e === 'simulate').length, 7);
  for (const { phase } of result.transactions) {
    const i = f.events.indexOf(`send:${phase}`);
    assert.equal(f.events[i - 1], 'simulate'); assert.equal(f.events[i + 1], `submitted:${phase}`); assert.equal(f.events[i + 2], 'wait');
  }
  f.env.gasBalance = 0n;
  assert.deepEqual((await f.execute()).transactions, []); assert.equal(f.sent.length, 7);
});

test('saved transaction templates are ignored and rebuilt from immutable intent', async () => {
  const f = await fixture(); const original = structuredClone(f.plan.steps);
  f.plan.steps[0].transaction = { ...f.plan.steps[0].transaction, to: owner, data: '0xdeadbeef', gas: '1' };
  f.plan.maxGasCost = '0'; f.plan.ready = false;
  await f.execute(); assert.deepEqual(f.sent, original.map(s => s.transaction));
});

test('simulation failure, revert, and exact readback mismatch stop without retries or leaking SDK payloads', async t => {
  for (const mode of ['simulation', 'revert', 'readback'] as const) await t.test(mode, async () => {
    const f = await fixture();
    if (mode === 'simulation') f.failSimulation(); else if (mode === 'revert') f.revert(); else f.failReadback();
    await assert.rejects(f.execute(), error => error instanceof Error && /simulation failed|reverted|readback failed/.test(error.message) && !error.message.includes('private SDK'));
    assert.equal(f.sent.length, mode === 'simulation' ? 0 : 1);
  });
});

test('fresh conflicts and final state regression stop execution', async () => {
  const f = await fixture(); let reads = 0;
  f.reader.status = async phase => {
    if (phase === 'deployResolver' && ++reads === 2) return 'conflict';
    return 'needed';
  };
  await assert.rejects(f.execute(), /conflict/); assert.equal(f.sent.length, 0);
  const g = await fixture(); let rootReads = 0;
  const base = g.reader.status;
  g.reader.status = async (phase, plan) => phase === 'deployResolver' && ++rootReads >= 4 ? 'needed' : base(phase, plan);
  await assert.rejects(g.execute(), /final readback/); assert.equal(g.sent.length, 8);
});
