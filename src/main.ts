/**
 * ReplayPay server.
 *   npm run dev                 → payments ON (needs AGENT_ACCOUNT_ID / AGENT_PRIVATE_KEY in .env)
 *   PAYMENTS=off npm run dev    → local dev, runs are marked unpaid
 */
import { loadConfig } from "./config.js";
import { Store } from "./db.js";
import { D1Store, d1OptionsFromEnv } from "./d1.js";
import { hcsPublisher, startOutboxWorker } from "./hcs.js";
import { buildFacilitator } from "./payments.js";
import { createApp } from "./server.js";

const cfg = loadConfig();
const d1 = d1OptionsFromEnv();
const store = d1 ? new D1Store(d1) : new Store(cfg.dbPath);
if (store instanceof D1Store) await store.migrate();
const facilitator = cfg.payments === "on" ? buildFacilitator(cfg) : undefined;
const app = createApp({ cfg, store, facilitator });
const publisher = hcsPublisher(cfg.hcsTopicId);
const stopWorker = startOutboxWorker(store, publisher);

const server = app.listen(cfg.port, () => {
  console.log(`🚀 ReplayPay on ${cfg.publicUrl}  (listening :${cfg.port})`);
  console.log(`   payments: ${cfg.payments}${cfg.payments === "on" ? ` · facilitator: ${cfg.facilitatorMode} · payTo ${cfg.agentAccountId}` : " · ⚠️ dev mode, nothing is charged"}`);
  console.log(`   HCS: ${publisher ? `publishing to ${cfg.hcsTopicId}` : "not configured — receipts stay queued in the outbox"}`);
});

const shutdown = () => {
  stopWorker();
  publisher?.close();
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
