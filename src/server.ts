import express, { type NextFunction, type Request, type Response } from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import type { FacilitatorClient } from "@x402/core/server";
import { ExactHederaScheme as HederaServerScheme } from "@x402/hedera/exact/server";
import { HBAR, NETWORK, hashscanTx } from "./env.js";
import type { Config } from "./config.js";
import type { StoreApi, RunRow } from "./db.js";
import { diffItems } from "./skills/diff.js";
import { buildUrl, resultHash, runSkill, type PageFetcher } from "./skills/engine.js";
import { loadSkills } from "./skills/registry.js";
import type { SkillDef } from "./skills/types.js";
import { payerFromHeader, payerFromTransaction } from "./payments.js";
import { targetRouter } from "./target.js";
import { recommend, buyerReport } from "./recommend.js";
import { adviseRepair, effectiveSkill, parseRepairRequest, repairHint, repairVersion } from "./advisor.js";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

export interface AppDeps {
  cfg: Config;
  store: StoreApi;
  /** Required when cfg.payments === "on". */
  facilitator?: FacilitatorClient;
  /** Override page fetching (tests). */
  fetcher?: PageFetcher;
  skills?: Map<string, SkillDef>;
}

const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const BUYER_RE = /^[A-Za-z0-9._:@-]{1,64}$/;

function publicSkill(def: SkillDef, cfg: Config) {
  return {
    id: def.id,
    version: def.version,
    name: def.name,
    description: def.description,
    ens: def.ens ?? null,
    endpoint: `${cfg.publicUrl}/skills/${def.id}/run`,
    method: "POST",
    params: def.params ?? {},
    price: { amount: def.priceTinybar, asset: HBAR, unit: "tinybar", hbar: Number(def.priceTinybar) / 1e8 },
    x402: { network: NETWORK, payTo: cfg.agentAccountId || null, scheme: "exact" },
    output: { key: def.key, fields: Object.keys(def.extract.fields) },
    checks: def.assertions,
  };
}

/** Body sent back for a successful run (also stored for idempotent replays). */
function successBody(run: RunRow, def: SkillDef, cfg: Config) {
  return {
    ok: true,
    runId: run.id,
    skill: { id: def.id, version: run.skill_version, ens: def.ens ?? null },
    data: JSON.parse(run.result_json ?? "[]"),
    diff: JSON.parse(run.diff_json ?? "null"),
    receipt: {
      runId: run.id,
      resultHash: run.result_hash,
      sourceUrl: run.source_url,
      fetchedAt: run.created_at,
      status: cfg.payments === "off" ? "unpaid-dev" : run.status === "settled" ? "settled" : "settling",
      txId: run.tx_id,
      url: `${cfg.publicUrl}/runs/${run.id}`,
    },
  };
}

