import type { ModelTrialInput, ModelTrialRow, SkillVersionRow } from "./db.js";
import type { Extract, FieldRule, SkillDef } from "./skills/types.js";

/** Fixed precision of every USD amount the advisor returns. */
export const USD_DECIMALS = 8;
const SCALE = 10n ** 12n; // internal fixed point: 1e-12 USD
const COST_RE = /^\d{1,6}(?:\.\d{1,12})?$/;

const toUnits = (usd: string): bigint => {
  if (!COST_RE.test(usd)) return 0n;
  const [whole, frac = ""] = usd.split(".");
  return BigInt(whole) * SCALE + BigInt(frac.padEnd(12, "0"));
};
/** Round half up to USD_DECIMALS and print as a fixed decimal string. */
const fmtUnits = (units: bigint): string => {
  const step = 10n ** BigInt(12 - USD_DECIMALS);
  const q = (units + step / 2n) / step;
  const s = q.toString().padStart(USD_DECIMALS + 1, "0");
  return `${s.slice(0, -USD_DECIMALS)}.${s.slice(-USD_DECIMALS)}`;
};
const divRound = (a: bigint, b: bigint) => (a + b / 2n) / b;

export interface ModelStats {
  model: string;
  trials: number;
  passes: number;
  passRate: number;
  /** null when no trial of this model reported a cost. */
  avgCostUsd: string | null;
  costPerPassUsd: string | null;
  avgLatencyMs: number;
  avgTokens: number | null;
  /** Trials whose cost the provider reported; averages use only these. */
  costKnownTrials: number;
}

export interface RepairAdvice {
  models: ModelStats[];
  recommended: string | null;
  reason: string;
}

export const MIN_PASS_RATE = 0.5;

/** Aggregate recorded repair trials per model. Only recorded data; nothing is estimated. */
export function adviseRepair(skillId: string, trials: ModelTrialRow[]): RepairAdvice {
  const groups = new Map<string, ModelTrialRow[]>();
  for (const t of trials) if (t.skill_id === skillId && t.task === "repair") groups.set(t.model, [...(groups.get(t.model) ?? []), t]);
  const ranked: { stats: ModelStats; perPass: bigint | null }[] = [...groups].map(([model, rows]) => {
    const passes = rows.filter((r) => r.passed === 1).length;
    // Unknown cost/tokens (provider omitted them) are excluded from averages, never counted as zero.
    const priced = rows.filter((r) => r.cost_usd !== null && COST_RE.test(String(r.cost_usd)));
    const cost = priced.reduce((a, r) => a + toUnits(String(r.cost_usd)), 0n);
    const avgUnits = priced.length ? divRound(cost, BigInt(priced.length)) : null;
    // Cost per pass = average cost per trial × trials / passes (exactly total / passes when every cost is known).
    const perPass = passes && avgUnits !== null ? divRound(divRound(cost * BigInt(rows.length), BigInt(priced.length)), BigInt(passes)) : null;
    const tokened = rows.filter((r) => r.prompt_tokens !== null && r.completion_tokens !== null);
    return {
      perPass,
      stats: {
        model,
        trials: rows.length,
        passes,
        passRate: Math.round((passes / rows.length) * 1000) / 1000,
        avgCostUsd: avgUnits === null ? null : fmtUnits(avgUnits),
        costPerPassUsd: perPass === null ? null : fmtUnits(perPass),
        avgLatencyMs: Math.round(rows.reduce((a, r) => a + r.latency_ms, 0) / rows.length),
        avgTokens: tokened.length ? Math.round(tokened.reduce((a, r) => a + (r.prompt_tokens ?? 0) + (r.completion_tokens ?? 0), 0) / tokened.length) : null,
        costKnownTrials: priced.length,
      },
    };
  });
  // Known cost per pass ascending; models whose cost was never reported rank after every priced one.
  const cmp = (a: (typeof ranked)[number], b: (typeof ranked)[number]) =>
    a.perPass !== b.perPass && (a.perPass === null || b.perPass === null) ? (a.perPass === null ? 1 : -1)
      : a.perPass !== null && b.perPass !== null && a.perPass !== b.perPass ? (a.perPass < b.perPass ? -1 : 1)
      : a.stats.avgLatencyMs - b.stats.avgLatencyMs || a.stats.model.localeCompare(b.stats.model);
  const eligible = ranked.filter((r) => r.stats.passes > 0 && r.stats.passRate >= MIN_PASS_RATE).sort(cmp);
  // Listing order: recommended candidates first (cheapest per pass), then the rest by pass rate.
  const rest = ranked.filter((r) => !eligible.includes(r)).sort((a, b) => b.stats.passRate - a.stats.passRate || cmp(a, b));
  const models = [...eligible, ...rest].map((r) => r.stats);
  const best = eligible[0]?.stats ?? null;
  const total = trials.filter((t) => t.skill_id === skillId && t.task === "repair").length;

  let reason: string;
  if (!total) reason = "No model trials recorded yet.";
  else if (!best) reason = `No model passed at least ${MIN_PASS_RATE * 100}% of its repair trials for ${skillId} (${total} trials recorded across ${groups.size} model${groups.size === 1 ? "" : "s"}), so none is recommended.`;
  else if (best.costPerPassUsd === null) {
    reason = `${best.model} passed ${best.passes}/${best.trials} repair trials for ${skillId} (avg ${best.avgLatencyMs} ms); no model with a pass rate of at least ${MIN_PASS_RATE * 100}% has a reported cost, so it was chosen by latency.`;
  } else {
    reason = `${best.model} passed ${best.passes}/${best.trials} repair trials for ${skillId} at $${best.costPerPassUsd} per passing repair (avg ${best.avgLatencyMs} ms), the lowest cost per pass among models with a pass rate of at least ${MIN_PASS_RATE * 100}%.`;
    if (best.costKnownTrials < best.trials) reason += ` Cost was reported for ${best.costKnownTrials} of its ${best.trials} trials.`;
    const next = eligible[1]?.stats;
    if (next?.costPerPassUsd) reason += ` Next: ${next.model} at $${next.costPerPassUsd} per pass.`;
  }
  return { models, recommended: best?.model ?? null, reason };
}

