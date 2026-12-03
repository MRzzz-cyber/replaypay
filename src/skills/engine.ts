import { createHash } from "node:crypto";
import { checkAssertions } from "./assert.js";
import { fetchPage, type Fetched } from "./executors.js";
import { extract } from "./extract.js";
import type { Executor, Item, SkillDef, SkillOutcome } from "./types.js";

export type PageFetcher = (url: string, executor: Executor) => Promise<Fetched>;

/** Fill {param} placeholders after validating every param against the skill's declared pattern. */
export function buildUrl(def: SkillDef, params: Record<string, unknown> = {}): { url: string } | { error: string } {
  const values: Record<string, string> = {};
  for (const [name, spec] of Object.entries(def.params ?? {})) {
    const raw = params[name] ?? spec.default;
    if (raw == null || raw === "") {
      if (spec.required) return { error: `missing param "${name}"` };
      continue;
    }
    const v = String(raw);
    if (!new RegExp(`^(?:${spec.pattern})$`).test(v)) return { error: `param "${name}" does not match ${spec.pattern}` };
    values[name] = v;
  }
  const unknown = Object.keys(params).filter((k) => !(k in (def.params ?? {})));
  if (unknown.length) return { error: `unknown param(s): ${unknown.join(", ")}` };
  const url = def.url.replace(/\{(\w+)\}/g, (_, k: string) => encodeURIComponent(values[k] ?? ""));
  return { url };
}

/** Deterministic replay: fetch → declarative extract → assertions. No model in the loop. */
export async function runSkill(def: SkillDef, params: Record<string, unknown> = {}, fetcher: PageFetcher = fetchPage): Promise<SkillOutcome> {
  const started = Date.now();
  const built = buildUrl(def, params);
  if ("error" in built) return { ok: false, code: "BAD_PARAMS", failures: [], message: built.error, sourceUrl: def.url, ms: 0 };
  const sourceUrl = built.url;
  let page: Fetched;
  try {
    page = await fetcher(sourceUrl, def.executor);
  } catch (err) {
    return { ok: false, code: "FETCH_FAILED", failures: [], message: err instanceof Error ? err.message : String(err), sourceUrl, ms: Date.now() - started };
  }
  if (page.status >= 400) {
    return { ok: false, code: "FETCH_FAILED", failures: [], message: `source returned HTTP ${page.status}`, sourceUrl, ms: Date.now() - started };
  }
  let items: Item[];
  try {
    items = extract(page.body, def.extract, sourceUrl);
  } catch (err) {
    items = [];
  }
  const failures = checkAssertions(items, def.assertions);
  const ms = Date.now() - started;
  if (failures.length) {
    return { ok: false, code: "ASSERTION_FAILED", failures, message: failures.map((f) => f.detail).join("; "), sourceUrl, ms };
  }
  return { ok: true, items, sourceUrl, fetchedAt: new Date().toISOString(), ms };
}

/** Stable hash of the result, written into the receipt. */
export function resultHash(items: Item[]): string {
  return "sha256:" + createHash("sha256").update(JSON.stringify(items)).digest("hex");
}
