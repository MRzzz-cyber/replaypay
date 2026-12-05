import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/server.js";
import { Store, type ModelTrialRow } from "../src/db.js";
import { loadConfig } from "../src/config.js";
import { loadSkills } from "../src/skills/registry.js";
import { adviseRepair, parseRepairRequest, repairVersion } from "../src/advisor.js";

// ---------- controlled pages for the news skill ----------

const original = (n: number) => `<html>${Array.from({ length: n }, (_, i) => `<div class="e-con"><div class="elementor-widget-text-editor">November 20, 2026</div><div class="elementor-widget-heading"><h3 class="elementor-heading-title">Post ${i}</h3></div><a href="https://hedera.com/blog/post-${i}/">Read More</a></div>`).join("")}</html>`;
const redesigned = (n: number) => `<html>${Array.from({ length: n }, (_, i) => `<article class="post"><h2 class="title">Post ${i}</h2><span class="date">Published November ${i + 1}, 2026</span><a class="more" href="/blog/post-${i}/">Open</a></article>`).join("")}</html>`;

const goodExtract = {
  type: "html-list",
  anchor: "article.post h2.title",
  climb: 1,
  fields: {
    title: { required: true },
    url: { selector: "a.more", attr: "href", absolute: true, required: true },
    date: { selector: ".date", match: "[A-Z][a-z]+ \\d{1,2}, \\d{4}" },
  },
  limit: 20,
};
// Plausible but wrong: the link selector no longer exists, so every item is dropped and minItems fails.
const badExtract = { ...goodExtract, fields: { ...goodExtract.fields, url: { selector: "a.read-more", attr: "href", absolute: true, required: true } } };
const trial = (model: string, passed: boolean, costUsd: string, latencyMs = 1000) => ({ model, passed, items: passed ? 5 : 0, promptTokens: 1200, completionTokens: 300, costUsd, latencyMs });

