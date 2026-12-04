import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, zeroAddress, toHex, type Address } from 'viem';
import { packetToBytes, namehash } from 'viem/ens';
import { buildPublicationPlan, ENS_RESOLVER_ABI, ENS_V2_RESOLVER_WRITE_ABI, type EnsPublicationReader } from '../src/ens/plan.js';
const publisher: Address = '0x1111111111111111111111111111111111111111';
const resolver: Address = '0x2222222222222222222222222222222222222222';
const name = 'news.skills.replaypay.eth';
const texts = { url: 'https://replaypay.zqsanjingshou.workers.dev/skills/news/run', 'x402.network': 'hedera:testnet', 'x402.payTo': '0.0.11694686', 'x402.asset': '0.0.0', 'x402.price': '10000000' };
const input = { backend: 'https://replaypay.zqsanjingshou.workers.dev', publisher, records: [{ name, texts }] };
const reader = (overrides: Partial<EnsPublicationReader> = {}): EnsPublicationReader => ({
  protocol: 'v2', getChainId: async () => 11155111, owner: async () => publisher,
  resolver: async () => resolver, hasCode: async () => true, text: async () => '', simulate: async () => {}, ...overrides,
});

test('ENSv2 missing resolver emits prerequisites without guessing a legacy resolver or transaction', async () => {
  const plan = await buildPublicationPlan(input, reader({ owner: async () => zeroAddress, resolver: async () => zeroAddress, hasCode: async () => { throw new Error('must not query zero or guessed resolver'); } }));
  assert.equal(plan.protocol, 'v2');
  assert.equal(plan.ready, false);
  assert.equal(plan.entries[0].resolver, zeroAddress);
  assert.equal(plan.entries[0].transaction, undefined);
  assert.ok(plan.entries[0].prerequisites.some(value => value.includes('ENSv2-compatible')));
});

test('ENSv2 setter encodes DNS full name, not the V1 bytes32 node', async () => {
  let simulations = 0;
  const plan = await buildPublicationPlan(input, reader({ simulate: async (_to, data, from) => {
    simulations++;
    assert.equal(from, publisher);
    const outer = decodeFunctionData({ abi: ENS_V2_RESOLVER_WRITE_ABI, data });
    if (outer.functionName !== 'multicall') throw new Error('expected resolver multicall');
    for (const call of outer.args![0]) {
      const inner = decodeFunctionData({ abi: ENS_V2_RESOLVER_WRITE_ABI, data: call });
      assert.equal(inner.functionName, 'setText');
      assert.equal(inner.args![0], toHex(packetToBytes(name)));
    }
  } }));
  assert.equal(plan.ready, true);
  assert.equal(plan.entries[0].resolverVersion, 'v2');
  assert.equal(simulations, 1);
});

test('migrated legacy resolvers choose V1 only after read-only compatibility simulation', async () => {
  let simulations = 0;
  const plan = await buildPublicationPlan(input, reader({ simulate: async (_to, data) => {
    simulations++;
    const outer = decodeFunctionData({ abi: ENS_RESOLVER_ABI, data });
    if (outer.functionName !== 'multicall') throw new Error('expected resolver multicall');
    const first = outer.args![0][0];
    const decoded = decodeFunctionData({ abi: ENS_RESOLVER_ABI, data: first });
    if (decoded.functionName !== 'setText') throw new Error('unsupported setter');
    assert.equal(decoded.args[0], namehash(name));
  } }));
  assert.equal(simulations, 2);
  assert.equal(plan.entries[0].resolverVersion, 'v1');
  assert.equal(plan.ready, true);
});

test('failed V2 and legacy simulations keep publication blocked', async () => {
  let simulations = 0;
  const plan = await buildPublicationPlan(input, reader({ simulate: async () => { simulations++; throw new Error('unauthorized'); } }));
  assert.equal(simulations, 2);
  assert.equal(plan.ready, false);
  assert.equal(plan.entries[0].simulation, 'failed');
});
