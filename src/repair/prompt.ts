import type { Extract, FieldRule, SkillDef } from "../skills/types.js";

export const HTML_CAP = 30_000;

/** Strip scripts, styles, comments, svg and collapse whitespace; cap the length for the prompt. */
export function trimHtml(html: string, cap = HTML_CAP): string {
  const out = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, "")
    .replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, "")
    .replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, "<svg/>")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
  return out.length > cap ? out.slice(0, cap) + "\n<!-- truncated -->" : out;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface RepairContext {
  def: SkillDef;
  html: string;
  pageUrl: string;
  /** Assertion failure details of the current extract on this page. */
  failures?: string[];
}

export function buildRepairPrompt(ctx: RepairContext): ChatMessage[] {
  const { def } = ctx;
  const fields = Object.keys(def.extract.fields);
  const system = [
    "You repair declarative web-scraping extract specs. You never write code.",
    "Reply with ONLY one JSON object (no prose, no markdown fences): the new extract spec.",
  ].join(" ");
  const schema =
    def.extract.type === "html-list"
      ? `{
  "type": "html-list",
  "anchor": string,            // CSS selector matching exactly one element per item (node-html-parser querySelectorAll)
  "climb"?: number,            // parents to climb from the anchor to reach the item's card (stops before a scope containing another anchor)
  "fields": { [name]: {        // one entry per output field, names MUST be exactly: ${fields.join(", ")}
      "selector"?: string,     // CSS selector inside the item scope; omit to read the anchor element itself
      "attr"?: string,         // read this attribute instead of text content
      "match"?: string,        // JS regex; keep only the first match (group 0)
      "absolute"?: boolean,    // resolve relative URLs against the page URL
      "required"?: boolean     // drop the item when this field is empty
  } },
  "limit"?: number
}`
      : `{ "type": "json-list", "path": string, "fields": { [name]: string /* dot path */ }, "limit"?: number }  // field names MUST be exactly: ${fields.join(", ")}`;
  const user = `Skill "${def.id}": ${def.description}

The site changed its markup and the current extract no longer satisfies the checks.

Current (broken) extract:
${JSON.stringify(def.extract, null, 2)}
${ctx.failures?.length ? `\nFailures on the live page:\n- ${ctx.failures.join("\n- ")}\n` : ""}
Checks the new extract must pass (unchanged):
${JSON.stringify(def.assertions, null, 2)}

Item key field (must stay present and stable per item): "${def.key}"
Output field names (exactly these, no more, no fewer): ${fields.map((f) => `"${f}"`).join(", ")}
Keep the same meaning for each field as in the current extract (e.g. "${def.key}" is the item's identifier slug).

Extract type and schema (type must stay "${def.extract.type}"):
${schema}

Page URL: ${ctx.pageUrl}
Current page HTML (scripts/styles stripped):
${trimHtml(ctx.html)}

Return ONLY the JSON object of the new extract.`;
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/** Find the first balanced {...} object in text, respecting strings. */
export function firstJsonObject(text: string): string | null {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        const candidate = text.slice(start, i + 1);
        try {
          JSON.parse(candidate);
          return candidate;
        } catch {
          break; // try the next "{"
        }
      }
    }
  }
  return null;
}

export type ParseResult = { ok: true; extract: Extract } | { ok: false; error: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function checkRegex(p: string, where: string): string | null {
  try {
    new RegExp(p);
    return null;
  } catch {
    return `${where}: invalid regex`;
  }
}

/** Validate that a value is an Extract of the same type with exactly the expected field names. */
export function validateExtractShape(value: unknown, original: Extract): ParseResult {
  if (!isObj(value)) return { ok: false, error: "not a JSON object" };
  // Accept a wrapper like {"extract": {...}}.
  if (!("type" in value) && isObj(value.extract)) value = value.extract;
  const v = value as Record<string, unknown>;
  if (v.type !== original.type) return { ok: false, error: `type must be "${original.type}"` };
  if (!isObj(v.fields)) return { ok: false, error: "fields must be an object" };
  const want = Object.keys(original.fields).sort();
  const got = Object.keys(v.fields).sort();
  if (want.join(",") !== got.join(",")) return { ok: false, error: `fields must be exactly [${want.join(", ")}], got [${got.join(", ")}]` };
  if (v.limit !== undefined && !(Number.isInteger(v.limit) && (v.limit as number) > 0)) return { ok: false, error: "limit must be a positive integer" };

  if (original.type === "html-list") {
    if (typeof v.anchor !== "string" || !v.anchor.trim()) return { ok: false, error: "anchor must be a non-empty string" };
    if (v.climb !== undefined && !(Number.isInteger(v.climb) && (v.climb as number) >= 0 && (v.climb as number) <= 20))
      return { ok: false, error: "climb must be an integer 0..20" };
    const fields: Record<string, FieldRule> = {};
    for (const [name, rule] of Object.entries(v.fields)) {
      if (!isObj(rule)) return { ok: false, error: `fields.${name} must be an object` };
      const out: FieldRule = {};
      for (const [k, val] of Object.entries(rule)) {
        if (k === "selector" || k === "attr" || k === "match") {
          if (typeof val !== "string") return { ok: false, error: `fields.${name}.${k} must be a string` };
          if (k === "match") {
            const bad = checkRegex(val, `fields.${name}.match`);
            if (bad) return { ok: false, error: bad };
          }
          out[k] = val;
        } else if (k === "absolute" || k === "required") {
          if (typeof val !== "boolean") return { ok: false, error: `fields.${name}.${k} must be a boolean` };
          out[k] = val;
        } else return { ok: false, error: `fields.${name}: unknown key "${k}"` };
      }
      fields[name] = out;
    }
    const extract: Extract = { type: "html-list", anchor: v.anchor, fields };
    if (v.climb !== undefined) extract.climb = v.climb as number;
    if (v.limit !== undefined) extract.limit = v.limit as number;
    return { ok: true, extract };
  }

  if (typeof v.path !== "string") return { ok: false, error: "path must be a string" };
  const fields: Record<string, string> = {};
  for (const [name, p] of Object.entries(v.fields)) {
    if (typeof p !== "string") return { ok: false, error: `fields.${name} must be a dot-path string` };
    fields[name] = p;
  }
  const extract: Extract = { type: "json-list", path: v.path, fields };
  if (v.limit !== undefined) extract.limit = v.limit as number;
  return { ok: true, extract };
}

/** Robustly parse a model reply: strips code fences and surrounding prose, then validates the shape. */
export function parseRepairResponse(text: string, original: Extract): ParseResult {
  if (!text || !text.trim()) return { ok: false, error: "empty response" };
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(text);
  const candidates = fenced ? [fenced[1], text] : [text];
  for (const c of candidates) {
    const raw = firstJsonObject(c);
    if (!raw) continue;
    return validateExtractShape(JSON.parse(raw), original);
  }
  return { ok: false, error: "no JSON object found in response" };
}
