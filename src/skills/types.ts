/** A field extracted from each item. Declarative only: no model-generated code ever runs. */
export interface FieldRule {
  /** CSS selector inside the item scope. Omit to read the anchor element itself. */
  selector?: string;
  /** Read an attribute instead of text. */
  attr?: string;
  /** Keep only the first regex match of the value (group 0). */
  match?: string;
  /** Resolve relative URLs against the page URL. */
  absolute?: boolean;
  /** Drop the item when this field is empty. */
  required?: boolean;
}

export interface HtmlListExtract {
  type: "html-list";
  /** One element per item (e.g. the item title). */
  anchor: string;
  /** How many parents to climb from the anchor to reach the item's card. */
  climb?: number;
  fields: Record<string, FieldRule>;
  /** Max items returned. */
  limit?: number;
}

export interface JsonListExtract {
  type: "json-list";
  /** Dot path to the array, e.g. "data.items". Empty for a top-level array. */
  path: string;
  /** Output field -> dot path inside each element. */
  fields: Record<string, string>;
  limit?: number;
}

export type Extract = HtmlListExtract | JsonListExtract;

export type Assertion =
  | { type: "minItems"; value: number }
  | { type: "nonEmpty"; field: string }
  | { type: "match"; field: string; pattern: string }
  | { type: "unique"; field: string };

/** How the page is fetched. "http" = plain GET (fast, no browser); "browser" = agent-browser headless replay. */
export type Executor =
  | { type: "http"; headers?: Record<string, string> }
  | { type: "browser"; waitFor?: string; waitMs?: number };

export interface SkillDef {
  id: string;
  version: string;
  name: string;
  description: string;
  /** ENS subname, e.g. news.skills.replaypay.eth */
  ens?: string;
  /** Page the skill reads. May contain {param} placeholders. */
  url: string;
  /** Allowed request params and their validation pattern. */
  params?: Record<string, { pattern: string; required?: boolean; default?: string }>;
  /** Price per successful run in tinybar (1 HBAR = 1e8). */
  priceTinybar: string;
  executor: Executor;
  extract: Extract;
  assertions: Assertion[];
  /** Field that identifies an item across runs (for the diff). */
  key: string;
}

export type Item = Record<string, string>;

export interface Diff {
  added: Item[];
  removed: Item[];
  changed: { key: string; before: Item; after: Item }[];
  unchanged: number;
  /** True when the buyer had no earlier snapshot. */
  firstRun: boolean;
}

export interface AssertionFailure {
  assertion: Assertion;
  detail: string;
}

export type SkillOutcome =
  | { ok: true; items: Item[]; sourceUrl: string; fetchedAt: string; ms: number }
  | { ok: false; code: "ASSERTION_FAILED" | "FETCH_FAILED" | "BAD_PARAMS"; failures: AssertionFailure[]; message: string; sourceUrl: string; ms: number };
