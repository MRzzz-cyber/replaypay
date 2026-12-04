import { test } from "node:test";
import assert from "node:assert/strict";
import { checkQuote, type SkillRecord } from "../src/buyer/index.js";
import { Store } from "../src/db.js";
import { drainOutbox } from "../src/hcs.js";

const record: SkillRecord = { name: "news.skills.replaypay.eth", url: "https://x/run", network: "hedera:testnet", payTo: "0.0.4242", asset: "0.0.0", price: "10000000", source: "ens" };
const quote = { network: "hedera:testnet" as const, payTo: "0.0.4242", asset: "0.0.0", amount: "10000000" };

test("buyer signs only quotes that match the ENS record and the cap", () => {
  assert.equal(checkQuote(quote, record, 50_000_000n), null);
  assert.match(checkQuote({ ...quote, payTo: "0.0.6666" }, record, 50_000_000n)!, /payTo/);
  assert.match(checkQuote({ ...quote, network: "hedera:mainnet" as const }, record, 50_000_000n)!, /network/);
  assert.match(checkQuote({ ...quote, amount: "20000000" }, record, 50_000_000n)!, /published price/);
  assert.match(checkQuote(quote, record, 5_000_000n)!, /cap/);
});

test('buyer rejects malformed or nonpositive quote amounts without throwing and permits discounts', () => {
  for (const amount of ['-1', '0', '', ' 1', '0x10', '1.5', '1e3', '001']) {
    assert.match(checkQuote({ ...quote, amount }, record, 50_000_000n)!, /positive decimal integer/);
  }
  assert.match(checkQuote(quote, { ...record, price: '-10' }, 50_000_000n)!, /published price/);
  assert.match(checkQuote(quote, record, -1n)!, /cap must be positive/);
  assert.equal(checkQuote({ ...quote, amount: '9000000' }, record, 50_000_000n), null);
});

test("outbox: rows are marked sent only after HCS accepts them, failures retry", async () => {
  const store = new Store(":memory:");
  store.enqueue("receipt", { a: 1 }, "run_1");
  store.enqueue("revenue", { amount: "10" }, "run_1");
  let calls = 0;
  const flaky = {
    async publish(msg: string) {
      calls++;
      if (calls === 1) throw new Error("network blip");
      assert.ok(JSON.parse(msg).app === "replaypay");
      return String(100 + calls);
    },
  };
  assert.equal(await drainOutbox(store, flaky), 1, "first row failed, second sent");
  assert.equal(store.pendingOutbox().length, 1);
  assert.equal(await drainOutbox(store, flaky), 1, "retry succeeds");
  assert.equal(store.pendingOutbox().length, 0);
  const rows = store.outboxForRun("run_1");
  assert.ok(rows.every((r) => r.status === "sent" && r.hcs_seq));
});
