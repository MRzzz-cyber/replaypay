import { normalize } from "viem/ens";

/** Text record keys a ReplayPay skill publishes on its ENS name. */
export const ENS_KEYS = ["url", "x402.network", "x402.payTo", "x402.asset", "x402.price", "skill.version", "skill.schema"] as const;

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
  source: "ens" | "server";
}

/** Build and validate a skill from ENS text records without fetching anything. */
export function recordFromTexts(name: string, values: Partial<Record<typeof ENS_KEYS[number], string | null | undefined>>): SkillRecord {
  const normalizedName = normalize(name.trim());
  values = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]));
  const required = ["url", "x402.network", "x402.payTo", "x402.asset", "x402.price"] as const;
  const missing = required.filter((key) => !values[key]);
  if (missing.length) throw new Error(`${normalizedName} is missing ENS text record(s): ${missing.join(", ")}`);

  return validateSkillRecord({
    name: normalizedName,
    url: values.url!,
    network: values["x402.network"]!,
    payTo: values["x402.payTo"]!,
    asset: values["x402.asset"]!,
    price: values["x402.price"]!,
    version: values["skill.version"] || undefined,
    schema: values["skill.schema"] || undefined,
    source: "ens",
  });
}

/** Validate published payment terms, preserving the record and optional metadata. */
export function validateSkillRecord(record: SkillRecord): SkillRecord {
  const inlineSchema = record.schema?.trim().startsWith('{');
  if (inlineSchema) {
    try { JSON.parse(record.schema!); } catch { throw new Error('Invalid inline JSON schema'); }
  }
  for (const [label, value] of [['Skill', record.url], ['Schema', record.schema]] as const) {
    if (label === 'Schema' && (value === undefined || inlineSchema)) continue;
    let url: URL;
    try { url = new URL(value!); } catch { throw new Error(`Invalid ${label.toLowerCase()} URL`); }
    if (url.username || url.password || /^[a-z][a-z\d+.-]*:\/\/[^/?#]*@/i.test(value!)) throw new Error(`${label} URL must not contain credentials`);
    if (value!.includes('#')) throw new Error(`${label} URL must not contain a hash fragment`);
    const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    if (url.protocol !== 'https:' && !(record.source === 'server' && url.protocol === 'http:' && loopback)) throw new Error(`${label} URL must use HTTPS; server HTTP URLs are allowed only on loopback hosts`);
  }
  if (record.network !== "hedera:testnet") {
    throw new Error(`Unsupported skill network: ${record.network}; expected hedera:testnet`);
  }
  if (typeof record.payTo !== "string" || !/^\d+\.\d+\.\d+$/.test(record.payTo)) {
    throw new Error("Skill payTo must be a numeric Hedera account ID (shard.realm.number)");
  }
  if (record.asset !== "0.0.0") throw new Error(`Unsupported skill asset: ${record.asset}; expected 0.0.0 (HBAR)`);
  if (typeof record.price !== "string" || !/^[1-9]\d*$/.test(record.price)) {
    throw new Error("Skill price must be a positive canonical integer in tinybar");
  }
  return record;
}
