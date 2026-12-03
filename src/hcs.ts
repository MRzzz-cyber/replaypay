import { AccountId, Client } from "@x402/hedera";
import { TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import { optional, parseKey } from "./env.js";
import type { StoreApi } from "./db.js";

export interface Publisher {
  publish(message: string): Promise<string>;
}

/** Publishes to the agent's HCS topic. Returns null when the agent account or topic is not configured. */
export function hcsPublisher(topicId: string): (Publisher & { close(): void }) | null {
  const account = optional("AGENT_ACCOUNT_ID");
  const key = optional("AGENT_PRIVATE_KEY");
  if (!topicId || !account || account.includes("xxxx") || !key || key === "0x...") return null;
  const client = Client.forTestnet().setOperator(AccountId.fromString(account), parseKey(key));
  return {
    async publish(message: string) {
      const res = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(message).execute(client);
      const receipt = await res.getReceipt(client);
      return String(receipt.topicSequenceNumber);
    },
    close: () => client.close(),
  };
}

/**
 * Send pending outbox rows to HCS, oldest first. Safe to call repeatedly: a row is marked sent only after
 * the topic accepted it, and failed rows are retried up to 8 times.
 */
export async function drainOutbox(store: StoreApi, publisher: Publisher, limit = 20): Promise<number> {
  let sent = 0;
  for (const row of await store.pendingOutbox(limit)) {
    const message = JSON.stringify({ v: 1, app: "replaypay", kind: row.kind, run: row.run_id, at: row.created_at, ...JSON.parse(row.payload) });
    try {
      const seq = await publisher.publish(message.slice(0, 1024));
      await store.outboxSent(row.id, seq);
      sent++;
    } catch (err) {
      await store.outboxError(row.id, err instanceof Error ? err.message : String(err));
    }
  }
  return sent;
}

export function startOutboxWorker(store: StoreApi, publisher: Publisher | null, everyMs = 4000): () => void {
  if (!publisher) return () => undefined;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await drainOutbox(store, publisher);
    } catch {
      console.error("Outbox drain failed; retrying on the next interval");
    } finally {
      busy = false;
    }
  }, everyMs);
  return () => clearInterval(timer);
}
