/**
 * 一键创建"演示买家"测试账户：由 Agent 账户出 20 HBAR 开户，并把账户和私钥直接写进 .env。
 * 运行：npm run create:buyer
 * 注意：这个账户只用于技术演示。比赛要求的"外部收入"必须来自别的队伍/别人的钱包。
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { AccountId, Client, Hbar, PrivateKey } from "@x402/hedera";
import { AccountCreateTransaction } from "@hiero-ledger/sdk";
import { hashscanAccount, optional, parseKey, required } from "../src/env.js";

const existing = optional("BUYER_ACCOUNT_ID");
if (existing && !existing.includes("xxxx")) {
  console.log(`ℹ️ .env 里已经有买家账户 ${existing}，不重复创建。`);
  process.exit(0);
}

const agentId = required("AGENT_ACCOUNT_ID");
const client = Client.forTestnet().setOperator(AccountId.fromString(agentId), parseKey(required("AGENT_PRIVATE_KEY")));

try {
  const key = PrivateKey.generateECDSA();
  const tx = await new AccountCreateTransaction()
    .setECDSAKeyWithAlias(key)
    .setInitialBalance(new Hbar(20))
    .execute(client);
  const buyerId = (await tx.getReceipt(client)).accountId!.toString();

  const env = readFileSync(".env", "utf8");
  const cleaned = env
    .split(/\r?\n/)
    .filter((l) => !l.startsWith("BUYER_ACCOUNT_ID=") && !l.startsWith("BUYER_PRIVATE_KEY="))
    .join("\n");
  // 重写 .env：去掉旧的占位行，追加新买家（私钥只写进本地 .env，不打印）。
  writeFileSync(".env", cleaned.trimEnd() + "\n");
  appendFileSync(".env", `BUYER_ACCOUNT_ID=${buyerId}\nBUYER_PRIVATE_KEY=0x${key.toStringRaw()}\n`);

  console.log(`✅ 已创建买家账户 ${buyerId}（20 HBAR），并写入 .env  ${hashscanAccount(buyerId)}`);
} catch (err) {
  console.error("❌ 创建失败：", err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  client.close();
}
