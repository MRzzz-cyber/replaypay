import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import { x402Facilitator } from "@x402/core/facilitator";
import {
  AccountId,
  Client,
  createHederaPreflightTransfer,
  createHederaSignAndSubmitTransaction,
  createHederaVerifyPayerSignature,
  inspectHederaTransaction,
  type FacilitatorHederaSigner,
} from "@x402/hedera";
import { ExactHederaScheme as HederaFacilitatorScheme } from "@x402/hedera/exact/facilitator";
import { NETWORK, parseKey, required } from "./env.js";
import type { Config } from "./config.js";

/**
 * Facilitator used to verify and settle x402 payments.
 * "local" (default): runs in-process, the agent's own account pays the Hedera network fee — no third-party uptime risk.
 * "remote": the public x402.org facilitator (fee payer 0.0.9185802 on hedera:testnet).
 */
export function buildFacilitator(cfg: Config): FacilitatorClient {
  if (cfg.facilitatorMode === "remote") return new HTTPFacilitatorClient({ url: cfg.facilitatorUrl });
  const feePayer = cfg.agentAccountId || required("AGENT_ACCOUNT_ID");
  const feeKey = parseKey(required("AGENT_PRIVATE_KEY"));
  const signer: FacilitatorHederaSigner = {
    getAddresses: () => [feePayer],
    signAndSubmitTransaction: createHederaSignAndSubmitTransaction(
      () => Client.forTestnet().setOperator(AccountId.fromString(feePayer), feeKey),
      feeKey,
    ),
    verifyPayerSignature: createHederaVerifyPayerSignature(),
    preflightTransfer: createHederaPreflightTransfer(),
  };
  const facilitator = new x402Facilitator().register([NETWORK], new HederaFacilitatorScheme(signer));
  return {
    verify: (p, r) => facilitator.verify(p, r),
    settle: (p, r) => facilitator.settle(p, r),
    getSupported: async () => facilitator.getSupported() as never,
  };
}

/** The account that actually paid: the one debited HBAR in the signed transfer (not the fee payer). */
export function payerFromTransaction(transactionBase64: string | undefined, payTo: string): string | null {
  if (!transactionBase64) return null;
  try {
    const tx = inspectHederaTransaction(transactionBase64);
    const debit = tx.hbarTransfers.find((t) => BigInt(t.amount) < 0n && t.accountId !== payTo);
    return debit?.accountId ?? null;
  } catch {
    return null;
  }
}

/** Decode the payer from a raw PAYMENT-SIGNATURE / X-PAYMENT header (base64 JSON PaymentPayload). */
export function payerFromHeader(header: string | undefined, payTo: string): string | null {
  if (!header) return null;
  try {
    const payload = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { payload?: { transaction?: string } };
    return payerFromTransaction(payload.payload?.transaction, payTo);
  } catch {
    return null;
  }
}
