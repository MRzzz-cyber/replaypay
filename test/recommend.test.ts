import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/server.js";
import { Store, type RunRow } from "../src/db.js";
import { loadConfig } from "../src/config.js";
import { loadSkills } from "../src/skills/registry.js";
import { recommend, buyerReport, skillEvidence } from "../src/recommend.js";

const skills = loadSkills("skills");
const row = (over: Partial<RunRow>): RunRow => ({
  id: "run_x", skill_id: "news", skill_version: "1.0.0", idempotency_key: null, buyer_ref: "bot-1", payer: null,
  status: "settled", price_tinybar: "10000000", source_url: "https://hedera.com/blog/", result_json: null, diff_json: null,
  result_hash: null, error_json: null, tx_id: "0.0.1@1.1", created_at: "2026-12-05T00:00:00.000Z", settled_at: "2026-12-05T00:00:02.000Z", ...over,
});

test("evidence counts only recorded outcomes: uncharged failures lower success, unpaid dev runs are not paid", () => {
  const e = skillEvidence("news", [row({}), row({ tx_id: null }), row({ status: "failed", tx_id: null, settled_at: null }), row({ skill_id: "target" })]);
  assert.deepEqual({ runs: e.runs, succeeded: e.succeeded, failed: e.failedUncharged, rate: e.successRate, paid: e.paidRuns, ms: e.medianSettleMs }, { runs: 3, succeeded: 2, failed: 1, rate: 0.667, paid: 1, ms: 2000 });
  assert.equal(skillEvidence("news", []).successRate, null, "no runs means no claimed success rate");
});

test("free-text task ranks the matching replay skill and projects tokens avoided only from caller-supplied baseline", () => {
  const r = recommend({ task: "Track the latest Hedera blog posts every hour", runs: 30, baselineTokensPerRun: 4000 }, skills.values(), [row({})], "https://x.dev");
  assert.equal(r.recommended, "news");
  assert.equal(r.options[0].modelTokensPerRun, 0);
  assert.equal(r.options[0].endpoint, "https://x.dev/skills/news/run");
  assert.ok(!r.options.some((o) => o.skill === "target"), "generic words must not match unrelated skills");
  assert.deepEqual(r.projection, { runs: 30, baselineTokensPerRun: 4000, modelTokensAvoided: 120000, replayCost: { amount: "300000000", unit: "tinybar", hbar: 3 } });
  assert.equal(recommend({ task: "latest hedera blog" }, skills.values(), [], "https://x.dev").projection, null);
});

test("unmatched task tells the buyer to use a model now and compile repeats later", () => {
  const r = recommend({ task: "summarise my unread email" }, skills.values(), [], "https://x.dev");
  assert.equal(r.matched, false);
  assert.equal(r.recommended, null);
  assert.deepEqual(r.options, []);
  assert.match(r.nextStep, /compiled into a replay skill/);
});

test("buyer report totals only that buyer's settled payments", () => {
  const rep = buyerReport("bot-1", [row({}), row({ status: "failed", tx_id: null }), row({ buyer_ref: "bot-2" }), row({ skill_id: "target", price_tinybar: "5000000" })], 1000);
  assert.equal(rep.totals.runs, 3);
  assert.equal(rep.totals.paidTinybar, "15000000");
  assert.equal(rep.totals.failedUncharged, 1);
  assert.deepEqual(rep.projection, { baselineTokensPerRun: 1000, modelTokensAvoided: 2000 });
});

test("HTTP: /recommend and /report reflect real runs, including an uncharged 422", async () => {
  const port = 43000 + Math.floor(Math.random() * 2000);
  const cfg = loadConfig({ port, publicUrl: `http://127.0.0.1:${port}`, payments: "off", dbPath: ":memory:", adminToken: "t0ken", hcsTopicId: "" });
  const app = createApp({ cfg, store: new Store(":memory:"), skills: loadSkills("skills") });
  const server: Server = await new Promise((r) => { const s = app.listen(port, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = (key: string) => fetch(`${base}/skills/target/run`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key, "x-buyer-ref": "bot-9" }, body: "{}" });
  try {
    assert.equal((await run("rec-key-0001")).status, 200);
    assert.equal((await run("rec-key-0002")).status, 200);
    await fetch(`${base}/demo/target/admin`, { method: "POST", headers: { "content-type": "application/json", "x-admin-token": "t0ken" }, body: JSON.stringify({ action: "break" }) });
    assert.equal((await run("rec-key-0003")).status, 422);

    const rec = await (await fetch(`${base}/recommend?skill=target`)).json() as { recommended: string; options: { evidence: { succeeded: number; failedUncharged: number; successRate: number } }[] };
    assert.equal(rec.recommended, "target");
    assert.deepEqual([rec.options[0].evidence.succeeded, rec.options[0].evidence.failedUncharged, rec.options[0].evidence.successRate], [2, 1, 0.667]);

    const post = await fetch(`${base}/recommend`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "hedera blog headlines" }) });
    assert.equal(((await post.json()) as { recommended: string }).recommended, "news");
    assert.equal((await fetch(`${base}/recommend`)).status, 400);

    const rep = await (await fetch(`${base}/report/bot-9?baselineTokensPerRun=3000`)).json() as { totals: { runs: number; paidTinybar: string }; projection: { modelTokensAvoided: number } };
    assert.equal(rep.totals.runs, 3);
    assert.equal(rep.totals.paidTinybar, "0", "dev runs are never reported as paid");
    assert.equal(rep.projection.modelTokensAvoided, 6000);
    assert.equal((await fetch(`${base}/report/${encodeURIComponent("bad buyer!")}`)).status, 400);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