export function createApp(deps: AppDeps) {
  const { cfg, store } = deps;
  const skills = deps.skills ?? loadSkills(cfg.skillsDir);
  for (const def of skills.values()) def.url = def.url.replace("{{self}}", cfg.publicUrl);

  /** Base definition with the active verified repair (if any) applied. */
  const effective = async (def: SkillDef): Promise<SkillDef> => effectiveSkill(def, await store.activeSkillVersion(def.id));
  const allEffective = () => Promise.all([...skills.values()].map(effective));

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));
  app.use((_req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type, idempotency-key, x-buyer-ref, payment-signature, x-payment, x-admin-token");
    res.setHeader("Access-Control-Expose-Headers", "payment-required, payment-response, x-payment-response, idempotent-replay");
    next();
  });

  // ---- web app (static, no secrets) ----
  // Landing page explains the product; its main button opens the live app.
  app.get("/", (_req, res) => res.sendFile(fileURLToPath(new URL("../public/index.html", import.meta.url))));
  app.use("/app", express.static(fileURLToPath(new URL("../public/app/", import.meta.url)), { index: "index.html" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, app: "replaypay", network: NETWORK, payments: cfg.payments, facilitator: cfg.facilitatorMode, payTo: cfg.agentAccountId || null, skills: skills.size });
  });
  app.get("/skills", async (_req, res) => {
    res.json((await allEffective()).map((d) => publicSkill(d, cfg)));
  });
  app.get("/skills/:id", async (req, res) => {
    const def = skills.get(req.params.id);
    if (!def) {
      res.status(404).json({ ok: false, error: { code: "UNKNOWN_SKILL" } });
      return;
    }
    res.json(publicSkill(await effective(def), cfg));
  });

  // ---- advisor layer: which execution option is cheapest and proven for a task ----
  const positiveInt = (value: unknown) => {
    const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,9}$/.test(value) ? Number(value) : NaN;
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  const advise = async (raw: Record<string, unknown>, res: Response) => {
    const task = typeof raw.task === "string" ? raw.task.slice(0, 500) : undefined;
    const skill = typeof raw.skill === "string" && /^[a-z0-9-]{1,64}$/.test(raw.skill) ? raw.skill : undefined;
    if (!task && !skill) {
      res.status(400).json({ ok: false, error: { code: "BAD_REQUEST", message: "Provide task (text) or skill (id)." } });
      return;
    }
    const [defs, runs, trials] = await Promise.all([allEffective(), store.recentRuns(500), store.modelTrials(undefined, 2000)]);
    const repairs = new Map(defs.map((d) => [d.id, repairHint(d.id, trials)]));
    res.json(recommend({ task, skill, runs: positiveInt(raw.runs), baselineTokensPerRun: positiveInt(raw.baselineTokensPerRun) }, defs, runs, cfg.publicUrl, repairs));
  };
  app.get("/recommend", (req, res) => advise(req.query as Record<string, unknown>, res));
  app.post("/recommend", (req, res) => advise((req.body ?? {}) as Record<string, unknown>, res));
  app.get("/report/:buyer", async (req, res) => {
    const buyer = String(req.params.buyer);
    if (!BUYER_RE.test(buyer)) {
      res.status(400).json({ ok: false, error: { code: "BAD_BUYER" } });
      return;
    }
    res.json(buyerReport(buyer, await store.recentRuns(500), positiveInt(req.query.baselineTokensPerRun)));
  });

  app.use(targetRouter(cfg.adminToken));

  // ---- model-assisted repair: models only PROPOSE an extract; the server verifies it itself ----
  const isAdmin = (req: Request) => {
    const given = Buffer.from(req.get("x-admin-token") ?? "");
    const want = Buffer.from(cfg.adminToken);
    return given.length > 0 && given.length === want.length && timingSafeEqual(given, want);
  };
  const versionView = (v: { version: string; model: string | null; items: number; active: number; created_at: string }) =>
    ({ version: v.version, model: v.model, items: v.items, active: v.active === 1, createdAt: v.created_at });

  app.post("/admin/skills/:id/repair", async (req, res) => {
    if (!isAdmin(req)) {
      res.status(401).json({ error: "admin token required" });
      return;
    }
    const base = skills.get(String(req.params.id));
    if (!base) {
      res.status(404).json({ ok: false, error: { code: "UNKNOWN_SKILL" } });
      return;
    }
    let body;
    try {
      body = parseRepairRequest(req.body);
    } catch (err) {
      res.status(400).json({ ok: false, error: { code: "BAD_REQUEST", message: (err as Error).message } });
      return;
    }
    // Trials are evidence for the advisor whatever happens to the candidate.
    const trialsStored = await store.addModelTrials(body.batchId, base.id, body.trials);
    if (!body.candidate) {
      res.json({ activated: false, trialsStored });
      return;
    }
    // The output schema is part of the buyer contract: a repair may change how fields are found, not which fields exist.
    const want = Object.keys(base.extract.fields).sort();
    const got = Object.keys(body.candidate.extract.fields).sort();
    if (want.join("\0") !== got.join("\0")) {
      res.status(422).json({
        activated: false, trialsStored, code: "FIELDS_CHANGED",
        failures: [{ assertion: null, detail: `candidate fields [${got.join(", ")}] must equal the skill's fields [${want.join(", ")}]` }],
      });
      return;
    }
    // Same engine and fetcher as a paid run; ORIGINAL url, executor and assertions.
    const candidateDef: SkillDef = { ...base, extract: body.candidate.extract };
    const outcome = await runSkill(candidateDef, {}, deps.fetcher);
    if (!outcome.ok) {
      res.status(422).json({ activated: false, trialsStored, code: outcome.code, message: outcome.message.slice(0, 500), failures: outcome.failures });
      return;
    }
    const prior = (await store.listSkillVersions(base.id)).length;
    const version = repairVersion(base.version, prior + 1);
    try {
      await store.activateSkillVersion({ skillId: base.id, version, extract: body.candidate.extract, model: body.candidate.model, items: outcome.items.length });
    } catch {
      // Unique (skill, version) lost a race with a concurrent repair; nothing was changed.
      res.status(409).json({ activated: false, trialsStored, code: "VERSION_CONFLICT", failures: [] });
      return;
    }
    res.json({ activated: true, trialsStored, version, items: outcome.items.length, sample: outcome.items.slice(0, 3) });
  });

  app.post("/admin/skills/:id/reset", async (req, res) => {
    if (!isAdmin(req)) {
      res.status(401).json({ error: "admin token required" });
      return;
    }
    const base = skills.get(String(req.params.id));
    if (!base) {
      res.status(404).json({ ok: false, error: { code: "UNKNOWN_SKILL" } });
      return;
    }
    await store.deactivateSkillVersions(base.id);
    res.json({ ok: true, skill: base.id, version: base.version, activeVersion: null });
  });

  app.get("/advisor/models", async (req, res) => {
    const id = typeof req.query.skill === "string" ? req.query.skill : "";
    const base = skills.get(id);
    if (!base) {
      res.status(id ? 404 : 400).json({ ok: false, error: { code: id ? "UNKNOWN_SKILL" : "BAD_REQUEST", message: id ? undefined : "Provide ?skill=<id>." } });
      return;
    }
    const [trials, versions] = await Promise.all([store.modelTrials(base.id, 2000), store.listSkillVersions(base.id)]);
    const active = versions.find((v) => v.active === 1) ?? null;
    res.json({
      skill: base.id,
      task: "repair",
      ...adviseRepair(base.id, trials),
      activeVersion: active ? { version: active.version, model: active.model, createdAt: active.created_at } : null,
      baseVersion: base.version,
      history: versions.slice(0, 10).map(versionView),
    });
  });

  // ---- idempotency gate: runs BEFORE payment, so a retried request never pays twice ----
  app.post("/skills/:id/run", async (req: Request, res: Response, next: NextFunction) => {
    const def = skills.get(String(req.params.id));
    if (!def) {
      res.status(404).json({ ok: false, charged: false, error: { code: "UNKNOWN_SKILL" } });
      return;
    }
    const key = req.get("idempotency-key") ?? "";
    if (!KEY_RE.test(key)) {
      res.status(400).json({ ok: false, charged: false, error: { code: "IDEMPOTENCY_KEY_REQUIRED", message: "send an Idempotency-Key header (8–128 chars, e.g. a UUID)" } });
      return;
    }
    const built = buildUrl(def, req.body ?? {});
    if ("error" in built) {
      res.status(400).json({ ok: false, charged: false, error: { code: "BAD_PARAMS", message: built.error } });
      return;
    }
    const existing = await store.getRunByKey(key);
    if (existing?.status === "settled") {
      res.setHeader("Idempotent-Replay", "true");
      res.json(successBody(existing, def, cfg));
      return;
    }
    if (existing) {
      res.status(409).json({ ok: false, charged: false, error: { code: "IN_PROGRESS", runId: existing.id } });
      return;
    }
    next();
  });

  // ---- x402: verify first, run the handler, settle only on a 2xx ----
  if (cfg.payments === "on") {
    if (!deps.facilitator) throw new Error("payments are on but no facilitator was provided");
    if (!cfg.agentAccountId) throw new Error("AGENT_ACCOUNT_ID is required when payments are on");
    const server = new x402ResourceServer(deps.facilitator).register(NETWORK, new HederaServerScheme());
    const runIdFrom = async (ctx: unknown): Promise<string | null> => {
      const t = (ctx as { transportContext?: { responseBody?: Buffer; request?: { adapter?: { getHeader(n: string): string | undefined } } } }).transportContext;
      try {
        if (t?.responseBody?.length) return (JSON.parse(t.responseBody.toString("utf8")) as { runId?: string }).runId ?? null;
      } catch {
        /* fall through */
      }
      const key = t?.request?.adapter?.getHeader("idempotency-key");
      return key ? (await store.getRunByKey(key))?.id ?? null : null;
    };
    server.onAfterSettle(async (ctx) => {
      const runId = await runIdFrom(ctx);
      if (!runId) return;
      const result = ctx.result as { success?: boolean; transaction?: string; transactionId?: string; errorReason?: string };
      if (result.success === false) {
        await store.markSettleFailed(runId, result.errorReason ?? "settlement failed");
        return;
      }
      const tx = result.transaction ?? result.transactionId ?? null;
      const payTo = cfg.agentAccountId;
      const payer = payerFromTransaction((ctx.paymentPayload.payload as { transaction?: string }).transaction, payTo);
      const run = (await store.getRun(runId))!;
      const external = !!payer && !cfg.selfAccounts.has(payer);
      await store.markSettled(runId, tx, payer, [
        { kind: "receipt", payload: { skill: run.skill_id, version: run.skill_version, source: run.source_url, resultHash: run.result_hash, tx } },
        { kind: "revenue", payload: { amount: run.price_tinybar, asset: HBAR, from: payer, tx, external, link: tx ? hashscanTx(tx) : null } },
      ]);
    });
    server.onSettleFailure(async (ctx) => {
      const runId = await runIdFrom(ctx);
      if (runId) await store.markSettleFailed(runId, ctx.error.message);
    });
    const routes = Object.fromEntries(
      [...skills.values()].map((def) => [
        `POST /skills/${def.id}/run`,
        {
          accepts: [{ scheme: "exact", network: NETWORK, payTo: cfg.agentAccountId, price: { amount: def.priceTinybar, asset: HBAR }, maxTimeoutSeconds: 120 }],
          description: `${def.name} — ReplayPay skill ${def.ens ?? def.id} v${def.version}`,
          mimeType: "application/json",
        },
      ]),
    );
    app.use(paymentMiddleware(routes, server));
  }

  // ---- the skill run itself: deterministic replay, no model in the loop ----
  app.post("/skills/:id/run", async (req: Request, res: Response) => {
    // Effective definition: the active verified repair's extract + version, if any. Run rows record that version.
    const def = await effective(skills.get(String(req.params.id))!);
    const key = req.get("idempotency-key")!;
    const params = (req.body ?? {}) as Record<string, unknown>;
    const headerBuyer = req.get("x-buyer-ref");
    const payer = payerFromHeader(req.get("payment-signature") ?? req.get("x-payment"), cfg.agentAccountId);
    const buyerRef = headerBuyer && BUYER_RE.test(headerBuyer) ? headerBuyer : payer ?? "anonymous";
    const built = buildUrl(def, params) as { url: string };

    const run = await store.startRun({ skillId: def.id, version: def.version, key, buyerRef, price: def.priceTinybar, sourceUrl: built.url });
    if (!run) {
      res.status(409).json({ ok: false, charged: false, error: { code: "IN_PROGRESS" } });
      return;
    }

    const outcome = await runSkill(def, params, deps.fetcher);
    if (!outcome.ok) {
      await store.markFailed(run.id, outcome);
      await store.enqueue("event", { type: "run_failed", skill: def.id, version: def.version, code: outcome.code, detail: outcome.message.slice(0, 300) }, run.id);
      const status = outcome.code === "FETCH_FAILED" ? 503 : outcome.code === "BAD_PARAMS" ? 400 : 422;
      res.status(status).json({
        ok: false,
        charged: false,
        runId: run.id,
        error: { code: outcome.code, message: outcome.message, failures: outcome.failures, skillVersion: def.version, staleDataReturned: false },
      });
      return;
    }

    const diff = diffItems(await store.getBaseline(buyerRef, def.id), outcome.items, def.key);
    await store.markAwaitingSettlement(run.id, { items: outcome.items, diff, hash: resultHash(outcome.items), sourceUrl: outcome.sourceUrl });
    if (cfg.payments === "off") {
      // Local dev: no money moved. Clearly labelled so it never counts as revenue.
      await store.markSettled(run.id, null, null, [{ kind: "event", payload: { type: "unpaid_dev_run", skill: def.id } }]);
    }
    res.json(successBody((await store.getRun(run.id))!, def, cfg));
  });

  // ---- receipts and the public ledger ----
  app.get("/runs/:id", async (req, res) => {
    const run = await store.getRun(req.params.id);
    if (!run) {
      res.status(404).json({ ok: false, error: { code: "UNKNOWN_RUN" } });
      return;
    }
    const hcs = (await store.outboxForRun(run.id)).map((o) => ({ kind: o.kind, status: o.status, seq: o.hcs_seq, topic: cfg.hcsTopicId || null }));
    res.json({
      runId: run.id,
      skill: run.skill_id,
      version: run.skill_version,
      status: run.status,
      charged: run.status === "settled" && !!run.tx_id,
      payer: run.payer,
      price: { amount: run.price_tinybar, asset: HBAR },
      sourceUrl: run.source_url,
      resultHash: run.result_hash,
      tx: run.tx_id ? { id: run.tx_id, link: hashscanTx(run.tx_id) } : null,
      hcs,
      error: run.error_json ? JSON.parse(run.error_json) : null,
      createdAt: run.created_at,
      settledAt: run.settled_at,
    });
  });

  app.get("/ledger", async (_req, res) => {
    const rows = (await store.ledger(200)).map((r) => ({ id: r.id, kind: r.kind, run: r.run_id, at: r.created_at, hcs: { status: r.status, seq: r.hcs_seq }, ...JSON.parse(r.payload) }));
    const sum = (pred: (r: Record<string, unknown>) => boolean) =>
      rows.filter(pred).reduce((a, r) => a + BigInt(String((r as Record<string, unknown>).amount ?? "0")), 0n);
    const external = sum((r) => r.kind === "revenue" && r.external === true);
    const excluded = sum((r) => r.kind === "revenue" && r.external !== true);
    const costs = sum((r) => r.kind === "cost");
    res.json({
      unit: "tinybar",
      totals: { externalRevenue: String(external), excludedRevenue: String(excluded), costs: String(costs), net: String(external - costs) },
      topic: cfg.hcsTopicId || null,
      rows,
    });
  });

  app.get("/runs", async (_req, res) => {
    res.json((await store.recentRuns(50)).map((r) => ({ runId: r.id, skill: r.skill_id, status: r.status, buyer: r.buyer_ref, tx: r.tx_id, at: r.created_at })));
  });

  return app;
}
