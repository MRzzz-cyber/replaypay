import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { D1Store, d1OptionsFromEnv } from "../src/d1.js";
import { drainOutbox } from "../src/hcs.js";
import { createApp } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { loadSkills } from "../src/skills/registry.js";

/** Offline REST boundary: execute actual adapter SQL against SQLite with D1 batch transaction semantics. */
function mockD1(format: 'envelope' | 'array' = 'envelope') {
  const db = new DatabaseSync(":memory:");
  const batches: { sql: string; params: (string | number | null)[] }[][] = [];
  const formats: string[] = [];
  let failSql = "";
  const request: typeof fetch = async (url, init) => {
    // Force an asynchronous boundary to catch missing awaits in callers.
    await Promise.resolve();
    assert.equal(String(url), "https://api.cloudflare.com/client/v4/accounts/account/d1/database/database/query");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer server-secret");
    assert.equal(init?.redirect, "error");
    const body = JSON.parse(String(init?.body));
    const incoming = Array.isArray(body) ? 'array' : 'envelope';
    formats.push(incoming);
    if (incoming !== format) return Response.json({ success: false, errors: [{ code: 7500, message: 'Invalid query payload' }] }, { status: 400 });
    const batch = (Array.isArray(body) ? body : body.batch) as typeof batches[number];
    assert.ok(Array.isArray(batch));
    batches.push(batch);
    db.exec("BEGIN");
    try {
      const result = batch.map(({ sql, params }) => {
        if (failSql && sql.includes(failSql)) throw new Error("injected statement failure");
        return { success: true, results: db.prepare(sql).all(...params) };
      });
      db.exec("COMMIT");
      return Response.json({ success: true, result });
    } catch {
      db.exec("ROLLBACK");
      return Response.json({ success: false, errors: [{ message: "private SQL failure" }] });
    }
  };
  return {
    db, batches, formats,
    store: () => new D1Store({ accountId: "account", databaseId: "database", apiToken: "server-secret", fetch: request }),
    failOn: (sql: string) => { failSql = sql; },
  };
}
const input = { skillId: "news", version: "1", key: "cloud-key-1", buyerRef: "buyer", price: "10", sourceUrl: "https://example.test" };
const result = { items: [{ id: "one", title: "First" }], diff: { firstRun: true }, hash: "sha256:test", sourceUrl: input.sourceUrl };

test("D1 configuration: auto-select with complete credentials and fail closed on partial/explicit cloud configuration", () => {
  assert.equal(d1OptionsFromEnv({}), null);
  assert.throws(() => d1OptionsFromEnv({ STORE_BACKEND: "d1" }), /requires CF_ACCOUNT_ID/);
  for (const name of ["CF_ACCOUNT_ID", "CF_D1_DATABASE_ID", "CF_D1_API_TOKEN"]) {
    assert.throws(() => d1OptionsFromEnv({ [name]: "provided" }), /requires CF_ACCOUNT_ID/);
  }
  assert.deepEqual(d1OptionsFromEnv({ CF_ACCOUNT_ID: " account ", CF_D1_DATABASE_ID: "database", CF_D1_API_TOKEN: "server-secret" }), {
    accountId: "account", databaseId: "database", apiToken: "server-secret",
  });
});

test('D1 negotiates raw-array compatibility using only read-only probes', async () => {
  const cloud = mockD1('array');
  try {
    const store = cloud.store();
    await store.migrate();
    assert.deepEqual(cloud.formats.slice(0, 3), ['envelope', 'array', 'array']);
    assert.deepEqual(cloud.batches[0], [{ sql: 'SELECT 1 AS replaypay_protocol_probe', params: [] }]);
    const run = (await store.startRun(input))!;
    await store.markAwaitingSettlement(run.id, result);
    await store.markSettled(run.id, 'tx', 'payer', [{ kind: 'receipt', payload: {} }]);
    assert.equal((await store.getRun(run.id))?.status, 'settled');
    assert.deepEqual(await store.getBaseline(input.buyerRef, input.skillId), result.items);
    assert.ok(cloud.formats.slice(1).every(f => f === 'array'));
  } finally { cloud.db.close(); }
});

test('D1 never retries a business write with another format after negotiation', async () => {
  let writes = 0;
  const store = new D1Store({ accountId: 'a', databaseId: 'd', apiToken: 'server-secret', fetch: async (_url, init) => {
    const statements = JSON.parse(String(init?.body)).batch;
    if (statements[0].sql.startsWith('SELECT 1')) return Response.json({ success: true, result: [{ success: true, results: [{}] }] });
    writes++;
    return Response.json({ success: false }, { status: 400 });
  } });
  await assert.rejects(store.startRun(input), /HTTP 400/);
  assert.equal(writes, 1);
});

