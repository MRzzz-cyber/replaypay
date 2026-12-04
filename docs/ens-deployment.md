# 发布 ReplayPay ENS 发现记录（Sepolia）

当前状态（2026-12-05）：发布预检、批准后写入、交易确认和读回校验工具已完成；91 项离线测试及类型检查通过。已用真实 Cloudflare API 和 Sepolia RPC 生成未签名计划。链上读取显示 `replaypay.eth`、`skills.replaypay.eth` 和技能子名称的 Registry owner 为零，尚未登记。这一项仍需用户的钱包、名称登记和链上批准，不能标为已上线。

## 拟发布的公开条款

| 名称 | 调用地址 | 每次上限 |
|---|---|---|
| `news.skills.replaypay.eth` | https://replaypay.zqsanjingshou.workers.dev/skills/news/run | 10000000 tinybar / 0.1 HBAR |
| `target.skills.replaypay.eth` | https://replaypay.zqsanjingshou.workers.dev/skills/target/run | 5000000 tinybar / 0.05 HBAR |

两者收款账户均为 `0.0.11694686`，付款网络 `hedera:testnet`，资产显式写为 `0.0.0`（HBAR）。ENS 记录位于 Ethereum **Sepolia**（chain ID `11155111`），不位于 Hedera，也不是 Ethereum 主网。发布还会写入版本、schema 地址和说明，共 8 个文本字段。

这些名称是拟发布名称，不代表已经拥有。若使用你已有的名称，可以在预览时传入其他父名称作为别名，例如 `--parent skills.your-name.eth`。

## 用户需要提供什么

1. 控制该名称的 Sepolia 钱包，或准备一个单独的测试钱包。只需向开发助手提供公开的 `0x...` 地址和名称，不要发送私钥。
2. 该钱包里有用于登记名称和写记录的 Sepolia 测试 ETH。HBAR 用于买技能，不能替代 Sepolia 的 gas。
3. 在 [Sepolia ENS 应用](https://sepolia.app.ens.domains/) 登记根名称，并创建父节点及两个技能子名称。钱包确认的网络须为 Sepolia。注册、创建和设置记录会消耗测试币，费用以钱包确认页为准。

可以全程使用现有钱包在 ENS 应用中设置预览的记录，无需把钱包私钥导出给自动化工具。命令行自动发布是另一个可选方式，只针对你选择的专用测试钱包。

## 1. 从真实服务生成文本记录

```bash
npm run ens:records
npm run ens:records -- --parent skills.your-name.eth
npm run ens:records -- --json
```

工具读取已上线服务的健康状态和技能目录，核对付款网络、收款账户、资产、价格和 endpoint。不会使用旧的本地 `PUBLIC_URL` 或临时隧道。可通过 `--url` 或 `ENS_BACKEND_URL` 选择另一个公开 HTTPS ReplayPay 服务。

## 2. 检查所有权、resolver 和拟写入交易

```bash
npm run ens:plan
npm run ens:plan -- --parent skills.your-name.eth --publisher 0xYourPublicWalletAddress
```

输出未签名 JSON 计划到 `.tmp/ens-publication-*.json`，包括当前值、拟写值、缺少的登记步骤、目标 resolver、完整 calldata 和批准摘要。`--out` 可以指定新文件路径，工具不会覆盖已有文件。

预检只做读取和 `eth_call` 模拟：

- 验证 RPC 实际链 ID。
- 查询技能节点及各级父节点的 Registry owner。
- 写入目标使用技能节点自身的 resolver，不能把父节点的 resolver 当作已配置。
- 校验 resolver 合约代码，并从指定公开钱包地址模拟其自身 `multicall`。
- 未登记、未配置 resolver、未选择发布地址或模拟失败，均不会显示可发布。

登记和 resolver 设置完成后重新生成计划，直到 `Ready: true`。钱包控制权以模拟结果为准，也支持由 NameWrapper 或授权委托管理的名称，不简单要求 Registry owner 等于钱包地址。

## 3. 可选的本地自动发布

只在你选择使用专用测试钱包自动发布时，在本地设置 `ENS_PUBLISHER_PRIVATE_KEY`；不要上传到 Cloudflare Worker，也不要发到聊天。预览本身只需 `ENS_PUBLISHER_ADDRESS` 公开地址。

审阅计划后，显式运行：

```bash
npm run ens:publish -- --plan <reviewed-plan.json> --approve <approvalDigest>
```

发布前会重新核对实际服务条款、钱包、Sepolia 链 ID、名称权限、resolver 和交易摘要。链上状态变化需要重新预览。每个技能的文本字段由 resolver 自己的单笔 multicall 原子写入；不会改用 Multicall3。

每笔交易输出 hash，确认成功后直接读回全部字段再继续。提交、确认或读回失败都会停止后续交易，不自动重试，需先按输出 hash 核对链上状态。

## 4. 验证买家按 ENS 发现

登记并写入后：

```bash
npm run check:ens -- news.skills.your-name.eth
npm run buy -- news.skills.your-name.eth
```

`check:ens` 只有读到全部必要付款记录且通过格式检查后才显示技能发现成功。RPC 不通与缺少记录分开报告。可选 `mainnet` 模式仅验证主网 ENS 连接，不代表 ReplayPay 测试网技能可用。

买家只有在网络、收款账户、资产与 ENS 一致、金额是正的十进制整数且不高于发布价和买家上限时才签名。发布价格是上限，允许更低的报价。缺少资产不会再自动当成 HBAR。
