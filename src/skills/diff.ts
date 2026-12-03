import type { Diff, Item } from "./types.js";

/** Diff two item lists by a key field. `before === null` means the buyer has no snapshot yet. */
export function diffItems(before: Item[] | null, after: Item[], key: string): Diff {
  if (!before) return { added: after, removed: [], changed: [], unchanged: 0, firstRun: true };
  const prev = new Map(before.map((i) => [i[key], i]));
  const next = new Map(after.map((i) => [i[key], i]));
  const diff: Diff = { added: [], removed: [], changed: [], unchanged: 0, firstRun: false };
  for (const [k, item] of next) {
    const old = prev.get(k);
    if (!old) diff.added.push(item);
    else if (JSON.stringify(old) !== JSON.stringify(item)) diff.changed.push({ key: k, before: old, after: item });
    else diff.unchanged++;
  }
  for (const [k, item] of prev) if (!next.has(k)) diff.removed.push(item);
  return diff;
}
