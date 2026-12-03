// The 10-line buyer: find a skill by name, pay per run, get data + diff + receipt.
// Run: npx tsx examples/buy-a-skill.ts news.skills.replaypay.eth
//  or: npx tsx examples/buy-a-skill.ts "http://127.0.0.1:4021#target"   (local server, no ENS)
import "dotenv/config";
import { runSkill } from "../src/buyer/index.js";

const target = process.argv[2] ?? "news.skills.replaypay.eth";
const r = await runSkill(target, {}, { accountId: process.env.BUYER_ACCOUNT_ID!, privateKey: process.env.BUYER_PRIVATE_KEY! });
const { data, diff, receipt, error } = r.body as { data?: unknown[]; diff?: unknown; receipt?: unknown; error?: unknown };
console.log({ status: r.status, charged: !!r.settlement?.success, tx: r.settlement?.transaction, items: data?.length, diff, receipt, error });
