/**
 * ReplayPay buyer kit: find a skill by ENS name, check the 402 quote against ENS, pay with x402 on Hedera,
 * and get { data, diff, receipt }. The private key never leaves the buyer's machine.
 */
import { randomUUID } from "node:crypto";
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { decodePaymentResponseHeader, wrapFetchWithPaymentFromConfig, type PaymentRequirements } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

export interface SkillRecord {
  name: string;
  url: string;
  network: string;
  payTo: string;
  asset: string;
  /** Price in the asset's smallest unit (tinybar for HBAR). */
  price: string;
  version?: string;
  schema?: string;
  /** Where the record came from: the ENS name on Sepolia, or a server's /skills listing (local testing only). */
  source: "ens" | "server";
}

/** Text record keys a ReplayPay skill publishes on its ENS name. */
export const ENS_KEYS = ["url", "x402.network", "x402.payTo", "x402.asset", "x402.price", "skill.version", "skill.schema"] as const;

export async function resolveEnsSkill(name: string, rpcUrl = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com"): Promise<SkillRecord> {
  const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl) });
  const ens = normalize(name);
  const values = await Promise.all(ENS_KEYS.map((key) => client.getEnsText({ name: ens, key }).catch(() => null)));
  const r = Object.fromEntries(ENS_KEYS.map((k, i) => [k, values[i] ?? ""])) as Record<(typeof ENS_KEYS)[number], string>;
  const missing = (["url", "x402.network", "x402.payTo", "x402.price"] as const).filter((k) => !r[k]);
  if (missing.length) throw new Error(`${name} is missing ENS text record(s): ${missing.join(", ")}`);
  return { name, url: r.url, network: r["x402.network"], payTo: r["x402.payTo"], asset: r["x402.asset"] || "0.0.0", price: r["x402.price"], version: r["skill.version"] || undefined, schema: r["skill.schema"] || undefined, source: "ens" };
}

/** Local testing without ENS: read the skill's public listing from a ReplayPay server. */
export async function resolveFromServer(baseUrl: string, skillId: string): Promise<SkillRecord> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/skills/${skillId}`);
  if (!res.ok) throw new Error(`server has no skill "${skillId}" (HTTP ${res.status})`);
  const s = (await res.json()) as { ens: string | null; endpoint: string; version: string; price: { amount: string; asset: string }; x402: { network: string; payTo: string } };
  return { name: s.ens ?? skillId, url: s.endpoint, network: s.x402.network, payTo: s.x402.payTo, asset: s.price.asset, price: s.price.amount, version: s.version, source: "server" };
}

/** Why a quote is refused, or null when it matches the record and stays under the buyer's cap. */
export function checkQuote(req: Pick<PaymentRequirements, "network" | "payTo" | "asset" | "amount">, record: SkillRecord, maxAmount: bigint): string | null {
  if (req.network !== record.network) return `network ${req.network} ≠ ${record.network} (from ${record.source})`;
  if (req.payTo !== record.payTo) return `payTo ${req.payTo} ≠ ${record.payTo} (from ${record.source})`;
  if (req.asset !== record.asset) return `asset ${req.asset} ≠ ${record.asset}`;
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
  const record = target.startsWith("http") ? await resolveFromServer(target.split("#")[0], target.split("#")[1] ?? "") : await resolveEnsSkill(target);
  const max = opts.maxTinybar ?? 50_000_000n;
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
