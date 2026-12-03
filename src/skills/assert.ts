import type { Assertion, AssertionFailure, Item } from "./types.js";

export function checkAssertions(items: Item[], assertions: Assertion[]): AssertionFailure[] {
  const failures: AssertionFailure[] = [];
  for (const a of assertions) {
    switch (a.type) {
      case "minItems":
        if (items.length < a.value) failures.push({ assertion: a, detail: `expected ≥ ${a.value} items, got ${items.length}` });
        break;
      case "nonEmpty": {
        const bad = items.filter((i) => !i[a.field]?.trim()).length;
        if (bad) failures.push({ assertion: a, detail: `${bad} item(s) have an empty "${a.field}"` });
        break;
      }
      case "match": {
        const re = new RegExp(a.pattern);
        const bad = items.filter((i) => !re.test(i[a.field] ?? "")).length;
        if (bad) failures.push({ assertion: a, detail: `${bad} item(s) have "${a.field}" not matching /${a.pattern}/` });
        break;
      }
      case "unique": {
        const seen = new Set(items.map((i) => i[a.field]));
        if (seen.size !== items.length) failures.push({ assertion: a, detail: `"${a.field}" has ${items.length - seen.size} duplicate(s)` });
        break;
      }
    }
  }
  return failures;
}
