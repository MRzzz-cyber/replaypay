/**
 * 把 Markdown 文档写进 Notion 页面（追加到页面末尾）。
 * 运行：npm run notion -- docs/PRD-团队版.md            正式写入
 *       npm run notion -- docs/PRD-团队版.md --dry-run  只转换、不写入（检查用）
 *       npm run notion -- docs/PRD-团队版.md --replace  先清空页面原有内容再写入
 * 需要 .env：NOTION_TOKEN（集成密钥），NOTION_PAGE_ID（默认是 ReplayPay PRD 页面）
 */
import { readFileSync } from "node:fs";
import { optional, required } from "../src/env.js";

const file = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "docs/PRD-团队版.md";
const dryRun = process.argv.includes("--dry-run");
const replace = process.argv.includes("--replace");
const PAGE = optional("NOTION_PAGE_ID", "42bae8c2855780dd8a5ae7c2a6ad87cc");
const API = "https://api.notion.com/v1";

type Rich = { type: "text"; text: { content: string; link?: { url: string } | null }; annotations?: Record<string, boolean> };
type Block = Record<string, unknown>;

/** Inline markdown → Notion rich text: **bold**, `code`, [text](url), bare URLs. */
function rich(src: string): Rich[] {
  const out: Rich[] = [];
  const re = /(\*\*([^*]+)\*\*)|(`([^`]+)`)|(\[([^\]]+)\]\((https?:[^)]+)\))|(https?:\/\/[^\s)）]+)/g;
  let last = 0;
  const push = (content: string, annotations?: Record<string, boolean>, url?: string) => {
    for (let i = 0; i < content.length; i += 1900) {
      out.push({ type: "text", text: { content: content.slice(i, i + 1900), link: url ? { url } : null }, ...(annotations ? { annotations } : {}) });
    }
  };
  for (const m of src.matchAll(re)) {
    if (m.index! > last) push(src.slice(last, m.index));
    if (m[2]) push(m[2], { bold: true });
    else if (m[4]) push(m[4], { code: true });
    else if (m[6]) push(m[6], {}, m[7]);
    else if (m[8]) push(m[8], {}, m[8]);
    last = m.index! + m[0].length;
  }
  if (last < src.length) push(src.slice(last));
  return out.length ? out : [{ type: "text", text: { content: "" } }];
}

const block = (type: string, text: string, extra: Record<string, unknown> = {}): Block => ({
  object: "block",
  type,
  [type]: { rich_text: rich(text), ...extra },
});

function toBlocks(md: string): Block[] {
  const lines = md.replace(/\r/g, "").split("\n");
  const blocks: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t) continue;
    if (/^---+$/.test(t)) { blocks.push({ object: "block", type: "divider", divider: {} }); continue; }
    const h = /^(#{1,3})\s+(.*)$/.exec(t);
    if (h) { blocks.push(block(`heading_${h[1].length}`, h[2])); continue; }
    if (t.startsWith(">")) {
      const quote: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) quote.push(lines[i++].trim().replace(/^>\s?/, ""));
      i--;
      blocks.push(block("callout", quote.join("\n"), { icon: { type: "emoji", emoji: "💡" }, color: "gray_background" }));
      continue;
    }
    if (t.startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        const r = lines[i++].trim();
        if (!/^\|[\s:|-]+\|$/.test(r)) rows.push(r.slice(1, -1).split("|").map((c) => c.trim()));
      }
      i--;
      const width = Math.max(...rows.map((r) => r.length));
      blocks.push({
        object: "block",
        type: "table",
        table: {
          table_width: width,
          has_column_header: true,
          has_row_header: false,
          children: rows.map((r) => ({
            object: "block",
            type: "table_row",
            table_row: { cells: Array.from({ length: width }, (_, k) => rich(r[k] ?? "")) },
          })),
        },
      });
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(t);
    if (bullet) { blocks.push(block("bulleted_list_item", bullet[1])); continue; }
    const num = /^\d+\.\s+(.*)$/.exec(t);
    if (num) { blocks.push(block("numbered_list_item", num[1])); continue; }
    blocks.push(block("paragraph", t));
  }
  return blocks;
}

async function notion(path: string, method: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${required("NOTION_TOKEN")}`,
      "Notion-Version": "2022-06-28",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Notion ${res.status}: ${json.message ?? JSON.stringify(json)}`);
  return json;
}

const blocks = toBlocks(readFileSync(file, "utf8"));
console.log(`📄 ${file} → ${blocks.length} 个 Notion 块`);
if (dryRun) {
  const count: Record<string, number> = {};
  for (const b of blocks) count[b.type as string] = (count[b.type as string] ?? 0) + 1;
  console.log(count);
  process.exit(0);
}

try {
  if (replace) {
    let cursor: string | undefined;
    let removed = 0;
    do {
      const page = await notion(`/blocks/${PAGE}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`, "GET");
      for (const child of page.results as { id: string }[]) {
        await notion(`/blocks/${child.id}`, "DELETE");
        removed++;
      }
      cursor = (page.has_more ? page.next_cursor : undefined) as string | undefined;
    } while (cursor);
    console.log(`🧹 已清空页面原有的 ${removed} 个块`);
  }
  for (let i = 0; i < blocks.length; i += 90) {
    await notion(`/blocks/${PAGE}/children`, "PATCH", { children: blocks.slice(i, i + 90) });
  }
  console.log(`✅ 已写入 Notion：https://www.notion.so/${PAGE}`);
} catch (err) {
  console.error("❌ 写入失败：", err instanceof Error ? err.message : err);
  console.error("   常见原因：NOTION_TOKEN 不对，或者页面还没在 Connections 里授权给你的集成。");
  process.exitCode = 1;
}
