/** Deploy and attach the full ENSv2 hierarchy only after explicit approval of its combined plan. */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { buildBootstrapPlan, executeApprovedBootstrap, type BootstrapPlan } from '../src/ens/bootstrap.js';
import { loadPublicationRecords } from '../src/ens/catalog.js';
import { createSetupReader } from '../src/ens/setup-rpc.js';
import { createRegistrationReader } from '../src/ens/register-rpc.js';
import { resolveEnsSkill } from '../src/ens/read.js';
import { recordFromTexts } from '../src/ens/records.js';

const verifyCatalog = async (plan: BootstrapPlan) => {
  const live = await loadPublicationRecords(plan.backend, `skills.${plan.registration.intent.name}`);
  for (const record of plan.setup.intent.records) {
    const current = live.records.find(item => item.name === record.name);
    if (!current || Object.keys(current.texts).length !== Object.keys(record.texts).length || Object.entries(record.texts).some(([key, value]) => current.texts[key]?.trim() !== value)) throw new Error('Live skill terms changed; generate and review a fresh bootstrap plan.');
  }
};
try {
  const { values } = parseArgs({ options: { plan: { type: 'string' }, approve: { type: 'string' } } });
  if (!values.plan || !values.approve || !/^[a-f0-9]{64}$/.test(values.approve)) throw new Error('Provide --plan <reviewed-bootstrap.json> --approve <approvalDigest> after reviewing ens:bootstrap-plan.');
  const saved = JSON.parse(readFileSync(values.plan, 'utf8')) as BootstrapPlan;
  const plan = buildBootstrapPlan(saved.backend, saved.setup, saved.registration);
  if (plan.approvalDigest !== values.approve || saved.approvalDigest !== values.approve) throw new Error('Combined plan and explicit approval must match.');
  await verifyCatalog(plan);
  const key = process.env.ENS_PUBLISHER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('Configure the dedicated ENS_PUBLISHER_PRIVATE_KEY locally.');
  let account;
  try { account = privateKeyToAccount(key as Hex); } catch { throw new Error('Invalid dedicated ENS test wallet key.'); }
  const rpc = process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com';
  const transport = http(rpc, { timeout: 30_000, retryCount: 0 });
  const wallet = createWalletClient({ account, chain: sepolia, transport });
  const client = createPublicClient({ chain: sepolia, cacheTime: 0, transport });
  mkdirSync('.tmp', { recursive: true });
  const journal = resolve(`.tmp/ens-bootstrap-execution-${Date.now()}.jsonl`);
  writeFileSync(journal, '', { flag: 'wx', mode: 0o600 });
  console.log('Execution journal:', journal);
  const result = await executeApprovedBootstrap(saved, values.approve, createSetupReader(rpc, account.address), createRegistrationReader(rpc, account.address), {
    address: account.address,
    getChainId: () => wallet.getChainId(),
    send: transaction => wallet.sendTransaction({ to: transaction.to, data: transaction.data, value: 0n, gas: BigInt(transaction.gas), maxFeePerGas: BigInt(transaction.maxFeePerGas) }),
    wait: async hash => { const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 180_000 }); return { status: receipt.status }; },
  }, async approved => {
    await verifyCatalog(approved);
    for (const record of approved.setup.intent.records) {
      const actual = await resolveEnsSkill(record.name, rpc);
      const expected = recordFromTexts(record.name, record.texts);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`Public ENS terms differ for ${record.name}`);
      console.log('ENS_PUBLIC_DISCOVERY_VERIFIED', JSON.stringify(actual));
    }
  }, (scope, phase, hash) => {
    const line = JSON.stringify({ chainId: sepolia.id, scope, phase, hash });
    console.log('ENS_BOOTSTRAP_TRANSACTION_SUBMITTED', line);
    writeFileSync(journal, line + '\n', { flag: 'a' });
  });
  console.log('ENSv2 hierarchy, root ownership and public discovery verified:', JSON.stringify(result));
} catch (error) {
  let message = error instanceof Error ? error.message : 'ENSv2 bootstrap failed';
  for (const secret of [process.env.ENS_PUBLISHER_PRIVATE_KEY, process.env.SEPOLIA_RPC_URL].filter(Boolean)) message = message.split(secret!).join('[REDACTED]');
  console.error(message.slice(0, 1200));
  process.exitCode = 1;
}