/** The data a buyer-facing recommendation needs: which model to repair with if the skill breaks. */
export function repairHint(skillId: string, trials: ModelTrialRow[]): { recommendedModel: string; costPerPassUsd: string | null } | null {
  const advice = adviseRepair(skillId, trials);
  const best = advice.models.find((m) => m.model === advice.recommended);
  return best ? { recommendedModel: best.model, costPerPassUsd: best.costPerPassUsd } : null;
}

// ---- effective skill: base definition with the active verified repair applied ----

export function effectiveSkill(def: SkillDef, active: SkillVersionRow | undefined | null): SkillDef {
  if (!active) return def;
  // Only extract and version change. url, key, price, executor and assertions always come from the base definition.
  return { ...def, version: active.version, extract: JSON.parse(active.extract_json) as Extract };
}

/** 1.0.0 + 2 repairs -> 1.0.2. Non-semver base versions get a "-rN" suffix. */
export function repairVersion(base: string, repairNumber: number): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(base);
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + repairNumber}` : `${base}-r${repairNumber}`;
}

// ---- strict validation of the repair request ----

export interface RepairRequest {
  batchId: string;
  trials: ModelTrialInput[];
  candidate: { model: string; extract: Extract } | null;
}

const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,128}$/;
const BATCH_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const ATTR_RE = /^[A-Za-z_:][A-Za-z0-9_:.-]{0,63}$/;
const MAX_TRIALS = 20;
const MAX_FIELDS = 20;
const MAX_SELECTOR = 300;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const intIn = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const onlyKeys = (o: Record<string, unknown>, allowed: string[], where: string) => {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`${where}: unknown key(s) ${extra.join(", ")}`);
};
const str = (v: unknown, max: number, where: string, min = 1): string => {
  if (typeof v !== "string" || v.length < min || v.length > max) throw new Error(`${where} must be a string of ${min}-${max} chars`);
  return v;
};
const regex = (v: unknown, where: string): string => {
  const s = str(v, MAX_SELECTOR, where);
  try { new RegExp(s); } catch { throw new Error(`${where} is not a valid regular expression`); }
  return s;
};

function validateExtract(raw: unknown): Extract {
  if (!isObj(raw)) throw new Error("candidate.extract must be an object");
  const limit = raw.limit === undefined ? undefined : intIn(raw.limit, 1, 200) ? raw.limit : (() => { throw new Error("candidate.extract.limit must be an integer 1-200"); })();
  if (!isObj(raw.fields)) throw new Error("candidate.extract.fields must be an object");
  const names = Object.keys(raw.fields);
  if (!names.length || names.length > MAX_FIELDS) throw new Error(`candidate.extract.fields must have 1-${MAX_FIELDS} entries`);
  for (const n of names) if (!FIELD_RE.test(n)) throw new Error(`candidate.extract.fields: invalid field name "${n.slice(0, 40)}"`);
  if (raw.type === "html-list") {
    onlyKeys(raw, ["type", "anchor", "climb", "fields", "limit"], "candidate.extract");
    const anchor = str(raw.anchor, MAX_SELECTOR, "candidate.extract.anchor");
    if (raw.climb !== undefined && !intIn(raw.climb, 0, 10)) throw new Error("candidate.extract.climb must be an integer 0-10");
    const fields: Record<string, FieldRule> = {};
    for (const [name, r] of Object.entries(raw.fields)) {
      const at = `candidate.extract.fields.${name}`;
      if (!isObj(r)) throw new Error(`${at} must be an object`);
      onlyKeys(r, ["selector", "attr", "match", "absolute", "required"], at);
      const rule: FieldRule = {};
      if (r.selector !== undefined) rule.selector = str(r.selector, MAX_SELECTOR, `${at}.selector`);
      if (r.attr !== undefined) {
        if (typeof r.attr !== "string" || !ATTR_RE.test(r.attr)) throw new Error(`${at}.attr must be an attribute name`);
        rule.attr = r.attr;
      }
      if (r.match !== undefined) rule.match = regex(r.match, `${at}.match`);
      for (const flag of ["absolute", "required"] as const) {
        if (r[flag] === undefined) continue;
        if (typeof r[flag] !== "boolean") throw new Error(`${at}.${flag} must be a boolean`);
        rule[flag] = r[flag] as boolean;
      }
      fields[name] = rule;
    }
    return { type: "html-list", anchor, ...(raw.climb !== undefined ? { climb: raw.climb as number } : {}), fields, ...(limit ? { limit } : {}) };
  }
  if (raw.type === "json-list") {
    onlyKeys(raw, ["type", "path", "fields", "limit"], "candidate.extract");
    const path = str(raw.path ?? "", MAX_SELECTOR, "candidate.extract.path", 0);
    const fields: Record<string, string> = {};
    for (const [name, p] of Object.entries(raw.fields)) fields[name] = str(p, MAX_SELECTOR, `candidate.extract.fields.${name}`);
    return { type: "json-list", path, fields, ...(limit ? { limit } : {}) };
  }
  throw new Error('candidate.extract.type must be "html-list" or "json-list"');
}

/** Throws an Error with a client-safe message on any invalid input. */
export function parseRepairRequest(body: unknown): RepairRequest {
  if (!isObj(body)) throw new Error("body must be a JSON object");
  onlyKeys(body, ["batchId", "trials", "candidate"], "body");
  if (typeof body.batchId !== "string" || !BATCH_RE.test(body.batchId)) throw new Error("batchId must match [A-Za-z0-9._:-]{1,64}");
  if (!Array.isArray(body.trials) || body.trials.length > MAX_TRIALS) throw new Error(`trials must be an array of at most ${MAX_TRIALS}`);
  const trials = body.trials.map((t, i): ModelTrialInput => {
    const at = `trials[${i}]`;
    if (!isObj(t)) throw new Error(`${at} must be an object`);
    onlyKeys(t, ["model", "run", "passed", "items", "promptTokens", "completionTokens", "costUsd", "latencyMs", "error"], at);
    if (typeof t.model !== "string" || !MODEL_RE.test(t.model)) throw new Error(`${at}.model must be a model id`);
    if (t.run !== undefined && !intIn(t.run, 0, 10_000)) throw new Error(`${at}.run must be an integer 0-10000`);
    if (typeof t.passed !== "boolean") throw new Error(`${at}.passed must be a boolean`);
    if (!intIn(t.items, 0, 10_000)) throw new Error(`${at}.items must be an integer 0-10000`);
    const nullableInt = (v: unknown, name: string) => {
      if (v != null && !intIn(v, 0, 10_000_000)) throw new Error(`${at}.${name} must be an integer 0-10000000 or null`);
      return (v ?? null) as number | null;
    };
    const promptTokens = nullableInt(t.promptTokens, "promptTokens");
    const completionTokens = nullableInt(t.completionTokens, "completionTokens");
    if (t.costUsd != null && (typeof t.costUsd !== "string" || !COST_RE.test(t.costUsd))) throw new Error(`${at}.costUsd must be a decimal string like "0.000123" or null`);
    if (!intIn(t.latencyMs, 0, 3_600_000)) throw new Error(`${at}.latencyMs must be an integer 0-3600000`);
    if (t.error !== undefined && t.error !== null && (typeof t.error !== "string" || t.error.length > 2000)) throw new Error(`${at}.error must be a string of at most 2000 chars`);
    // `run` (the bench's repetition index) is accepted and not stored; seq = position in the batch.
    return { model: t.model, passed: t.passed, items: t.items, promptTokens, completionTokens, costUsd: (t.costUsd ?? null) as string | null, latencyMs: t.latencyMs, error: (t.error as string | null | undefined) || null };
  });
  let candidate: RepairRequest["candidate"] = null;
  if (body.candidate !== undefined && body.candidate !== null) {
    if (!isObj(body.candidate)) throw new Error("candidate must be an object");
    onlyKeys(body.candidate, ["model", "extract"], "candidate");
    if (typeof body.candidate.model !== "string" || !MODEL_RE.test(body.candidate.model)) throw new Error("candidate.model must be a model id");
    candidate = { model: body.candidate.model, extract: validateExtract(body.candidate.extract) };
  }
  return { batchId: body.batchId, trials, candidate };
}
