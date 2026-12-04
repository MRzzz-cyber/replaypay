import { test } from "node:test";
import assert from "node:assert/strict";
import { ENS_KEYS, recordFromTexts, validateSkillRecord, type SkillRecord } from "../src/ens/records.js";

const texts = {
  url: "https://skills.example.com/run/news",
  "x402.network": "hedera:testnet",
  "x402.payTo": "0.0.4242",
  "x402.asset": "0.0.0",
  "x402.price": "10000000",
};
const record: SkillRecord = {
  name: "news.skills.replaypay.eth",
  url: texts.url,
  network: texts["x402.network"],
  payTo: texts["x402.payTo"],
  asset: texts["x402.asset"],
  price: texts["x402.price"],
  source: "ens",
};

test("ENS records normalize the name and preserve optional version/schema metadata", () => {
  assert.deepEqual(ENS_KEYS, ["url", "x402.network", "x402.payTo", "x402.asset", "x402.price", "skill.version", "skill.schema"]);
  assert.deepEqual(recordFromTexts("NEWS.skills.ReplayPay.eth", { ...texts, "skill.version": "1.2.3", "skill.schema": '{"type":"object"}' }), {
    ...record,
    version: "1.2.3",
    schema: '{"type":"object"}',
  });
  const minimal = recordFromTexts(record.name, texts);
  assert.equal(minimal.version, undefined);
  assert.equal(minimal.schema, undefined);
  assert.equal(minimal.source, "ens");
});

test("all five core ENS texts are required, including an explicit asset", () => {
  for (const key of ["url", "x402.network", "x402.payTo", "x402.asset", "x402.price"] as const) {
    for (const absent of [undefined, null, ""]) {
      assert.throws(() => recordFromTexts(record.name, { ...texts, [key]: absent }), (error: Error) => {
        assert.match(error.message, /missing ENS text record/);
        assert.ok(error.message.includes(key), `missing error should identify ${key}`);
        return true;
      });
    }
  }
});

test("unsupported networks, nonnumeric accounts and non-HBAR assets are rejected", () => {
  for (const network of ["hedera:mainnet", "eip155:11155111", "networkbad"]) {
    assert.throws(() => recordFromTexts(record.name, { ...texts, "x402.network": network }), /Unsupported skill network/);
  }
  for (const payTo of ["alice.eth", "0.0.abc", "0.4242", "-1.0.4242", "0.0.42 "]) {
    assert.throws(() => validateSkillRecord({ ...record, payTo }), /payTo.*numeric Hedera account ID/);
  }
  assert.throws(() => validateSkillRecord({ ...record, asset: "0.0.123" }), /Unsupported skill asset/);
});

test("prices must be positive canonical integers and remain exact beyond Number precision", () => {
  for (const price of ["0", "-1", "NaN", "nan", "1.5", "01", "+1", "1e6", " 1", "1 ", "Infinity", ""]) {
    assert.throws(() => validateSkillRecord({ ...record, price }), /price.*positive canonical integer/, price);
  }
  const price = "90071992547409931234567890";
  assert.equal(validateSkillRecord({ ...record, price }).price, price);
});

test("ENS requires HTTPS even for loopback, while server HTTP permits only loopback", () => {
  for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "[::1]"]) {
    const url = `http://${host}:8787/run/news`;
    assert.throws(() => validateSkillRecord({ ...record, url }), /HTTPS/);
    assert.equal(validateSkillRecord({ ...record, url, source: "server" }).url, url);
  }
  for (const host of ["example.com", "localhost.example.com", "127.0.0.1.example.com", "192.168.1.1", "[::]"]) {
    assert.throws(() => validateSkillRecord({ ...record, url: `http://${host}/run`, source: "server" }), /loopback/);
  }
});

test("malformed URLs, credentials, fragments and unsupported protocols are rejected", () => {
  for (const url of ["not a URL", "/run/news"]) {
    assert.throws(() => validateSkillRecord({ ...record, url }), /Invalid skill URL/);
  }
  for (const url of ["https://user:password@example.com/run", "https://user@example.com/run", "https://@example.com/run"]) {
    assert.throws(() => validateSkillRecord({ ...record, url }), /credentials/);
  }
  for (const url of ["https://example.com/run#fragment", "https://example.com/run#"]) {
    assert.throws(() => validateSkillRecord({ ...record, url }), /hash fragment/);
  }
  assert.throws(() => validateSkillRecord({ ...record, url: "ftp://example.com/run", source: "server" }), /HTTPS/);
});

test("a valid cloud server record retains its source, name and optional metadata", () => {
  const cloud: SkillRecord = {
    ...record,
    name: "news",
    url: "https://replaypay.example.workers.dev/run/news",
    version: "2026.12",
    schema: "https://example.com/schema.json",
    source: "server",
  };
  assert.strictEqual(validateSkillRecord(cloud), cloud);
  assert.deepEqual(cloud, { ...record, name: "news", url: "https://replaypay.example.workers.dev/run/news", version: "2026.12", schema: "https://example.com/schema.json", source: "server" });
});
