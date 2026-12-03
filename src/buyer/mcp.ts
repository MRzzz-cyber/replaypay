#!/usr/bin/env node
/**
 * ReplayPay local MCP server (stdio). Runs on the BUYER's machine; the Hedera key stays in the buyer's .env.
 * One tool: run_skill(ens_name, params) → ENS lookup → 402 quote check → local signature → { data, diff, receipt }.
 *
 * Claude Desktop / Cursor config:
 * { "mcpServers": { "replaypay": { "command": "npx", "args": ["tsx", "<repo>/src/buyer/mcp.ts"],
 *   "env": { "BUYER_ACCOUNT_ID": "0.0.x", "BUYER_PRIVATE_KEY": "0x...", "BUYER_MAX_TINYBAR": "50000000" } } } }
 */
import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { runSkill } from "./index.js";

const server = new McpServer({ name: "replaypay", version: "0.1.0" });

server.registerTool(
  "run_skill",
  {
    title: "Run a ReplayPay web skill",
    description:
      "Buy one run of a verified web skill by its ENS name (e.g. news.skills.replaypay.eth). Pays per run in HBAR via x402 only if the replay succeeds, " +
      "and returns structured data, a diff against your last run, and an on-chain receipt. Failed runs (site changed) cost nothing.",
    inputSchema: {
      ens_name: z.string().describe("Skill ENS name, e.g. news.skills.replaypay.eth"),
      params: z.record(z.string(), z.string()).optional().describe("Skill parameters, e.g. { poolId: '0.0.1234' }"),
    },
  },
  async ({ ens_name, params }) => {
    const accountId = process.env.BUYER_ACCOUNT_ID;
    const privateKey = process.env.BUYER_PRIVATE_KEY;
    if (!accountId || !privateKey) {
      return { isError: true, content: [{ type: "text", text: "Set BUYER_ACCOUNT_ID and BUYER_PRIVATE_KEY in the MCP server env (your own Hedera testnet account)." }] };
    }
    try {
      const r = await runSkill(ens_name, params ?? {}, {
        accountId,
        privateKey,
        maxTinybar: BigInt(process.env.BUYER_MAX_TINYBAR ?? "50000000"),
        keyType: process.env.HEDERA_KEY_TYPE === "ed25519" ? "ed25519" : "ecdsa",
      });
      const summary = { status: r.status, charged: !!r.settlement?.success, settlement: r.settlement, ...((r.body as object) ?? {}) };
      return { isError: !r.ok, content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
    }
  },
);

await server.connect(new StdioServerTransport());
