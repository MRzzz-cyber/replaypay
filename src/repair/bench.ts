import type { Extract, Item, SkillDef } from "../skills/types.js";
import { chatCompletion, OpenRouterError, type CallOptions } from "./openrouter.js";
import { buildRepairPrompt, parseRepairResponse } from "./prompt.js";
import { validateCandidate } from "./validate.js";

/** Defaults spanning cheap → frontier; verified against https://openrouter.ai/api/v1/models on 2026-12-05. */
export const DEFAULT_MODELS = ["deepseek/deepseek-v4.1-flash", "openai/gpt-5.4-mini", "anthropic/claude-sonnet-5.5"];

export interface Trial {
  model: string;
  run: number;
  passed: boolean;
  /** Number of items the candidate extract produced on the live page. */
  items: number;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: string | null;
  latencyMs: number;
  error?: string;
}

export interface TrialDetail extends Trial {
  extract?: Extract;
  failures?: string[];
  sample?: Item[];
}

export interface TrialInput {
  def: SkillDef;
  html: string;
  pageUrl: string;
  failures?: string[];
  model: string;
  run: number;
  call?: CallOptions;
}

export async function runTrial(input: TrialInput): Promise<TrialDetail> {
  const { def, html, pageUrl, model, run } = input;
  const base: TrialDetail = { model, run, passed: false, items: 0, promptTokens: null, completionTokens: null, costUsd: null, latencyMs: 0 };
  let completion;
  try {
    completion = await chatCompletion(model, buildRepairPrompt({ def, html, pageUrl, failures: input.failures }), input.call);
  } catch (err) {
    const msg = err instanceof OpenRouterError ? err.message : "unexpected error calling model";
    return { ...base, latencyMs: err instanceof OpenRouterError ? (err.latencyMs ?? 0) : 0, error: msg };
  }
  const withUsage: TrialDetail = {
    ...base,
    promptTokens: completion.promptTokens,
    completionTokens: completion.completionTokens,
    costUsd: completion.costUsd,
    latencyMs: completion.latencyMs,
  };
  const parsed = parseRepairResponse(completion.text, def.extract);
  if (!parsed.ok) return { ...withUsage, error: `unparseable extract: ${parsed.error}` };
  const v = validateCandidate(html, parsed.extract, def.assertions, pageUrl);
  return {
    ...withUsage,
    passed: v.passed,
    items: v.items.length,
    extract: parsed.extract,
    failures: v.failures.length ? v.failures : undefined,
    sample: v.items.slice(0, 3),
    ...(v.passed ? {} : { error: `checks failed: ${v.failures.join("; ")}` }),
  };
}

export interface ModelSummary {
  model: string;
  runs: number;
  passes: number;
  /** Sum of reported cost over ALL runs (null if any run lacked a cost). */
  totalCostUsd: number | null;
  /** totalCost / passes; null if no passes or unknown cost. */
  costPerPassUsd: number | null;
  avgLatencyMs: number;
}

export function summarize(trials: Trial[]): ModelSummary[] {
  const byModel = new Map<string, Trial[]>();
  for (const t of trials) byModel.set(t.model, [...(byModel.get(t.model) ?? []), t]);
  return [...byModel.entries()].map(([model, ts]) => {
    const passes = ts.filter((t) => t.passed).length;
    // Failed calls that never reached the model cost nothing; reached-but-unpriced runs make the total unknown.
    const unknown = ts.some((t) => t.costUsd == null && !(t.error && t.promptTokens == null));
    const total = unknown ? null : ts.reduce((s, t) => s + (t.costUsd ? Number(t.costUsd) : 0), 0);
    return {
      model,
      runs: ts.length,
      passes,
      totalCostUsd: total,
      costPerPassUsd: passes && total != null ? total / passes : null,
      avgLatencyMs: Math.round(ts.reduce((s, t) => s + t.latencyMs, 0) / ts.length),
    };
  });
}

/** Cheapest cost per passing run; ties (and unknown costs, ranked last) broken by average latency. */
export function recommend(trials: Trial[]): ModelSummary | null {
  const ranked = summarize(trials)
    .filter((s) => s.passes > 0)
    .sort((a, b) => {
      const ca = a.costPerPassUsd ?? Infinity;
      const cb = b.costPerPassUsd ?? Infinity;
      if (ca !== cb) return ca - cb;
      return a.avgLatencyMs - b.avgLatencyMs;
    });
  return ranked[0] ?? null;
}

export function formatCost(n: number | string | null): string {
  if (n == null) return "n/a";
  const v = Number(n);
  return v === 0 ? "0" : v < 0.0001 ? v.toExponential(2) : v.toFixed(6);
}

export function formatTable(trials: Trial[]): string {
  const head = ["model", "run", "pass", "items", "tokens (in/out)", "cost USD", "latency", "note"];
  const rows = trials.map((t) => [
    t.model,
    String(t.run),
    t.passed ? "PASS" : "fail",
    String(t.items),
    `${t.promptTokens ?? "-"}/${t.completionTokens ?? "-"}`,
    formatCost(t.costUsd),
    `${t.latencyMs} ms`,
    t.error ? t.error.slice(0, 60) : "",
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [line(head), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n");
}

export interface BenchArgs {
  skill: string;
  models: string[];
  runs: number;
  base: string;
  page?: string;
  submit: boolean;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): BenchArgs {
  const get = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    if (i !== -1) return argv[i + 1];
    const eq = argv.find((a) => a.startsWith(`--${name}=`));
    return eq?.slice(name.length + 3);
  };
  const list = (s?: string) => (s ?? "").split(",").map((m) => m.trim()).filter(Boolean);
  const models = list(get("models"));
  const runs = Number(get("runs") ?? 1);
  if (!Number.isInteger(runs) || runs < 1 || runs > 20) throw new Error("--runs must be an integer 1..20");
  const skill = get("skill") ?? "target";
  if (!/^[a-z0-9-]+$/.test(skill)) throw new Error("--skill must be a skill id");
  return {
    skill,
    models: models.length ? models : list(env.REPAIR_MODELS).length ? list(env.REPAIR_MODELS) : DEFAULT_MODELS,
    runs,
    base: (get("base") ?? env.ENS_BACKEND_URL ?? "https://replaypay.zqsanjingshou.workers.dev").replace(/\/+$/, ""),
    page: get("page"),
    submit: argv.includes("--submit"),
  };
}
