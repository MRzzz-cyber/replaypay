import type { RunRow } from "./db.js";
import type { SkillDef } from "./skills/types.js";

/** Evidence derived only from recorded runs; nothing here is estimated or invented. */
export interface SkillEvidence {
  runs: number;
  succeeded: number;
  /** Failed runs were refused with 422 and never charged. */
  failedUncharged: number;
  successRate: number | null;
  paidRuns: number;
  medianSettleMs: number | null;
  lastRunAt: string | null;
}

export interface ReplayOption {
  kind: "replay";
  skill: string;
  name: string;
  version: string;
  ens: string | null;
  endpoint: string;
  price: { amount: string; asset: "0.0.0"; unit: "tinybar"; hbar: number };
  modelTokensPerRun: 0;
  chargedOnlyOnSuccess: true;
  evidence: SkillEvidence;
  matchScore: number;
  /** If the site changes and the replay breaks: the model recorded trials show is cheapest per verified repair. */
  repair: RepairHint | null;
}

export interface RepairHint { recommendedModel: string; costPerPassUsd: string | null }

export interface Recommendation {
  task: string | null;
  matched: boolean;
  recommended: string | null;
  reason: string;
  options: ReplayOption[];
  /** Present only when the caller supplies its own per-run model token usage. */
  projection: null | { runs: number; baselineTokensPerRun: number; modelTokensAvoided: number; replayCost: { amount: string; unit: "tinybar"; hbar: number } };
  nextStep: string;
}

const TERMINAL_OK = new Set(["settled", "awaiting_settlement"]);
const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "what", "your", "you", "get", "all", "are", "was", "any", "skill", "skills", "eth", "run", "runs"]);
const words = (text: string) => [...new Set((text.toLowerCase().match(/[a-z0-9]{3,}|[\u4e00-\u9fff]+/g) ?? []).filter((w) => !STOP.has(w)))];

export function skillEvidence(skillId: string, runs: RunRow[]): SkillEvidence {
  const mine = runs.filter((r) => r.skill_id === skillId);
  const succeeded = mine.filter((r) => TERMINAL_OK.has(r.status)).length;
  const failedUncharged = mine.filter((r) => r.status === "failed").length;
  const decided = succeeded + failedUncharged;
  const settleMs = mine
    .filter((r) => r.status === "settled" && r.settled_at)
    .map((r) => Date.parse(r.settled_at!) - Date.parse(r.created_at))
    .filter((ms) => Number.isFinite(ms) && ms >= 0)
    .sort((a, b) => a - b);
  return {
    runs: mine.length,
    succeeded,
    failedUncharged,
    successRate: decided ? Math.round((succeeded / decided) * 1000) / 1000 : null,
    paidRuns: mine.filter((r) => r.status === "settled" && !!r.tx_id).length,
    medianSettleMs: settleMs.length ? settleMs[Math.floor(settleMs.length / 2)] : null,
    lastRunAt: mine.reduce<string | null>((a, r) => (!a || r.created_at > a ? r.created_at : a), null),
  };
}

function matchScore(def: SkillDef, task: string): number {
  const haystack = `${def.id} ${def.name} ${def.description} ${def.ens ?? ""}`.toLowerCase();
  return words(task).reduce((score, w) => score + (haystack.includes(w) ? 1 : 0), 0);
}

const hbar = (tinybar: bigint) => Number(tinybar) / 1e8;

export interface RecommendInput { task?: string; skill?: string; runs?: number; baselineTokensPerRun?: number }