async function boot() {
  const page = { html: original(6), fetched: 0 };
  const cfg = loadConfig({ port: 0, publicUrl: "http://127.0.0.1", payments: "off", dbPath: ":memory:", adminToken: "t0ken", hcsTopicId: "" });
  const store = new Store(":memory:");
  const app = createApp({ cfg, store, skills: loadSkills("skills"), fetcher: async () => { page.fetched++; return { status: 200, body: page.html }; } });
  const server: Server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = { "content-type": "application/json" };
  let n = 0;
  const run = () => fetch(`${base}/skills/news/run`, { method: "POST", headers: { ...json, "idempotency-key": `repair-key-${++n}-xxxx`, "x-buyer-ref": "bot-r" }, body: "{}" });
  const repair = (body: unknown, token: string | null = "t0ken", skill = "news") =>
    fetch(`${base}/admin/skills/${skill}/repair`, { method: "POST", headers: token === null ? json : { ...json, "x-admin-token": token }, body: JSON.stringify(body) });
  const reset = (token: string | null = "t0ken") => fetch(`${base}/admin/skills/news/reset`, { method: "POST", headers: token === null ? json : { ...json, "x-admin-token": token }, body: "{}" });
  const get = async <T>(path: string) => (await (await fetch(`${base}${path}`)).json()) as T;
  return { base, store, page, run, repair, reset, get, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("repair endpoints require the admin token", async () => {
  const s = await boot();
  try {
    const body = { batchId: "b-1", trials: [trial("m/a", true, "0.001")], candidate: { model: "m/a", extract: goodExtract } };
    assert.equal((await s.repair(body, null)).status, 401);
    assert.equal((await s.repair(body, "wrong")).status, 401);
    assert.equal((await s.repair(body, "")).status, 401);
    assert.equal((await s.reset(null)).status, 401);
    assert.equal((await s.reset("t0ke")).status, 401);
    assert.equal((await s.store.modelTrials("news")).length, 0, "unauthorized requests store nothing");
    assert.equal(s.page.fetched, 0, "unauthorized requests never fetch the page");
    assert.equal((await s.repair(body, "t0ken", "nope")).status, 404);
  } finally { await s.close(); }
});

test("repair: only a candidate that passes the ORIGINAL assertions is activated; runs then use it", async () => {
  const s = await boot();
  try {
    assert.equal((await s.run()).status, 200, "base skill works on the original page");
    s.page.html = redesigned(6);
    const broken = await s.run();
    assert.equal(broken.status, 422, "site redesigned → base replay fails, not charged");

    // failing candidate: trials stored, nothing activated
    const bad = await s.repair({ batchId: "batch-1", trials: [trial("m/cheap", false, "0.0001"), trial("m/good", true, "0.002")], candidate: { model: "m/cheap", extract: badExtract } });
    assert.equal(bad.status, 422);
    const badBody = (await bad.json()) as { activated: boolean; failures: { assertion: { type: string } }[]; trialsStored: number };
    assert.equal(badBody.activated, false);
    assert.equal(badBody.trialsStored, 2);
    assert.ok(badBody.failures.some((f) => f.assertion.type === "minItems"));
    assert.equal(await s.store.activeSkillVersion("news"), undefined);
    assert.equal((await s.get<{ version: string }>("/skills/news")).version, "1.0.0");
    assert.equal((await s.run()).status, 422, "a rejected candidate never changes the live skill");

    // passing candidate: verified against the live page with the original assertions, then activated
    const good = await s.repair({ batchId: "batch-2", trials: [trial("m/good", true, "0.002")], candidate: { model: "m/good", extract: goodExtract } });
    assert.equal(good.status, 200);
    const goodBody = (await good.json()) as { activated: boolean; version: string; items: number; sample: Record<string, string>[] };
    assert.equal(goodBody.activated, true);
    assert.equal(goodBody.version, "1.0.1");
    assert.equal(goodBody.items, 6);
    assert.equal(goodBody.sample.length, 3);
    assert.deepEqual(goodBody.sample[0], { title: "Post 0", url: "https://hedera.com/blog/post-0/", date: "November 1, 2026" });

    const pub = await s.get<{ version: string; checks: unknown[]; price: { amount: string }; output: { key: string } }>("/skills/news");
    assert.equal(pub.version, "1.0.1");
    assert.equal(pub.price.amount, "10000000", "price never changes");
    assert.equal(pub.output.key, "url");
    assert.equal(pub.checks.length, 4, "assertions never change");
    assert.equal((await s.get<{ id: string; version: string }[]>("/skills")).find((d) => d.id === "news")?.version, "1.0.1");

    const fixed = await s.run();
    assert.equal(fixed.status, 200);
    const fixedBody = (await fixed.json()) as { runId: string; skill: { version: string }; data: unknown[] };
    assert.equal(fixedBody.skill.version, "1.0.1");
    assert.equal(fixedBody.data.length, 6);
    assert.equal((await s.store.getRun(fixedBody.runId))?.skill_version, "1.0.1", "run rows record the effective version");
    assert.equal((await s.get<{ options: { version: string }[] }>("/recommend?skill=news")).options[0].version, "1.0.1");

    // a second repair bumps again; only one version is ever active
    const again = await s.repair({ batchId: "batch-3", trials: [], candidate: { model: "m/other", extract: { ...goodExtract, limit: 10 } } });
    assert.equal(((await again.json()) as { version: string }).version, "1.0.2");
    assert.deepEqual((await s.store.listSkillVersions("news")).map((v) => [v.version, v.active]), [["1.0.2", 1], ["1.0.1", 0]]);

    // reset → base definition again (which fails on the redesigned page)
    const r = await s.reset();
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, skill: "news", version: "1.0.0", activeVersion: null });
    assert.equal((await s.get<{ version: string }>("/skills/news")).version, "1.0.0");
    assert.equal((await s.run()).status, 422);
    const third = await s.repair({ batchId: "batch-4", trials: [], candidate: { model: "m/good", extract: goodExtract } });
    assert.equal(((await third.json()) as { version: string }).version, "1.0.3", "versions are never reused after a reset");

    const advisor = await s.get<{ activeVersion: { version: string; model: string }; history: { version: string; active: boolean }[] }>("/advisor/models?skill=news");
    assert.deepEqual([advisor.activeVersion.version, advisor.activeVersion.model], ["1.0.3", "m/good"]);
    assert.deepEqual(advisor.history.map((h) => [h.version, h.active]), [["1.0.3", true], ["1.0.2", false], ["1.0.1", false]]);
  } finally { await s.close(); }
});

