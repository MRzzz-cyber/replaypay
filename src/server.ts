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

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));
  app.use((_req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type, idempotency-key, x-buyer-ref, payment-signature, x-payment");
    res.setHeader("Access-Control-Expose-Headers", "payment-required, payment-response, x-payment-response, idempotent-replay");
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, app: "replaypay", network: NETWORK, payments: cfg.payments, facilitator: cfg.facilitatorMode, payTo: cfg.agentAccountId || null, skills: skills.size });
  });
  app.get("/skills", (_req, res) => {
    res.json([...skills.values()].map((d) => publicSkill(d, cfg)));
  });
  app.get("/skills/:id", (req, res) => {
    const def = skills.get(req.params.id);
    if (!def) {
      res.status(404).json({ ok: false, error: { code: "UNKNOWN_SKILL" } });
      return;
    }
    res.json(publicSkill(def, cfg));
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
    res.json(recommend({ task, skill, runs: positiveInt(raw.runs), baselineTokensPerRun: positiveInt(raw.baselineTokensPerRun) }, skills.values(), await store.recentRuns(500), cfg.publicUrl));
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
    const def = skills.get(String(req.params.id))!;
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
