/**
 * Print the ENS text records each skill should publish (copy them into app.ens.domains on Sepolia).
 * Run: npm run ens:records
 */
import { loadConfig } from "../src/config.js";
import { loadSkills } from "../src/skills/registry.js";
import { HBAR, NETWORK } from "../src/env.js";

const cfg = loadConfig();
for (const def of loadSkills(cfg.skillsDir).values()) {
  console.log(`\n# ${def.ens ?? `${def.id}.skills.<your-name>.eth`}   (${def.name})`);
  const records: Record<string, string> = {
    url: `${cfg.publicUrl}/skills/${def.id}/run`,
    "x402.network": NETWORK,
    "x402.payTo": cfg.agentAccountId || "<AGENT_ACCOUNT_ID>",
    "x402.asset": HBAR,
    "x402.price": def.priceTinybar,
    "skill.version": def.version,
    "skill.schema": `${cfg.publicUrl}/skills/${def.id}`,
    description: def.description,
  };
  for (const [k, v] of Object.entries(records)) console.log(`${k.padEnd(14)} ${v}`);
}
if (cfg.publicUrl.includes("127.0.0.1")) console.log("\n⚠️ PUBLIC_URL is local. Set it to your tunnel/deployment URL before publishing records.");