test("repair: strict validation, fixed output fields, trials-only batches and retried batches", async () => {
  const s = await boot();
  try {
    const bad = async (body: unknown) => {
      const r = await s.repair(body);
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 120));
    };
    await bad({ trials: [] });
    await bad({ batchId: "x y", trials: [] });
    await bad({ batchId: "b", trials: Array.from({ length: 21 }, () => trial("m/a", true, "0.1")) });
    await bad({ batchId: "b", trials: [{ ...trial("m/a", true, "0.1"), costUsd: 0.1 }] });
    await bad({ batchId: "b", trials: [{ ...trial("m/a", true, "0.1"), costUsd: "-1" }] });
    await bad({ batchId: "b", trials: [{ ...trial("m/a", true, "0.1"), passed: "yes" }] });
    await bad({ batchId: "b", trials: [{ ...trial("m/a", true, "0.1"), items: 1.5 }] });
    await bad({ batchId: "b", trials: [{ ...trial("m/a", true, "0.1"), extra: 1 }] });
    await bad({ batchId: "b", trials: [], extra: true });
    await bad({ batchId: "b", trials: [], candidate: { model: "m/a", extract: { ...goodExtract, type: "js" } } });
    await bad({ batchId: "b", trials: [], candidate: { model: "m/a", extract: { ...goodExtract, assertions: [] } } });
    await bad({ batchId: "b", trials: [], candidate: { model: "m/a", extract: { ...goodExtract, anchor: "a".repeat(301) } } });
    await bad({ batchId: "b", trials: [], candidate: { model: "m/a", extract: { ...goodExtract, fields: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, {}])) } } });
    await bad({ batchId: "b", trials: [], candidate: { model: "m/a", extract: { ...goodExtract, fields: { title: { match: "(" } } } } });
    await bad({ batchId: "b", trials: [], candidate: { model: "m/a", extract: { ...goodExtract, fields: { title: { script: "x" } } } } });
    await bad({ batchId: "b", trials: [], candidate: { model: "m/a", url: "https://evil.test", extract: goodExtract } });
    assert.equal((await s.store.modelTrials("news")).length, 0, "invalid requests store nothing");

    s.page.html = redesigned(6);
    // Changing which fields exist would change the buyer's output contract → rejected, even if it would pass.
    const { date: _drop, ...noDate } = goodExtract.fields;
    const fieldsChanged = await s.repair({ batchId: "b-fields", trials: [trial("m/a", true, "0.1")], candidate: { model: "m/a", extract: { ...goodExtract, fields: noDate } } });
    assert.equal(fieldsChanged.status, 422);
    assert.equal(((await fieldsChanged.json()) as { code: string }).code, "FIELDS_CHANGED");
    assert.equal(await s.store.activeSkillVersion("news"), undefined);

    const only = await s.repair({ batchId: "b-trials", trials: [trial("m/a", true, "0.1"), trial("m/a", false, "0.1")] });
    assert.equal(only.status, 200);
    assert.deepEqual(await only.json(), { activated: false, trialsStored: 2 });
    const retried = await s.repair({ batchId: "b-trials", trials: [trial("m/a", true, "0.1"), trial("m/a", false, "0.1")] });
    assert.deepEqual(await retried.json(), { activated: false, trialsStored: 0 }, "a retried batch is not double counted");
    assert.equal((await s.store.modelTrials("news")).length, 3);
    assert.equal(s.page.fetched, 0, "a field-changing candidate and trials-only batches never fetch the page");

    // the bench's real payload: `run` index, and null cost/tokens when the provider omits them
    const real = await s.repair({ batchId: "b-real", trials: [{ ...trial("m/z", true, "0.1"), run: 0 }, { ...trial("m/z", false, "0.1"), run: 1, costUsd: null, promptTokens: null, completionTokens: null, error: "timeout" }] });
    assert.equal(real.status, 200);
    const stored = (await s.store.modelTrials("news")).filter((t) => t.model === "m/z");
    assert.deepEqual(stored.map((t) => [t.cost_usd, t.prompt_tokens, t.error]), [[null, null, "timeout"], ["0.1", 1200, null]]);
  } finally { await s.close(); }
});

const row = (model: string, passed: boolean, cost: string, latency: number, tokens = 1000): ModelTrialRow => ({
  id: 0, batch_id: "b", seq: 0, skill_id: "news", task: "repair", model, passed: passed ? 1 : 0, items: 5,
  prompt_tokens: tokens, completion_tokens: 0, cost_usd: cost, latency_ms: latency, error: null, created_at: "2026-12-05T00:00:00Z",
});

