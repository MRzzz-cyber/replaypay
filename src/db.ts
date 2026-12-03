import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Item } from "./skills/types.js";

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
`;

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
}
