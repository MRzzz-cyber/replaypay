# 发布 ReplayPay ENS 发现记录（Sepolia）

当前状态（2026-12-05）：发布预检、批准后写入、交易确认和读回校验工具已完成，并按 Sepolia 当前的 ENSv2 更新了注册树、精确所有者读取和 DNS 名称写入。218 项离线测试及类型检查通过。已用真实 Cloudflare API 和 ENSv2 RPC 生成未签名计划；V2 注册器确认 `replaypay` 可登记，精确名称所有者查询仍为零。专用测试钱包已在本机准备，登记仍需测试币和用户批准，不能标为已上线。

## 一次性完整上线（推荐）

```bash
npm run ens:bootstrap-plan            # 只读：部署 resolver 与两级子注册树、登记根名称的完整未签名计划
npm run ens:bootstrap -- --plan <file> --approve <approvalDigest>
```

计划包含 13 步：用工厂部署每钱包 resolver（初始化时写入 news/target 全部文本记录）和两个 UserRegistry，建立 `skills`、`news`、`target` 子名称；随后 mint 测试 USDC、限额 approve、commit、等待 ≥60 秒、register（指向上述 resolver 与子注册树），最后把 allowance 撤回为 0。执行器重建交易而不信任已保存的 calldata，每步先 eth_call 模拟再发送一次，确认回执后读回链上状态；全部完成后通过 Universal Resolver 逐项核对公开发现结果。失败即停，不自动重试，交易 hash 写入 `.tmp` 日志供核对。

Sepolia 已启用 Amsterdam（EIP-8037 状态 gas），新存储槽成本明显高于旧规则。gas 上限按实测设定在 [gas.ts](../src/ens/gas.ts)：部署 resolver 6.5M、注册树各 1.2M、register 1.2M 等，总计 13.66M gas；默认 maxFeePerGas 1 gwei，最高约 **0.01366 Sepolia ETH**。2026-12-05 用 `eth_simulateV1` 在真实合约字节码上按这些上限模拟了完整 13 步和公开解析，全部通过，实际链上状态未改变。

## 拟发布的公开条款

| 名称 | 调用地址 | 每次上限 |
|---|---|---|
| `news.skills.replaypay.eth` | https://replaypay.zqsanjingshou.workers.dev/skills/news/run | 10000000 tinybar / 0.1 HBAR |
| `target.skills.replaypay.eth` | https://replaypay.zqsanjingshou.workers.dev/skills/target/run | 5000000 tinybar / 0.05 HBAR |

两者收款账户均为 `0.0.11694686`，付款网络 `hedera:testnet`，资产显式写为 `0.0.0`（HBAR）。ENS 记录位于 Ethereum **Sepolia**（chain ID `11155111`），不位于 Hedera，也不是 Ethereum 主网。发布还会写入版本、schema 地址和说明，共 8 个文本字段。

这些名称是拟发布名称，不代表已经拥有。若使用你已有的名称，可以在预览时传入其他父名称作为别名，例如 `--parent skills.your-name.eth`。

## 当前 Sepolia 的 ENSv2 路径

2026-12-05 实际链上查询与 [ENS 官方迁移文档](https://raw.githubusercontent.com/ensdomains/contracts-v2/main/contracts/docs/migration.md) 一致：V1 注册器已转为续费兼容，不能只按旧 BaseRegistrar 的 `available` 返回值准备新登记。

- V2 根注册树：`0xB458D6a3a77919449d03e7A6903C26827c1eC43f`；其 `.eth` 子注册树为 `0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4`。
- 当前登记合约：`0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3`，已核对其在 `.eth` 注册树上的登记权限。
- 该合约 `isAvailable("replaypay")` 返回 true。31536000 秒的一年登记租金示例报价为 **8.000021 测试 USDC**，premium=0；实际执行前必须重新报价。
- 报价使用的测试 USDC 地址为 `0x240b0316Df57887DBBE58b586508b19e633a14aa`，6 位小数。该地址与其他水龙头发放的同名代币不能混用。登记合约是 ERC20 allowance 的 spender，`register` 为 nonpayable；Sepolia ETH 用于 gas。
- 这些 ENS 测试代币支持公开 `mint(address,uint256)`，已用 eth_call 验证。可在用户批准后用测试钱包交易获取，需 Sepolia gas；本次预检没有实际 mint 或登记。[MockERC20 源码](https://raw.githubusercontent.com/ensdomains/contracts-v2/main/contracts/test/mocks/MockERC20.sol)。
- 所有者读取使用 UniversalHelper 的 `findExactOwner(DNSName)`；resolver 沿 V2 注册树逐层查到精确节点。新 resolver 的 `setText` 接收 DNS 编码的完整名称，而非 V1 bytes32 node。读取采用支持接口检查后的 `resolve(DNSName,textCall)`，迁移的旧 resolver 保留只读模拟确认后的 V1 兼容。

地址与 ABI 来源：[官方链配置](https://raw.githubusercontent.com/ensdomains/ensjs/main/packages/ensjs/src/clients/chain.ts) · [V2 注册器 ABI](https://raw.githubusercontent.com/ensdomains/ensjs/main/packages/ensjs-abi/src/v2/ethRegistrar.ts) · [V2 resolver ABI](https://raw.githubusercontent.com/ensdomains/ensjs/main/packages/ensjs-abi/src/v2/permissionedResolver.ts)。不能把公共 resolver 的实现合约地址当成用户已部署、已授权的 resolver 实例。

## 用户需要提供什么

1. 控制该名称的 Sepolia 钱包，或准备一个单独的测试钱包。只需向开发助手提供公开的 `0x...` 地址和名称，不要发送私钥。
2. 钱包里有 Sepolia 测试 ETH 支付 mint、登记和写记录的 gas。V2 登记租金另使用合约支持的测试 USDC/DAI，可通过对应测试代币公开 mint 获取。HBAR 用于买技能，不替代这些链上登记资产。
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
