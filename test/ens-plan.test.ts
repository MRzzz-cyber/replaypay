import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, zeroAddress, type Address } from 'viem';
import { namehash } from 'viem/ens';
import { buildPublicationPlan, ENS_RESOLVER_ABI, SEPOLIA_PUBLIC_RESOLVER, type EnsPublicationReader, type PublicationPlanInput } from '../src/ens/plan.js';

const owner = '0x1111111111111111111111111111111111111111' as Address;
const resolver = '0x2222222222222222222222222222222222222222' as Address;
const publisher = '0x3333333333333333333333333333333333333333' as Address;
const texts = { url: 'https://example.com/skills/news', 'x402.network': 'hedera:testnet', 'x402.payTo': '0.0.123', 'x402.asset': '0.0.0', 'x402.price': '100' };
const input = (overrides: Partial<PublicationPlanInput> = {}): PublicationPlanInput => ({ records: [{ name: 'News.Skills.Example.eth', texts }], publisher, backend: 'fixture', ...overrides });
const reader = (overrides: Partial<EnsPublicationReader> = {}): EnsPublicationReader => ({
  getChainId: async () => 11155111,
  owner: async () => owner,
  resolver: async () => resolver,
  hasCode: async () => true,
  text: async () => null,
  simulate: async () => {},
  ...overrides,
});

test('unowned hierarchy reports root registration and subname creation without reading text or simulating', async () => {
  const owners: string[] = [], resolvers: string[] = [];
  const plan = await buildPublicationPlan(input(), reader({
    owner: async name => { owners.push(name); return zeroAddress; },
    resolver: async name => { resolvers.push(name); return zeroAddress; },
    hasCode: async address => { assert.equal(address, SEPOLIA_PUBLIC_RESOLVER); return true; },
    text: async () => { throw new Error('unowned text must not be queried'); },
    simulate: async () => { assert.fail('unowned node must not be simulated'); },
  }));
  assert.deepEqual(owners.sort(), ['example.eth', 'news.skills.example.eth', 'skills.example.eth']);
  assert.deepEqual(resolvers.sort(), owners);
  assert.match(plan.entries[0].prerequisites.join(' '), /Register example.eth.*Create subname skills.example.eth.*Create subname news.skills.example.eth/);
  assert.equal(plan.entries[0].simulation, 'blocked');
  assert.equal(plan.ready, false);
  assert.equal(plan.entries[0].transaction?.to, SEPOLIA_PUBLIC_RESOLVER);
});

test('an ancestor resolver is never treated as a writable leaf resolver', async () => {
  const plan = await buildPublicationPlan(input(), reader({
    resolver: async name => name === 'news.skills.example.eth' ? zeroAddress : resolver,
    text: async () => { assert.fail('must not read using an ancestor resolver'); },
    simulate: async () => { assert.fail('exact resolver is absent'); },
  }));
  assert.equal(plan.ready, false);
  assert.equal(plan.entries[0].resolver, SEPOLIA_PUBLIC_RESOLVER);
  assert.match(plan.entries[0].prerequisites.join(' '), /Set the exact-node resolver/);
});

test('owned node simulates from publisher and encodes its own resolver multicall with exact setText calls', async () => {
  let simulations = 0;
  const plan = await buildPublicationPlan(input(), reader({
    simulate: async (address, data, account) => {
      simulations++;
      assert.equal(address, resolver);
      assert.equal(account, publisher); // Registry owner may differ for wrapped/delegated names.
      assert.equal(decodeFunctionData({ abi: ENS_RESOLVER_ABI, data }).functionName, 'multicall');
    },
  }));
  assert.equal(simulations, 1);
  assert.equal(plan.ready, true);
  const entry = plan.entries[0];
  assert.equal(entry.name, 'news.skills.example.eth');
  assert.equal(entry.simulation, 'passed');
  assert.equal(entry.transaction?.value, '0x0');
  const outer = decodeFunctionData({ abi: ENS_RESOLVER_ABI, data: entry.transaction!.data });
  assert.equal(outer.functionName, 'multicall');
  if (outer.functionName !== 'multicall') assert.fail('expected multicall');
  const decoded = outer.args[0].map(data => decodeFunctionData({ abi: ENS_RESOLVER_ABI, data }));
  assert.equal(decoded.length, Object.keys(texts).length);
  for (const call of decoded) {
    assert.equal(call.functionName, 'setText');
    if (call.functionName !== 'setText') assert.fail('expected setText');
    assert.equal(call.args[0], namehash(entry.name));
    assert.equal(call.args[2], texts[call.args[1] as keyof typeof texts]);
  }
});

