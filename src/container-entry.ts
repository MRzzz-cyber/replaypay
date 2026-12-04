import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function sanitizedStartupMessage(error: unknown, env: NodeJS.ProcessEnv): string {
  let message = error instanceof Error ? error.message : 'Unknown application startup failure';
  if (error && typeof error === 'object' && 'diagnosticDetail' in error && typeof error.diagnosticDetail === 'string') message += `: ${error.diagnosticDetail}`;
  for (const [key, value] of Object.entries(env)) {
    if (!/SECRET|TOKEN|PRIVATE_KEY/i.test(key) || !value) continue;
    for (const form of [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]) message = message.split(form).join('[REDACTED]');
  }
  return message.replace(/Bearer\s+[^\s"<>]+/gi, 'Bearer [REDACTED]').slice(0, 1200);
}

/** Keep a failed boot observable while refusing all business requests and payment settlement. */
export function failureServer(error: unknown, env: NodeJS.ProcessEnv): Server {
  const detail = sanitizedStartupMessage(error, env);
  return createServer((req, res) => {
    const admin = !!env.ADMIN_TOKEN && req.headers['x-admin-token'] === env.ADMIN_TOKEN;
    res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false, charged: false, error: 'STARTUP_FAILED', ...(admin ? { detail } : {}) }));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await import('./main.js');
  } catch (error) {
    console.error('ReplayPay application startup failed:', sanitizedStartupMessage(error, process.env));
    const server = failureServer(error, process.env);
    server.listen(Number(process.env.PORT ?? '4021'), '0.0.0.0');
    process.on('SIGTERM', () => server.close(() => process.exit(0)));
    process.on('SIGINT', () => server.close(() => process.exit(0)));
  }
}
