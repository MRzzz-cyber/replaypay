# ETHGlobal 提交表单内容（逐项复制）

> 提交前对照实际完成情况检查：没做完的功能删掉或写成 roadmap。

## Emoji
🔁

## Demo link
https://mrzzz-cyber.github.io/replaypay/prototype/

## Short description（≤100 字符）
Web skills AI agents can buy: learned once, replayed for cents, paid per run via x402 on Hedera.

## Description（≥280 字符）
AI agents browse a website the way a person would, one model call per click, so they burn tokens on the same tasks again and again.

ReplayPay turns "do X on site Y" into a skill: a recorded browser routine with built-in checks. Any agent can replay it in about 2 seconds with zero model calls.

- Find by name: each skill has an ENS name, e.g. news.skills.replaypay.eth
- Pay per run: x402 on Hedera, no account needed
- Only what changed: each result comes with a diff against the buyer's last run
- Fail = free: if the site changed and a check fails, the buyer isn't charged
- On-chain receipts: every run and every payment is logged to Hedera HCS

## How it's made（≥280 字符）
TypeScript + Node.js.

- Payments: @x402/hedera "exact" scheme with the x402.org facilitator. Settlement happens only after the skill succeeds, so failed runs never get charged and we don't need refunds.
- Execution: Vercel's agent-browser records and replays skills, trying the recorded network requests first. We add assertions and per-buyer diffs. Kernel runs the cloud browsers in the live demo.
- Discovery: ENS subnames on Sepolia whose text records hold url, price, payTo and version (read with viem). The buyer checks the 402 quote against ENS before it pays.
- Receipts: Hiero SDK writes run receipts and a revenue/cost ledger to HCS topics.
