import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_MODELS, formatTable, parseArgs, recommend, runTrial, summarize, type Trial } from "../src/repair/bench.js";
import { chatCompletion, listModelIds, mapUsage, OpenRouterError, toDecimalString, type FetchLike } from "../src/repair/openrouter.js";
import { buildRepairPrompt, firstJsonObject, parseRepairResponse, trimHtml } from "../src/repair/prompt.js";
import { validateCandidate } from "../src/repair/validate.js";
import type { HtmlListExtract, SkillDef } from "../src/skills/types.js";

const def = JSON.parse(readFileSync("skills/target.json", "utf8")) as SkillDef;
const PAGE = "https://example.test/demo/target";
const items = [
  { id: "hbar-usdc", title: "HBAR / USDC pool", price: 0.0712, updated: "2026-12-05T10:00:00.000Z" },
  { id: "sauce-hbar", title: "SAUCE / HBAR pool", price: 0.0418, updated: "2026-12-05T10:00:01.000Z" },
  { id: "hbarx-hbar", title: "HBARX / HBAR pool", price: 1.2031, updated: "2026-12-05T10:00:02.000Z" },
  { id: "usdc-usdt", title: "USDC / USDT pool", price: 1.0001, updated: "2026-12-05T10:00:03.000Z" },
];
// Same markup as src/target.ts page() in each mode.
const shell = (rows: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Demo</title><style>body{font:14px system-ui}</style><script>var s="secret";</script></head><body><h1>Demo pool board</h1>\n${rows}\n</body></html>`;
const NORMAL = shell(
  items
    .map(
      (i) => `<article class="rp-item"><h3>${i.title}</h3><span class="rp-price">${i.price}</span>
  <time datetime="${i.updated}">${i.updated.slice(11, 19)}</time><a href="/demo/target/${i.id}">details</a></article>`,
    )
    .join("\n"),
);
const BROKEN = shell(
  items
    .map(
      (i) => `<div class="card-v2"><div class="name">${i.title}</div><b>${i.price} HBAR</b>
  <small>${i.updated}</small><button data-id="${i.id}">Open</button></div>`,
    )
    .join("\n"),
);
const REPAIRED: HtmlListExtract = {
  type: "html-list",
  anchor: "div.card-v2 .name",
  climb: 1,
  fields: {
    title: { required: true },
    id: { selector: "button[data-id]", attr: "data-id", required: true },
    price: { selector: "b", match: "[0-9.]+" },
    updated: { selector: "small" },
  },
};

const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const FAKE_KEY = "sk-or-v1-THISISAFAKEKEYFORTESTS0123456789";

// ---------- prompt / parse ----------

test("trimHtml strips scripts and styles and caps length", () => {
  const t = trimHtml(BROKEN);
  assert.ok(!t.includes("secret") && !t.includes("font:14px"));
  assert.ok(t.includes("card-v2"));
  assert.ok(trimHtml("<p>" + "x".repeat(50_000) + "</p>", 1000).length < 1100);
});

test("prompt carries field names, key, assertions and the current extract", () => {
  const [sys, user] = buildRepairPrompt({ def, html: BROKEN, pageUrl: PAGE, failures: ["expected ≥ 3 items, got 0"] });
  assert.equal(sys.role, "system");
  for (const s of ['"title"', '"id"', '"price"', '"updated"', 'Item key field (must stay present and stable per item): "id"', "minItems", "article.rp-item h3", "card-v2", "got 0"])
    assert.ok(user.content.includes(s), s);
  assert.ok(!user.content.includes("secret"));
});

test("parse: plain JSON, code fences, surrounding junk", () => {
  const raw = JSON.stringify(REPAIRED);
  for (const text of [raw, "```json\n" + raw + "\n```", `Sure! Here is the fix:\n\n${raw}\n\nHope it helps {not json}`, "```\n" + raw + "```", `{"extract": ${raw}}`]) {
    const r = parseRepairResponse(text, def.extract);
    assert.ok(r.ok, text);
    if (r.ok) assert.deepEqual(r.extract, REPAIRED);
  }
});

test("parse: braces inside strings and leading invalid objects", () => {
  assert.equal(firstJsonObject('x {bad} y {"a":"}{"}'), '{"a":"}{"}');
  assert.equal(firstJsonObject("no json"), null);
});

test("parse: rejects wrong shapes", () => {
  const bad = (o: unknown) => parseRepairResponse(JSON.stringify(o), def.extract);
  assert.equal(parseRepairResponse("", def.extract).ok, false);
  assert.equal(parseRepairResponse("I cannot help", def.extract).ok, false);
  assert.equal(bad({ ...REPAIRED, type: "json-list" }).ok, false);
  assert.equal(bad({ ...REPAIRED, anchor: "" }).ok, false);
  assert.equal(bad({ ...REPAIRED, fields: { title: {}, id: {}, price: {} } }).ok, false); // missing field
  assert.equal(bad({ ...REPAIRED, fields: { ...REPAIRED.fields, extra: {} } }).ok, false); // extra field
  assert.equal(bad({ ...REPAIRED, fields: { ...REPAIRED.fields, price: { match: "([" } } }).ok, false); // bad regex
  assert.equal(bad({ ...REPAIRED, fields: { ...REPAIRED.fields, price: { script: "x" } } }).ok, false); // unknown key
  assert.equal(bad({ ...REPAIRED, climb: -1 }).ok, false);
});

// ---------- local validation ----------

test("validate: original extract passes normal page, fails redesigned page", () => {
  const ok = validateCandidate(NORMAL, def.extract, def.assertions, PAGE);
  assert.equal(ok.passed, true);
  assert.equal(ok.items.length, 4);
  assert.equal(ok.items[0].id, "hbar-usdc");
  const broken = validateCandidate(BROKEN, def.extract, def.assertions, PAGE);
  assert.equal(broken.passed, false);
  assert.equal(broken.items.length, 0);
  assert.ok(broken.failures.some((f) => f.includes("got 0")));
});

test("validate: repaired extract passes redesigned page with same ids", () => {
  const r = validateCandidate(BROKEN, REPAIRED, def.assertions, PAGE);
  assert.equal(r.passed, true, r.failures.join("; "));
  assert.deepEqual(r.items.map((i) => i.id), items.map((i) => i.id));
  assert.equal(r.items[1].price, "0.0418");
});

test("validate: a candidate with wrong price field fails the original checks", () => {
  const wrong: HtmlListExtract = { ...REPAIRED, fields: { ...REPAIRED.fields, price: { selector: "b" } } }; // "0.0712 HBAR"
  const r = validateCandidate(BROKEN, wrong, def.assertions, PAGE);
  assert.equal(r.passed, false);
  assert.ok(r.failures.some((f) => f.includes("price")));
});

// ---------- OpenRouter client ----------

test("usage/cost mapping", () => {
  assert.deepEqual(mapUsage({ prompt_tokens: 1200, completion_tokens: 80, cost: 0.000123 }), { promptTokens: 1200, completionTokens: 80, costUsd: "0.000123" });
  assert.deepEqual(mapUsage(undefined), { promptTokens: null, completionTokens: null, costUsd: null });
  assert.equal(toDecimalString(1.5e-7), "0.00000015");
  assert.equal(toDecimalString(0), "0");
  assert.equal(toDecimalString(-1), null);
  assert.equal(toDecimalString("0.0042"), "0.0042");
});

test("chatCompletion sends the right request and maps the response", async () => {
  let seen: { url: string; init?: RequestInit } | undefined;
  const fetch: FetchLike = async (url, init) => {
    seen = { url, init };
    return jsonResponse(200, { choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.00002 } });
  };
  const r = await chatCompletion("x/y", [{ role: "user", content: "hi" }], { apiKey: FAKE_KEY, fetch });
  assert.equal(seen!.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal((seen!.init!.headers as Record<string, string>).authorization, `Bearer ${FAKE_KEY}`);
  const body = JSON.parse(String(seen!.init!.body));
  assert.deepEqual({ model: body.model, temperature: body.temperature, usage: body.usage }, { model: "x/y", temperature: 0, usage: { include: true } });
  assert.equal(r.text, "{}");
  assert.equal(r.promptTokens, 10);
  assert.equal(r.costUsd, "0.00002");
  assert.ok(r.latencyMs >= 0);
});

test("errors never leak the key or dump the response", async () => {
  const cases: FetchLike[] = [
    async () => jsonResponse(401, { error: { message: `Invalid key ${FAKE_KEY} (Bearer ${FAKE_KEY})` }, debug: "x".repeat(5000) }),
    async () => {
      throw new TypeError(`fetch failed for Bearer ${FAKE_KEY}`);
    },
    async () => jsonResponse(200, { nothing: true, echo: FAKE_KEY }),
    async () => new Response("<html>gateway " + FAKE_KEY + "</html>", { status: 502 }),
  ];
  for (const fetch of cases) {
    await assert.rejects(chatCompletion("x/y", [], { apiKey: FAKE_KEY, fetch }), (err: unknown) => {
      assert.ok(err instanceof OpenRouterError);
      assert.ok(!err.message.includes(FAKE_KEY), err.message);
      assert.ok(!err.message.includes("THISISAFAKE"), err.message);
      assert.ok(err.message.length < 250);
      return true;
    });
  }
  const prev = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  try {
    await assert.rejects(chatCompletion("x/y", [], { fetch: async () => jsonResponse(200, {}) }), /OPENROUTER_API_KEY is not set/);
  } finally {
    if (prev !== undefined) process.env.OPENROUTER_API_KEY = prev;
  }
});

test("timeout maps to a safe TIMEOUT error", async () => {
  const fetch: FetchLike = (_url, init) =>
    new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  await assert.rejects(chatCompletion("x/y", [], { apiKey: FAKE_KEY, fetch, timeoutMs: 20 }), (err: unknown) => err instanceof OpenRouterError && err.code === "TIMEOUT");
});

test("listModelIds reads the public model list", async () => {
  const ids = await listModelIds(async () => jsonResponse(200, { data: [{ id: "a/b" }, { id: "c/d" }, {}] }));
  assert.deepEqual([...ids], ["a/b", "c/d"]);
});

// ---------- trial + recommendation ----------

test("runTrial end-to-end with injected fetch (pass, junk, stale, http error)", async () => {
  const reply = (content: string, cost = 0.0001): FetchLike => async () =>
    jsonResponse(200, { choices: [{ message: { content } }], usage: { prompt_tokens: 900, completion_tokens: 120, cost } });
  const call = (fetch: FetchLike) => ({ apiKey: FAKE_KEY, fetch });
  const pass = await runTrial({ def, html: BROKEN, pageUrl: PAGE, model: "m/good", run: 1, call: call(reply("```json\n" + JSON.stringify(REPAIRED) + "\n```")) });
  assert.equal(pass.passed, true);
  assert.equal(pass.items, 4);
  assert.equal(pass.costUsd, "0.0001");
  assert.deepEqual(pass.extract, REPAIRED);
  const junk = await runTrial({ def, html: BROKEN, pageUrl: PAGE, model: "m/junk", run: 1, call: call(reply("no idea")) });
  assert.equal(junk.passed, false);
  assert.match(junk.error!, /unparseable/);
  assert.equal(junk.promptTokens, 900);
  const stale = await runTrial({ def, html: BROKEN, pageUrl: PAGE, model: "m/stale", run: 1, call: call(reply(JSON.stringify(def.extract))) });
  assert.equal(stale.passed, false);
  assert.match(stale.error!, /checks failed/);
  const http = await runTrial({ def, html: BROKEN, pageUrl: PAGE, model: "m/down", run: 1, call: call(async () => jsonResponse(503, { error: { message: "overloaded" } })) });
  assert.equal(http.passed, false);
  assert.match(http.error!, /HTTP 503/);
  assert.ok(!JSON.stringify([pass, junk, stale, http]).includes(FAKE_KEY));
});

const T = (model: string, passed: boolean, costUsd: string | null, latencyMs: number, extra: Partial<Trial> = {}): Trial => ({
  model,
  run: 1,
  passed,
  items: passed ? 4 : 0,
  promptTokens: 1000,
  completionTokens: 100,
  costUsd,
  latencyMs,
  ...extra,
});

test("recommendation: cheapest cost per passing run, ties by latency, failures count toward cost", () => {
  // cheap passes 1/2 → 0.0002/pass; mid passes 1/1 → 0.00015/pass; frontier 0.003/pass; broken never passes.
  const trials = [
    T("cheap", true, "0.0001", 3000),
    T("cheap", false, "0.0001", 3000),
    T("mid", true, "0.00015", 5000),
    T("frontier", true, "0.003", 9000),
    T("broken", false, "0.00001", 100),
  ];
  assert.equal(recommend(trials)!.model, "mid");
  const s = summarize(trials).find((x) => x.model === "cheap")!;
  assert.equal(s.passes, 1);
  assert.ok(Math.abs(s.costPerPassUsd! - 0.0002) < 1e-12);

  assert.equal(recommend([T("slow", true, "0.001", 9000), T("fast", true, "0.001", 1000)])!.model, "fast");
  assert.equal(recommend([T("unpriced", true, null, 100), T("priced", true, "0.5", 9000)])!.model, "priced");
  assert.equal(recommend([T("a", false, "0.1", 1)]), null);
  // A network error before reaching the model costs nothing and doesn't make cost unknown.
  const net = T("m", false, null, 50, { promptTokens: null, completionTokens: null, error: "network error" });
  assert.ok(Math.abs(summarize([T("m", true, "0.001", 10), net])[0].costPerPassUsd! - 0.001) < 1e-12);
});

test("table renders every trial", () => {
  const out = formatTable([T("deepseek/x", true, "0.0001", 1234), T("openai/y", false, null, 99, { error: "checks failed" })]);
  assert.match(out, /deepseek\/x\s+1\s+PASS/);
  assert.match(out, /openai\/y.*fail.*n\/a.*99 ms.*checks failed/);
});

test("CLI args and defaults", () => {
  const d = parseArgs([], {});
  assert.deepEqual(d, { skill: "target", models: DEFAULT_MODELS, runs: 1, base: "https://replaypay.zqsanjingshou.workers.dev", page: undefined, submit: false });
  assert.deepEqual(parseArgs([], { REPAIR_MODELS: "a/b, c/d", ENS_BACKEND_URL: "http://x/" }).models, ["a/b", "c/d"]);
  assert.equal(parseArgs([], { ENS_BACKEND_URL: "http://x/" }).base, "http://x");
  const a = parseArgs(["--skill", "news", "--models=a/b", "--runs", "3", "--base", "http://h", "--page", "http://p", "--submit"], { REPAIR_MODELS: "z/z" });
  assert.deepEqual(a, { skill: "news", models: ["a/b"], runs: 3, base: "http://h", page: "http://p", submit: true });
  assert.throws(() => parseArgs(["--runs", "0"], {}));
  assert.throws(() => parseArgs(["--skill", "../x"], {}));
});
