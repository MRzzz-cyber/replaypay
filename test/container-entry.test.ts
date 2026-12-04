import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { failureServer, sanitizedStartupMessage } from '../src/container-entry.js';

test('failed container boot refuses business traffic and reveals only redacted details to admin', async () => {
  const env = { ADMIN_TOKEN: 'admin-only', AGENT_PRIVATE_KEY: 'key-only', CF_D1_API_TOKEN: 'd1-only' };
  const server = failureServer(new Error('Failed with key-only and d1-only'), env);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const publicResponse = await fetch(`${base}/skills/news/run`, { method: 'POST' });
    assert.equal(publicResponse.status, 503);
    const publicBody = await publicResponse.json();
    assert.equal(publicBody.charged, false);
    assert.equal(publicBody.detail, undefined);
    const adminResponse = await fetch(`${base}/health`, { headers: { 'x-admin-token': env.ADMIN_TOKEN } });
    const body = await adminResponse.json();
    assert.equal(body.detail, 'Failed with [REDACTED] and [REDACTED]');
    assert.equal(adminResponse.headers.get('cache-control'), 'no-store');
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('container boot diagnostics redact encoded and bearer credentials', () => {
  const message = sanitizedStartupMessage(new Error('Failed abc%2F123 Bearer unknown-secret'), { AGENT_PRIVATE_KEY: 'abc/123' });
  assert.doesNotMatch(message, /abc|unknown-secret/);
});
