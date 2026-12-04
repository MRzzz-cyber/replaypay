import { DurableObject } from 'cloudflare:workers';
import { generation } from '../.tmp/cloudflare-generation.mjs';

const PORT = 4021;
const REQUIRED = ['AGENT_ACCOUNT_ID', 'AGENT_PRIVATE_KEY', 'ADMIN_TOKEN', 'D1_ACCOUNT_ID', 'D1_DATABASE_ID', 'CF_D1_API_TOKEN'];

function safeContainerError(error, env) {
  let message = String(error?.message ?? 'Unknown container error');
  for (const [key, value] of Object.entries(env)) {
    if (!/KEY|TOKEN/i.test(key) || typeof value !== 'string' || !value) continue;
    for (const form of [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]) {
      message = message.split(form).join('[REDACTED]');
    }
  }
  return message.replace(/Bearer\s+[^\s"<>]+/gi, 'Bearer [REDACTED]').slice(0, 1200);
}

// Exactly one server instance: D1 holds payment locks, baselines and HCS outbox across restarts.
export class ReplayPayContainer extends DurableObject {
  starting;

  async fetch(request) {
    const diagnostic = new URL(request.url).pathname === '/__replaypay/container-status';
    if (diagnostic && (!this.env.ADMIN_TOKEN || request.headers.get('x-admin-token') !== this.env.ADMIN_TOKEN)) {
      return Response.json({ ok: false, error: 'UNAUTHORIZED' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
    }
    const missing = REQUIRED.filter(key => !this.env[key]);
    if (missing.length) {
      return Response.json({ ok: false, error: 'DEPLOYMENT_NOT_CONFIGURED', missing }, { status: 503 });
    }
    const origin = new URL(request.url).origin;
    this.starting ??= this.startAndWait(origin).finally(() => { this.starting = undefined; });
    try {
      await this.starting;
      if (diagnostic) return Response.json({ ok: true, running: this.ctx.container.running }, { headers: { 'Cache-Control': 'no-store' } });
      const url = new URL(request.url);
      url.protocol = 'http:';
      url.host = 'container';
      const forwarded = new Request(url, request);
      forwarded.headers.delete('host');
      return await this.ctx.container.getTcpPort(PORT).fetch(forwarded);
    } catch (error) {
      const detail = safeContainerError(error, this.env);
      if (error?.name === 'ReplayPayStartupError') {
        // The application never became ready: stop its diagnostic-only process so a later
        // attempt can pick up corrected configuration. Never restart a paid request.
        try { await this.ctx.container.destroy(); } catch { /* preserve the original boot error */ }
      }
      console.error('ReplayPay container failure:', detail);
      if (diagnostic) return Response.json({ ok: false, error: 'CONTAINER_UNAVAILABLE', detail }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      return Response.json({ ok: false, error: 'CONTAINER_UNAVAILABLE', retryable: true }, { status: 503 });
    }
  }

  async startAndWait(origin) {
    const container = this.ctx.container;
    let startupExit;
    if (!container.running) {
      const env = {
        PORT: String(PORT), PUBLIC_URL: origin, PAYMENTS: 'on', FACILITATOR_MODE: 'local',
        STORE_BACKEND: 'd1',
        CF_ACCOUNT_ID: this.env.D1_ACCOUNT_ID, CF_D1_DATABASE_ID: this.env.D1_DATABASE_ID,
      };
      for (const key of [...REQUIRED, 'HCS_TOPIC_ID', 'SELF_ACCOUNTS', 'HEDERA_KEY_TYPE']) {
        if (this.env[key]) env[key] = this.env[key];
      }
      container.start({ image: container.images.base, instance: 'lite', enableInternet: true, env });
      // start() only validates options. monitor() reports asynchronous boot/image/process failures.
      startupExit = container.monitor().then(
        () => ({ error: new Error('Container exited before becoming ready') }),
        error => ({ error }),
      );
    }
    await container.setInactivityTimeout(10 * 60 * 1000);
    const port = container.getTcpPort(PORT);
    let finished = false;
    const readiness = async () => {
      for (let attempt = 0; attempt < 100 && !finished; attempt++) {
        try {
          const res = await port.fetch('http://container/health', {
            signal: AbortSignal.timeout(1000), headers: { 'x-admin-token': this.env.ADMIN_TOKEN },
          });
          if (res.ok) { await res.body?.cancel(); return; }
          if (res.status === 503) {
            const boot = await res.json().catch(() => null);
            if (boot?.error === 'STARTUP_FAILED') {
              const error = new Error(boot.detail ?? 'Application failed before listening');
              error.name = 'ReplayPayStartupError';
              throw error;
            }
          } else await res.body?.cancel();
        } catch (error) {
          if (error?.name === 'ReplayPayStartupError') throw error;
          /* readiness retries never replay a paid request */
        }
        await scheduler.wait(200);
      }
      throw new Error('Container startup timed out');
    };
    try {
      await (startupExit ? Promise.race([readiness(), startupExit.then(({ error }) => { throw error; })]) : readiness());
    } finally {
      finished = true;
    }
  }
}

export default {
  fetch(request, env) {
    return env.REPLAYPAY.getByName(`replaypay-server-${generation}`).fetch(request);
  },
};