test('missing asset, duplicate normalized names, and wrong chain fail', async () => {
  const { 'x402.asset': _asset, ...withoutAsset } = texts;
  await assert.rejects(buildPublicationPlan(input({ records: [{ name: 'example.eth', texts: withoutAsset }] }), reader()), /missing.*x402.asset/);
  await assert.rejects(buildPublicationPlan(input({ records: [{ name: 'Example.eth', texts }, { name: 'example.eth', texts }] }), reader()), /Duplicate normalized/);
  await assert.rejects(buildPublicationPlan(input(), reader({ getChainId: async () => 1, owner: async () => { assert.fail('wrong-chain reads'); } })), /expected Sepolia/);
});

test('RPC text failures reject and hide provider secrets instead of silently erasing records', async () => {
  await assert.rejects(buildPublicationPlan(input(), reader({ text: async () => { throw new Error('https://secret-key@rpc.example'); } })), error => {
    assert.match((error as Error).message, /ENS RPC request failed.*resolver text/);
    assert.doesNotMatch((error as Error).message, /secret-key|rpc.example/);
    return true;
  });
});

test('simulation failure blocks readiness and emits only a safe generic prerequisite', async () => {
  const plan = await buildPublicationPlan(input(), reader({ simulate: async () => { throw new Error('https://secret-key@rpc.example'); } }));
  assert.equal(plan.ready, false);
  assert.equal(plan.entries[0].simulation, 'failed');
  assert.ok(plan.entries[0].transaction);
  assert.match(plan.entries[0].prerequisites.join(' '), /simulation failed/);
  assert.doesNotMatch(JSON.stringify(plan), /secret-key|rpc.example/);
});

test('missing ancestor owner and unavailable resolver code block simulation', async () => {
  for (const overrides of [
    { owner: async (name: string) => name === 'example.eth' ? zeroAddress : owner },
    { hasCode: async () => false },
  ]) {
    const plan = await buildPublicationPlan(input(), reader({ ...overrides, simulate: async () => { assert.fail('blocked simulation'); } }));
    assert.equal(plan.entries[0].simulation, 'blocked');
    assert.equal(plan.ready, false);
  }
});

test('unchanged configured node is ready without transaction or requested simulation', async () => {
  const plan = await buildPublicationPlan(input({ publisher: undefined }), reader({ text: async (_resolver, _name, key) => texts[key as keyof typeof texts], simulate: async () => { assert.fail('unchanged simulation'); } }));
  assert.equal(plan.ready, true);
  assert.equal(plan.publisher, null);
  assert.equal(plan.entries[0].transaction, undefined);
  assert.equal(plan.entries[0].simulation, 'not-requested');
});

test('only changed proposed keys are included in the unsigned resolver multicall', async () => {
  const plan = await buildPublicationPlan(input(), reader({ text: async (_resolver, _name, key) => key === 'x402.price' ? '99' : texts[key as keyof typeof texts] }));
  assert.deepEqual(plan.entries[0].changes, [{ key: 'x402.price', current: '99', proposed: '100' }]);
  const call = decodeFunctionData({ abi: ENS_RESOLVER_ABI, data: plan.entries[0].transaction!.data });
  assert.equal(call.functionName, 'multicall');
  if (call.functionName !== 'multicall') assert.fail('expected multicall');
  assert.equal(call.args[0].length, 1);
});

test('changed plans without publisher remain unsigned and await simulation', async () => {
  const plan = await buildPublicationPlan(input({ publisher: undefined }), reader());
  assert.equal(plan.ready, false);
  assert.equal(plan.entries[0].simulation, 'not-requested');
  assert.ok(plan.entries[0].transaction);
});

test('approval digest binds changed terms and publisher, and is stable across input ordering and backend', async () => {
  const original = await buildPublicationPlan(input(), reader());
  const changed = await buildPublicationPlan(input({ records: [{ name: 'news.skills.example.eth', texts: { ...texts, 'x402.price': '101' } }] }), reader());
  assert.notEqual(original.approvalDigest, changed.approvalDigest);
  const reordered = await buildPublicationPlan(input({ backend: 'other', records: [{ name: 'news.skills.example.eth', texts: Object.fromEntries(Object.entries(texts).reverse()) }] }), reader());
  assert.equal(original.approvalDigest, reordered.approvalDigest);
  const otherPublisher = await buildPublicationPlan(input({ publisher: owner }), reader());
  assert.notEqual(original.approvalDigest, otherPublisher.approvalDigest);
  const records = [{ name: 'b.example.eth', texts }, { name: 'a.example.eth', texts }];
  const forward = await buildPublicationPlan(input({ records }), reader());
  const reverse = await buildPublicationPlan(input({ records: records.toReversed() }), reader());
  assert.equal(forward.approvalDigest, reverse.approvalDigest);
});
