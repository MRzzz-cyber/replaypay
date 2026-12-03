/**
 * 验证 2（买家端）：模拟"别人的 AI"用自己的 Hedera 账户付钱调用 ReplayPay。
 * 运行：npm run buyer           正常付款调用
 *       npm run buyer -- fail   模拟技能失败，验证不扣钱
 */
import { decodePaymentResponseHeader, wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { createClientHederaSigner, AccountBalanceQuery, AccountId, Client } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { HBAR, NETWORK, hashscanTx, optional, parseKey, required } from "../src/env.js";

const buyerId = required("BUYER_ACCOUNT_ID");
const buyerKey = parseKey(required("BUYER_PRIVATE_KEY"));
const sellerUrl = optional("SELLER_URL", "http://localhost:4021");
const fail = process.argv.includes("fail");
// 买家护栏：单次最多愿意付 0.5 HBAR，超过就拒付。
const MAX_TINYBAR = "50000000";

if (buyerId === optional("AGENT_ACCOUNT_ID")) {
  console.warn("⚠️ 买家和 Agent 是同一个账户：这笔不算外部收入，只能当技术测试。");
}

const balanceClient = Client.forTestnet();
const balance = async () =>
  (await new AccountBalanceQuery().setAccountId(AccountId.fromString(buyerId)).execute(balanceClient)).hbars.toString();

const signer = createClientHederaSigner(buyerId, buyerKey, { network: NETWORK });
const fetchWithPay = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: NETWORK, client: new ExactHederaScheme(signer) }],
  spendControls: { allowedAssets: [{ network: NETWORK, asset: HBAR, maxAmountPerPayment: MAX_TINYBAR }] },
});

try {
  const before = await balance();
  console.log(`👛 买家 ${buyerId} 付款前余额：${before}`);
  const url = `${sellerUrl}/skills/demo/run${fail ? "?fail=1" : ""}`;
  console.log(`➡️  调用 ${url}`);
  const res = await fetchWithPay(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  console.log(`⬅️  HTTP ${res.status}`);
  console.log(JSON.stringify(await res.json(), null, 2));

  const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
  if (header) {
    const settle = decodePaymentResponseHeader(header) as { success?: boolean; transaction?: string; transactionId?: string };
    const tx = settle.transaction ?? settle.transactionId;
    console.log(`🧾 结算：${settle.success ? "成功" : "失败"}  ${tx ? hashscanTx(tx) : ""}`);
  } else {
    console.log("🧾 本次没有结算（失败的调用不扣钱）");
  }
  await new Promise((r) => setTimeout(r, 4000)); // 等待余额在节点上更新
  console.log(`👛 买家付款后余额：${await balance()}`);
  console.log(fail ? "\n🎉 失败场景验证完成：请确认余额只少了极少的手续费或没变。" : "\n🎉 验证 2 通过：外部账户付款 → 拿到结果。");
} catch (err) {
  console.error("❌ 验证 2 失败：", err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  balanceClient.close();
}
