import { checkAssertions } from "../skills/assert.js";
import { extract } from "../skills/extract.js";
import type { Assertion, Extract, Item } from "../skills/types.js";

export interface ValidationResult {
  passed: boolean;
  items: Item[];
  failures: string[];
}

/** Run a candidate extract on the given page body with the skill's ORIGINAL assertions. */
export function validateCandidate(body: string, candidate: Extract, assertions: Assertion[], pageUrl: string): ValidationResult {
  let items: Item[];
  try {
    items = extract(body, candidate, pageUrl);
  } catch (err) {
    return { passed: false, items: [], failures: [`extract threw: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const failures = checkAssertions(items, assertions).map((f) => f.detail);
  // An empty result can never count as a repair, even if the skill declares no minItems check.
  if (!items.length && !failures.length) failures.push("extract returned 0 items");
  return { passed: failures.length === 0, items, failures };
}
