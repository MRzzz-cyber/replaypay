import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function loadWorker(generation = 'test-generation') {
  const source = readFileSync('cloudflare/worker.js', 'utf8')
    .replace("import { DurableObject } from 'cloudflare:workers';", '')
    .replace("import { generation } from '../.tmp/cloudflare-generation.mjs';", '')
    .replace('export class ReplayPayContainer', 'class ReplayPayContainer')
    .replace('export default {', 'const worker = {');
  return runInNewContext(source + '\n({ ReplayPayContainer, worker });', {
    DurableObject: class { constructor(public ctx: unknown, public env: unknown) {} },
    Request, Response, URL, AbortSignal, generation,
    scheduler: { wait: async () => undefined },
  });
}

test('new backend generations route to different instances while retaining the shared store', async () => {
  const names: string[] = [];
  const env = { REPLAYPAY: { getByName(name: string) { names.push(name); return { fetch: async () => new Response('ok') }; } } };
  await loadWorker('image-v1').worker.fetch(new Request('https://replaypay.example/health'), env);
  await loadWorker('image-v2').worker.fetch(new Request('https://replaypay.example/health'), env);
  assert.deepEqual(names, ['replaypay-server-image-v1', 'replaypay-server-image-v2']);
});

test('Cloudflare gateway refuses paid traffic when durable storage/secrets are missing', async () => {
  const { ReplayPayContainer } = loadWorker();
  const c = new ReplayPayContainer({}, {});
  const res = await c.fetch(new Request('https://replaypay.example/skills/news/run'));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'DEPLOYMENT_NOT_CONFIGURED');
});

test('Cloudflare gateway shares cold startup and forwards each request once', async () => {
  const { ReplayPayContainer } = loadWorker();
  let starts = 0;
  let forwards = 0;
  const container = {
    running: false, images: { base: 'image-id' },
    start(opts: { env: Record<string, string>; enableInternet: boolean }) {
      starts++;
      assert.equal(opts.env.STORE_BACKEND, 'd1');
      assert.equal(opts.env.CF_ACCOUNT_ID, 'test-only');
      assert.equal(opts.env.CF_D1_DATABASE_ID, 'test-only');
      assert.equal(opts.env.PUBLIC_URL, 'https://replaypay.example');
      assert.equal(opts.enableInternet, true);
      this.running = true;
    },
    monitor() { return new Promise(() => {}); },
    async setInactivityTimeout() {},
    getTcpPort() { return { async fetch(input: Request | string) {
      if (typeof input === 'string') return new Response('{}');
      forwards++;
      assert.equal(input.headers.get('idempotency-key'), 'request-1234');
      assert.equal(new URL(input.url).pathname, '/skills/news/run');
      return Response.json({ ok: true });
    } }; },
  };
  const env = Object.fromEntries(['AGENT_ACCOUNT_ID', 'AGENT_PRIVATE_KEY', 'ADMIN_TOKEN', 'D1_ACCOUNT_ID', 'D1_DATABASE_ID', 'CF_D1_API_TOKEN'].map(k => [k, 'test-only']));
  env.CF_D1_DATABASE_ID = 'invalid-legacy-secret';
  env.CF_ACCOUNT_ID = 'invalid-legacy-secret';
  const c = new ReplayPayContainer({ container }, env);
  const request = () => new Request('https://replaypay.example/skills/news/run', { method: 'POST', headers: { 'idempotency-key': 'request-1234' }, body: '{}' });
  const results = await Promise.all([c.fetch(request()), c.fetch(request())]);
  assert.ok(results.every(r => r.status === 200));
  assert.equal(starts, 1);
  assert.equal(forwards, 2);
});

