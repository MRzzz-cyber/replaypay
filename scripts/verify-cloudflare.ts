/** Explicit live test: spends 0.2 testnet HBAR from the configured demo buyer, never auto-retries payment. */
import 'dotenv/config';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { runSkill } from '../src/buyer/index.js';

const base = (process.argv[2] ?? 'https://replaypay.zqsanjingshou.workers.dev').replace(/\/$/, '');
const accountId = process.env.BUYER_ACCOUNT_ID;
const privateKey = process.env.BUYER_PRIVATE_KEY;
const admin = process.env.ADMIN_TOKEN;
if (!accountId || !privateKey || !admin) throw new Error('Set local BUYER_ACCOUNT_ID, BUYER_PRIVATE_KEY and ADMIN_TOKEN before running this explicit live test.');
const options = { accountId, privateKey, maxTinybar: 10_000_000n, keyType: process.env.HEDERA_KEY_TYPE === 'ed25519' ? 'ed25519' as const : 'ecdsa' as const };

type PaidBody = { runId: string; data: unknown[]; diff: { firstRun: boolean; added: unknown[]; unchanged: number } };
type Receipt = { status: string; tx: { id: string } | null; hcs: { kind: string; status: string; seq: string | null; topic: string }[] };
const json = async (path: string) => {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(30_000) });
  assert.equal(response.status, 200, `GET ${path}`);
  return response.json();
};
const control = async (action: 'break' | 'fix') => {
  const response = await fetch(base + '/demo/target/admin', { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': admin }, body: JSON.stringify({ action }), signal: AbortSignal.timeout(30_000) });
  assert.equal(response.status, 200, `target admin ${action}`);
};

const health = await json('/health');
assert.equal(health.app, 'replaypay');
assert.equal(health.payments, 'on');
assert.equal(health.network, 'hedera:testnet');
console.log('HEALTH_OK', base);
const unpaid = await fetch(base + '/skills/news/run', { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID(), 'content-type': 'application/json' }, body: '{}' });
assert.equal(unpaid.status, 402);
console.log('QUOTE_402_OK');

const runs: string[] = [];
for (let i = 0; i < 2; i++) {
  console.log(`PAID_NEWS_${i + 1}_START`);
  const paid = await runSkill(base + '#news', {}, options);
  assert.equal(paid.status, 200);
  assert.equal(paid.settlement?.success, true);
  const body = paid.body as PaidBody;
  assert.ok(body.data.length >= 5);
  if (i === 1) assert.equal(body.diff.firstRun, false);
  runs.push(body.runId);
  console.log(`PAID_NEWS_${i + 1}_OK`, JSON.stringify({ runId: body.runId, tx: paid.settlement?.transaction, items: body.data.length, firstRun: body.diff.firstRun, added: body.diff.added.length, unchanged: body.diff.unchanged }));
  const replay = await fetch(base + '/skills/news/run', { method: 'POST', headers: { 'idempotency-key': paid.idempotencyKey, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('idempotent-replay'), 'true');
  assert.equal((await replay.json()).runId, body.runId);
  const receipt = await json('/runs/' + body.runId) as Receipt;
  assert.equal(receipt.status, 'settled');
  assert.equal(receipt.tx?.id, paid.settlement?.transaction);
  console.log('IDEMPOTENT_REPLAY_AND_SETTLEMENT_OK', body.runId);
}

try {
  await control('break');
  const failed = await runSkill(base + '#target', {}, options);
  assert.equal(failed.status, 422);
  assert.equal(failed.settlement?.success ?? false, false);
  assert.equal((failed.body as { charged: boolean }).charged, false);
  console.log('ASSERTION_422_NO_SETTLEMENT_OK');
} finally { await control('fix'); }

let receipts: Receipt[] = [];
for (let attempt = 0; attempt < 12; attempt++) {
  receipts = await Promise.all(runs.map(id => json('/runs/' + id) as Promise<Receipt>));
  if (receipts.every(r => r.hcs.some(h => h.kind === 'receipt' && h.status === 'sent'))) break;
  await pause(4000);
}
assert.ok(receipts.every(r => r.hcs.some(h => h.kind === 'receipt' && h.status === 'sent')), 'HCS receipts must reach sent');
for (let i = 0; i < receipts.length; i++) console.log('HCS_RECEIPT_SENT', JSON.stringify({ runId: runs[i], entries: receipts[i].hcs }));
const ledger = await json('/ledger') as { rows: { run: string; kind: string; external: boolean }[]; totals: unknown };
for (const id of runs) assert.ok(ledger.rows.some(row => row.run === id && row.kind === 'revenue' && row.external === false), 'demo buyer must be excluded from external revenue');
console.log('LEDGER_DEMO_REVENUE_EXCLUDED_OK', JSON.stringify(ledger.totals));
console.log('LIVE_CLOUDFLARE_VERIFICATION_PASSED');
