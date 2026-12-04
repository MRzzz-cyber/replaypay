/** Explicit, approved Sepolia write. Never invoked by the server, npm test, or publication preview. */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { loadPublicationRecords } from '../src/ens/catalog.js';
import { createPublicationReader, type PublicationPlan } from '../src/ens/plan.js';
import { publishApprovedPlan } from '../src/ens/publish.js';

try {
  const { values } = parseArgs({ options: { plan: { type: 'string' }, approve: { type: 'string' } } });
  if (!values.plan || !values.approve || !/^[a-f0-9]{64}$/.test(values.approve)) throw new Error('Provide --plan <reviewed-plan.json> --approve <approvalDigest> after reviewing npm run ens:plan.');
  const saved = JSON.parse(readFileSync(values.plan, 'utf8')) as PublicationPlan;
  if (saved.version !== 1 || saved.chainId !== sepolia.id || saved.approvalDigest !== values.approve || !saved.publisher || !Array.isArray(saved.entries)) throw new Error('Plan, publisher, Sepolia chain and approval digest must match the reviewed preview.');
  const live = await loadPublicationRecords(saved.backend);
  for (const entry of saved.entries) {
    const current = live.records.find(record => record.texts.url === entry.proposed.url);
    if (!current || Object.entries(entry.proposed).some(([key, value]) => current.texts[key] !== value)) throw new Error('Live catalog terms changed. Generate and review a fresh ENS plan before publishing.');
  }
  const key = process.env.ENS_PUBLISHER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('Configure a dedicated ENS_PUBLISHER_PRIVATE_KEY locally, or publish the previewed text records using your own ENS wallet interface.');
  const account = privateKeyToAccount(key as Hex);
  const rpcUrl = process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com';
  const transport = http(rpcUrl, { timeout: 30_000, retryCount: 0 });
  const wallet = createWalletClient({ account, chain: sepolia, transport });
  const publicClient = createPublicClient({ chain: sepolia, transport });
  const submitted = await publishApprovedPlan(saved, values.approve, createPublicationReader(rpcUrl), {
    address: account.address,
    getChainId: () => wallet.getChainId(),
    send: transaction => wallet.sendTransaction({ to: transaction.to, data: transaction.data, value: 0n }),
    wait: async hash => { const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 120_000 }); return { status: receipt.status }; },
  }, (name, hash) => console.log('ENS_TRANSACTION_SUBMITTED', JSON.stringify({ name, hash })));
  console.log('ENS publication confirmed and text records read back:', JSON.stringify(submitted));
} catch (error) {
  // Do not dump wallet/RPC objects, signed payloads, provider URLs or private keys.
  let message = error instanceof Error ? error.message : 'ENS publication failed';
  for (const key of [process.env.ENS_PUBLISHER_PRIVATE_KEY, process.env.SEPOLIA_RPC_URL].filter(Boolean)) message = message.split(key!).join('[REDACTED]');
  console.error(message.slice(0, 1200));
  process.exitCode = 1;
}
