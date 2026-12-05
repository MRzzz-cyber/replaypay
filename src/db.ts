import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Extract, Item } from "./skills/types.js";

export type RunStatus = "running" | "awaiting_settlement" | "settled" | "failed" | "settle_failed";
export type OutboxKind = "receipt" | "revenue" | "cost" | "event";

export interface RunRow {
  id: string;
  skill_id: string;
  skill_version: string;
  idempotency_key: string | null;
  buyer_ref: string;
  payer: string | null;
  status: RunStatus;
  price_tinybar: string;
  source_url: string;
  result_json: string | null;
  diff_json: string | null;
  result_hash: string | null;
  error_json: string | null;
  tx_id: string | null;
  created_at: string;
  settled_at: string | null;
}

export interface OutboxRow {
  id: number;
  kind: OutboxKind;
  run_id: string | null;
  payload: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  hcs_seq: string | null;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL,
  skill_version TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,          -- released (set NULL) when a run fails, so the buyer can retry
  buyer_ref TEXT NOT NULL,
  payer TEXT,
  status TEXT NOT NULL,
  price_tinybar TEXT NOT NULL,
  source_url TEXT NOT NULL,
  result_json TEXT,
  diff_json TEXT,
  result_hash TEXT,
  error_json TEXT,
  tx_id TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_skill ON runs(skill_id, created_at);

-- last paid snapshot per (buyer, skill): the base of the next diff
CREATE TABLE IF NOT EXISTS baselines (
  buyer_ref TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  items_json TEXT NOT NULL,
  run_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (buyer_ref, skill_id)
);

-- everything that must reach HCS; written in the same step as the state change, sent later
CREATE TABLE IF NOT EXISTS hcs_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  run_id TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  hcs_seq TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS outbox_pending ON hcs_outbox(status, id);

-- verified repairs of a skill's extract spec; at most one active version per skill
CREATE TABLE IF NOT EXISTS skill_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id TEXT NOT NULL,
  version TEXT NOT NULL,
  extract_json TEXT NOT NULL,
  model TEXT,
  items INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS skill_versions_unique ON skill_versions(skill_id, version);
CREATE UNIQUE INDEX IF NOT EXISTS skill_versions_one_active ON skill_versions(skill_id) WHERE active = 1;

-- model benchmark results; seq is the trial's position in its batch so a retried batch is not double counted
CREATE TABLE IF NOT EXISTS model_trials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  skill_id TEXT NOT NULL,
  task TEXT NOT NULL DEFAULT 'repair',
  model TEXT NOT NULL,
  passed INTEGER NOT NULL,
  items INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  cost_usd TEXT,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS model_trials_unique ON model_trials(batch_id, skill_id, seq);
CREATE INDEX IF NOT EXISTS model_trials_skill ON model_trials(skill_id, id);
`;

export interface SkillVersionRow {
  id: number;
  skill_id: string;
  version: string;
  extract_json: string;
  model: string | null;
  items: number;
  active: number;
  created_at: string;
}

export interface ModelTrialRow {
  id: number;
  batch_id: string;
  seq: number;
  skill_id: string;
  task: string;
  model: string;
  passed: number;
  items: number;
  /** NULL = the provider did not report it (unknown, never treated as zero). */
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_usd: string | null;
  latency_ms: number;
  error: string | null;
  created_at: string;
}

export type ActivateVersionInput = { skillId: string; version: string; extract: Extract; model: string | null; items: number };
export type ModelTrialInput = {
  model: string;
  passed: boolean;
  items: number;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Decimal USD string, e.g. "0.000123"; null when the provider omitted it. */
  costUsd: string | null;
  latencyMs: number;
  error?: string | null;
};

/** One row per trial; shared by SQLite and D1 so both stores write identical values. */
export const TRIAL_INSERT_SQL = `INSERT INTO model_trials (batch_id, seq, skill_id, task, model, passed, items, prompt_tokens, completion_tokens, cost_usd, latency_ms, error, created_at)
  VALUES (?, ?, ?, 'repair', ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(batch_id, skill_id, seq) DO NOTHING RETURNING id`;
export const trialParams = (batchId: string, skillId: string, t: ModelTrialInput, seq: number, at: string): (string | number | null)[] => [
  batchId, seq, skillId, t.model, t.passed ? 1 : 0, t.items, t.promptTokens, t.completionTokens, t.costUsd, t.latencyMs, t.error ? t.error.slice(0, 500) : null, at,
];

export type StartRunInput = { skillId: string; version: string; key: string; buyerRef: string; price: string; sourceUrl: string };
export type RunResult = { items: Item[]; diff: unknown; hash: string; sourceUrl: string };
export type OutboxInput = { kind: OutboxKind; payload: unknown };

/** Both local synchronous SQLite and remote asynchronous D1 satisfy this contract. Callers await every operation. */
export type StoreApi = {
  [K in Exclude<keyof Store, "db">]: Store[K] extends (...args: infer A) => infer R
    ? (...args: A) => R | Promise<R>
    : never;
};

const now = () => new Date().toISOString();

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  getRun(id: string): RunRow | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
  }

  getRunByKey(key: string): RunRow | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE idempotency_key = ?").get(key) as RunRow | undefined;
  }

  /** Take the idempotency lock. Returns null when the key is already held by another run. */
  startRun(input: { skillId: string; version: string; key: string; buyerRef: string; price: string; sourceUrl: string }): RunRow | null {
    const id = `run_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    try {
      this.db
        .prepare(
          `INSERT INTO runs (id, skill_id, skill_version, idempotency_key, buyer_ref, status, price_tinybar, source_url, created_at)
           VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
        )
        .run(id, input.skillId, input.version, input.key, input.buyerRef, input.price, input.sourceUrl, now());
    } catch (err) {
      if (String(err).includes("UNIQUE")) return null;
      throw err;
    }
    return this.getRun(id)!;
  }

  /** Replay passed: keep the result, wait for x402 settlement before touching the buyer's baseline. */
  markAwaitingSettlement(id: string, result: { items: Item[]; diff: unknown; hash: string; sourceUrl: string }) {
    this.db
      .prepare("UPDATE runs SET status = 'awaiting_settlement', result_json = ?, diff_json = ?, result_hash = ?, source_url = ? WHERE id = ?")
      .run(JSON.stringify(result.items), JSON.stringify(result.diff), result.hash, result.sourceUrl, id);
  }

  /** Replay failed: record why, and release the idempotency key so the buyer can retry later. */
  markFailed(id: string, error: unknown) {
    this.db.prepare("UPDATE runs SET status = 'failed', error_json = ?, idempotency_key = NULL WHERE id = ?").run(JSON.stringify(error), id);
  }

  /** Payment settled: the run is final, the buyer's baseline moves, receipt + revenue go to the outbox. */
  markSettled(id: string, txId: string | null, payer: string | null, outbox: { kind: OutboxKind; payload: unknown }[]) {
    const run = this.getRun(id);
    if (!run || run.status !== "awaiting_settlement") return;
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE runs SET status = 'settled', tx_id = ?, payer = ?, settled_at = ? WHERE id = ?").run(txId, payer, now(), id);
      this.db
        .prepare(
          `INSERT INTO baselines (buyer_ref, skill_id, items_json, run_id, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(buyer_ref, skill_id) DO UPDATE SET items_json = excluded.items_json, run_id = excluded.run_id, updated_at = excluded.updated_at`,
        )
        .run(run.buyer_ref, run.skill_id, run.result_json ?? "[]", id, now());
      for (const o of outbox) this.enqueue(o.kind, o.payload, id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Settlement failed after a good replay: nothing charged, key released, baseline untouched. */
  markSettleFailed(id: string, reason: string) {
    this.db.prepare("UPDATE runs SET status = 'settle_failed', error_json = ?, idempotency_key = NULL WHERE id = ? AND status = 'awaiting_settlement'").run(JSON.stringify({ reason }), id);
  }

  getBaseline(buyerRef: string, skillId: string): Item[] | null {
    const row = this.db.prepare("SELECT items_json FROM baselines WHERE buyer_ref = ? AND skill_id = ?").get(buyerRef, skillId) as { items_json: string } | undefined;
    return row ? (JSON.parse(row.items_json) as Item[]) : null;
  }

  enqueue(kind: OutboxKind, payload: unknown, runId: string | null = null) {
    this.db.prepare("INSERT INTO hcs_outbox (kind, run_id, payload, created_at) VALUES (?, ?, ?, ?)").run(kind, runId, JSON.stringify(payload), now());
  }

  pendingOutbox(limit = 20): OutboxRow[] {
    return this.db.prepare("SELECT * FROM hcs_outbox WHERE status = 'pending' AND attempts < 8 ORDER BY id LIMIT ?").all(limit) as unknown as OutboxRow[];
  }

  outboxSent(id: number, seq: string) {
    this.db.prepare("UPDATE hcs_outbox SET status = 'sent', hcs_seq = ?, sent_at = ?, attempts = attempts + 1 WHERE id = ?").run(seq, now(), id);
  }

  outboxError(id: number, error: string) {
    this.db.prepare("UPDATE hcs_outbox SET attempts = attempts + 1, last_error = ?, status = CASE WHEN attempts + 1 >= 8 THEN 'failed' ELSE 'pending' END WHERE id = ?").run(error, id);
  }

  outboxForRun(runId: string): OutboxRow[] {
    return this.db.prepare("SELECT * FROM hcs_outbox WHERE run_id = ? ORDER BY id").all(runId) as unknown as OutboxRow[];
  }

  ledger(limit = 100): OutboxRow[] {
    return this.db.prepare("SELECT * FROM hcs_outbox WHERE kind IN ('revenue','cost') ORDER BY id DESC LIMIT ?").all(limit) as unknown as OutboxRow[];
  }

  recentRuns(limit = 50): RunRow[] {
    return this.db.prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?").all(limit) as unknown as RunRow[];
  }

  // ---- verified skill repairs ----

  activeSkillVersion(skillId: string): SkillVersionRow | undefined {
    return this.db.prepare("SELECT * FROM skill_versions WHERE skill_id = ? AND active = 1").get(skillId) as SkillVersionRow | undefined;
  }

  /** Insert a new version and make it the only active one for the skill, atomically. */
  activateSkillVersion(input: ActivateVersionInput): SkillVersionRow {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE skill_versions SET active = 0 WHERE skill_id = ? AND active = 1").run(input.skillId);
      const row = this.db
        .prepare("INSERT INTO skill_versions (skill_id, version, extract_json, model, items, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?) RETURNING *")
        .get(input.skillId, input.version, JSON.stringify(input.extract), input.model, input.items, now()) as unknown as SkillVersionRow;
      this.db.exec("COMMIT");
      return row;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Back to the base definition from skills/*.json. History is kept. */
  deactivateSkillVersions(skillId: string) {
    this.db.prepare("UPDATE skill_versions SET active = 0 WHERE skill_id = ? AND active = 1").run(skillId);
  }

  /** Newest first. */
  listSkillVersions(skillId: string): SkillVersionRow[] {
    return this.db.prepare("SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY id DESC").all(skillId) as unknown as SkillVersionRow[];
  }

  /** Returns how many trials were newly stored (a retried batch stores nothing twice). */
  addModelTrials(batchId: string, skillId: string, trials: ModelTrialInput[]): number {
    const at = now();
    let stored = 0;
    this.db.exec("BEGIN");
    try {
      const insert = this.db.prepare(TRIAL_INSERT_SQL);
      trials.forEach((t, seq) => { stored += insert.all(...trialParams(batchId, skillId, t, seq, at)).length; });
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return stored;
  }

  /** Newest first; all skills when skillId is omitted. */
  modelTrials(skillId?: string, limit = 500): ModelTrialRow[] {
    return (skillId
      ? this.db.prepare("SELECT * FROM model_trials WHERE skill_id = ? ORDER BY id DESC LIMIT ?").all(skillId, limit)
      : this.db.prepare("SELECT * FROM model_trials ORDER BY id DESC LIMIT ?").all(limit)) as unknown as ModelTrialRow[];
  }
}
