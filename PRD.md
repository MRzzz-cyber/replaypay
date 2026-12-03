# PRD：ReplayPay（暂定名）—— 给 AI Agent 的"网页技能"浏览器

| 项 | 内容 |
|---|---|
| 版本 | v1.0（2026-12-03 17:40，取代 v0.1） |
| 参赛 | ETHGlobal Agentic Markets；**提交截止 12/6 12:00 EST = 北京时间 12/7 01:00** |
| 目标奖项 | Hedera「Most Profitable Agent」（$7k）、ENS「Best Integration of AI Agents with ENSv2」（$5k） |
| 作者 | 主模型 Claude Opus 5.5 + 副模型 GPT-6.2-Sol 联合脑暴，Opus 汇总裁决 |
| 状态 | 待产品负责人（你）确认第 15 节的决策项 |

> **怎么读这份文档**：每节开头的「💬 大白话」是给你看的，后面的细节是给写代码的 AI 和评委看的。

---

## 1. 摘要

💬 **大白话**：AI 在网上办事又慢又贵，因为它每走一步都要"看一遍网页、想一下"。我们做一个浏览器：**AI 第一次学会怎么在某个网站上办一件事，我们就把步骤存成一个"技能"**。之后任何 AI 想办同样的事，**付一点币**就能直接调用这个技能。结果几秒钟就返回，几乎不消耗 AI 的思考费，还附一张公开收据。

**一句话定位**：ReplayPay 是一个自主运营的 Agent。它把网页任务编译成**可重放、可验证、按次付费的技能**，用 **ENS 名字**让其他 Agent 发现，用 **x402 on Hedera** 收费，并把每次执行的收据和收支账本写到 **HCS**。

**我们卖的不是浏览器时长，而是"已经验证过的网页结果"。**

---

## 2. 背景与问题

💬 **大白话**：网页是给人设计的。AI 用网页有三大痛点：费字数、慢、没人管付钱和信任。