/** Rank replay skills for a task using recorded receipts, so the buyer can see the cheapest proven option. */
export function recommend(input: RecommendInput, skills: Iterable<SkillDef>, runs: RunRow[], publicUrl: string, repairs: Map<string, RepairHint | null> = new Map()): Recommendation {
  const task = input.task?.trim() || null;
  const all = [...skills];
  const scored = all.map((def) => ({ def, score: input.skill ? (def.id === input.skill ? 100 : 0) : task ? matchScore(def, task) : 0 }));
  const options = scored
    .filter((s) => s.score > 0)
    .map(({ def, score }): ReplayOption => ({
      kind: "replay",
      skill: def.id,
      name: def.name,
      version: def.version,
      ens: def.ens ?? null,
      endpoint: `${publicUrl}/skills/${def.id}/run`,
      price: { amount: def.priceTinybar, asset: "0.0.0", unit: "tinybar", hbar: hbar(BigInt(def.priceTinybar)) },
      modelTokensPerRun: 0,
      chargedOnlyOnSuccess: true,
      evidence: skillEvidence(def.id, runs),
      matchScore: score,
      repair: repairs.get(def.id) ?? null,
    }))
    // Best match first, then proven reliability, then price.
    .sort((a, b) => b.matchScore - a.matchScore
      || (b.evidence.successRate ?? -1) - (a.evidence.successRate ?? -1)
      || Number(BigInt(a.price.amount) - BigInt(b.price.amount)));

  const best = options[0] ?? null;
  const count = input.runs && Number.isSafeInteger(input.runs) && input.runs > 0 ? input.runs : null;
  const baseline = input.baselineTokensPerRun && Number.isSafeInteger(input.baselineTokensPerRun) && input.baselineTokensPerRun > 0 ? input.baselineTokensPerRun : null;
  const projection = best && count && baseline ? {
    runs: count,
    baselineTokensPerRun: baseline,
    modelTokensAvoided: count * baseline,
    replayCost: { amount: String(BigInt(best.price.amount) * BigInt(count)), unit: "tinybar" as const, hbar: hbar(BigInt(best.price.amount) * BigInt(count)) },
  } : null;

  let reason: string;
  if (!best) reason = "No replay skill matches this task yet.";
  else if (best.evidence.successRate === null) reason = `${best.skill} matches, but has no recorded runs yet; it is only charged when its checks pass.`;
  else reason = `${best.skill} matches with ${Math.round(best.evidence.successRate * 100)}% success over ${best.evidence.succeeded + best.evidence.failedUncharged} recorded runs, uses no model tokens, and failed runs were never charged.`;
  if (best?.repair) reason += ` If it breaks, repair it with ${best.repair.recommendedModel}${best.repair.costPerPassUsd ? ` ($${best.repair.costPerPassUsd} per verified repair in recorded trials)` : " (best pass rate in recorded trials; cost not reported)"}.`;

  return {
    task,
    matched: !!best,
    recommended: best?.skill ?? null,
    reason,
    options,
    projection,
    nextStep: best
      ? `POST ${best.endpoint} with an idempotency-key header; the 402 quote must match the published price.`
      : "Run the task with a model this time. If it repeats, it can be compiled into a replay skill so later runs need no model tokens.",
  };
}

export interface BuyerReport {
  buyer: string;
  totals: { runs: number; succeeded: number; failedUncharged: number; paidTinybar: string; paidHbar: number };
  skills: { skill: string; runs: number; succeeded: number; failedUncharged: number; paidTinybar: string }[];
  projection: null | { baselineTokensPerRun: number; modelTokensAvoided: number };
}

/** Per-buyer spend and savings report built from that buyer's recorded runs. */
export function buyerReport(buyer: string, runs: RunRow[], baselineTokensPerRun?: number): BuyerReport {
  const mine = runs.filter((r) => r.buyer_ref === buyer || r.payer === buyer);
  const bySkill = new Map<string, RunRow[]>();
  for (const r of mine) bySkill.set(r.skill_id, [...(bySkill.get(r.skill_id) ?? []), r]);
  const paid = (rows: RunRow[]) => rows.filter((r) => r.status === "settled" && r.tx_id).reduce((a, r) => a + BigInt(r.price_tinybar), 0n);
  const ok = (rows: RunRow[]) => rows.filter((r) => TERMINAL_OK.has(r.status)).length;
  const failed = (rows: RunRow[]) => rows.filter((r) => r.status === "failed").length;
  const baseline = baselineTokensPerRun && Number.isSafeInteger(baselineTokensPerRun) && baselineTokensPerRun > 0 ? baselineTokensPerRun : null;
  const total = paid(mine);
  return {
    buyer,
    totals: { runs: mine.length, succeeded: ok(mine), failedUncharged: failed(mine), paidTinybar: String(total), paidHbar: hbar(total) },
    skills: [...bySkill].map(([skill, rows]) => ({ skill, runs: rows.length, succeeded: ok(rows), failedUncharged: failed(rows), paidTinybar: String(paid(rows)) })),
    projection: baseline ? { baselineTokensPerRun: baseline, modelTokensAvoided: ok(mine) * baseline } : null,
  };
}
