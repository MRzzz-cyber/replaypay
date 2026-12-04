import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, zeroAddress, type Address, type Hex } from 'viem';
import { namehash } from 'viem/ens';
import { buildPublicationPlan, ENS_RESOLVER_ABI, type EnsPublicationReader, type PublicationPlan } from '../src/ens/plan.js';
import { publishApprovedPlan, type EnsPublicationWallet } from '../src/ens/publish.js';

const publisher = '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa' as Address;
const resolver = '0x2222222222222222222222222222222222222222' as Address;
const other = '0x3333333333333333333333333333333333333333' as Address;
const texts = { url: 'https://example.com/skill', 'x402.network': 'hedera:testnet', 'x402.payTo': '0.0.123', 'x402.asset': '0.0.0', 'x402.price': '100' };
const records = ['a.skills.example.eth', 'b.skills.example.eth'].map(name => ({ name, texts: { ...texts } }));
const hashFor = (index: number): Hex => `0x${index.toString(16).padStart(64, '0')}`;

async function fixture(unchanged = false) {
  const values = new Map<string, string>();
  if (unchanged) for (const { name, texts } of records) {
    for (const [key, value] of Object.entries(texts)) values.set(`${name}:${key}`, value);
  }
  const events: string[] = [];
  const reads: { resolver: Address; name: string; key: string }[] = [];
  const reader: EnsPublicationReader = {
    getChainId: async () => 11155111,
    owner: async () => publisher,
    resolver: async () => resolver,
    hasCode: async () => true,
    simulate: async () => {},
    text: async (resolver, name, key) => {
      reads.push({ resolver, name, key });
      events.push(`read:${name}:${key}`);
      return values.get(`${name}:${key}`) ?? '';
    },
  };
  const saved = await buildPublicationPlan({ backend: 'fixture', publisher, records }, reader);
  reads.length = 0;
  events.length = 0;
  const sends: { to: Address; data: Hex; value: '0x0' }[] = [];
  const waits: Hex[] = [];
  const submitted: { name: string; hash: Hex }[] = [];
  const wallet: EnsPublicationWallet = {
    address: publisher.toLowerCase() as Address,
    getChainId: async () => 11155111,
    send: async transaction => {
      sends.push(transaction);
      events.push(`send:${sends.length}`);
      // Apply only the exact setText calls that the mock wallet receives.
      const outer = decodeFunctionData({ abi: ENS_RESOLVER_ABI, data: transaction.data });
      assert.equal(outer.functionName, 'multicall');
      if (outer.functionName !== 'multicall') assert.fail('expected multicall');
      for (const data of outer.args[0]) {
        const call = decodeFunctionData({ abi: ENS_RESOLVER_ABI, data });
        assert.equal(call.functionName, 'setText');
        if (call.functionName !== 'setText') assert.fail('expected setText');
        const record = records.find(record => namehash(record.name) === call.args[0]);
        assert.ok(record);
        values.set(`${record.name}:${call.args[1]}`, call.args[2]);
      }
      return hashFor(sends.length);
    },
    wait: async hash => { waits.push(hash); events.push(`wait:${hash}`); return { status: 'success' }; },
  };
  const callback = (name: string, hash: Hex) => { submitted.push({ name, hash }); events.push(`callback:${hash}`); };
  const publish = (plan: PublicationPlan = saved, digest = saved.approvalDigest) => publishApprovedPlan(plan, digest, reader, wallet, callback);
  return { saved, reader, wallet, sends, waits, submitted, events, reads, values, publish };
}

test('approval, plan metadata, publisher, and wallet chain are checked before any send', async t => {
  const cases: { name: string; change: (f: Awaited<ReturnType<typeof fixture>>) => void; digest?: string; error: RegExp }[] = [
    { name: 'incorrect approval', change: () => {}, digest: 'incorrect', error: /approval digest/ },
    { name: 'unsupported version', change: f => { Object.assign(f.saved, { version: 2 }); }, error: /version/ },
    { name: 'wrong saved chain', change: f => { Object.assign(f.saved, { chainId: 1 }); }, error: /Sepolia/ },
    { name: 'missing publisher', change: f => { f.saved.publisher = null; }, error: /publisher/ },
    { name: 'wrong wallet', change: f => { f.wallet.address = other; }, error: /publisher/ },
    { name: 'wrong wallet chain', change: f => { f.wallet.getChainId = async () => 1; }, error: /Sepolia/ },
    { name: 'wallet chain failure', change: f => { f.wallet.getChainId = async () => { throw new Error('secret request'); }; }, error: /Unable to check/ },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const f = await fixture();
    scenario.change(f);
    await assert.rejects(f.publish(f.saved, scenario.digest), scenario.error);
    assert.equal(f.sends.length, 0);
  });
});

test('fresh blocked or stale state fails before sending any entry', async t => {
  const cases: { name: string; change: (f: Awaited<ReturnType<typeof fixture>>) => void }[] = [
    { name: 'missing ancestor owner', change: f => { f.reader.owner = async name => name === 'example.eth' ? zeroAddress : publisher; } },
    { name: 'missing exact resolver', change: f => { f.reader.resolver = async () => zeroAddress; } },
    { name: 'missing resolver code', change: f => { f.reader.hasCode = async () => false; } },
    { name: 'failed simulation', change: f => { f.reader.simulate = async () => { throw new Error('secret request'); }; } },
    { name: 'changed resolver', change: f => { f.reader.resolver = async () => other; } },
    { name: 'changed records remove an approved setText', change: f => { f.values.set(`${records[1].name}:url`, texts.url); } },
    { name: 'tampered proposed terms', change: f => { f.saved.entries[1].proposed['x402.price'] = '101'; } },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const f = await fixture();
    scenario.change(f);
    await assert.rejects(f.publish(), /preview and approve a fresh plan/);
    assert.equal(f.sends.length, 0);
  });
});

