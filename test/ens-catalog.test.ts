import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPublicationRecords, publicationBackend, DEFAULT_BACKEND } from '../src/ens/catalog.js';
const health = { ok: true, app: 'replaypay', payments: 'on', network: 'hedera:testnet', payTo: '0.0.11694686' };
const skill = { id: 'news', ens: 'news.skills.replaypay.eth', version: '1.0.0', description: 'News', endpoint: DEFAULT_BACKEND + '/skills/news/run', price: { amount: '10000000', asset: '0.0.0' }, x402: { network: 'hedera:testnet', payTo: health.payTo } };
const request = (catalog: unknown = [skill], status = health): typeof fetch => async url => Response.json(String(url).endsWith('/health') ? status : catalog);

test('publication terms come from healthy live catalog and aliases preserve payment terms', async () => {
  const plan = await loadPublicationRecords(DEFAULT_BACKEND, undefined, request());
  assert.equal(plan.records[0].name, skill.ens);
  assert.equal(plan.records[0].texts['x402.payTo'], health.payTo);
  assert.equal(plan.records[0].texts['x402.price'], '10000000');
  assert.equal(plan.records[0].texts.url, skill.endpoint);
  const alias = await loadPublicationRecords(DEFAULT_BACKEND, 'Skills.Other.eth', request());
  assert.equal(alias.records[0].name, 'news.skills.other.eth');
});

test('publication rejects private/local or credential-bearing backend configuration', () => {
  for (const url of ['http://example.com', 'https://localhost', 'https://127.0.0.1', 'https://10.1.2.3', 'https://192.168.1.1', 'https://[fd00::1]', 'https://[::1]', 'https://example.com#key', 'https://user:password@example.com']) assert.throws(() => publicationBackend(url), /public HTTPS/);
});

test('publication fails before records are emitted for bad terms, changed payee, or external endpoint', async () => {
  await assert.rejects(loadPublicationRecords(DEFAULT_BACKEND, undefined, request([{ ...skill, price: { amount: '10000000' } }])), /x402.asset/);
  await assert.rejects(loadPublicationRecords(DEFAULT_BACKEND, undefined, request([{ ...skill, x402: { ...skill.x402, payTo: '0.0.999' } }])), /payTo/);
  await assert.rejects(loadPublicationRecords(DEFAULT_BACKEND, undefined, request([{ ...skill, endpoint: 'https://another.example/run' }])), /endpoint/);
  await assert.rejects(loadPublicationRecords(DEFAULT_BACKEND, undefined, request([skill], { ...health, payments: 'off' })), /payments enabled/);
});

test('normalized duplicate names are rejected before publication', async () => {
  await assert.rejects(loadPublicationRecords(DEFAULT_BACKEND, undefined, request([skill, { ...skill, id: 'target', ens: 'NEWS.SKILLS.REPLAYPAY.ETH', endpoint: DEFAULT_BACKEND + '/skills/target/run' }])), /Duplicate normalized ENS name/);
});