test("D1: durable restart, unique locks, atomic settlement, replay safety and outbox retry", async () => {
  const cloud = mockD1();
  try {
    const store = cloud.store();
    await store.migrate();
    await store.migrate();
    const candidates = await Promise.all([store.startRun(input), cloud.store().startRun(input)]);
    const run = candidates.find((r) => r !== null)!;
    assert.equal(candidates.filter(Boolean).length, 1, "the UNIQUE constraint arbitrates concurrent keys");
    assert.equal((await cloud.store().getRunByKey(input.key))?.id, run.id);
    await store.markAwaitingSettlement(run.id, result);
    assert.equal(await store.getBaseline("buyer", "news"), null);
    const outbox = [{ kind: "receipt" as const, payload: { hash: result.hash } }, { kind: "revenue" as const, payload: { amount: "10", external: true } }];
    cloud.failOn("UPDATE runs SET status = 'settled'");
    await assert.rejects(store.markSettled(run.id, "tx-1", "payer", outbox), /D1 query failed/);
    assert.equal((await store.getRun(run.id))?.status, "awaiting_settlement");
    assert.equal(await store.getBaseline("buyer", "news"), null, "baseline rolls back with the final status update");
    assert.deepEqual(await store.outboxForRun(run.id), [], "outbox also rolls back");
    cloud.failOn("");
    await Promise.all([store.markSettled(run.id, "tx-1", "payer", outbox), cloud.store().markSettled(run.id, "tx-1", "payer", outbox)]);
    const restarted = cloud.store();
    await restarted.migrate();
    assert.equal((await restarted.getRun(run.id))?.status, "settled");
    assert.deepEqual(await restarted.getBaseline("buyer", "news"), result.items);
    assert.equal((await restarted.outboxForRun(run.id)).length, 2, "duplicate callbacks never duplicate outbox entries");
    assert.equal((await restarted.ledger()).length, 1);
    assert.equal((await restarted.recentRuns()).length, 1);
    let attempts = 0;
    const publisher = { async publish() { if (++attempts === 1) throw new Error("transient"); return String(attempts); } };
    assert.equal(await drainOutbox(restarted, publisher), 1);
    assert.equal((await restarted.pendingOutbox()).length, 1);
    assert.equal(await drainOutbox(cloud.store(), publisher), 1);
    assert.equal((await restarted.pendingOutbox()).length, 0);
    assert.ok((await restarted.outboxForRun(run.id)).every((row) => row.status === "sent" && row.hcs_seq));
  } finally { cloud.db.close(); }
});

test("D1: failed replay and failed settlement release locks without advancing baselines", async () => {
  const cloud = mockD1();
  try {
    const store = cloud.store();
    await store.migrate();
    const first = (await store.startRun(input))!;
    await store.markFailed(first.id, { reason: "broken source" });
    assert.equal(await store.getRunByKey(input.key), undefined);
    const second = (await store.startRun(input))!;
    await store.markAwaitingSettlement(second.id, result);
    await store.markSettleFailed(second.id, "rejected");
    assert.equal(await store.getRunByKey(input.key), undefined);
    assert.equal(await store.getBaseline("buyer", "news"), null);
    await store.markSettled(second.id, "late-tx", "payer", [{ kind: "receipt", payload: {} }]);
    assert.equal((await store.getRun(second.id))?.status, "settle_failed");
    assert.deepEqual(await store.outboxForRun(second.id), []);
    await store.enqueue("cost", { amount: "3" });
    for (let i = 0; i < 8; i++) await store.outboxError((await store.ledger())[0].id, "offline");
    assert.equal((await store.pendingOutbox()).length, 0);
    assert.equal((await store.ledger())[0].status, "failed");
  } finally { cloud.db.close(); }
});

test("D1: HTTP and per-statement failures are rejected without exposing credential or response data", async () => {
  for (const response of [
    () => new Response("server-secret private SQL", { status: 503 }),
    () => Response.json({ success: true, result: [{ success: false, error: "server-secret private SQL" }] }),
    () => Response.json({ success: true, result: [] }),
  ]) {
    const store = new D1Store({ accountId: "a", databaseId: "d", apiToken: "server-secret", fetch: async () => response() });
    await assert.rejects(store.getRun("missing"), (err: Error) => {
      assert.match(err.message, /D1/);
      assert.doesNotMatch(err.message, /server-secret|private SQL/);
      return true;
    });
  }
});

