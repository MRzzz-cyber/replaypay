# ReplayPay 第一天验证：照着做就行

目标：用真实的测试网交易证明三件事都能跑通。
1. **账本能写**：Hedera 账户可用，公开账本（HCS）能写入
2. **投币能收**：别的账户付 0.1 HBAR → 拿到结果；失败时不扣钱
3. **名字能查**：凭 ENS 名字查到服务信息

以下命令都在 **PowerShell** 里运行，先进入项目文件夹：
```powershell
cd D:\Project\agent-browser
```

---

## 第 1 步：准备 .env（存放密钥的文件）
```powershell
Copy-Item .env.example .env
notepad .env
```
记事本会打开 `.env`。下面几步拿到的值都填在这个文件里，填好后保存。
⚠️ **这个文件里的内容不要发给任何人，也不要发到聊天里。**

## 第 2 步：注册 Hedera 测试网账户（约 5 分钟）
1. 打开 https://portal.hedera.com ，注册并登录
2. 网络选择 **Testnet**，创建账户，密钥类型选 **ECDSA**
3. 页面上会显示：
   - **Account ID**（形如 `0.0.1234567`）→ 填到 `AGENT_ACCOUNT_ID=`
   - **HEX Encoded Private Key**（以 `0x` 开头）→ 填到 `AGENT_PRIVATE_KEY=`
4. 门户会自动给这个账户发测试币。余额不够的话，可以在门户的 faucet 页面再领。

## 第 3 步：验证 1（账本能写）
```powershell
npm run check:hedera
```
- 第一次运行会显示 `🆕 已创建 HCS 账本 topic：0.0.xxxx`。把这个号码填到 `.env` 的 `HCS_TOPIC_ID=` 后面，保存。
- 看到 `🎉 验证 1 通过` 就成功了。点输出里的 hashscan 链接，可以在区块链浏览器上看到刚写入的记录。

## 第 4 步：创建演示买家账户
```powershell
npm run create:buyer
```
这一步会用你的 Agent 账户出 20 HBAR，开一个新账户当"演示买家"，并自动写进 `.env`。
（比赛要求的"外部收入"必须来自**别的队伍**。这个演示买家只用来做技术测试。）

## 第 5 步：验证 2（投币能收）
需要开**两个** PowerShell 窗口，两个都先 `cd D:\Project\agent-browser`。

**窗口 A**（卖家，保持开着不要关）：
```powershell
npm run seller
```
看到 `🚀 ReplayPay 卖家已启动` 就可以了。

**窗口 B**（买家）：
```powershell
npm run buyer
```
看到下面这些就成功了：
- `HTTP 200` 和一段结果
- `🧾 结算：成功` 加一个 hashscan 链接，点开能看到这笔 0.1 HBAR 的转账
- 窗口 A 显示 `💰 收到付款`

再测"失败不扣钱"：
```powershell
npm run buyer -- fail
```
应该看到 `HTTP 422` 和 `本次没有结算`，余额基本不变。

> 如果付款失败，可以在 `.env` 里把 `FACILITATOR_MODE` 在 `local` 和 `remote` 之间切换一下，重启窗口 A 再试一次。

## 第 6 步：验证 3（名字能查）
**先测读取功能是否正常**（不需要任何账号）：
```powershell
npm run check:ens -- vitalik.eth mainnet
```
能看到 vitalik.eth 的地址和记录，就说明读取功能正常（我已经实测通过）。

**注册我们自己的名字**（明天做也可以）：
1. 安装 MetaMask，切换到 **Sepolia** 测试网，在水龙头领一点免费的测试 ETH
   （例如 Google Cloud 的 Sepolia faucet：https://cloud.google.com/application/blockchain/faucet/ethereum/sepolia ）
2. 打开 https://sepolia.app.ens.domains ，搜索 `replaypay`。目前在 Sepolia 上还没人注册，注册它
3. 把名字填到 `.env` 的 `ENS_NAME=`，然后运行 `npm run check:ens`

## 第 7 步：真正的产品闭环（真技能 + 真付款）
前面 6 步都通过后，跑正式服务。

**窗口 A**（ReplayPay 服务）：
```powershell
npm run dev
```
看到 `payments: on · facilitator: local` 就对了。

**窗口 B**（模拟别人的 AI 来买）：
```powershell
npm run buy -- "http://127.0.0.1:4021#news"
```
应该看到 `status: 200`、`charged: true`、一个交易号，以及 6 篇左右的 Hedera 新闻。**再跑一次**，`diff` 里会显示"没有变化"。

**演示"网站改版 → 不扣钱"**（窗口 C）：
```powershell
# 把演示靶页切成"改版"模式（口令就是 .env 里的 ADMIN_TOKEN）
Invoke-RestMethod -Method POST "http://127.0.0.1:4021/demo/target/admin?token=change-me&action=break"
npm run buy -- "http://127.0.0.1:4021#target"     # → 422, charged: false
Invoke-RestMethod -Method POST "http://127.0.0.1:4021/demo/target/admin?token=change-me&action=fix"
```

**看账本**：浏览器打开 http://127.0.0.1:4021/ledger 。演示买家是你自己开的账户，记得把它的账户号写进 `.env` 的 `SELF_ACCOUNTS`，这样它付的钱会被标成 excluded，不算外部收入。

**不想花测试币、只看效果**：`$env:PAYMENTS="off"; npm run dev`。这种模式不收钱，结果会标注 `unpaid-dev`。

---

## 做完后发给我什么
- 每一步最后几行的输出截图（**截图前先确认里面没有私钥**）
- 哪一步报错了，就把报错截图发给我

## 常见问题
| 现象 | 处理 |
|---|---|
| `缺少配置 XXX` | `.env` 里对应的项没填，或者还是示例值 |
| `INVALID_SIGNATURE` | 私钥类型不对：把 `HEDERA_KEY_TYPE=ecdsa` 改成 `ed25519` 再试 |
| `INSUFFICIENT_PAYER_BALANCE` | 测试币不够，去门户的 faucet 再领 |
| 端口被占用 | 在 `.env` 里把 `SELLER_PORT` 和 `SELLER_URL` 里的 4021 改成别的数字 |
