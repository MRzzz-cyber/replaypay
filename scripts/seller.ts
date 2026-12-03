/**
 * 验证 2（卖家端）：ReplayPay 用 x402 在 Hedera 测试网上收费。
 * 运行：npm run seller   （保持窗口开着，再在另一个窗口运行 npm run buyer）
 *
 * - POST /skills/demo/run        收费 SKILL_PRICE_TINYBAR，返回一个演示结果
 * - POST /skills/demo/run?fail=1 模拟"技能断言失败"：返回 422，验证失败不扣钱
 */
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import { x402Facilitator } from "@x402/core/facilitator";
import { ExactHederaScheme as HederaServerScheme } from "@x402/hedera/exact/server";
import { ExactHederaScheme as HederaFacilitatorScheme } from "@x402/hedera/exact/facilitator";
import {
  createHederaPreflightTransfer,
  createHederaSignAndSubmitTransaction,
  createHederaVerifyPayerSignature,
  AccountId,
  Client,
  type FacilitatorHederaSigner,
} from "@x402/hedera";
import { HBAR, NETWORK, hashscanTx, optional, parseKey, required } from "../src/env.js";

const payTo = required("AGENT_ACCOUNT_ID");
const price = optional("SKILL_PRICE_TINYBAR", "10000000");
const port = Number(optional("SELLER_PORT", "4021"));
const mode = optional("FACILITATOR_MODE", "remote");

function buildFacilitator(): FacilitatorClient {
  if (mode !== "local") {
    const url = optional("FACILITATOR_URL", "https://x402.org/facilitator");
    console.log(`💳 使用远程 facilitator：${url}`);
    return new HTTPFacilitatorClient({ url });
  }
  // 备选：本地 facilitator，由 Agent 账户代付手续费。
  const feeKey = parseKey(required("AGENT_PRIVATE_KEY"));
  const signer: FacilitatorHederaSigner = {
    getAddresses: () => [payTo],
    signAndSubmitTransaction: createHederaSignAndSubmitTransaction(
      () => Client.forTestnet().setOperator(AccountId.fromString(payTo), feeKey),
      feeKey,
    ),
    verifyPayerSignature: createHederaVerifyPayerSignature(),
    preflightTransfer: createHederaPreflightTransfer(),
  };
  const facilitator = new x402Facilitator().register([NETWORK], new HederaFacilitatorScheme(signer));
  console.log("💳 使用本地 facilitator（Agent 账户代付手续费）");
  return {
    verify: (p, r) => facilitator.verify(p, r),
    settle: (p, r) => facilitator.settle(p, r),
    getSupported: async () => facilitator.getSupported() as never,
  };
}

const server = new x402ResourceServer(buildFacilitator()).register(NETWORK, new HederaServerScheme());
server.onAfterSettle(async ({ result }) => {
  const tx = (result as { transaction?: string; transactionId?: string }).transaction ?? (result as { transactionId?: string }).transactionId;
  console.log(`💰 收到付款：${Number(price) / 1e8} HBAR  付款方 ${result.payer ?? "?"}  ${tx ? hashscanTx(tx) : ""}`);
});

const app = express();
app.use(express.json());
app.get("/health", (_req, res) => res.json({ ok: true, app: "replaypay", network: NETWORK, payTo, price }));

app.use(
  paymentMiddleware(
    {
      "POST /skills/demo/run": {
        accepts: [{ scheme: "exact", network: NETWORK, payTo, price: { amount: price, asset: HBAR } }],
        description: "ReplayPay demo skill run (verified, replayable web extraction)",
        mimeType: "application/json",
      },
    },
    server,
  ),
);

app.post("/skills/demo/run", (req, res) => {
  if (req.query.fail === "1") {
    // 断言失败：返回非 2xx，x402 中间件不会结算，买家不会被扣钱。
    res.status(422).json({ status: "failed", reason: "assertion_failed: headlines.length >= 5", charged: false });
    return;
  }
  res.json({
    status: "ok",
    skill: "demo",
    version: "0.0.1",
    fetchedAt: new Date().toISOString(),
    result: { headlines: ["ReplayPay payment loop works", "Paid via x402 on Hedera testnet"] },
  });
});

app.listen(port, () => {
  console.log(`🚀 ReplayPay 卖家已启动：http://localhost:${port}  收款账户 ${payTo}  价格 ${Number(price) / 1e8} HBAR`);
});
