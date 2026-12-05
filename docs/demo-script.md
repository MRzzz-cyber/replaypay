# MVP 演示脚本（约 3 分钟）

录制前准备：

- 浏览器打开 `https://replaypay.zqsanjingshou.workers.dev/app`，窗口 1440×900。
- 终端位于项目目录，`.env` 已配置买家账户、`ADMIN_TOKEN` 和 `OPENROUTER_API_KEY`。
- 回到初始状态：`npm run demo -- reset`（页面恢复原版、技能回到 v1.0.0）。

| # | 画面 | 操作 | 讲述要点 |
|---|---|---|---|
| 1 | App · Advisor | 输入 “Track the latest Hedera blog posts every hour”，点 Ask | 导师指出重复任务在浪费 token。顾问层按真实收据推荐：回放技能 0 token、0.1 ℏ/次，30 次可避免约 12 万 token |
| 2 | 终端 | `npx tsx examples/buy-a-skill.ts target.skills.replaypay.eth` | 买家 Agent 只凭 ENS 名称发现技能，核对报价后在 Hedera 上付款；回放通过后才结算 |
| 3 | App · Overview | 新的运行出现，点开 | 付款交易、HCS 收据都能点开到 HashScan 核对 |
| 4 | 终端 | `npm run demo -- break`，再运行第 2 步的命令 | 网站改版，检查失败返回 422，`charged:false`，买家没被扣钱 |
| 5 | 终端 | `npm run repair -- --submit` | 用 OpenRouter 真实调用 3 个模型修复同一个坏页面，本地先验证，再由服务器用原始检查重新验证后才上线新版本 |
| 6 | App · Advisor | Repair models 面板 | 为技能推荐模型：按“每次修复成功的成本”排序，给出推荐模型和版本历史 |
| 7 | 终端 | 再运行第 2 步的命令 | 修复后的新版本付费调用成功，又回到 0 模型 token |
| 8 | App · Report | 查看买家 `0.0.11715093` | 实际支付、未扣费失败次数、避免的 token，每一项都对应链上收据 |

结尾一句：**同一个任务不再重复付 token——能回放就回放，坏了用最划算的模型修一次，只为成功付费。**

注意：

- 第 5 步的模型费用由 OpenRouter 计费，金额很小，以输出表格为准。
- 演示结束后运行 `npm run demo -- reset`，否则修复版本会一直生效。
