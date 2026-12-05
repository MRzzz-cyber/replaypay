import { randomUUID } from "node:crypto";
import {
  SCHEMA, TRIAL_INSERT_SQL, trialParams,
  type StoreApi, type RunRow, type OutboxRow, type OutboxKind, type StartRunInput, type RunResult, type OutboxInput,
  type SkillVersionRow, type ModelTrialRow, type ModelTrialInput, type ActivateVersionInput,
} from "./db.js";
import type { Item } from "./skills/types.js";

type Statement = { sql: string; params: (string | number | null)[] };
type QueryResult = { success: boolean; results?: unknown[]; error?: string };
export interface D1Options {
  accountId: string;
  databaseId: string;
  apiToken: string;
  /** Dependency injection for tests; credentials are sent only to Cloudflare's fixed API origin. */
  fetch?: typeof fetch;
}

/** Server-only D1 REST adapter. Each array of statements executes as one D1 transaction. */
export class D1Store implements StoreApi {
  private readonly endpoint: string;
  private readonly request: typeof fetch;
  private protocol: 'envelope' | 'array' = 'envelope';
  private protocolReady?: Promise<void>;
  constructor(private readonly options: D1Options) {
    this.endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/d1/database/${encodeURIComponent(options.databaseId)}/query`;
    this.request = options.fetch ?? fetch;
  }

  private send(statements: Statement[], protocol: 'envelope' | 'array'): Promise<Response> {
    return this.request(this.endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${this.options.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify(protocol === 'array' ? statements : { batch: statements }),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
  }

  private diagnosticError(message: string, detail: string): Error {
    const error = new Error(message);
    // Non-enumerable operator detail is only consumed by the authenticated boot diagnostic.
    Object.defineProperty(error, 'diagnosticDetail', { value: detail });
    return error;
  }

  private async rejectionDetail(response: Response): Promise<string> {
    const body = await response.json().catch(() => null) as { errors?: { code?: number; message?: string }[]; error?: string } | null;
    const detail = body?.errors?.slice(0, 3).map(e => `[${e.code ?? 'no-code'}] ${e.message ?? ''}`).join('; ') || (typeof body?.error === 'string' ? body.error : 'No structured D1 error');
    return detail.split(this.options.apiToken).join('[REDACTED]').replace(/Bearer\s+[^\s"<>]+/gi, 'Bearer [REDACTED]').slice(0, 900);
  }

  private async decode(response: Response, count: number): Promise<QueryResult[]> {
    // Public exception messages omit API response data; boot diagnostics are admin-only.
    if (!response.ok) throw this.diagnosticError(`D1 request failed (HTTP ${response.status})`, await this.rejectionDetail(response));
    const body = await response.json() as { success?: boolean; result?: QueryResult[] };
    if (!body.success || !Array.isArray(body.result) || body.result.length !== count || body.result.some((r) => !r.success)) {
      throw new Error("D1 query failed");
    }
    return body.result;
  }

  /** Detect the accepted REST format with read-only probes, before sending any business write.
   * Some deployed D1 APIs accept a raw array while newer schemas describe a {batch} envelope.
   * A write is never replayed to try another format after it has been submitted.
   */
  private async negotiateProtocol(): Promise<void> {
    const rejected: string[] = [];
    for (const protocol of ['envelope', 'array'] as const) {
      const response = await this.send([{ sql: 'SELECT 1 AS replaypay_protocol_probe', params: [] }], protocol);
      if (response.status === 400) { rejected.push(`${protocol}: ${await this.rejectionDetail(response)}`); continue; }
      await this.decode(response, 1);
      this.protocol = protocol;
      return;
    }
    throw this.diagnosticError('D1 request failed (HTTP 400): database/account configuration or REST query format rejected both read-only probes', rejected.join(' | '));
  }

  private async batch(statements: Statement[]): Promise<QueryResult[]> {
    this.protocolReady ??= this.negotiateProtocol();
    await this.protocolReady;
    return this.decode(await this.send(statements, this.protocol), statements.length);
  }

  private async rows<T>(sql: string, params: Statement["params"] = []): Promise<T[]> {
    const [result] = await this.batch([{ sql, params }]);
    return (result.results ?? []) as T[];
  }

  /** Idempotent initial migration; runs before the HTTP server or outbox worker starts. */
  async migrate(): Promise<void> {
    const statements = SCHEMA.replace(/--[^\n]*/g, "").split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => ({ sql, params: [] }));
    await this.batch(statements);
  }

  async getRun(id: string): Promise<RunRow | undefined> {
    return (await this.rows<RunRow>("SELECT * FROM runs WHERE id = ?", [id]))[0];
  }
  async getRunByKey(key: string): Promise<RunRow | undefined> {
    return (await this.rows<RunRow>("SELECT * FROM runs WHERE idempotency_key = ?", [key]))[0];
  }
  async startRun(input: StartRunInput): Promise<RunRow | null> {
    const id = `run_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const rows = await this.rows<RunRow>(
      `INSERT INTO runs (id, skill_id, skill_version, idempotency_key, buyer_ref, status, price_tinybar, source_url, created_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?) ON CONFLICT(idempotency_key) DO NOTHING RETURNING *`,
      [id, input.skillId, input.version, input.key, input.buyerRef, input.price, input.sourceUrl, new Date().toISOString()],
    );
    return rows[0] ?? null;
  }
  async markAwaitingSettlement(id: string, result: RunResult): Promise<void> {
    await this.rows("UPDATE runs SET status = 'awaiting_settlement', result_json = ?, diff_json = ?, result_hash = ?, source_url = ? WHERE id = ?", [JSON.stringify(result.items), JSON.stringify(result.diff), result.hash, result.sourceUrl, id]);
  }
  async markFailed(id: string, error: unknown): Promise<void> {
    await this.rows("UPDATE runs SET status = 'failed', error_json = ?, idempotency_key = NULL WHERE id = ?", [JSON.stringify(error), id]);
  }
  async markSettled(id: string, txId: string | null, payer: string | null, outbox: OutboxInput[]): Promise<void> {
    const at = new Date().toISOString();
    // The status guard stays inside this atomic batch. Duplicate/concurrent callbacks cannot
    // advance the baseline or enqueue receipts twice. UPDATE comes last so every INSERT sees the guard.
    const statements: Statement[] = [{
      sql: `INSERT INTO baselines (buyer_ref, skill_id, items_json, run_id, updated_at)
            SELECT buyer_ref, skill_id, COALESCE(result_json, '[]'), id, ? FROM runs WHERE id = ? AND status = 'awaiting_settlement'
            ON CONFLICT(buyer_ref, skill_id) DO UPDATE SET items_json = excluded.items_json, run_id = excluded.run_id, updated_at = excluded.updated_at`,
      params: [at, id],
    }];
    for (const entry of outbox) statements.push({
      sql: `INSERT INTO hcs_outbox (kind, run_id, payload, created_at)
            SELECT ?, id, ?, ? FROM runs WHERE id = ? AND status = 'awaiting_settlement'`,
      params: [entry.kind, JSON.stringify(entry.payload), at, id],
    });
    statements.push({
      sql: "UPDATE runs SET status = 'settled', tx_id = ?, payer = ?, settled_at = ? WHERE id = ? AND status = 'awaiting_settlement'",
      params: [txId, payer, at, id],
    });
    await this.batch(statements);
  }
  async markSettleFailed(id: string, reason: string): Promise<void> {
    await this.rows("UPDATE runs SET status = 'settle_failed', error_json = ?, idempotency_key = NULL WHERE id = ? AND status = 'awaiting_settlement'", [JSON.stringify({ reason }), id]);
  }
  async getBaseline(buyerRef: string, skillId: string): Promise<Item[] | null> {
    const [row] = await this.rows<{ items_json: string }>("SELECT items_json FROM baselines WHERE buyer_ref = ? AND skill_id = ?", [buyerRef, skillId]);
    return row ? JSON.parse(row.items_json) as Item[] : null;
  }
  async enqueue(kind: OutboxKind, payload: unknown, runId: string | null = null): Promise<void> {
    await this.rows("INSERT INTO hcs_outbox (kind, run_id, payload, created_at) VALUES (?, ?, ?, ?)", [kind, runId, JSON.stringify(payload), new Date().toISOString()]);
  }
  async pendingOutbox(limit = 20): Promise<OutboxRow[]> {
    return this.rows<OutboxRow>("SELECT * FROM hcs_outbox WHERE status = 'pending' AND attempts < 8 ORDER BY id LIMIT ?", [limit]);
  }
  async outboxSent(id: number, seq: string): Promise<void> {
    await this.rows("UPDATE hcs_outbox SET status = 'sent', hcs_seq = ?, sent_at = ?, attempts = attempts + 1 WHERE id = ?", [seq, new Date().toISOString(), id]);
  }
  async outboxError(id: number, error: string): Promise<void> {
    await this.rows("UPDATE hcs_outbox SET attempts = attempts + 1, last_error = ?, status = CASE WHEN attempts + 1 >= 8 THEN 'failed' ELSE 'pending' END WHERE id = ?", [error, id]);
  }
  async outboxForRun(runId: string): Promise<OutboxRow[]> {
    return this.rows<OutboxRow>("SELECT * FROM hcs_outbox WHERE run_id = ? ORDER BY id", [runId]);
  }
  async ledger(limit = 100): Promise<OutboxRow[]> {
    return this.rows<OutboxRow>("SELECT * FROM hcs_outbox WHERE kind IN ('revenue','cost') ORDER BY id DESC LIMIT ?", [limit]);
  }
  async recentRuns(limit = 50): Promise<RunRow[]> {
    return this.rows<RunRow>("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?", [limit]);
  }