### 2.1 Token 成本（有数据）
| 观察方式 | 单页大小 | 来源 |
|---|---|---|
| 截图（1280×800） | Claude 约 1,365 token，GPT 约 1,000 token；**每一步都要一张** | [Roboflow](https://roboflow.com/blog/image-token-cost-vlm) |
| 无障碍快照（Playwright MCP） | Hacker News 首页 18,407 token；Wikipedia 长页约 20 万 token | [68 次实测](https://dev.to/jaehyun_cho_0dff271e0d2e5/browser-mcp-token-cost-68-runs-of-playwright-mcp-vs-chrome-devtools-mcp-and-a-proxy-that-cuts-1ee) |
| 每一步的固定开销 | 在 Claude Code 里，主要成本来自"步数 × 每次请求约 2.3 万 token 的固定开销" | 同上 |

### 2.2 解法有学术证据
| 方法 | 效果 | 来源 |
|---|---|---|
| 录制一次，之后确定性重放 | Token 减少 93.3%–99.98%，延迟降低 8.7 倍 | [LOOP, arXiv 2605.14237](https://arxiv.org/abs/2605.14237) |
| 把流程编译成程序 | 5 步流程跑 500 次，成本从约 $150 降到 < $0.10；零样本编译成功率 80–94% | [Agentic Compilation, arXiv 2604.09718](https://arxiv.org/abs/2604.09718) |

**结论**：**真正省钱的不是"把网页压缩得更小"，而是"不让大模型重复走同一段路"**。这是 ReplayPay 的技术核心。

### 2.3 Agent 不能自己"办会员卡"
Agent 没法注册账号、绑信用卡。x402 把"开户、拿 key、月结"压缩成一次 HTTP 往返。x402 Foundation 于 2026-07 正式成立，有 40 家成员（Coinbase、Cloudflare、Google、Visa 等），**协议原生支持 Hedera**（[文档](https://github.com/x402-foundation/x402/blob/main/docs/core-concepts/network-and-token-support.mdx)）。

---

## 3. 竞品与机会

💬 **大白话**："AI 付币租浏览器"已经有 3 家公司在做了，我们不能再做同样的东西。我们的不同之处是：**卖技能而不是卖时长，放在 Hedera 上结算，用 ENS 让别人找到我们，每次都给收据。**

| 产品 | 做什么 | 支持 x402？ | 和我们的关系 |
|---|---|---|---|
| Kernel | 云浏览器基础设施，估值 6 亿美元 | 未查到 | **我们的上游**，提供浏览器运行时 |
| Browserbase | 云浏览器；Stagehand 有动作缓存 | ✅ Base/Solana 链上的 USDC，$0.12/h | 卖时长；缓存只在开发者自己内部用 |
| Hyperbrowser | 高并发云浏览器 | ✅ $0.10/h 预付 | 卖时长 |
| Browser Use | 开源 agent 框架；workflow-use 能录制和重放 | ✅ Base USDC | 有重放，但**技能不能被别的 agent 发现、按次购买** |
| Anchor | 先规划，再确定性执行 | ✅ 内置 x402 工具 | 买方工具，不是技能市场 |
| vercel-labs/agent-browser | 开源 CLI：无障碍快照 + ref、快照 diff、flow 录制和重放（优先直发请求）、MCP | 否 | **我们的执行引擎**：它解决"单个 agent 怎么省 token"，我们补上"技能怎么被发现、付费、交易、核验" |

（来源见第 16 节；竞品价格多来自 Kernel 写的横评，有立场。）

**机会（空白区）**：
1. **技能作为可交易的商品**：竞品的缓存和重放都只在开发者内部用，**没有一个能被陌生 agent 通过名字发现、按次付费调用的技能**。
2. **Hedera 结算**：已有竞品全在 Base/Solana 上。
3. **ENS 身份**：ENSIP-25 已经定义了 ENS 名与 ERC-8004 注册项的双向绑定（[ENS 博客](https://ens.domains/blog/post/ensip-25)），目前几乎没人在浏览器服务上用。
4. **执行收据**：往届项目 agent-snapshot 做过"抓取历史核验"，但没有和付费、技能版本绑定在一起。

---

## 4. 目标与非目标

### 4.1 目标（按优先级）
| # | 目标 | 衡量标准 |
|---|---|---|
| G1 | 证明"技能重放"比"每次让 AI 重新浏览"便宜得多、快得多 | 同一任务的实测对比表：模型调用次数、token、耗时 |
| G2 | 满足 Hedera 奖的硬性资格 | ≥1 笔**外部**付款收入 + ≥1 笔自身投入的支出，HashScan 可查，账本写在 HCS |
| G3 | 满足 ENS 奖的硬性资格 | 买家**只凭 ENS 名字**就能完成发现和调用；名字在 Sepolia 上能解析；有在线 demo |
| G4 | 演示清晰 | 5 分钟视频 + 能打开的 Dashboard |

### 4.2 非目标（明确不做）
- ❌ 自建浏览器内核或 unikernel（用 Kernel / Playwright）
- ❌ 托管用户账号密码、代登录
- ❌ 让 agent 在浏览器里签链上交易（风险高，放到 Roadmap）
- ❌ zkTLS 零知识证明（3 天做不完，见 11.3）
- ❌ 主网真钱（默认测试网；主网只作为加分项，见第 15 节）
- ❌ 绕过网站反爬或验证码（只选允许自动访问的公开页面）

---

## 5. 用户与场景

| 角色 | 是谁 | 想要什么 |
|---|---|---|
| **买家 Agent**（核心付费方） | 其他参赛队的 AI，例如 Hedera「Smartest DeFi Agent」赛道里做新闻交易、预测市场的队伍 | 便宜、快速、结构化、可信地拿到网页数据 |
| **技能作者**（P1） | 写出技能的开发者，或第一个把任务跑通的 agent | 技能被调用时拿到分成 |
| **运营者**（你） | 部署 ReplayPay 的人 | Agent 自己赚钱、自己付钱，账本好看 |
| **评委** | ETHGlobal 和赞助方评审 | 5 分钟内看懂：有创新、真集成、真交易 |

**核心场景（用户故事）**：
> 另一个参赛队的「新闻交易 Agent」需要每 10 分钟知道某个新闻页的最新头条。它解析 `news.skills.replaypay.eth`，得到调用地址和价格。付 0.1 HBAR 后，**2 秒内**拿到结构化 JSON：标题、链接、时间，以及**和上次相比新增了哪几条**。它自己的模型不需要读任何网页。

**场景选择原则**：数据要是**其他参赛队真正需要、会反复读取**的，比如新闻头条、Hedera 生态公告、DEX 池子信息、治理提案状态，并且来源**允许自动访问**。

---

## 6. 功能调研总表

💬 **大白话**：两个 AI 一共想了 30 多个点子，下表是合并、去重后的结果。**P0 = 必须做，P1 = 有时间再做，P2 = 写进未来规划。**

评分：冲击力（演示时的惊艳程度）和可行性（3 天能否做完）各 1–5 分。提出者 O = Opus，G = GPT。

| # | 功能 | 一句话 | 冲击 | 可行 | 奖项 | 提出 | 优先级 |
|---|---|---|:-:|:-:|:-:|:-:|:-:|
| F1 | **技能编译与重放** | 一次成功的浏览轨迹被固化为带断言的确定性步骤，复购不调用大模型 | 5 | 4 | H | O+G | **P0** |
| F2 | **字段 diff** | 只返回和上次相比变化的字段 | 4 | 5 | H | G | **P0** |
| F3 | **x402 按次收费（Hedera）** | 每次执行技能收固定价格 | 5 | 4 | H | O+G | **P0** |
| F4 | **ENS 技能目录** | `xxx.skills.<名>.eth` 解析出端点、价格、版本、收款账户 | 5 | 4 | E+H | O+G | **P0** |
| F5 | **执行收据 + HCS 账本** | 收据记录来源 URL、时间、结果哈希、付款交易 ID；收支流水写进 HCS | 4 | 5 | H | O+G | **P0** |
| F6 | **自付投入** | Agent 自己付推理、数据或其他 agent 的费用 | 4 | 3 | H | O+G | **P0** |
| F7 | **失败回执（断言失败就退出）** | 网页改版时明确返回"失败在哪一步"，**不拿旧数据充当新数据**，并且不收费 | 4 | 4 | H | G | **P0** |
| F8 | **Dashboard** | 实时显示收支、技能、调用记录、收据和 HashScan 链接 | 4 | 4 | H+E | O | **P0** |
| F9 | 语义快照（无障碍树压缩 + 稳定 ID） | 首次学习技能时，给 AI 看的精简网页 | 4 | 4 | H | O+G | P1（学习阶段用到） |
| F10 | AI 自动学技能（explore 模式） | 买家用自然语言提一个新任务，AI 浏览并生成技能 | 5 | 2 | H | O | P1 |
| F11 | 自修复 | 重放失败时，让 AI 修复那一步，再重新编译 | 5 | 3 | H | O | P1 |
| F12 | 动态定价 / 优雅降级 | 按利用率和资金跑道调价；余额低时只保留便宜的服务 | 4 | 4 | H | O+G | P1 |
| F13 | 作者分账 | 每次调用自动把 x% 转给技能作者 | 5 | 3 | H+E | O+G | P1 |
| F14 | 版本固定 | 稳定名指向最新版，买家也可以锁定某个版本 | 4 | 3 | E | G | P1 |
| F15 | ENSIP-25 + ERC-8004 绑定 | ENS 名和链上 agent 注册表双向绑定 | 4 | 3 | E+H | 调研 | P1 |
| F16 | 买家 SDK：报价核对 | 买家客户端用 ENS 记录核对 402 报价的收款方、网络和价格，不一致就拒付 | 5 | 4 | E+H | G | P1 |
| F17 | Live View 观看 | Dashboard 嵌入正在执行的浏览器画面 | 4 | 4 | — | O | P1 |
| F18 | 子名舰队 | 每个技能一个子名，由主 agent 创建或回收 | 4 | 3 | E | O | P1（和 F4 一起做一部分） |
| F19 | 网页变动订阅 | 条件满足时才推送并收费，把定期轮询变成按事件付费 | 4 | 3 | H | G | P2 |
| F20 | 技能悬赏 | 买家悬赏一个技能，作者交付后领取 | 4 | 2 | H | G | P2 |
| F21 | 多来源交叉核对 | 同一字段从多个来源比对，冲突时标记出来 | 4 | 4 | H | G | P2 |
| F22 | zkFetch 证明 | 对静态 JSON/HTML 数据源附上零知识证明 | 5 | 2 | — | 调研 | P2 |
| F23 | Web Bot Auth 签名 | 浏览器请求带签名，网站能识别是我们的 agent | 4 | 2 | — | O | P2 |
| F24 | Agent 钱包 + 交易预演 | 浏览器里安全地签 dApp 交易 | 5 | 2 | U | G | P2（可复用你的 agent-wallet） |
| F25 | 付费人工接管 | 遇到验证码时，按分钟付费请真人帮忙 | 5 | 2 | H | G | P2 |
| F26 | 站主价目表 / 站主分成 | 网站声明允许 agent 访问的范围和价格，agent 付费给网站 | 4 | 3 | H | G | P2 |
| F27 | WebMCP / llms.txt 优先路由 | 网站提供了 agent 接口就直接用，不走渲染 | 3 | 4 | — | O+G | P2 |
| F28 | 预测市场事件包 | 出售带来源和时间的结构化事件数据 | 5 | 3 | H | G | P2（可作为 P0 的演示数据题材） |

---

## 7. MVP 范围（P0）详细需求

💬 **大白话**：只做 8 件事，每件都要做扎实。

### F1 技能编译与重放
- **技能 = 一个 JSON 文件**，包含：目标 URL、步骤列表（打开、点击、输入、等待、提取）、提取字段的 schema、**断言**（例如"标题不能为空"、"至少 5 条"）、版本号、作者。
- MVP 阶段：技能由**我们用 AI 辅助人工编写和录制**，先做 **2–3 个**（见 15.3）。不依赖 F10 自动学习。
- 执行时**不调用大模型**，纯确定性执行。
- **验收**：同一技能连续执行 10 次，成功率 ≥ 9/10，平均耗时 < 5 秒（不含支付）。

### F2 字段 diff
- 每个买家 + 技能保存上一次的结果，下一次只返回 `added / removed / changed`。
- **验收**：在可控演示页上改一个字段，diff 能准确反映这一处变化。

### F3 x402 收费（Hedera）
- 使用 `@x402/hedera` 的 `exact` 方案、`hedera:testnet` 网络、HBAR 或测试 USDC（`0.0.429274`）。
- Facilitator 首选 x402.org 默认测试网 facilitator；备选 [amnt 社区 facilitator](https://amnt.io/facilitators/hedera-x402-facilitator)，或用官方包自己部署一个。
- **按任务 ID 做幂等**：同一个付款只执行一次，不会重复收费。
- **先付款、再执行；执行失败（断言没通过）就自动退款**（F7）。
- **验收**：一个独立钱包完成付款 → 执行 → 返回结果，HashScan 上能查到这笔交易。

### F4 ENS 技能目录
- 在 Sepolia 上注册主名（如 `replaypay.eth`，以实际注册结果为准），每个技能一个子名（如 `news.skills.replaypay.eth`）。
- Text records（键名草案）：
  | key | 示例值 |
  |---|---|
  | `url` | `https://<部署地址>/skills/news` |
  | `description` | 某新闻站头条（结构化 + diff） |
  | `x402.network` | `hedera:testnet` |
  | `x402.payTo` | `0.0.xxxxx` |
  | `x402.asset` / `x402.price` | `0.0.0` / `10000000`（tinybar，即 0.1 HBAR） |
  | `skill.version` | `1.0.0` |
  | `skill.schema` | 输出字段的 schema 链接 |
- **买家 demo 客户端只配置 ENS 名字**，其他一律从链上解析，**不能写死**。
- **验收**：改一条 ENS 记录（例如版本号或端点）后，买家下一次调用能自动拿到新值。

### F5 执行收据 + HCS 账本
- 每次执行生成一张收据：`{runId, skill, version, sourceUrl, fetchedAt, resultHash, paymentTxId, status}`，用 agent 自己的密钥签名，并把摘要写进 HCS topic。
- 收支流水单独一个 HCS topic：`{type: revenue|cost, amount, asset, counterparty, txId, runId, memo}`。
- **措辞要求**：收据是"运营方签名的执行声明"，**不能说成**"零知识证明"或"可验证计算"。
- **验收**：Dashboard 上每条记录都能点进 HashScan 或 mirror node 查到。

### F6 自付投入（候选方案，D1 验证后选定）
| 方案 | 说明 | 风险 |
|---|---|---|
| A. 付费调用其他参赛队的 x402 服务（Hedera 上） | 最符合"agent 经济"的叙事，也满足"和其他队交易"的加分项 | 依赖别的队伍 |
| B. 付费调用 Hedera 上的 x402 推理或数据服务 | 自然：自修复或学习时需要推理 | 不确定有没有现成服务 |
| C. 付技能作者分成（作者不是我们自己） | 和 F13 合并 | 作者必须是外部人员，否则不算 |
- 链下成本（Kernel 美元账单、LLM API）**照实记入账本**，按汇率折算并标记为"链下"。

### F7 失败回执
- 任何断言失败：返回 `status: failed`、失败在哪一步、截图哈希，**不返回旧数据**，并**自动退款**（或者设计成"先验证、执行成功再结算"，取决于 x402 流程的验证结果）。
- **验收**：故意改坏演示页，买家收到明确的失败回执，账本里出现一条对应的退款或未收费记录。

### F8 Dashboard
- 一个页面显示：余额、收入、支出、净利润；技能列表（ENS 名、价格、成功率、调用次数）；最近调用（买家账户、结果、收据、HashScan 链接）；token 和耗时对比表（G1）。
- **验收**：部署在公网，评委能直接打开，数据是实时的。

---

## 8. 系统架构

💬 **大白话**：买家通过 ENS 找到我们，付钱，我们的浏览器按"技能"跑一遍，把结果、收据还给买家，同时把账记到区块链上。

```
 买家 Agent（外部队伍 / 我们的 demo 买家）
   │ ① 解析 ENS：news.skills.replaypay.eth → url / 价格 / payTo / 版本
   │ ② POST /skills/news/run  ──▶ ③ HTTP 402 报价
   │ ④ 签名付款（x402 exact, hedera:testnet）
   ▼
┌──────────────────────── ReplayPay 服务（Node.js / TypeScript）────────────────────────┐
│ x402 网关 ── verify/settle ──▶ Facilitator ──▶ Hedera（转账）                          │
│ 技能注册表（JSON 技能文件 + 版本）                                                      │
│ 执行引擎：确定性重放 + 断言 + diff ──CDP──▶ 浏览器运行时（Kernel 云 / 本地 Playwright） │
│ 收据服务：签名 → HCS 收据 topic                                                         │
│ 财务模块：账本 → HCS 账本 topic；自付投入（F6）；动态定价（P1）                          │
│ Dashboard API                                                                           │
└────────────────────────────────────────────────────────────────────────────────────────┘
   ⑤ 返回：结构化结果 + diff + 收据 + 付款交易 ID
```

**技术选型**
| 层 | 选型 | 理由 |
|---|---|---|
| 语言 | TypeScript / Node 24（本机已装） | x402、Hedera SDK、viem、Playwright、Kernel SDK 都优先支持 TypeScript |
| 浏览器引擎 | **vercel-labs/agent-browser**（v0.45，Apache-2.0）为首选；Playwright 作为备选 | 自带无障碍快照（@ref）、`diff snapshot`、`--capture flow` + `flow save/run`（录制 → 优先直发请求 → 回退到重放）、`batch`、录屏、`--allowed-domains`、动作策略；原生支持 `-p kernel`。**F1、F2、F9 的底层不用自己写** |
| 浏览器运行时 | 开发用本机 Chrome；演示用 Kernel（`-p kernel`，有 Live View） | 本机没有 Docker，不跑 kernel-images |
| 支付 | `@x402/hedera`（v2.33） | 官方实现 |
| 链上记账 | `@hiero-ledger/sdk`（HCS） | 和 x402 包同一套 SDK |
| ENS | viem（读取）+ ENS App（注册） | 读取简单；注册用官方网页手动完成 |
| 前端 | Next.js 或原生 HTML | 部署到 Vercel 等平台，满足"在线 demo" |
| 存储 | SQLite / JSON 文件 | 黑客松够用 |

**API 草案**
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/skills` | 技能列表（免费） |
| POST | `/skills/:id/run` | 执行技能（x402 收费），body 里带 `buyerRef` 用于计算 diff |
| GET | `/runs/:runId` | 查询执行结果和收据（幂等查询，免费） |
| GET | `/ledger` | 公开账本 |
| POST | `/explore` | P1：用自然语言学一个新技能 |

---

## 9. 经济模型

💬 **大白话**：一次技能调用收 0.1 个币。我们的成本主要是浏览器跑几秒钟的钱，几乎为零，所以利润率很高。真正的成本是"第一次学技能"，这部分摊在之后每一次调用里。

| 项 | 估算 | 说明 |
|---|---|---|
| 售价 | 0.1 HBAR / 次（测试网，可调） | 写在 ENS 记录里，可以动态调整 |
| 浏览器成本 | Kernel headless 约 $0.06/h，单次约 5 秒，约 $0.0001 | 本地 Playwright 为 0 |
| 推理成本 | 重放时为 0；自修复或学习时才产生 | 这正是核心卖点 |
| 链上成本 | HCS 消息和转账手续费（极低） | 由 facilitator 代付转账手续费 |
| 技能作者分成（P1） | 售价的 20–30% | 激励更多人贡献技能 |

**买家为什么愿意付钱**：买家自己去浏览，一次要几十次模型调用、几万 token；调用我们的技能，只要一笔小额付款、零 token。**售价 < 买家自己浏览的成本 ≪ 我们的边际成本**，三方都划算。

**动态定价（P1）**：`价格 = 基础价 × f(并发利用率) × g(资金跑道)`。余额低于阈值时，暂停自修复和学习这类高成本功能，只保留重放。

---

## 10. 指标与演示脚本

### 10.1 指标
| 指标 | 目标 |
|---|---|
| 外部付款笔数 | ≥ 3 笔，来自 ≥ 1 个外部钱包，最好是别的参赛队 |
| 自付投入笔数 | ≥ 1 笔，链上可查 |
| 技能重放成功率 | ≥ 90% |
| Token 节省 | 实测，预期 ≥ 90%（文献数据为 93–99.98%） |
| 单次耗时 | 重放 < 5 秒，不含支付 |

### 10.2 五分钟演示脚本（GPT 提出，Opus 调整）
| 时间 | 画面 |
|---|---|
| 0:00–0:30 | 痛点：同一个任务让 AI 自己浏览，屏幕上显示 token 和耗时一路往上涨 |
| 0:30–1:15 | 买家只知道一个 ENS 名字，解析出端点、价格和收款账户 |
| 1:15–2:15 | 收到 402 → 付款 → 2 秒内拿到结构化结果和收据；HashScan 上能看到这笔交易 |
| 2:15–3:00 | 第二次调用：只返回 diff；展示对比表（token 和耗时少了多少） |
| 3:00–3:40 | 故意改坏网页 → 失败回执 → 不收费；然后改 ENS 版本，买家自动切到新版 |
| 3:40–5:00 | Dashboard：外部收入、自付支出、净利润，HCS 账本；收尾讲愿景"网页技能市场" |

---

## 11. 安全、合规与诚信

1. **只访问允许自动访问的公开页面**，遵守 robots.txt 和网站条款；不绕过验证码，不使用住宅代理去伪装身份。
2. **密钥管理**：所有私钥和 API key 只放在 `.env`，不进 Git、不写日志、不发到聊天里。agent 的热钱包只放少量测试币。
3. **收据措辞要诚实**（11.3）。
4. **收入真实性**：自己给自己转账、退款、测试交易，都**从营收里剔除**并单独标注。
5. **买家防护（F16）**：买家只按 ENS 记录里声明的收款方和价格上限付款。
6. **数据版权**：只返回事实性字段和来源链接，不转售整篇内容。

### 11.3 收据能证明什么、不能证明什么
- ✅ 能证明：运营方在某个时间点声明"从 URL 拿到了内容哈希为 H 的结果"，这条记录写进 HCS 后无法篡改。
- ❌ 不能证明：网页当时确实显示了这些内容（这需要 zkTLS；见 F22，3 天内只能对静态数据源做到）。

---

## 12. 里程碑（3 天）

| 时间 | 里程碑 | 完成标准 | 负责 |
|---|---|---|---|
| **12/3 晚** | M0 账号齐全；D1 验证脚本 | 第 14 节的 4 个风险点各跑一个最小脚本 | 你：注册账号；AI：写脚本 |
| **12/4** | M1 主链路 | 技能重放 + x402 收费 + 收据写入 HCS，用 demo 买家钱包跑通 | AI 写，你测 |
| **12/4 晚** | 外部合作 | 在 ETHGlobal Discord 发帖，找 ≥ 2 个队伍互相调用 | **你** |
| **12/5** | M2 ENS + Dashboard + 自付投入 | ENS 子名解析调用；Dashboard 部署上线；≥ 1 笔自付支出 | AI 写，你测 |
| **12/5 晚** | M3 对比数据 + P1 功能挑 1–2 个 | 对比表数据实测完成 | AI |
| **12/6 白天** | M4 材料 | README（架构、经济模型）、视频脚本、录制、FEEDBACK | 你主导 |
| **12/7 01:00 前** | **提交** | 留 3 小时缓冲 | 你 |

---

## 13. 成功的定义

- **最低成功**：P0 全部完成，满足两个奖项的全部硬性资格，按时提交。
- **理想成功**：有 ≥ 2 个外部队伍真实付费调用；对比数据亮眼；拿到 ≥ 1 个奖项。

---

## 14. 风险与应对

| 风险 | 可能性 | 影响 | 应对 | 何时验证 |
|---|:-:|:-:|---|---|
| R1 x402 Hedera 测试网 facilitator 不可用 | 中 | 致命 | 准备 3 个备选：x402.org、amnt、自己部署 | 12/3 晚 |
| R2 找不到外部付款方 | 中 | 致命（Hedera 奖） | 尽早在 Discord 拉人；数据题材选其他队真正需要的；给对方小额测试币让他们用自己的钱包付 | 12/4 |
| R3 自付投入找不到 Hedera 上的服务 | 中 | 高 | F6 的方案 A/B/C 依次尝试 | 12/3 晚 |
| R4 ENSv2 在 Sepolia 上的可用流程不明 | 中 | 高（ENS 奖） | 首日注册并测试解析；在 ENS Discord 或工作坊确认什么算"ENSv2 集成" | 12/3 晚 |
| R5 被评为"Kernel 套壳 / 和 Browserbase 重复" | 中 | 中 | 核心卖点是技能和 diff；拿实测数据说话；浏览器运行时可以替换 | — |
| R6 演示网站改版或反爬 | 中 | 中 | 准备一个可控演示页 + 一个真实网站；失败回执本身也是功能 | 12/5 |
| R7 时间不够 | 高 | 中 | P1 一个都不做也能交；12/6 中午后不再加新功能 | 全程 |

---

## 15. 待你决策的问题

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| D1 | 产品名 | ReplayPay / PageDelta / OpenTab / SkillRoute / WebReceipt | **ReplayPay**（一听就懂：重放 + 付费） |
| D2 | 主网还是测试网 | 测试网 / 主网小额 | **先测试网**；时间够再上主网跑一笔，作为加分 |
| D3 | 首批 2–3 个技能的数据题材 | 新闻头条 / Hedera 生态公告 / DEX 池子信息 / 治理提案 / 其他队需要的数据 | **先问其他队需要什么**；默认选"新闻头条 + Hedera 生态数据" |
| D4 | 是否参加 ENS 奖 | 参加 / 不参加 | **参加**（多花约半天，奖金 $5k） |
| D5 | 第三个 SDK 名额 | 不用 / Uniswap（报价技能） | 暂不用，保持简单 |

---

## 16. 附录

### A. Opus 与 GPT 的主要分歧及裁决
| 议题 | Opus 原方案 | GPT 意见 | 裁决 |
|---|---|---|---|
| 卖什么 | 卖浏览器租约 + 代办任务 | 只卖"已验证技能的一次执行" | **采纳 GPT**：调研证实租约已有 3 家竞品在做 |
| 浏览器运行时 | Kernel 云 | 本地 Playwright 即可 | **两者都用**：开发用 Playwright，演示用 Kernel 的 Live View |
| 技能怎么产生 | AI 自动学习 + 自修复 | 先人工固化一条路径 | **采纳 GPT**：MVP 人工编写，自动学习降为 P1 |
| 失败处理 | 未重点考虑 | 断言失败必须明确返回、不能拿旧数据充数 | **采纳 GPT**，列为 P0 |
| 收据定位 | 可审计回执 | 签名收据只代表运营方声明 | 一致，措辞写进 11.3 |
| 技能市场 / 分账 | 核心叙事 | 可行性只有 2 分 | **叙事保留，实现降为 P1** |

### B. 可复用的已有资产
- `D:\Project\agent-wallet`：agent 支出授权和限额的规则模块（纯函数），可以借鉴给买家 SDK 做付款上限（F16）。
- `D:\Project\oasis-agent-market`：之前做过 x402 v2 的 seller/buyer 脚本（Base Sepolia），流程可以参考。**本项目不修改该仓库。**

### C. 参考链接
- 竞品横评：[Kernel 写的横评](https://www.kernel.sh/ai-library/best-browsers-for-ai-agents-2026-10)（有立场）、[Browserbase x402](https://x402.browserbase.com/)、[Hyperbrowser x402](https://www.hyperbrowser.ai/blog/x402-browser-sessions)、[Browser Use x402](https://alphasignal.ai/news/browser-use-lets-ai-agents-pay-for-tasks-with-crypto-no-human-needed)、[workflow-use](https://github.com/browser-use/workflow-use)、[Stagehand 缓存](https://docs.stagehand.dev/v3/best-practices/caching)
- 标准：[x402 Hedera exact 规范](https://raw.githubusercontent.com/x402-foundation/x402/main/specs/schemes/exact/scheme_exact_hedera.md)、[x402 网络支持](https://github.com/x402-foundation/x402/blob/main/docs/core-concepts/network-and-token-support.mdx)、[ENSIP-25](https://ens.domains/blog/post/ensip-25)、[ERC-8004 链上审计](https://llm4agents.com/blog/erc-8004-registries-onchain-audit)、[HCS-14](https://hol.org/docs/standards/hcs-14/)、[WebMCP 更新](https://developer.chrome.com/docs/ai/webmcp/updates)
- 赛事：[Medalist 奖项汇总](https://medalist.build/hackathons/ethglobal/agenticmarkets)、[HackList](https://hacklist.io/hackathon/f5989483-5d5c-43d8-aa74-21042e2fcda4)
- 往届相近项目（未核实）：[agent-snapshot](https://ethglobal.com/showcase/agent-snapshot-xubtx)、[gh0st.market](https://ethglobal.com/showcase/gh0st-market-r8pju)、[Web2ENS](https://ethglobal.com/showcase/web2ens-g4kd0)

### D. 名词小抄
| 名词 | 大白话 |
|---|---|
| 技能（Skill） | 一份"在某网站办某件事"的固定步骤说明书，机器照着做，不需要 AI 思考 |
| 重放（Replay） | 照着说明书再做一遍 |
| 断言（Assertion） | 检查点，比如"结果至少要有 5 条"，不满足就算失败 |
| Diff | 和上次比，哪里变了 |
| x402 | "自动投币"协议：服务说要付钱，AI 自动付完继续用 |
| Facilitator | 帮忙把付款提交上链、代付手续费的中间服务 |
| HCS | Hedera 上的公开记事本，写上去就改不了 |
| HashScan | Hedera 的区块链浏览器，用来查交易 |
| ENS / 子名 | 区块链域名，比如 `replaypay.eth`；子名就是 `news.skills.replaypay.eth` |
| ERC-8004 / ENSIP-25 | 链上的"AI 身份证登记处"，以及把 ENS 名和它绑定起来的规则 |
| 测试网 | 练习用的区块链，币免费领，不是真钱 |
