# ReplayPay

**Web skills AI agents can buy.** ReplayPay turns "do X on website Y" into a verified, replayable web skill. Agents find a skill by its **ENS** name and pay per run with **x402 on Hedera**. Each run returns structured data, a diff against the buyer's last run, and a receipt on **HCS**. A verified replay makes zero model calls, and a failed run costs nothing.

> Built for [ETHGlobal Agentic Markets](https://ethglobal.com/events/agenticmarkets) (Dec 2026). Work in progress.
> Prototype: https://mrzzz-cyber.github.io/replaypay/prototype/

## The problem
- **Repeated exploration is slow and expensive.** An agent working through a site with screenshots needs 20–50 model calls and tens of thousands of tokens for each task, and thousands of agents repeat the same tasks every day.
- **Scrapers break, and keeping them running is hard.** A headless trading or DeFi agent can't babysit a browser, keep per-buyer state, or pay to fix its scraper every time a site gets redesigned.
- **Agents can't sign up and pay.** Scraping APIs need a human with a credit card. Browser clouds bill per hour, so failed runs still cost money.

ReplayPay sells **results, not browser hours**. You pay 0.1 HBAR per run, payment settles only after the replay passes its checks, and a failure returns `422 { charged: false }`.

## Advisor layer: pick the cheapest proven option
Skill marketplaces already exist. ReplayPay adds the layer above them: **for a given task, which way of executing it is cheapest and actually works?** The answer is built from recorded runs, not marketing claims. See [product direction](docs/product.md).

```bash
# rank options for a task; projection only appears when you supply your own model token usage
curl "$URL/recommend?task=latest+hedera+blog+posts&runs=30&baselineTokensPerRun=4000"
# per-buyer report: runs, uncharged failures, HBAR actually paid, model tokens avoided
curl "$URL/report/bot-1?baselineTokensPerRun=4000"
```

Each option reports price, model tokens per run (0 for replay), and evidence: recorded runs, successes, uncharged failures, success rate, and median settlement time. If no skill matches, the advisor says so and suggests running a model now and compiling the task into a replay skill once it repeats.

## How a call works
```
buyer agent
 ① resolve("news.skills.replaypay.eth")        → url · x402.network · payTo · asset · price   (ENS, Sepolia)
 ② POST url  (Idempotency-Key, params)          ← 402 quote
 ③ check terms against ENS; amount ≤ published price and cap → sign locally → retry with payment
 ④ ReplayPay: verify → idempotency lock → deterministic replay (no LLM) → checks → per-buyer diff
      ├─ pass → x402 settles 0.1 ℏ → receipt + revenue queued to HCS   ← 200 { data, diff, receipt }
      └─ fail → no settlement, key released                          ← 422 { ok:false, charged:false }
```

## Stack
| Layer | Choice |
|---|---|
| Discovery | ENSv2 subnames on Sepolia, Universal Resolver reads with `viem`, exact-node publication preflight |
| Payments | `@x402/hedera` + `@x402/express` + `@x402/fetch`, native HBAR, in-process facilitator (agent pays the fee) |
| Receipts and ledger | Hedera Consensus Service via `@hiero-ledger/sdk`, written through a SQLite outbox |
| Execution | Declarative skills (`skills/*.json`): HTTP fetch, or headless [agent-browser](https://github.com/vercel-labs/agent-browser) for client-rendered pages |
| Server | TypeScript, Express 5, `node:sqlite` (runs, per-buyer baselines, HCS outbox) |
| Buyer | 10-line `runSkill()` template, plus a local stdio MCP server exposing one tool: `run_skill` |

Skills are declarative JSON: an anchor selector, scope, fields and checks. A repair can only change that JSON. The server never executes model-generated code.

## Run it
```bash
npm install
cp .env.example .env        # fill in your Hedera testnet account (never commit .env)
npm test                    # engine, diff, idempotency, payment flow, outbox and Cloudflare gateway checks

PAYMENTS=off npm run dev    # local, nothing charged (runs are labelled unpaid-dev)
npm run dev                 # payments on: needs AGENT_ACCOUNT_ID / AGENT_PRIVATE_KEY
```

API:
| Method | Path | |
|---|---|---|
| GET | `/skills`, `/skills/:id` | public listing (price, payTo, ENS name, checks) |
| POST | `/skills/:id/run` | paid via x402; needs `Idempotency-Key`; optional `X-Buyer-Ref` |
| GET | `/runs/:id` | receipt: status, tx, result hash, HCS entries |
| GET | `/ledger` | revenue and costs; builder-funded payments are excluded from revenue |
| GET/POST | `/demo/target`, `/demo/target/admin` | our own page for demos: `break` / `fix` / `tick` / `add` |

Buy a skill (from another terminal or another machine):
```bash
npm run buy -- news.skills.replaypay.eth          # via ENS
npm run buy -- "http://127.0.0.1:4021#target"     # local server, no ENS
```

MCP (Claude Desktop / Cursor), running on the buyer's machine:
```json
{ "mcpServers": { "replaypay": { "command": "npx", "args": ["tsx", "<repo>/src/buyer/mcp.ts"],
  "env": { "BUYER_ACCOUNT_ID": "0.0.x", "BUYER_PRIVATE_KEY": "0x…", "BUYER_MAX_TINYBAR": "50000000" } } } }
```

ENS publication: `npm run ens:records` previews terms from the live backend; `npm run ens:plan` checks Sepolia ownership/resolver and generates unsigned transactions. After registration and review, `npm run ens:publish -- --plan <file> --approve <digest>` explicitly submits and verifies approved records. See [ENS deployment](docs/ens-deployment.md). Actual name registration and a user-controlled Sepolia wallet are still required.

## Cloudflare deployment

Deploy through Workers Builds connected to this GitHub repository, using `npm run deploy:cloudflare` as the deploy command. The Worker routes to a Node 24 Container; D1 persists runs, buyer baselines and the HCS outbox across container restarts. See [deployment steps](docs/cloudflare-deployment.md) for account setup and runtime secrets. The live backend is https://replaypay.zqsanjingshou.workers.dev — [health](https://replaypay.zqsanjingshou.workers.dev/health), [skills](https://replaypay.zqsanjingshou.workers.dev/skills), [ledger](https://replaypay.zqsanjingshou.workers.dev/ledger). Real testnet payment, idempotent replay, 422 without settlement and HCS receipts have passed [cloud verification](docs/cloudflare-verification.md). The current image supports HTTP skills; it does not include Chrome.

## Status
- [x] Skill engine: declarative extract, checks, per-buyer diff. Live skill on hedera.com/blog.
- [x] Server: x402 verify → replay → settle-on-success, idempotency, 422 no-charge, receipts, ledger API
- [x] HCS outbox writer, buyer kit with ENS quote check, stdio MCP
- [x] Fixed Cloudflare HTTPS backend, D1 persistence, real testnet payment, HCS receipts and failure without settlement
- [x] ENSv2 record validation, exact-owner/resolver preflight, DNS-name writes, explicit approval and readback
- [x] Advisor layer: `/recommend` ranks options from recorded runs; `/report/:buyer` shows spend, uncharged failures and tokens avoided
- [ ] Model inference endpoints on the same x402 + receipt flow, compared side by side with replay
- [ ] Register owned ENS names on Sepolia and verify real name-based payment (tooling and full simulation done; waiting for test ETH)
- [ ] Paid self-repair (422 → ROI check → buy a new locator via x402) · dashboard on live data

## Honesty notes
- Receipts are **operator-signed statements anchored on HCS**, not zkTLS proofs.
- Payments from the builder's own accounts (`SELF_ACCOUNTS`) are excluded from reported revenue.

## License
Apache-2.0
