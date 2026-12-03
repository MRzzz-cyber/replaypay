import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Executor } from "./types.js";

const run = promisify(execFile);
const UA = "ReplayPay/0.1 (+https://github.com/MRzzz-cyber/replaypay)";

export interface Fetched {
  body: string;
  status: number;
}

async function httpFetch(url: string, headers: Record<string, string> = {}): Promise<Fetched> {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html,application/json;q=0.9,*/*;q=0.8", ...headers }, signal: AbortSignal.timeout(20_000) });
  return { body: await res.text(), status: res.status };
}

/** agent-browser binary shipped in node_modules (platform specific). */
function agentBrowserBin(): string {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", "agent-browser", "bin");
  const exe = process.platform === "win32" ? "agent-browser-win32-x64.exe" : `agent-browser-${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  return process.env.AGENT_BROWSER_BIN ?? join(root, exe);
}

/**
 * Headless replay with vercel-labs/agent-browser: open → (wait) → read rendered HTML, in an isolated session.
 * Used for pages that render client-side. Requires a working Chrome on the host.
 */
async function browserFetch(url: string, ex: Extract<Executor, { type: "browser" }>): Promise<Fetched> {
  const bin = agentBrowserBin();
  const session = `rp-${randomUUID().slice(0, 8)}`;
  const base = ["--session", session, "--json"];
  try {
    await run(bin, [...base, "open", url], { timeout: 45_000 });
    if (ex.waitFor) await run(bin, [...base, "wait", ex.waitFor], { timeout: 30_000 });
    else if (ex.waitMs) await run(bin, [...base, "wait", String(ex.waitMs)], { timeout: 30_000 });
    const { stdout } = await run(bin, [...base, "get", "html", "html"], { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
    const parsed = JSON.parse(stdout) as { data?: { html?: string; result?: string } | string };
    const html = typeof parsed.data === "string" ? parsed.data : parsed.data?.html ?? parsed.data?.result ?? "";
    return { body: html, status: 200 };
  } finally {
    await run(bin, ["--session", session, "close"], { timeout: 15_000 }).catch(() => undefined);
  }
}

export function fetchPage(url: string, executor: Executor): Promise<Fetched> {
  return executor.type === "browser" ? browserFetch(url, executor) : httpFetch(url, executor.headers);
}
