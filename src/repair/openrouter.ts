import type { ChatMessage } from "./prompt.js";

export const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const DEFAULT_TIMEOUT_MS = 90_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CompletionResult {
  text: string;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Decimal USD string from usage.cost, or null when the provider didn't report it. */
  costUsd: string | null;
  latencyMs: number;
}

export class OpenRouterError extends Error {
  constructor(
    message: string,
    readonly code: "NO_KEY" | "TIMEOUT" | "NETWORK" | "HTTP" | "BAD_RESPONSE",
    readonly status?: number,
    readonly latencyMs?: number,
  ) {
    super(message);
    this.name = "OpenRouterError";
  }
}

export interface CallOptions {
  apiKey?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  url?: string;
}

/** Convert a JSON number to a plain decimal string (no exponent). */
export function toDecimalString(n: unknown): string | null {
  if (typeof n === "string" && /^\d+(\.\d+)?$/.test(n)) return n;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return null;
  if (n === 0) return "0";
  const s = String(n);
  if (!/e/i.test(s)) return s;
  return n.toFixed(20).replace(/\.?0+$/, "");
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function mapUsage(usage: unknown): { promptTokens: number | null; completionTokens: number | null; costUsd: string | null } {
  const u = (usage ?? {}) as Record<string, unknown>;
  return { promptTokens: num(u.prompt_tokens), completionTokens: num(u.completion_tokens), costUsd: u.cost === undefined ? null : toDecimalString(u.cost) };
}

/** Strip anything that looks like a bearer token / API key from text before it is surfaced. */
export function redact(text: string, key?: string): string {
  let out = text;
  if (key) out = out.split(key).join("[redacted]");
  return out.replace(/sk-or-[A-Za-z0-9_-]+/g, "[redacted]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
}

/** One chat completion through OpenRouter. Errors carry short, safe messages only. */
export async function chatCompletion(model: string, messages: ChatMessage[], opts: CallOptions = {}): Promise<CompletionResult> {
  const key = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!key) throw new OpenRouterError("OPENROUTER_API_KEY is not set", "NO_KEY");
  const doFetch = opts.fetch ?? (globalThis.fetch as FetchLike);
  const ctrl = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  let res: Response;
  try {
    res = await doFetch(opts.url ?? OPENROUTER_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-title": "ReplayPay repair bench" },
      body: JSON.stringify({ model, messages, temperature: 0, usage: { include: true } }),
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const latencyMs = Date.now() - started;
    if (ctrl.signal.aborted) throw new OpenRouterError(`request timed out after ${timeoutMs} ms`, "TIMEOUT", undefined, latencyMs);
    const name = err instanceof Error ? err.name : "Error";
    throw new OpenRouterError(`network error (${name})`, "NETWORK", undefined, latencyMs);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  } finally {
    clearTimeout(timer);
  }
  const latencyMs = Date.now() - started;
  const b = (body ?? {}) as Record<string, unknown>;
  if (!res.ok) {
    const apiMsg = typeof (b.error as Record<string, unknown> | undefined)?.message === "string" ? String((b.error as Record<string, unknown>).message) : "";
    const short = redact(apiMsg, key).replace(/\s+/g, " ").slice(0, 160);
    throw new OpenRouterError(`OpenRouter HTTP ${res.status}${short ? `: ${short}` : ""}`, "HTTP", res.status, latencyMs);
  }
  const choice = Array.isArray(b.choices) ? (b.choices[0] as Record<string, unknown> | undefined) : undefined;
  const content = (choice?.message as Record<string, unknown> | undefined)?.content;
  if (typeof content !== "string") throw new OpenRouterError("response had no message content", "BAD_RESPONSE", res.status, latencyMs);
  return { text: content, ...mapUsage(b.usage), latencyMs };
}

/** Public model list (no key needed). Returns the set of model ids. */
export async function listModelIds(doFetch: FetchLike = globalThis.fetch as FetchLike): Promise<Set<string>> {
  const res = await doFetch(OPENROUTER_MODELS_URL);
  if (!res.ok) throw new Error(`model list HTTP ${res.status}`);
  const body = (await res.json()) as { data?: { id?: unknown }[] };
  return new Set((body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string"));
}
