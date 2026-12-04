/**
 * ReplayPay buyer kit: find a skill by ENS name, check the 402 quote against ENS, pay with x402 on Hedera,
 * and get { data, diff, receipt }. The private key never leaves the buyer's machine.
 */
import { randomUUID } from "node:crypto";
import { resolveEnsSkill } from '../ens/read.js';
import { validateSkillRecord, type SkillRecord } from '../ens/records.js';
export { resolveEnsSkill } from '../ens/read.js';
export { ENS_KEYS, type SkillRecord } from '../ens/records.js';
import { decodePaymentResponseHeader, wrapFetchWithPaymentFromConfig, type PaymentRequirements } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

/** Local testing without ENS: read the skill's public listing from a ReplayPay server. */
export async function resolveFromServer(baseUrl: string, skillId: string): Promise<SkillRecord> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/skills/${skillId}`);
  if (!res.ok) throw new Error(`server has no skill "${skillId}" (HTTP ${res.status})`);
  const s = (await res.json()) as { ens: string | null; endpoint: string; version: string; price: { amount: string; asset: string }; x402: { network: string; payTo: string } };
  return validateSkillRecord({ name: s.ens ?? skillId, url: s.endpoint, network: s.x402.network, payTo: s.x402.payTo, asset: s.price.asset, price: s.price.amount, version: s.version, source: "server" });
}

/** Why a quote is refused, or null when it matches the record and stays under the buyer's cap. */
export function checkQuote(req: Pick<PaymentRequirements, "network" | "payTo" | "asset" | "amount">, record: SkillRecord, maxAmount: bigint): string | null {
  if (req.network !== record.network) return `network ${req.network} ≠ ${record.network} (from ${record.source})`;
  if (req.payTo !== record.payTo) return `payTo ${req.payTo} ≠ ${record.payTo} (from ${record.source})`;
  if (req.asset !== record.asset) return `asset ${req.asset} ≠ ${record.asset}`;
  if (typeof req.amount !== 'string' || !/^[1-9]\d*$/.test(req.amount)) return 'quote amount must be a positive decimal integer';
  if (!/^[1-9]\d*$/.test(record.price)) return 'published price must be a positive decimal integer';
  if (maxAmount <= 0n) return 'your cap must be positive';
  const amount = BigInt(req.amount);
  if (amount > BigInt(record.price)) return `quote ${req.amount} is above the published price ${record.price}`;
  if (amount > maxAmount) return `quote ${req.amount} is above your cap ${maxAmount}`;
  return null;
}

export interface BuyerOptions {
  accountId: string;
  privateKey: string;
  /** Hard cap per run in tinybar. Default 0.5 HBAR. */
  maxTinybar?: bigint;
  keyType?: "ecdsa" | "ed25519";
  /** Stable name for the diff baseline. Defaults to your Hedera account. */
  buyerRef?: string;
}

export interface RunResult {
  status: number;
  ok: boolean;
  body: unknown;
  settlement: { success?: boolean; transaction?: string } | null;
  record: SkillRecord;
  idempotencyKey: string;
}

export function parseBuyerKey(key: string, type: "ecdsa" | "ed25519" = "ecdsa") {
  if (key.startsWith("302")) return PrivateKey.fromStringDer(key);
  return type === "ed25519" ? PrivateKey.fromStringED25519(key) : PrivateKey.fromStringECDSA(key);
}

/** Resolve → quote check → pay → result. `target` is an ENS name, or "http://server#skillId" for local tests. */
export async function runSkill(target: string, params: Record<string, unknown>, opts: BuyerOptions): Promise<RunResult> {
  const record = /^https?:\/\//i.test(target) ? await resolveFromServer(target.split("#")[0], target.split("#")[1] ?? "") : await resolveEnsSkill(target);
  const max = opts.maxTinybar ?? 50_000_000n;
  if (max <= 0n) throw new Error('Buyer payment cap must be positive');
  const signer = createClientHederaSigner(opts.accountId, parseBuyerKey(opts.privateKey, opts.keyType), { network: "hedera:testnet" });
  let refused: string | null = null;
  const paidFetch = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(signer) }],
    spendControls: { allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: String(max) }] },
    // Only sign quotes that match what the skill published on ENS.
    policies: [
      (_v, reqs) =>
        reqs.filter((r) => {
          const why = checkQuote(r, record, max);
          if (why) refused = why;
          return !why;
        }),
    ],
  });
  const idempotencyKey = randomUUID();
  let res: Response;
  try {
    res = await paidFetch(record.url, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": idempotencyKey, "x-buyer-ref": opts.buyerRef ?? opts.accountId },
      body: JSON.stringify(params ?? {}),
    });
  } catch (err) {
    if (refused) throw new Error(`refused to pay: ${refused}`);
    throw err;
  }
  const header = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
  const body = await res.json().catch(() => null);
  return {
    status: res.status,
    ok: res.ok,
    body,
    settlement: header ? (decodePaymentResponseHeader(header) as { success?: boolean; transaction?: string }) : null,
    record,
    idempotencyKey,
  };
}
