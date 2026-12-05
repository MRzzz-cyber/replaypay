#!/usr/bin/env tsx
/**
 * Model-repair benchmark: when a skill's extract breaks on the live page, ask several models
 * (via OpenRouter) for a new declarative extract, validate each locally against the skill's
 * ORIGINAL checks, and recommend the cheapest model per passing repair.
 *
 *   npm run repair -- [--skill target] [--models a,b,c] [--runs 1] [--base URL] [--page URL] [--submit]
 *
 * Env: OPENROUTER_API_KEY (required for model calls), REPAIR_MODELS, ENS_BACKEND_URL, ADMIN_TOKEN (for --submit).
 */
import dotenv from "dotenv";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { formatCost, formatTable, parseArgs, recommend, runTrial, summarize, type TrialDetail } from "../src/repair/bench.js";
import { listModelIds } from "../src/repair/openrouter.js";
import { validateCandidate } from "../src/repair/validate.js";
import { loadSkills } from "../src/skills/registry.js";

dotenv.config({ quiet: true });

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const adminToken = process.env.ADMIN_TOKEN;

  const skills = loadSkills(resolve("skills"));
  const def = skills.get(args.skill);
  if (!def) throw new Error(`unknown skill "${args.skill}" (local skills/: ${[...skills.keys()].join(", ")})`);
  if (def.extract.type !== "html-list") console.warn(`note: skill extract type is ${def.extract.type}; body will be passed as-is`);

  // Skill info from the server (public catalogue); the page URL comes from the local def with {{self}} = base.
  try {
    const info = await fetch(`${args.base}/skills/${args.skill}`);
    if (info.ok) {
      const j = (await info.json()) as { version?: string; output?: { key?: string; fields?: string[] } };
      console.log(`server skill: ${args.skill} v${j.version ?? "?"} key=${j.output?.key ?? "?"} fields=${(j.output?.fields ?? []).join(",")}`);
    } else console.warn(`server ${args.base}/skills/${args.skill} → HTTP ${info.status} (continuing with local def)`);
  } catch {
    console.warn(`server ${args.base} unreachable for skill info (continuing with local def)`);
  }
  const pageUrl = args.page ?? def.url.replace("{{self}}", args.base);
  if (/\{\w+\}/.test(pageUrl)) throw new Error(`page URL has unfilled params: ${pageUrl}; pass --page`);

  // Only benchmark ids that really exist on OpenRouter.
  const known = await listModelIds();
  const missing = args.models.filter((m) => !known.has(m));
  if (missing.length) console.warn(`skipping unknown OpenRouter model id(s): ${missing.join(", ")}`);
  const models = args.models.filter((m) => known.has(m));
  if (!models.length) throw new Error("no valid models to benchmark");

  const res = await fetch(pageUrl, { headers: { "user-agent": "ReplayPay repair-bench" } });
  if (!res.ok) throw new Error(`page ${pageUrl} → HTTP ${res.status}`);
  const html = await res.text();
  console.log(`page: ${pageUrl} (${html.length} chars)`);

  const current = validateCandidate(html, def.extract, def.assertions, pageUrl);
  if (current.passed) {
    console.log(`current extract still PASSES on the live page (${current.items.length} items) — benchmarking anyway.`);
  } else {
    console.log(`current extract FAILS on the live page (${current.items.length} items): ${current.failures.join("; ")}`);
  }

  if (!process.env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not set (add it to .env)");

  const batchId = randomUUID();
  const trials: TrialDetail[] = [];
  for (const model of models) {
    for (let run = 1; run <= args.runs; run++) {
      process.stdout.write(`→ ${model} #${run} … `);
      const t = await runTrial({ def, html, pageUrl, failures: current.failures, model, run });
      console.log(t.passed ? `PASS (${t.items} items)` : `fail${t.error ? `: ${t.error.slice(0, 100)}` : ""}`);
      trials.push(t);
    }
  }

  console.log("\n" + formatTable(trials) + "\n");
  const summary = summarize(trials);
  const best = recommend(trials);
  if (best) {
    console.log(
      `recommendation: ${best.model} — ${best.passes}/${best.runs} passing, ${formatCost(best.costPerPassUsd)} USD per passing run, avg ${best.avgLatencyMs} ms`,
    );
  } else console.log("recommendation: none — no model produced a passing extract");

  const publicTrials = trials.map(({ model, run, passed, items, promptTokens, completionTokens, costUsd, latencyMs, error }) => ({
    model,
    run,
    passed,
    items,
    promptTokens,
    completionTokens,
    costUsd,
    latencyMs,
    ...(error ? { error } : {}),
  }));
  const candidateTrial = best ? trials.find((t) => t.model === best.model && t.passed && t.extract) : undefined;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  mkdirSync(".tmp", { recursive: true });
  const reportPath = join(".tmp", `repair-bench-${ts}.json`);
  const report = {
    batchId,
    skill: args.skill,
    skillVersion: def.version,
    pageUrl,
    base: args.base,
    at: new Date().toISOString(),
    currentExtract: { passed: current.passed, items: current.items.length, failures: current.failures },
    trials,
    summary,
    recommendation: best,
    candidate: candidateTrial ? { model: candidateTrial.model, extract: candidateTrial.extract } : null,
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`report: ${reportPath}`);

  if (args.submit) {
    if (!candidateTrial) throw new Error("--submit: no passing candidate to submit");
    if (!adminToken) throw new Error("--submit needs ADMIN_TOKEN in the environment");
    const url = `${args.base}/admin/skills/${args.skill}/repair`;
    const post = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-token": adminToken },
      body: JSON.stringify({ batchId, trials: publicTrials, candidate: { model: candidateTrial.model, extract: candidateTrial.extract } }),
    });
    let body: Record<string, unknown> = {};
    try {
      body = (await post.json()) as Record<string, unknown>;
    } catch {
      /* non-JSON */
    }
    if (post.status === 200 && body.activated) {
      console.log(`submit: activated=true version=${String(body.version)} items=${String(body.items)}`);
    } else if (post.status === 422) {
      console.log(`submit: activated=false (server re-validation failed): ${JSON.stringify(body.failures ?? []).slice(0, 400)}`);
      process.exitCode = 1;
    } else {
      console.log(`submit: HTTP ${post.status} ${JSON.stringify(body).slice(0, 300)}`);
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error(`repair-bench: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
