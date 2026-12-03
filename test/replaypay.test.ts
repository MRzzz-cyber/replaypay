import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { FacilitatorClient } from "@x402/core/server";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";
import { loadConfig, type Config } from "../src/config.js";
import { loadSkills } from "../src/skills/registry.js";
import { extractHtmlList } from "../src/skills/extract.js";
import { checkAssertions } from "../src/skills/assert.js";
import { diffItems } from "../src/skills/diff.js";
import { buildUrl } from "../src/skills/engine.js";
import type { HtmlListExtract, SkillDef } from "../src/skills/types.js";

// ---------- engine ----------

const card = (title: string, slug: string, date: string) => `
<div class="e-con"><div class="e-con"><div class="elementor-widget-text-editor"> ${date} </div></div>
<div class="elementor-widget-heading"><h3 class="elementor-heading-title">${title}</h3></div>
<div class="elementor-widget-text-editor">excerpt</div><a href="https://hedera.com/blog/${slug}/" class="btn">Read More</a></div>`;

test("news skill extracts title, url and date from blog cards", () => {
  const skills = loadSkills("skills");
  const spec = skills.get("news")!.extract as HtmlListExtract;
  const html = `<main>${card("First post", "first-post", "November 20, 2026")}${card("Second &#8217;post", "second-post", "October 1, 2026")}
    <section><h3 class="elementor-heading-title">Ready to get started?</h3><a href="/contact">contact</a></section></main>`;
  const items = extractHtmlList(html, spec, "https://hedera.com/blog/");
  assert.deepEqual(items, [
    { title: "First post", url: "https://hedera.com/blog/first-post/", date: "November 20, 2026" },
    { title: "Second ’post", url: "https://hedera.com/blog/second-post/", date: "October 1, 2026" },
  ]);
  const failures = checkAssertions(items, skills.get("news")!.assertions);
  assert.equal(failures.length, 1, "only minItems fails with 2 items");
  assert.equal(failures[0].assertion.type, "minItems");
});

test("diff by key: added, removed, changed, unchanged", () => {
  const before = [{ id: "a", p: "1" }, { id: "b", p: "2" }, { id: "c", p: "3" }];
  const after = [{ id: "a", p: "1" }, { id: "b", p: "9" }, { id: "d", p: "4" }];
  const d = diffItems(before, after, "id");
  assert.deepEqual(d.added.map((i) => i.id), ["d"]);
  assert.deepEqual(d.removed.map((i) => i.id), ["c"]);
  assert.deepEqual(d.changed.map((c) => c.key), ["b"]);
  assert.equal(d.unchanged, 1);
  assert.equal(diffItems(null, after, "id").firstRun, true);
});

test("params are validated against the skill's patterns", () => {
  const def = { url: "https://x.test/pool/{poolId}", params: { poolId: { pattern: "0\\.0\\.\\d+", required: true } } } as unknown as SkillDef;
  assert.deepEqual(buildUrl(def, { poolId: "0.0.123" }), { url: "https://x.test/pool/0.0.123" });
  assert.ok("error" in buildUrl(def, { poolId: "../etc" }));
  assert.ok("error" in buildUrl(def, {}));
  assert.ok("error" in buildUrl(def, { poolId: "0.0.1", extra: "x" }));
});

// ---------- server helpers ----------