  async activeSkillVersion(skillId: string): Promise<SkillVersionRow | undefined> {
    return (await this.rows<SkillVersionRow>("SELECT * FROM skill_versions WHERE skill_id = ? AND active = 1", [skillId]))[0];
  }
  async activateSkillVersion(input: ActivateVersionInput): Promise<SkillVersionRow> {
    // One D1 batch = one transaction: the old version is never deactivated without the new one landing.
    const [, inserted] = await this.batch([
      { sql: "UPDATE skill_versions SET active = 0 WHERE skill_id = ? AND active = 1", params: [input.skillId] },
      {
        sql: "INSERT INTO skill_versions (skill_id, version, extract_json, model, items, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?) RETURNING *",
        params: [input.skillId, input.version, JSON.stringify(input.extract), input.model, input.items, new Date().toISOString()],
      },
    ]);
    const row = (inserted.results ?? [])[0] as SkillVersionRow | undefined;
    if (!row) throw new Error("D1 query failed");
    return row;
  }
  async deactivateSkillVersions(skillId: string): Promise<void> {
    await this.rows("UPDATE skill_versions SET active = 0 WHERE skill_id = ? AND active = 1", [skillId]);
  }
  async listSkillVersions(skillId: string): Promise<SkillVersionRow[]> {
    return this.rows<SkillVersionRow>("SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY id DESC", [skillId]);
  }
  async addModelTrials(batchId: string, skillId: string, trials: ModelTrialInput[]): Promise<number> {
    if (!trials.length) return 0;
    const at = new Date().toISOString();
    // One statement per trial keeps each well under D1's bound-parameter limit; the batch is atomic.
    const results = await this.batch(trials.map((t, seq) => ({ sql: TRIAL_INSERT_SQL, params: trialParams(batchId, skillId, t, seq, at) })));
    return results.reduce((n, r) => n + (r.results?.length ?? 0), 0);
  }
  async modelTrials(skillId?: string, limit = 500): Promise<ModelTrialRow[]> {
    return skillId
      ? this.rows<ModelTrialRow>("SELECT * FROM model_trials WHERE skill_id = ? ORDER BY id DESC LIMIT ?", [skillId, limit])
      : this.rows<ModelTrialRow>("SELECT * FROM model_trials ORDER BY id DESC LIMIT ?", [limit]);
  }
}

/** Partial cloud configuration is fatal: never silently fall back to ephemeral local storage. */
export function d1OptionsFromEnv(env: NodeJS.ProcessEnv = process.env): D1Options | null {
  const values = [env.CF_ACCOUNT_ID, env.CF_D1_DATABASE_ID, env.CF_D1_API_TOKEN].map((value) => value?.trim() ?? "");
  if (values.every((value) => !value) && env.STORE_BACKEND !== "d1") return null;
  if (values.some((value) => !value)) throw new Error("D1 requires CF_ACCOUNT_ID, CF_D1_DATABASE_ID, and CF_D1_API_TOKEN together");
  return { accountId: values[0], databaseId: values[1], apiToken: values[2] };
}