test('fresh reader chain is checked and RPC failures are safe before sending', async () => {
  const f = await fixture();
  f.reader.getChainId = async () => 1;
  await assert.rejects(f.publish(), /expected Sepolia/);
  assert.equal(f.sends.length, 0);
  f.reader.getChainId = async () => { throw new Error('secret request'); };
  await assert.rejects(f.publish(), error => {
    assert.match((error as Error).message, /ENS RPC request failed/);
    assert.doesNotMatch((error as Error).message, /secret/);
    return true;
  });
  assert.equal(f.sends.length, 0);
});

test('saved unsigned transaction fields are ignored and only fresh approved transactions are sent', async () => {
  const f = await fixture();
  const expected = structuredClone(f.saved.entries.map(entry => entry.transaction));
  f.saved.entries[0].transaction = { to: other, data: '0xdeadbeef', value: '0x0' };
  delete f.saved.entries[1].transaction;
  f.saved.entries[0].resolver = other;
  f.saved.ready = false;
  await f.publish();
  assert.deepEqual(f.sends, expected);
});

test('sends once per entry, emits hashes before receipts, and reads every proposed key before the next send', async () => {
  const f = await fixture();
  const result = await f.publish();
  const expected = records.map(({ name }, i) => ({ name, hash: hashFor(i + 1) }));
  assert.deepEqual(result, expected);
  assert.deepEqual(f.submitted, expected);
  assert.deepEqual(f.waits, expected.map(entry => entry.hash));
  assert.equal(f.sends.length, 2);
  assert.deepEqual(f.sends, f.saved.entries.map(entry => entry.transaction));
  for (let i = 0; i < records.length; i++) {
    const hash = hashFor(i + 1);
    assert.ok(f.events.indexOf(`send:${i + 1}`) < f.events.indexOf(`callback:${hash}`));
    assert.ok(f.events.indexOf(`callback:${hash}`) < f.events.indexOf(`wait:${hash}`));
    const start = f.events.indexOf(`wait:${hash}`) + 1;
    const end = i === 0 ? f.events.indexOf('send:2') : f.events.length;
    assert.deepEqual(f.events.slice(start, end), Object.keys(texts).sort().map(key => `read:${records[i].name}:${key}`));
  }
  assert.ok(f.reads.every(read => read.resolver === resolver));
});

test('no callback is required for successful publication', async () => {
  const f = await fixture();
  assert.equal((await publishApprovedPlan(f.saved, f.saved.approvalDigest, f.reader, f.wallet)).length, 2);
});

test('unchanged approved plan performs no writes or receipt waits', async () => {
  const f = await fixture(true);
  assert.deepEqual(await f.publish(), []);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.waits, []);
  assert.deepEqual(f.submitted, []);
});

test('readback checks unchanged proposed keys too, and requires exact strings', async () => {
  const f = await fixture();
  f.values.set(`${records[0].name}:url`, texts.url);
  f.saved = await buildPublicationPlan({ backend: 'fixture', publisher, records }, f.reader);
  const send = f.wallet.send;
  f.wallet.send = async transaction => {
    const hash = await send(transaction);
    f.values.set(`${records[0].name}:url`, `${texts.url} `);
    return hash;
  };
  await assert.rejects(publishApprovedPlan(f.saved, f.saved.approvalDigest, f.reader, f.wallet), /readback does not match/);
  assert.equal(f.sends.length, 1);
});

test('revert and readback mismatch stop before a second submission', async t => {
  for (const failure of ['reverted', 'mismatch', 'null'] as const) await t.test(failure, async () => {
    const f = await fixture();
    if (failure === 'reverted') f.wallet.wait = async () => ({ status: 'reverted' });
    else {
      const text = f.reader.text;
      f.reader.text = async (address, name, key) => f.sends.length ? failure === 'null' ? null : 'wrong' : text(address, name, key);
    }
    await assert.rejects(f.publish(), failure === 'reverted' ? /reverted/ : /readback does not match/);
    assert.equal(f.sends.length, 1);
    assert.deepEqual(f.submitted, [{ name: records[0].name, hash: hashFor(1) }]);
  });
});

test('send, receipt, readback, and wallet-chain errors hide SDK requests and never retry', async t => {
  for (const failure of ['send', 'receipt', 'readback', 'chain'] as const) await t.test(failure, async () => {
    const f = await fixture();
    const secret = 'SDK request https://secret-key@rpc.example privateKey=secret';
    let attempts = 0;
    if (failure === 'send') f.wallet.send = async () => { attempts++; throw new Error(secret); };
    if (failure === 'receipt') f.wallet.wait = async () => { attempts++; throw new Error(secret); };
    if (failure === 'readback') {
      const text = f.reader.text;
      f.reader.text = async (address, name, key) => {
        if (f.sends.length) { attempts++; throw new Error(secret); }
        return text(address, name, key);
      };
    }
    if (failure === 'chain') f.wallet.getChainId = async () => { attempts++; throw new Error(secret); };
    await assert.rejects(f.publish(), error => {
      assert.doesNotMatch((error as Error).message, /secret|rpc\.example|privateKey|SDK request/);
      assert.equal((error as Error).cause, undefined);
      return true;
    });
    assert.equal(attempts, 1);
    assert.equal(f.sends.length, failure === 'send' || failure === 'chain' ? 0 : 1);
    assert.equal(f.submitted.length, failure === 'send' || failure === 'chain' ? 0 : 1);
  });
});
