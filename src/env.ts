import "dotenv/config";
import { PrivateKey } from "@x402/hedera";

// 配置缺失等错误只打印一行中文提示，不刷屏堆栈。
process.on("uncaughtException", (err) => {
  console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value || value.includes("xxxx") || value === "0x...") {
    throw new Error(`缺少配置 ${name}：请在 .env 里填写（参考 .env.example 和 SETUP.md）`);
  }
  return value;
}

export function optional(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

/** Parse a Hedera private key: DER (302...) auto-detected, otherwise per HEDERA_KEY_TYPE. */
export function parseKey(raw: string): PrivateKey {
  const key = raw.trim();
  if (key.startsWith("302")) return PrivateKey.fromStringDer(key);
  const type = optional("HEDERA_KEY_TYPE", "ecdsa").toLowerCase();
  return type === "ed25519" ? PrivateKey.fromStringED25519(key) : PrivateKey.fromStringECDSA(key);
}

export const NETWORK = "hedera:testnet" as const;
export const HBAR = "0.0.0";

export const hashscanTx = (txId: string) => `https://hashscan.io/testnet/transaction/${encodeURIComponent(txId)}`;
export const hashscanTopic = (topicId: string) => `https://hashscan.io/testnet/topic/${topicId}`;
export const hashscanAccount = (id: string) => `https://hashscan.io/testnet/account/${id}`;
