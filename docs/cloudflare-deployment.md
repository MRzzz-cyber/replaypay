# 部署 ReplayPay 到 Cloudflare

目标：固定 `https://replaypay.<你的子域名>.workers.dev`，Worker → 单实例 Node 24 Container → D1 持久化。无需让本机一直开机，也不要求本机安装 Docker。

状态：已上线到 https://replaypay.zqsanjingshou.workers.dev 。2026-12-05 完成真实云端验证：健康检查、402 报价、两笔各 0.1 HBAR 测试网结算、幂等重放、按买家增量、422 不结算、D1 收据与账本、HCS 上链全部通过。Mirror Node 确认交易 SUCCESS，以及 HCS 收据序号 10 和 12。演示买家的 0.2 HBAR 记入 excludedRevenue，不算外部收入。另有 33 项离线测试及类型检查通过。详见 [云端验证记录](cloudflare-verification.md)。

## 1. 连接仓库，创建 Worker（不是 Pages）

在 https://dash.cloudflare.com/ 进入 Workers & Pages → Create application / 创建应用 → 连接 GitHub，选择 `MRzzz-cyber/replaypay`，生产分支 `main`。

- Worker 名称：`replaypay`（与仓库 Wrangler 配置一致）
- 根目录：仓库根目录，留默认 `/`
- Build command：留空；容器镜像由 Wrangler 构建
- Deploy command：`npx --yes wrangler@4.170.0 deploy`
- 若提示开通 Workers Paid / Containers 或绑定付款方式，先查看控制台显示的价格；本步骤可能产生云资源费用。

首次部署后即使返回 503，也先配置下面的数据库与运行时密钥。缺少配置时 Worker 会拒绝启动付费服务，不会悄悄使用容器临时磁盘。

## 2. 创建 D1 数据库

在控制台 Storage & databases → D1 → Create database，名称用 `replaypay`。

记下：
- Cloudflare Account ID（账户概览页面）
- D1 Database ID（数据库详情页面）

数据库结构由服务启动时自动创建。现有本机 SQLite 历史不会自动迁入 D1：云端买家的第一次 diff 从新基线开始。旧交易与 HCS 收据仍可在链上查询。

## 3. 创建限权 D1 API Token

My Profile → API Tokens → Create Token → Create Custom Token：

- 权限：Account → D1 → Read + Edit（读取与更新 D1 所需）
- 资源范围：只选择运行 ReplayPay 的账户
- 创建后把 token 保存到 Cloudflare Worker 的运行时 Secret 中，不要贴到聊天里或提交到 GitHub。

这是 Node 容器访问 D1 REST API 的凭证；它与 GitHub Builds 用来部署 Worker 的凭证不同。

## 4. 设置 Worker 运行时变量与 Secret

进入 Worker `replaypay` → Settings → Variables and Secrets。配置的是 **运行时** 设置，不是 Builds 的构建变量。

| 名称 | 类型 | 值 |
|---|---|---|
| `AGENT_PRIVATE_KEY` | Secret | 本机 `.env` 的完整 Agent 测试网私钥 |
| `ADMIN_TOKEN` | Secret | 本机 `.env` 的随机管理口令，或重新生成一个 |
| `CF_D1_API_TOKEN` | Secret | 上一步创建的 D1 Token |

公开配置已写入 Wrangler：收款账户 `0.0.11694686`、HCS topic `0.0.11715083`、两个自有账户的收入排除列表，以及 `D1_ACCOUNT_ID` / `D1_DATABASE_ID`。当前数据库 ID 为 `76313e46-ca5c-47eb-8ae9-38e574261bd6`。Worker 将这两个普通配置传给容器内的 `CF_ACCOUNT_ID` / `CF_D1_DATABASE_ID`；旧的同名 CF_ Secret 不再作为 ID 来源。不要把 `BUYER_PRIVATE_KEY` 上传到服务端。

`PUBLIC_URL` 由 Worker 从固定访问域名生成，云端强制启用 D1 和 x402 真付款；不使用本机临时隧道地址。

保存设置并重新部署。第一次创建容器可能需要几分钟。

## 构建在 `/containers/me` 失败时

### 已确认的本账户根因（2026-12-04）

目标账户 `eb6d3c23fe2d2334bffb9bc55a67e804` 的实际 API 响应：

```text
HTTP 401 · error code 1000
Unauthorized: You do not have access to Cloudflare Containers.
Deploying containers requires the Workers Paid plan.
```