test("advisor: cheapest cost per pass among models with ≥50% pass rate, ties by latency, exact decimals", () => {
  assert.deepEqual(adviseRepair("news", []), { models: [], recommended: null, reason: "No model trials recorded yet." });

  const rows = [
    row("a/half", true, "0.001", 900), row("a/half", false, "0.001", 1100),          // 1/2 → $0.002 per pass
    row("b/always", true, "0.003", 500), row("b/always", true, "0.003", 500),       // 2/2 → $0.003 per pass
    row("c/never", false, "0.00001", 100),                                         // 0 passes → ineligible
    row("d/rarely", true, "0.0001", 100), row("d/rarely", false, "0", 100), row("d/rarely", false, "0", 100), // 1/3 → ineligible though cheapest
    { ...row("x/other-skill", true, "0", 1), skill_id: "target" },
  ];
  const a = adviseRepair("news", rows);
  assert.equal(a.recommended, "a/half");
  assert.deepEqual(a.models.map((m) => m.model), ["a/half", "b/always", "d/rarely", "c/never"]);
  assert.deepEqual(a.models[0], { model: "a/half", trials: 2, passes: 1, passRate: 0.5, avgCostUsd: "0.00100000", costPerPassUsd: "0.00200000", avgLatencyMs: 1000, avgTokens: 1000, costKnownTrials: 2 });

  // unknown cost/tokens are excluded from averages, never counted as zero
  const partial = adviseRepair("news", [row("p", true, "0.004", 100), { ...row("p", false, "0", 100), cost_usd: null, prompt_tokens: null }]);
  assert.deepEqual([partial.models[0].avgCostUsd, partial.models[0].costPerPassUsd, partial.models[0].avgTokens, partial.models[0].costKnownTrials], ["0.00400000", "0.00800000", 1000, 1]);
  const unpriced = adviseRepair("news", [{ ...row("q", true, "0", 100), cost_usd: null }]);
  assert.deepEqual([unpriced.models[0].avgCostUsd, unpriced.models[0].costPerPassUsd, unpriced.recommended], [null, null, "q"], "no recorded cost → no cost claim");
  assert.equal(adviseRepair("news", [{ ...row("q", true, "0", 1), cost_usd: null }, row("priced", true, "0.5", 9000)]).recommended, "priced", "a priced model outranks an unpriced one");
  assert.equal(a.models.find((m) => m.model === "c/never")?.costPerPassUsd, null);
  assert.equal(a.models.find((m) => m.model === "d/rarely")?.passRate, 0.333);
  assert.match(a.reason, /^a\/half passed 1\/2 repair trials for news at \$0\.00200000 per passing repair/);
  assert.match(a.reason, /Next: b\/always at \$0\.00300000/);

  const tie = adviseRepair("news", [row("slow", true, "0.01", 2000), row("fast", true, "0.01", 800)]);
  assert.equal(tie.recommended, "fast", "equal cost per pass → lower latency wins");

  const none = adviseRepair("news", [row("c/never", false, "0.1", 1)]);
  assert.equal(none.recommended, null);
  assert.match(none.reason, /No model passed at least 50%/);

  assert.equal(repairVersion("1.0.0", 1), "1.0.1");
  assert.equal(repairVersion("2.3.9", 2), "2.3.11");
  assert.equal(repairVersion("v1", 1), "v1-r1");
  assert.equal(parseRepairRequest({ batchId: "b", trials: [{ ...trial("m/a", false, "0"), error: "x".repeat(900) }] }).trials[0].error?.length, 900);
});

test("HTTP: /advisor/models and /recommend expose recorded repair evidence; / serves the landing page", async () => {
  const s = await boot();
  try {
    assert.equal((await fetch(`${s.base}/advisor/models`)).status, 400);
    assert.equal((await fetch(`${s.base}/advisor/models?skill=nope`)).status, 404);
    const empty = await s.get<Record<string, unknown>>("/advisor/models?skill=news");
    assert.deepEqual(empty, { skill: "news", task: "repair", models: [], recommended: null, reason: "No model trials recorded yet.", activeVersion: null, baseVersion: "1.0.0", history: [] });
    assert.equal((await s.get<{ options: { repair: unknown }[] }>("/recommend?skill=news")).options[0].repair, null);

    await s.repair({ batchId: "bench-1", trials: [trial("m/a", true, "0.0004", 1200), trial("m/a", true, "0.0006", 800), trial("m/b", true, "0.002", 300), trial("m/c", false, "0.00001", 100)] });
    const adv = await s.get<{ recommended: string; reason: string; models: { model: string; costPerPassUsd: string | null; avgLatencyMs: number }[] }>("/advisor/models?skill=news");
    assert.equal(adv.recommended, "m/a");
    assert.deepEqual(adv.models.map((m) => [m.model, m.costPerPassUsd, m.avgLatencyMs]), [["m/a", "0.00050000", 1000], ["m/b", "0.00200000", 300], ["m/c", null, 100]]);
    assert.equal((await s.get<{ models: unknown[] }>("/advisor/models?skill=target")).models.length, 0, "trials are per skill");

    const rec = await s.get<{ reason: string; options: { skill: string; repair: unknown }[] }>("/recommend?skill=news");
    assert.deepEqual(rec.options[0].repair, { recommendedModel: "m/a", costPerPassUsd: "0.00050000" });
    assert.match(rec.reason, /If it breaks, repair it with m\/a/);

    const root = await fetch(`${s.base}/`, { redirect: "manual" });
    assert.equal(root.status, 200);
    assert.match(await root.text(), /href="\/app\/"/, "landing links into the app");
  } finally { await s.close(); }
});
