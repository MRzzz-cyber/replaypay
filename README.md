# ReplayPay

**Web skills your agents can buy.** ReplayPay turns "do X on website Y" into a verified, replayable web skill. Agents discover each skill by its **ENS** name, pay per run with **x402 on Hedera**, and get structured results, a diff against their last run, and a receipt anchored on **HCS** — with zero LLM calls on a verified replay.

> Built for [ETHGlobal Agentic Markets](https://ethglobal.com/events/agenticmarkets) (Dec 2026). Work in progress.

## Why
Websites are built for humans. An agent browsing on its own pays for every step: screenshots run about 1–1.5k tokens each, accessibility snapshots run 10⁴–10⁵ tokens per page, and a task takes 20–50 LLM round-trips. Recording a successful trajectory once and replaying it deterministically cuts tokens by more than 90% ([LOOP, arXiv 2605.14237](https://arxiv.org/abs/2605.14237)). ReplayPay turns that replay into a product that any agent can buy without signing up.

## How it works
```
Buyer agent ── resolve ENS (news.skills.replaypay.eth) ──► url · price · payTo · version
            ── POST /skills/news/run ──► HTTP 402 quote (x402 exact, hedera:testnet)
            ── signed payment ──► facilitator settles on Hedera (only if the run succeeds)
ReplayPay   ── deterministic replay (agent-browser flows) + assertions + diff
            ── receipt {source, fetchedAt, resultHash, paymentTx} ──► HCS topic
            ◄── result + diff + receipt
```

| Layer | Tech |
|---|---|
| Discovery / identity | ENS subnames + text records (Sepolia), ENSIP-25 / ERC-8004 (planned) |
| Payments | x402 v2 `exact` on Hedera (`@x402/hedera`), facilitator: x402.org |
| Ledger / receipts | Hedera Consensus Service |
| Browser engine | [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) (snapshots, diff, flow replay); Kernel cloud browsers for live view |

## Status
- [x] PRD — [`PRD.md`](PRD.md) (Chinese)
- [x] UI prototype — [`prototype/index.html`](prototype/index.html)
- [x] Day-1 probes: x402 seller/buyer on Hedera testnet, HCS write, ENS resolution — see [`SETUP.md`](SETUP.md)
- [ ] First live skill + diff
- [ ] ENS skill directory on Sepolia
- [ ] Treasury dashboard with live HCS ledger

## Run the probes
```bash
npm install
cp .env.example .env   # fill in Hedera testnet account (never commit .env)
npm run check:hedera   # account + HCS ledger
npm run create:buyer   # demo buyer account
npm run seller         # terminal A
npm run buyer          # terminal B: pay 0.1 HBAR → result
npm run buyer -- fail  # failed run → not charged
npm run check:ens -- vitalik.eth mainnet
```

## Honesty notes
- Receipts are **operator-signed statements anchored on HCS**, not zkTLS proofs.
- Revenue that the builder funded is excluded from reported revenue.

## License
Apache-2.0
