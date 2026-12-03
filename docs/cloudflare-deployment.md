# 部署 ReplayPay 到 Cloudflare

目标：固定 `https://replaypay.<你的子域名>.workers.dev`，Worker → 单实例 Node 24 Container → D1 持久化。无需让本机一直开机，也不要求本机安装 Docker。

状态：Worker 入口、容器镜像定义、D1 适配及部署配置已完成，类型检查和 15 个本地测试通过。修复系统代理后已安装 Wrangler 4.170.0，`wrangler deploy --dry-run --containers-rollout=none` 成功完成 Worker 打包及配置检查；这不包含 Docker 镜像构建。D1 测试使用执行真实 SQLite SQL 的 REST 模拟器，尚未连接真实云数据库。CLI 确认未登录，浏览器登录不会自动授权本机 CLI。实际部署走 Cloudflare Workers Builds 从 GitHub 构建，尚未在用户账户中发布。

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

- 权限：Account → D1 → Edit（读取与更新 D1 所需）
- 资源范围：只选择运行 ReplayPay 的账户
- 创建后把 token 保存到 Cloudflare Worker 的运行时 Secret 中，不要贴到聊天里或提交到 GitHub。

这是 Node 容器访问 D1 REST API 的凭证；它与 GitHub Builds 用来部署 Worker 的凭证不同。

## 4. 设置 Worker 运行时变量与 Secret

进入 Worker `replaypay` → Settings → Variables and Secrets。配置的是 **运行时** 设置，不是 Builds 的构建变量。

| 名称 | 类型 | 值 |
|---|---|---|
| `AGENT_PRIVATE_KEY` | Secret | 本机 `.env` 的完整 Agent 测试网私钥 |
| `ADMIN_TOKEN` | Secret | 本机 `.env` 的随机管理口令，或重新生成一个 |
| `CF_ACCOUNT_ID` | Secret | Cloudflare Account ID |
| `CF_D1_DATABASE_ID` | Secret | D1 Database ID |
| `CF_D1_API_TOKEN` | Secret | 上一步创建的 D1 Token |

公开配置已写入 Wrangler：收款账户 `0.0.11694686`、HCS topic `0.0.11715083`、两个自有账户的收入排除列表。不要把 `BUYER_PRIVATE_KEY` 上传到服务端。

`PUBLIC_URL` 由 Worker 从固定访问域名生成，云端强制启用 D1 和 x402 真付款；不使用本机临时隧道地址。

保存设置并重新部署。第一次创建容器可能需要几分钟。

## 5. 验证部署

把实际 `workers.dev` 地址发给开发助手即可继续检查，它不是私密信息。

1. `/health` 返回 200、`payments: on`。
2. `/skills` 列表中的 endpoint 全部是新的固定 HTTPS 域名。
3. 不带付款签名调用技能，返回 402。
4. 使用本地买家模板购买，确认 200 和真实结算交易。
5. 靶页断言失败返回 422，确认没有结算。
6. 验证 HCS outbox 进入 sent；再次部署/重启后幂等键仍指向原 run，基线仍在。

## 架构与边界

- 容器文件系统是临时的，正式运行状态全部存 D1；镜像不包含 `.env`、买家私钥、本地数据库或浏览器配置。
- 容器开放 outbound Internet，供 Hedera gRPC、Mirror Node 与源网页访问。
- 目前镜像支持已验证的 HTTP 技能；未安装 Chrome，browser executor 技能需要另加浏览器镜像依赖。
- D1 事务不等于链上原子结算。链上已结算、但进程在写回 D1 前崩溃的窗口仍需要交易对账恢复；遇到未知状态不会自动再次收费。
- 保持单实例，后续扩容前需要处理同一买家并发运行的基线更新顺序。

参考：[Cloudflare Containers 部署](https://developers.cloudflare.com/containers/guides/deploy/) · [配置说明](https://developers.cloudflare.com/containers/configuration/wrangler/) · [磁盘持久性 FAQ](https://developers.cloudflare.com/containers/faq/)