test("D1: skill versions activate atomically (one active), reset, and model trials dedupe per batch", async () => {
  const cloud = mockD1();
  try {
    const store = cloud.store();
    await store.migrate();
    const extract = { type: "json-list" as const, path: "data", fields: { id: "id" } };
    assert.equal(await store.activeSkillVersion("news"), undefined);
    const v1 = await store.activateSkillVersion({ skillId: "news", version: "1.0.1", extract, model: "m/a", items: 5 });
    assert.deepEqual([v1.version, v1.active, v1.model, v1.items, JSON.parse(v1.extract_json)], ["1.0.1", 1, "m/a", 5, extract]);
    await cloud.store().activateSkillVersion({ skillId: "news", version: "1.0.2", extract, model: "m/b", items: 6 });
    assert.equal(cloud.batches.at(-1)!.length, 2, "deactivate + insert travel in one D1 transaction");
    assert.equal((await store.activeSkillVersion("news"))?.version, "1.0.2");
    assert.deepEqual((await store.listSkillVersions("news")).map((v) => [v.version, v.active]), [["1.0.2", 1], ["1.0.1", 0]]);
    await assert.rejects(store.activateSkillVersion({ skillId: "news", version: "1.0.2", extract, model: "m/c", items: 1 }), /D1 query failed/);
    assert.equal((await store.activeSkillVersion("news"))?.version, "1.0.2", "a rejected activation rolls back the deactivation too");
    await store.deactivateSkillVersions("news");
    assert.equal(await store.activeSkillVersion("news"), undefined);
    assert.equal((await store.listSkillVersions("news")).length, 2, "history is kept");

    const trials = [
      { model: "m/a", passed: true, items: 5, promptTokens: 10, completionTokens: 5, costUsd: "0.0001", latencyMs: 900 },
      { model: "m/b", passed: false, items: 0, promptTokens: null, completionTokens: null, costUsd: null, latencyMs: 50, error: "x".repeat(800) },
    ];
    assert.equal(await store.addModelTrials("batch-1", "news", trials), 2);
    assert.equal(cloud.batches.at(-1)!.length, 2, "one bounded statement per trial, one atomic batch");
    assert.equal(await cloud.store().addModelTrials("batch-1", "news", trials), 0, "a retried batch stores nothing twice");
    assert.equal(await store.addModelTrials("batch-1", "target", trials.slice(0, 1)), 1);
    assert.equal(await store.addModelTrials("batch-2", "news", []), 0);
    const rows = await store.modelTrials("news");
    assert.deepEqual(rows.map((r) => [r.model, r.passed, r.task, r.cost_usd, r.prompt_tokens, r.error?.length ?? 0]), [["m/b", 0, "repair", null, null, 500], ["m/a", 1, "repair", "0.0001", 10, 0]]);
    assert.equal((await store.modelTrials()).length, 3);
    assert.equal((await store.modelTrials(undefined, 1)).length, 1);
  } finally { cloud.db.close(); }
});

test("server awaits D1 storage for run, replay, receipts, ledger and run list", async () => {
  const cloud = mockD1();
  const store = cloud.store();
  await store.migrate();
  const cfg = loadConfig({ payments: "off", dbPath: ":memory:", hcsTopicId: "" });
  let fetched = 0;
  const app = createApp({ cfg, store, skills: loadSkills("skills"), fetcher: async () => {
    fetched++;
    return { status: 200, body: `<html>${Array.from({ length: 5 }, (_, i) => `<div class="e-con"><div class="elementor-widget-text-editor">November 20, 2026</div><div class="elementor-widget-heading"><h3 class="elementor-heading-title">Post ${i}</h3></div><a href="https://hedera.com/blog/post-${i}/">Read More</a></div>`).join("")}</html>` };
  } });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const request = () => fetch(`${base}/skills/news/run`, { method: "POST", headers: { "idempotency-key": "server-cloud-key", "x-buyer-ref": "cloud-buyer", "content-type": "application/json" }, body: "{}" });
    const first = await request();
    assert.equal(first.status, 200);
    const body = await first.json() as { runId: string; data: unknown[] };
    assert.equal(body.data.length, 5);
    const again = await request();
    assert.equal(again.headers.get("idempotent-replay"), "true");
    assert.equal(fetched, 1);
    assert.equal((await (await fetch(`${base}/runs/${body.runId}`)).json() as { status: string }).status, "settled");
    assert.equal((await (await fetch(`${base}/runs`)).json() as unknown[]).length, 1);
    assert.equal((await (await fetch(`${base}/ledger`)).json() as { totals: { externalRevenue: string } }).totals.externalRevenue, "0");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cloud.db.close();
  }
});
