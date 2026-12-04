import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveEnsSkillWithClient, type EnsReadClient } from '../src/ens/read.js';

const texts: Record<string, string> = { url: 'https://replaypay.zqsanjingshou.workers.dev/skills/news/run', 'x402.network': 'hedera:testnet', 'x402.payTo': '0.0.11694686', 'x402.asset': '0.0.0', 'x402.price': '10000000' };
const reader = (overrides: Partial<EnsReadClient> = {}): EnsReadClient => ({
  getChainId: async () => 11155111,
  getEnsResolver: async () => '0x1111111111111111111111111111111111111111',
  getEnsText: async ({ key }) => texts[key] ?? null,
  ...overrides,
});

test('ENS read returns normalized names only after all required terms are verified', async () => {
  const record = await resolveEnsSkillWithClient('News.Skills.ReplayPay.eth', reader({ getEnsText: async ({ key, name, strict }) => {
    assert.equal(name, 'news.skills.replaypay.eth');
    assert.equal(strict, true);
    return texts[key] ?? null;
  } }));
  assert.equal(record.name, 'news.skills.replaypay.eth');
  assert.equal(record.asset, '0.0.0');
  assert.equal(record.source, 'ens');
});

test('wrong-chain RPC is rejected before resolver queries', async () => {
  await assert.rejects(resolveEnsSkillWithClient('news.skills.replaypay.eth', reader({ getChainId: async () => 1, getEnsResolver: async () => { throw new Error('must not run'); } })), /expected Sepolia/);
});

test('RPC failures are distinct from confirmed missing records and omit provider credentials', async () => {
  await assert.rejects(resolveEnsSkillWithClient('news.skills.replaypay.eth', reader({ getEnsText: async () => { throw new Error('secret-provider-key'); } })), error => {
    assert.match((error as Error).message, /RPC or resolver text lookup failed/);
    assert.doesNotMatch((error as Error).message, /missing|secret-provider-key/);
    return true;
  });
  await assert.rejects(resolveEnsSkillWithClient('news.skills.replaypay.eth', reader({ getEnsText: async ({ key }) => key === 'x402.asset' ? null : texts[key] ?? null })), /missing.*x402.asset/);
});

test('no resolver and unrelated-only records do not count as usable skill discovery', async () => {
  await assert.rejects(resolveEnsSkillWithClient('news.skills.replaypay.eth', reader({ getEnsResolver: async () => null })), /no effective ENS resolver/);
  await assert.rejects(resolveEnsSkillWithClient('news.skills.replaypay.eth', reader({ getEnsText: async ({ key }) => key === 'avatar' ? 'avatar-url' : null })), /missing ENS text record/);
});
