/**
 * 验证 3：ENS 解析（买家只凭名字就能找到服务）。
 * 运行：npm run check:ens                 读取 .env 的 ENS_NAME（Sepolia）
 *       npm run check:ens -- <名字>        临时指定名字
 *       npm run check:ens -- vitalik.eth mainnet   用主网已知名字测试读取链路
 */
import { createPublicClient, http } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { optional } from "../src/env.js";

const args = process.argv.slice(2);
const useMainnet = args.includes("mainnet");
const name = args.find((a) => a.includes(".")) ?? optional("ENS_NAME");
if (!name) {
  console.error("❌ 请提供名字：在 .env 填 ENS_NAME，或运行 npm run check:ens -- 你的名字.eth");
  process.exit(1);
}

const client = createPublicClient({
  chain: useMainnet ? mainnet : sepolia,
  transport: http(useMainnet ? "https://ethereum-rpc.publicnode.com" : optional("SEPOLIA_RPC_URL", "https://ethereum-sepolia-rpc.publicnode.com")),
});

// ReplayPay 约定的记录键（PRD §7 F4）
const KEYS = ["url", "description", "x402.network", "x402.payTo", "x402.asset", "x402.price", "skill.version", "skill.schema", "avatar", "com.twitter"];

try {
  const normalized = normalize(name);
  console.log(`🔎 在 ${useMainnet ? "Ethereum 主网" : "Sepolia"} 上解析 ${normalized}`);
  const [address, resolver] = await Promise.all([
    client.getEnsAddress({ name: normalized }),
    client.getEnsResolver({ name: normalized }).catch(() => null),
  ]);
  console.log(`  地址：${address ?? "(未设置)"}`);
  console.log(`  Resolver：${resolver ?? "(未找到)"}`);
  let found = 0;
  for (const key of KEYS) {
    const value = await client.getEnsText({ name: normalized, key }).catch(() => null);
    if (value) {
      found++;
      console.log(`  text[${key}] = ${value}`);
    }
  }
  const noResolver = !resolver || /^0x0+$/.test(resolver);
  if (noResolver) throw new Error(`${normalized} 在这条链上还没有注册（或没有设置 resolver）`);
  console.log(found ? `\n🎉 验证 3 通过：读到 ${found} 条记录。` : "\n✅ 名字可解析，但还没有设置 ReplayPay 的 text 记录。");
} catch (err) {
  console.error("❌ 验证 3 失败：", err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