async function boot(cfgOver: Partial<Config>, facilitator?: FacilitatorClient) {
  const port = 41000 + Math.floor(Math.random() * 2000);
  const cfg = loadConfig({ port, publicUrl: `http://127.0.0.1:${port}`, dbPath: ":memory:", adminToken: "t0ken", hcsTopicId: "", ...cfgOver });
  const store = new Store(":memory:");
  const app = createApp({ cfg, store, facilitator, skills: loadSkills("skills") });
  const server: Server = await new Promise((r) => {
    const s = app.listen(port, "127.0.0.1", () => r(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = (body: object = {}, headers: Record<string, string> = {}) =>
    fetch(`${base}/skills/target/run`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const admin = (action: string) => fetch(`${base}/demo/target/admin`, { method: "POST", headers: { "content-type": "application/json", "x-admin-token": "t0ken" }, body: JSON.stringify({ action }) });
  return { base, store, run, admin, close: () => new Promise<void>((r) => server.close(() => r())) };
}

// ---------- dev mode (no payments) ----------

test("dev mode: idempotency, per-buyer diff, 422 when the site changes", async () => {
  const s = await boot({ payments: "off" });
  try {
    assert.equal((await s.run()).status, 400, "Idempotency-Key is required");

    const r1 = await s.run({}, { "idempotency-key": "key-aaaaaaaa", "x-buyer-ref": "bot-1" });
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as { runId: string; data: unknown[]; diff: { firstRun: boolean }; receipt: { status: string } };
    assert.equal(b1.data.length, 4);
    assert.equal(b1.diff.firstRun, true);
    assert.equal(b1.receipt.status, "unpaid-dev", "dev runs are never labelled as paid");

    const again = await s.run({}, { "idempotency-key": "key-aaaaaaaa", "x-buyer-ref": "bot-1" });
    assert.equal(again.headers.get("idempotent-replay"), "true");
    assert.equal(((await again.json()) as { runId: string }).runId, b1.runId, "same key → same run, no second charge");

    await s.admin("add");
    const r2 = await s.run({}, { "idempotency-key": "key-bbbbbbbb", "x-buyer-ref": "bot-1" });
    const b2 = (await r2.json()) as { diff: { firstRun: boolean; added: { id: string }[]; unchanged: number } };
    assert.equal(b2.diff.firstRun, false);
    assert.deepEqual(b2.diff.added.map((i) => i.id), ["new-pool-5"]);
    assert.equal(b2.diff.unchanged, 4);

    const other = (await (await s.run({}, { "idempotency-key": "key-cccccccc", "x-buyer-ref": "bot-2" })).json()) as { diff: { firstRun: boolean } };
    assert.equal(other.diff.firstRun, true, "baselines are per buyer");

    await s.admin("break");
    const r3 = await s.run({}, { "idempotency-key": "key-dddddddd", "x-buyer-ref": "bot-1" });
    assert.equal(r3.status, 422);
    const b3 = (await r3.json()) as { ok: boolean; charged: boolean; error: { code: string; staleDataReturned: boolean } };
    assert.equal(b3.ok, false);
    assert.equal(b3.charged, false);
    assert.equal(b3.error.code, "ASSERTION_FAILED");
    assert.equal(b3.error.staleDataReturned, false);

    await s.admin("fix");
    const r4 = await s.run({}, { "idempotency-key": "key-dddddddd", "x-buyer-ref": "bot-1" });
    assert.equal(r4.status, 200, "a failed run releases its key so the buyer can retry");

    const ledger = (await (await fetch(`${s.base}/ledger`)).json()) as { totals: { externalRevenue: string } };
    assert.equal(ledger.totals.externalRevenue, "0", "unpaid dev runs never count as revenue");
  } finally {
    await s.close();
  }
});

// ---------- payments on, with a fake facilitator ----------

function fakeFacilitator() {
  const calls = { verify: 0, settle: 0 };
  const facilitator: FacilitatorClient = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.9000" } }], extensions: [], signers: {} } as never;
    },
    async verify() {
      calls.verify++;
      return { isValid: true, payer: "0.0.7777" } as never;
    },
    async settle() {
      calls.settle++;
      return { success: true, transaction: "0.0.9000@1764751503.000000001", network: "hedera:testnet", payer: "0.0.7777" } as never;
    },
  };
  return { facilitator, calls };
}

test("payments on: 402 quote → paid run settles once and books revenue; 422 never settles", async () => {
  const { facilitator, calls } = fakeFacilitator();
  const s = await boot({ payments: "on", agentAccountId: "0.0.4242", selfAccounts: new Set(["0.0.4242"]) }, facilitator);
  try {
    const unpaid = await s.run({}, { "idempotency-key": "pay-aaaaaaaa" });
    assert.equal(unpaid.status, 402);
    const required = JSON.parse(Buffer.from(unpaid.headers.get("payment-required")!, "base64").toString()) as {
      accepts: { network: string; amount: string; asset: string; payTo: string }[];
      resource: unknown;
    };
    const quote = required.accepts[0];
    assert.equal(quote.network, "hedera:testnet");
    assert.equal(quote.amount, "5000000");
    assert.equal(quote.asset, "0.0.0");
    assert.equal(quote.payTo, "0.0.4242");

    const payment = Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: quote, payload: { transaction: "AAAA" } })).toString("base64");
    const paid = await s.run({}, { "idempotency-key": "pay-aaaaaaaa", "payment-signature": payment, "x-buyer-ref": "dex-bot" });
    assert.equal(paid.status, 200);
    assert.ok(paid.headers.get("payment-response"), "settlement header returned to the buyer");
    const body = (await paid.json()) as { runId: string };
    assert.equal(calls.settle, 1);

    const receipt = (await (await fetch(`${s.base}/runs/${body.runId}`)).json()) as { status: string; tx: { id: string }; hcs: { kind: string; status: string }[] };
    assert.equal(receipt.status, "settled");
    assert.equal(receipt.tx.id, "0.0.9000@1764751503.000000001");
    assert.deepEqual(receipt.hcs.map((h) => h.kind), ["receipt", "revenue"]);
    assert.ok(receipt.hcs.every((h) => h.status === "pending"), "queued for HCS until a topic is configured");

    // same key again: served from the stored result, not charged again
    const replay = await s.run({}, { "idempotency-key": "pay-aaaaaaaa" });
    assert.equal(replay.status, 200);
    assert.equal(calls.settle, 1);

    await s.admin("break");
    const failed = await s.run({}, { "idempotency-key": "pay-bbbbbbbb", "payment-signature": payment });
    assert.equal(failed.status, 422);
    assert.equal(((await failed.json()) as { charged: boolean }).charged, false);
    assert.equal(calls.settle, 1, "a failed replay never reaches settlement");
  } finally {
    await s.close();
  }
});
