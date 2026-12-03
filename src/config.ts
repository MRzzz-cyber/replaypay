import { optional } from "./env.js";

export interface Config {
  port: number;
  /** Public base URL (tunnel / deployment). Used in ENS records and the target skill. */
  publicUrl: string;
  /** "on": every run needs an x402 payment. "off": local dev only, runs are marked unpaid. */
  payments: "on" | "off";
  facilitatorMode: "local" | "remote";
  facilitatorUrl: string;
  agentAccountId: string;
  hcsTopicId: string;
  dbPath: string;
  skillsDir: string;
  /** Accounts whose payments are ours (builder top-ups, demo buyer): excluded from external revenue. */
  selfAccounts: Set<string>;
  /** Token for /demo/target admin actions (break / fix / tick). */
  adminToken: string;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const port = Number(optional("PORT", optional("SELLER_PORT", "4021")));
  const agent = optional("AGENT_ACCOUNT_ID");
  const self = new Set(
    [agent, ...optional("SELF_ACCOUNTS").split(",")].map((s) => s.trim()).filter((s) => s && !s.includes("xxxx")),
  );
  return {
    port,
    publicUrl: optional("PUBLIC_URL", `http://127.0.0.1:${port}`).replace(/\/$/, ""),
    payments: optional("PAYMENTS", "on") === "off" ? "off" : "on",
    facilitatorMode: optional("FACILITATOR_MODE", "local") === "remote" ? "remote" : "local",
    facilitatorUrl: optional("FACILITATOR_URL", "https://x402.org/facilitator"),
    agentAccountId: agent.includes("xxxx") ? "" : agent,
    hcsTopicId: optional("HCS_TOPIC_ID"),
    dbPath: optional("DB_PATH", "data/replaypay.db"),
    skillsDir: optional("SKILLS_DIR", "skills"),
    selfAccounts: self,
    adminToken: optional("ADMIN_TOKEN", "change-me"),
    ...overrides,
  };
}