test('container diagnostic requires the existing admin token before starting a container', async () => {
  const { ReplayPayContainer } = loadWorker();
  const c = new ReplayPayContainer({}, { ADMIN_TOKEN: 'admin-only' });
  const res = await c.fetch(new Request('https://replaypay.example/__replaypay/container-status'));
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('authenticated container diagnostic redacts secrets while public errors omit details', async () => {
  const { ReplayPayContainer } = loadWorker();
  const env = Object.fromEntries(['AGENT_ACCOUNT_ID', 'AGENT_PRIVATE_KEY', 'ADMIN_TOKEN', 'D1_ACCOUNT_ID', 'D1_DATABASE_ID', 'CF_D1_API_TOKEN'].map(k => [k, 'private-value']));
  const container = { running: false, images: { base: 'image-id' }, start() { throw new Error('Startup rejected private-value'); } };
  const c = new ReplayPayContainer({ container }, env);
  const diagnostic = await c.fetch(new Request('https://replaypay.example/__replaypay/container-status', { headers: { 'x-admin-token': 'private-value' } }));
  const body = await diagnostic.json();
  assert.equal(diagnostic.status, 503);
  assert.match(body.detail, /Startup rejected \[REDACTED\]/);
  assert.ok(!JSON.stringify(body).includes('private-value'));
  const res = await c.fetch(new Request('https://replaypay.example/health'));
  assert.equal((await res.json()).detail, undefined);
});

test('container diagnostic captures asynchronous native boot failure', async () => {
  const { ReplayPayContainer } = loadWorker();
  const env = Object.fromEntries(['AGENT_ACCOUNT_ID', 'AGENT_PRIVATE_KEY', 'ADMIN_TOKEN', 'D1_ACCOUNT_ID', 'D1_DATABASE_ID', 'CF_D1_API_TOKEN'].map(k => [k, 'private-value']));
  const container = {
    running: false, images: { base: 'image-id' }, start() { this.running = true; },
    monitor: async () => { throw new Error('Native image boot failed'); },
    async setInactivityTimeout() {},
    getTcpPort: () => ({ fetch: async () => { throw new Error('port unavailable'); } }),
  };
  const c = new ReplayPayContainer({ container }, env);
  const res = await c.fetch(new Request('https://replaypay.example/__replaypay/container-status', { headers: { 'x-admin-token': 'private-value' } }));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).detail, 'Native image boot failed');
});

test('container diagnostic reports authenticated application startup errors from readiness', async () => {
  const { ReplayPayContainer } = loadWorker();
  const env = Object.fromEntries(['AGENT_ACCOUNT_ID', 'AGENT_PRIVATE_KEY', 'ADMIN_TOKEN', 'D1_ACCOUNT_ID', 'D1_DATABASE_ID', 'CF_D1_API_TOKEN'].map(k => [k, 'private-value']));
  const container = {
    running: false, images: { base: 'image-id' }, start() { this.running = true; },
    monitor: () => new Promise(() => {}), async setInactivityTimeout() {},
    getTcpPort: () => ({ fetch: async (_url: string, init: { headers: Record<string, string> }) => {
      assert.equal(init.headers['x-admin-token'], env.ADMIN_TOKEN);
      return Response.json({ ok: false, error: 'STARTUP_FAILED', detail: 'D1 request failed (HTTP 403)' }, { status: 503 });
    } }),
  };
  const c = new ReplayPayContainer({ container }, env);
  const res = await c.fetch(new Request('https://replaypay.example/__replaypay/container-status', { headers: { 'x-admin-token': 'private-value' } }));
  assert.equal((await res.json()).detail, 'D1 request failed (HTTP 403)');
});

test('Cloudflare gateway never retries a paid POST on transport failure', async () => {
  const { ReplayPayContainer } = loadWorker();
  let forwards = 0;
  const container = {
    running: true,
    monitor() { return new Promise(() => {}); },
    async setInactivityTimeout() {},
    getTcpPort() { return { async fetch(input: Request | string) {
      if (typeof input === 'string') return new Response('{}');
      forwards++;
      throw new Error('connection interrupted after forwarding');
    } }; },
  };
  const env = Object.fromEntries(['AGENT_ACCOUNT_ID', 'AGENT_PRIVATE_KEY', 'ADMIN_TOKEN', 'D1_ACCOUNT_ID', 'D1_DATABASE_ID', 'CF_D1_API_TOKEN'].map(k => [k, 'test-only']));
  const c = new ReplayPayContainer({ container }, env);
  const res = await c.fetch(new Request('https://replaypay.example/skills/news/run', { method: 'POST', body: '{}' }));
  assert.equal(res.status, 503);
  assert.equal(forwards, 1);
});
