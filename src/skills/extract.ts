import { parse, type HTMLElement } from "node-html-parser";
import type { Extract, FieldRule, HtmlListExtract, Item, JsonListExtract } from "./types.js";

const clean = (s: string) =>
  s
    .replace(/&#8217;|&rsquo;/g, "’")
    .replace(/&#8216;|&lsquo;/g, "‘")
    .replace(/&#8220;|&ldquo;/g, "“")
    .replace(/&#8221;|&rdquo;/g, "”")
    .replace(/&#8211;|&ndash;/g, "–")
    .replace(/&#8212;|&mdash;/g, "—")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function readField(scope: HTMLElement, anchor: HTMLElement, rule: FieldRule, pageUrl: string): string {
  const el = rule.selector ? scope.querySelector(rule.selector) : anchor;
  if (!el) return "";
  let value = rule.attr ? el.getAttribute(rule.attr) ?? "" : el.textContent;
  value = clean(value);
  if (rule.match) value = new RegExp(rule.match).exec(value)?.[0] ?? "";
  if (rule.absolute && value) {
    try {
      value = new URL(value, pageUrl).toString();
    } catch {
      value = "";
    }
  }
  return value;
}

export function extractHtmlList(html: string, spec: HtmlListExtract, pageUrl: string): Item[] {
  const root = parse(html);
  const items: Item[] = [];
  for (const anchor of root.querySelectorAll(spec.anchor)) {
    // Climb to the item's card, but never into a scope that also holds another item's anchor
    // (otherwise one item could borrow a neighbour's link or date).
    let scope: HTMLElement = anchor;
    for (let i = 0; i < (spec.climb ?? 0) && scope.parentNode; i++) {
      const up = scope.parentNode as HTMLElement;
      if (up.querySelectorAll(spec.anchor).length > 1) break;
      scope = up;
    }
    const item: Item = {};
    let keep = true;
    for (const [name, rule] of Object.entries(spec.fields)) {
      item[name] = readField(scope, anchor, rule, pageUrl);
      if (rule.required && !item[name]) keep = false;
    }
    if (keep) items.push(item);
    if (spec.limit && items.length >= spec.limit) break;
  }
  return items;
}

const dig = (obj: unknown, path: string): unknown =>
  path ? path.split(".").reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), obj) : obj;

export function extractJsonList(json: unknown, spec: JsonListExtract): Item[] {
  const list = dig(json, spec.path);
  if (!Array.isArray(list)) return [];
  return list.slice(0, spec.limit ?? list.length).map((el) =>
    Object.fromEntries(Object.entries(spec.fields).map(([name, p]) => [name, String(dig(el, p) ?? "")])),
  );
}

export function extract(body: string, spec: Extract, pageUrl: string): Item[] {
  if (spec.type === "html-list") return extractHtmlList(body, spec, pageUrl);
  return extractJsonList(JSON.parse(body), spec);
}
