# ReplayPay 云端验证记录

验证日期：2026-12-05（Asia/Shanghai）。部署：Cloudflare Workers Builds → 原生 Durable Object Container → Node 24，D1 保存运行、基线和 HCS outbox。

## 已上线入口

- 健康检查：https://replaypay.zqsanjingshou.workers.dev/health
- 技能目录：https://replaypay.zqsanjingshou.workers.dev/skills
- 账本：https://replaypay.zqsanjingshou.workers.dev/ledger

健康检查实际返回：

```json
{"ok":true,"app":"replaypay","network":"hedera:testnet","payments":"on","facilitator":"local","payTo":"0.0.11694686","skills":2}
```

## 真实测试结果

| 验证 | 实际结果 |
|---|---|
| 未付费 POST /skills/news/run | HTTP 402 |
| 第一次付费 news | HTTP 200，6 条结果，firstRun=true，added=6 |
| 第二次付费 news | HTTP 200，6 条结果，firstRun=false，added=0，unchanged=6 |
| 重复相同 idempotency-key | 原 runId，idempotent-replay=true，没有新结算 |
| 两次运行的 D1 收据 | status=settled，交易与 x402 结算响应一致 |
| 临时破坏 target 页面后调用 | HTTP 422、charged=false、无成功结算 |
| 测试结束恢复 target | mode=normal |
| HCS receipt/revenue | 四条 outbox 均为 sent，序号 10–13 |
| 自有买家收入排除 | excludedRevenue=20000000 tinybar（0.2 HBAR），externalRevenue=0 |

实际运行与链上证据：

| 运行 | 结算交易 | HCS receipt / revenue 序号 |
|---|---|---|
| [run_5205907a5bdf4677](https://replaypay.zqsanjingshou.workers.dev/runs/run_5205907a5bdf4677) | `0.0.11694686@1796422827.546034478` | 10 / 11 |
| [run_8a3f40f899784ab6](https://replaypay.zqsanjingshou.workers.dev/runs/run_8a3f40f899784ab6) | `0.0.11694686@1796422832.679705351` | 12 / 13 |

独立 Mirror Node 核对：

- [第一笔交易](https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.11694686-1796422827-546034478)：result=SUCCESS。
- [HCS 消息 10](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11715083/messages/10)：解码后 app=replaypay、kind=receipt、run=run_5205907a5bdf4677。
- [HCS 消息 12](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11715083/messages/12)：解码后 app=replaypay、kind=receipt、run=run_8a3f40f899784ab6。

HCS 是运营方声明的链上锚定，不是 zkTLS 证明。上述付款来自演示买家，不作为外部客户收入。

## 修复的实际阻塞

1. 账户最初无 Containers 所需的 Workers Paid 资格，/containers/me 返回 401；开通后接口返回 200。
2. 云端数据库 ID 的旧 Secret 值不符合 UUID 格式。D1 返回 HTTP 400、code 7400、`Invalid property: databaseId => Invalid uuid`。已用核对后的公开配置 D1_ACCOUNT_ID / D1_DATABASE_ID 向容器传入正确值，API Token 继续使用 Secret。
3. 原生容器不会自动替换已经运行的应用进程。现在以 Docker 输入及非敏感配置生成版本指纹，新版本路由到对应实例，共享同一 D1。
4. 已补齐私有启动诊断、密钥脱敏、异步容器退出监测，以及失败启动进程回收。公开错误响应不暴露启动细节。

## 可重复验证

离线：`npm test`，33 项通过；`npm run typecheck` 通过。Wrangler 4.170.0 dry-run 通过。

实际云端：显式运行 `node --import tsx scripts/verify-cloudflare.ts`。本机需要演示买家的测试网账户、私钥和管理口令。该脚本会付款，默认两次 news 共 0.2 测试 HBAR，单次报价上限为 0.1 HBAR；不会自动重试付款请求。它会临时破坏并在 finally 中恢复演示靶页。付款测试不属于 npm test。

容器镜像仅支持目前已验证的 HTTP 技能。ENS 名称发布、付费自修复、实时仪表盘不属于这次部署完成项。
