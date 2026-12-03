import { DurableObject } from 'cloudflare:workers';

const PORT = 4021;
const REQUIRED = ['AGENT_ACCOUNT_ID', 'AGENT_PRIVATE_KEY', 'ADMIN_TOKEN', 'CF_ACCOUNT_ID', 'CF_D1_DATABASE_ID', 'CF_D1_API_TOKEN'];

// Exactly one server instance: D1 holds payment locks, baselines and HCS outbox across restarts.
export class ReplayPayContainer extends DurableObject {
  starting;

  async fetch(request) {
    const missing = REQUIRED.filter(key => !this.env[key]);
    if (missing.length) {
      return Response.json({ ok: false, error: 'DEPLOYMENT_NOT_CONFIGURED', missing }, { status: 503 });
    }
    const origin = new URL(request.url).origin;
    this.starting ??= this.startAndWait(origin).finally(() => { this.starting = undefined; });
    try {
      await this.starting;
      const url = new URL(request.url);
      url.protocol = 'http:';
      url.host = 'container';
      const forwarded = new Request(url, request);
      forwarded.headers.delete('host');
      return await this.ctx.container.getTcpPort(PORT).fetch(forwarded);
    } catch {
      // Do not log exceptions containing runtime environment/secrets.
      return Response.json({ ok: false, error: 'CONTAINER_UNAVAILABLE', retryable: true }, { status: 503 });
    }
  }

  async startAndWait(origin) {
    const container = this.ctx.container;
    if (!container.running) {
      const env = {
        PORT: String(PORT), PUBLIC_URL: origin, PAYMENTS: 'on', FACILITATOR_MODE: 'local',
        STORE_BACKEND: 'd1',
      };
      for (const key of [...REQUIRED, 'HCS_TOPIC_ID', 'SELF_ACCOUNTS', 'HEDERA_KEY_TYPE']) {
        if (this.env[key]) env[key] = this.env[key];
      }
      container.start({ image: container.images.base, instance: 'lite', enableInternet: true, env });
    }
    await container.setInactivityTimeout(10 * 60 * 1000);
    const port = container.getTcpPort(PORT);
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const res = await port.fetch('http://container/health', { signal: AbortSignal.timeout(1000) });
        await res.body?.cancel();
        if (res.ok) return;
      } catch { /* readiness retries never replay a paid request */ }
      await scheduler.wait(200);
    }
    throw new Error('Container startup timed out');
  }
}

export default {
  fetch(request, env) {
    return env.REPLAYPAY.getByName('replaypay-server-v1').fetch(request);
  },
};
