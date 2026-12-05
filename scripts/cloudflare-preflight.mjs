import { fileURLToPath } from 'node:url';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';

export function generateContainerGeneration(root = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const files = ['Dockerfile', 'package.json', 'package-lock.json'];
  const collect = dir => {
    if (!existsSync(join(root, dir))) return;
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) collect(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  // Everything the Dockerfile COPYs: a web UI change in public/ must roll a new container generation.
  collect('src'); collect('skills'); collect('public');
  const hash = createHash('sha256');
  for (const file of files.map(file => file.replaceAll('\\', '/')).sort()) {
    hash.update(file); hash.update('\0');
    hash.update(readFileSync(join(root, file))); hash.update('\0');
  }
  const configPath = join(root, 'wrangler.jsonc');
  if (existsSync(configPath)) {
    const vars = JSON.parse(readFileSync(configPath, 'utf8')).vars ?? {};
    // Only public container configuration participates; never include API tokens or private keys.
    for (const key of ['AGENT_ACCOUNT_ID', 'HCS_TOPIC_ID', 'SELF_ACCOUNTS', 'HEDERA_KEY_TYPE', 'D1_ACCOUNT_ID', 'D1_DATABASE_ID']) {
      hash.update(key); hash.update('\0'); hash.update(String(vars[key] ?? '')); hash.update('\0');
    }
  }
  const generation = hash.digest('hex').slice(0, 16);
  const output = join(root, '.tmp', 'cloudflare-generation.mjs');
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `// Generated from Docker inputs, excluding runtime secrets.\nexport const generation = '${generation}';\n`);
  return generation;
}

export const ACCOUNT_ID = 'eb6d3c23fe2d2334bffb9bc55a67e804';
const transient = new Set([429, 500, 502, 503, 504]);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function safe(value, token) {
  return String(value ?? '').split(token).join('[REDACTED]').replace(/Bearer\s+[^\s"<>]+/gi, 'Bearer [REDACTED]').slice(0, 900);
}

function apiMessages(body, token) {
  const messages = [];
  function add(entry) {
    if (typeof entry === 'string') messages.push(safe(entry, token));
    else if (entry && typeof entry === 'object') {
      const text = entry.message ?? entry.detail ?? (typeof entry.error === 'string' ? entry.error : entry.error?.message);
      if (text != null) messages.push(`[${safe(entry.code ?? 'no-code', token)}] ${safe(text, token)}`);
    }
  }
  for (const key of ['errors', 'messages']) if (Array.isArray(body?.[key])) body[key].forEach(add);
  for (const key of ['error', 'message', 'detail']) add(body?.[key]);
  if (typeof body === 'string') add(body);
  return messages.length ? messages.slice(0, 6) : ['API returned no structured error message.'];
}

/** Use the SAME account and build token as Wrangler; never print credentials or success payloads. */
export async function checkContainers({ token, accountId = ACCOUNT_ID, request = fetch, wait = pause, log = console.log }) {
  if (!token) throw new Error('Build environment is missing CLOUDFLARE_API_TOKEN. Select the build API token in Settings > Builds. Runtime CF_D1_API_TOKEN is unrelated.');
  if (accountId !== ACCOUNT_ID) throw new Error(`Build account mismatch: this repository deploys to ${ACCOUNT_ID}. Check CLOUDFLARE_ACCOUNT_ID in build settings.`);
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/containers/me`;
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await request(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000), redirect: 'error' });
    } catch {
      if (attempt < 2) { await wait(1000 * (attempt + 1)); continue; }
      throw new Error('Cloudflare Containers preflight: network connection failed after 3 attempts; no deployment was attempted.');
    }
    let body;
    try { body = await response.json(); } catch { body = null; }
    if (transient.has(response.status) && attempt < 2) {
      log(`[ReplayPay preflight] Cloudflare HTTP ${response.status}; retrying account check only.`);
      await wait(1000 * (attempt + 1));
      continue;
    }
    const ray = safe(response.headers.get('cf-ray') ?? 'unavailable', token);
    const responseInfo = `cf-ray=${ray}; content-type=${safe(response.headers.get('content-type') ?? 'unavailable', token)}; retry-after=${safe(response.headers.get('retry-after') ?? 'none', token)}`;
    if (!response.ok || body?.success === false) {
      const detail = apiMessages(body, token).join(' | ');
      let hint = '';
      if (/requires?\s+(?:the\s+)?Workers Paid|upgrade your plan/i.test(detail)) hint = 'ROOT CAUSE: this account lacks Workers Paid access to Containers. Enable Workers Paid in this account before retrying; adding token permissions cannot bypass the plan requirement.';
      else if (response.status === 401 || response.status === 403) hint = 'Check the selected BUILD token, its account scope and Containers access; do not change the D1 runtime token.';
      else if (/paid|plan|subscription|billing|enable|onboard|not.*registered|not.*found/i.test(detail)) hint = 'Open Containers in the SAME Cloudflare account and check its onboarding/plan status.';
      else if (transient.has(response.status)) hint = 'Cloudflare is rate limiting or returning a server error; keep this request ID for support.';
      throw new Error(`Cloudflare Containers preflight FAILED: HTTP ${response.status}; ${detail}; ${responseInfo}. ${hint}`);
    }
    if (body?.success !== true || !body?.result || typeof body.result !== 'object') throw new Error(`Cloudflare Containers preflight: unexpected API envelope (HTTP ${response.status}; success flag missing/invalid; cf-ray=${ray}). ${apiMessages(body, token).join(' | ')}`);
    log(`[ReplayPay preflight] Containers account access OK (HTTP ${response.status}; account ${accountId}).`);
    return;
  }
}

export async function main(env = process.env) {
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!token && !env.CI) {
    console.log('[ReplayPay preflight] No build token in this local shell; cloud account access was NOT checked. Wrangler OAuth authentication remains separate.');
    return;
  }
  await checkContainers({ token, accountId: env.CLOUDFLARE_ACCOUNT_ID || ACCOUNT_ID });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(`[ReplayPay preflight] Container generation ${generateContainerGeneration()}`);
  main().catch(error => {
    // Only known, sanitized preflight messages. Do not dump request/response objects or environment.
    console.error(error.message);
    process.exitCode = 1;
  });
}