处理：打开目标账户的 Workers 计划页 https://dash.cloudflare.com/?to=/:account/workers/plans ，按页面列出的价格开通 **Workers Paid**（不是域名的 Pro/Business 套餐），然后重试 main 分支构建。只增补 Token 权限无法绕过套餐要求。账户套餐变更须由账户持有人确认，不能由诊断脚本自动购买。

仓库内的构建预检查会在 Wrangler 的 custom build 阶段，用实际 `CLOUDFLARE_API_TOKEN` 查询同一账户的 `/containers/me`，输出 HTTP 状态、错误码、错误说明和 cf-ray，不输出 Token 或成功响应中的账户细节。现有 Deploy command 不需要改；GitHub 更新后新构建自动执行。429/5xx 或网络中断最多重试三次，401/403 不盲目重试。

- Docker 镜像成功不代表容器账户可用；Wrangler 在镜像上传前会查询此接口。
- 官方 Containers 仅支持 Workers Paid；Cloudflare Free 套餐不包含 Containers。必须核对部署目标账户本身的套餐，D1 可用或 Token 权限齐全不能证明 Containers 已开通。
- Builds 的部署 Token 与 `CF_D1_API_TOKEN` 运行时 Secret 是两套凭证。检查实际选中的 user token、账户范围，以及是否有同名 `CLOUDFLARE_API_TOKEN` 构建变量覆盖它。
- 不能仅凭 Wrangler 的通用报错断言是权限问题。HTTP 200 但缺少标准 success/result 结构也可能被 Wrangler 拒绝。
- 若账户为 Paid 且正确 Token 的接口调用仍失败，保留预检查中的 HTTP、错误码和 cf-ray，供 Cloudflare 支持定位；不要贴出完整 Token。

参考：[Containers 套餐价格](https://developers.cloudflare.com/containers/platform/pricing/) · [Build API Token](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#api-token)

## 5. 验证部署

把实际 `workers.dev` 地址发给开发助手即可继续检查，它不是私密信息。

1. `/health` 返回 200、`payments: on`。
2. `/skills` 列表中的 endpoint 全部是新的固定 HTTPS 域名。
3. 不带付款签名调用技能，返回 402。
4. 使用本地买家模板购买，确认 200 和真实结算交易。
5. 靶页断言失败返回 422，确认没有结算。
6. 验证 HCS outbox 进入 sent；再次部署/重启后幂等键仍指向原 run，基线仍在。

## 启动诊断与版本更新

- 构建时根据 Docker 输入和非敏感的运行配置生成版本指纹，Worker 路由到该版本专用的容器实例。新代码不会继续使用旧的启动失败进程；D1 数据由所有版本共享。
- 程序启动失败时，受保护的 `/__replaypay/container-status` 可通过 `x-admin-token` 获取脱敏错误。公开请求只返回通用 503，不包含配置值。确认程序未就绪时会停止诊断进程，让下一次启动读取修正后的配置。
- D1 在提交写入前只用 `SELECT 1` 检查 REST 批量格式；写入提交后不会切换格式重试。已实测定位的 `Invalid property: databaseId => Invalid uuid` 通过把核对后的公开 ID 写入配置解决。
- 显式运行 `node --import tsx scripts/verify-cloudflare.ts` 可做真实测试网闭环验证，使用本地演示买家和管理口令。该脚本会产生测试网付款，不属于 `npm test` 的离线测试。

## 架构与边界

- 容器文件系统是临时的，正式运行状态全部存 D1；镜像不包含 `.env`、买家私钥、本地数据库或浏览器配置。
- 容器开放 outbound Internet，供 Hedera gRPC、Mirror Node 与源网页访问。
- 目前镜像支持已验证的 HTTP 技能；未安装 Chrome，browser executor 技能需要另加浏览器镜像依赖。
- D1 事务不等于链上原子结算。链上已结算、但进程在写回 D1 前崩溃的窗口仍需要交易对账恢复；遇到未知状态不会自动再次收费。
- 保持单实例，后续扩容前需要处理同一买家并发运行的基线更新顺序。

参考：[Cloudflare Containers 部署](https://developers.cloudflare.com/containers/guides/deploy/) · [配置说明](https://developers.cloudflare.com/containers/configuration/wrangler/) · [磁盘持久性 FAQ](https://developers.cloudflare.com/containers/faq/)
