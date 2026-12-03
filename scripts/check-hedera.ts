/**
 * 验证 1：Hedera 账户可用 + HCS 公开账本可写。
 * 运行：npm run check:hedera
 */
import { AccountBalanceQuery, AccountId, Client } from "@x402/hedera";
import { TopicCreateTransaction, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import { hashscanAccount, hashscanTopic, optional, parseKey, required } from "../src/env.js";

const agentId = required("AGENT_ACCOUNT_ID");
const agentKey = parseKey(required("AGENT_PRIVATE_KEY"));
const buyerId = optional("BUYER_ACCOUNT_ID");

const client = Client.forTestnet().setOperator(AccountId.fromString(agentId), agentKey);

async function balance(id: string) {
  const b = await new AccountBalanceQuery().setAccountId(AccountId.fromString(id)).execute(client);
  return b.hbars.toString();
}

try {
  console.log(`✅ Agent 账户 ${agentId} 余额：${await balance(agentId)}  ${hashscanAccount(agentId)}`);
  if (buyerId && !buyerId.includes("xxxx")) {
    console.log(`✅ 买家账户 ${buyerId} 余额：${await balance(buyerId)}  ${hashscanAccount(buyerId)}`);
    if (buyerId === agentId) console.warn("⚠️ 买家和 Agent 是同一个账户：比赛规定自己付给自己不算收入，请换一个买家账户。");
  } else {
    console.warn("⚠️ 还没填 BUYER_ACCOUNT_ID（付款测试需要它）");
  }

  let topicId = optional("HCS_TOPIC_ID");
  if (!topicId) {
    const tx = await new TopicCreateTransaction()
      .setTopicMemo("ReplayPay public ledger + receipts")
      .setSubmitKey(agentKey.publicKey)
      .execute(client);
    topicId = (await tx.getReceipt(client)).topicId!.toString();
    console.log(`🆕 已创建 HCS 账本 topic：${topicId}  → 请把它填进 .env 的 HCS_TOPIC_ID`);
  }

  const message = JSON.stringify({ type: "healthcheck", app: "replaypay", at: new Date().toISOString() });
  const submit = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(message).execute(client);
  const receipt = await submit.getReceipt(client);
  console.log(`✅ HCS 写入成功（序号 ${receipt.topicSequenceNumber}）：${hashscanTopic(topicId)}`);
  console.log("\n🎉 验证 1 通过：账户可用、公开账本可写。");
} catch (err) {
  console.error("❌ 验证 1 失败：", err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  client.close();
}
