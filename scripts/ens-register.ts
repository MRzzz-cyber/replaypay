/** Explicitly approved ENSv2 root registration using the dedicated local test wallet. */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { executeApprovedRegistration, type RegistrationPlan } from '../src/ens/register.js';
import { createRegistrationReader } from '../src/ens/register-rpc.js';

try {
  const { values } = parseArgs({ options: { plan: { type: 'string' }, approve: { type: 'string' } } });
  if (!values.plan || !values.approve || !/^[a-f0-9]{64}$/.test(values.approve)) throw new Error('Provide --plan <reviewed-registration.json> --approve <approvalDigest> after reviewing ens:registration-plan.');
  const plan = JSON.parse(readFileSync(values.plan, 'utf8')) as RegistrationPlan;
  if (plan.version !== 1 || plan.chainId !== sepolia.id || plan.approvalDigest !== values.approve) throw new Error('Registration plan and explicit approval must match.');
  const key = process.env.ENS_PUBLISHER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('Configure the dedicated ENS_PUBLISHER_PRIVATE_KEY locally.');
  let account;
  try { account = privateKeyToAccount(key as Hex); } catch { throw new Error('Invalid dedicated ENS test wallet key.'); }
  const rpc = process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com';
  const transport = http(rpc, { timeout: 30_000, retryCount: 0 });
  const wallet = createWalletClient({ account, chain: sepolia, transport });
  const client = createPublicClient({ chain: sepolia, cacheTime: 0, transport });
  mkdirSync('.tmp', { recursive: true });
  const journal = resolve(`.tmp/ens-registration-execution-${Date.now()}.jsonl`);
  writeFileSync(journal, '', { flag: 'wx', mode: 0o600 });
  const result = await executeApprovedRegistration(plan, values.approve, createRegistrationReader(rpc, account.address), {
    address: account.address,
    getChainId: () => wallet.getChainId(),
    send: transaction => wallet.sendTransaction({ to: transaction.to, data: transaction.data, value: 0n, gas: BigInt(transaction.gas), maxFeePerGas: BigInt(transaction.maxFeePerGas) }),
    wait: async hash => { const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 120_000 }); return { status: receipt.status }; },
  }, (phase, hash) => {
    const line = JSON.stringify({ chainId: sepolia.id, name: plan.intent.name, phase, hash });
    console.log('ENS_REGISTRATION_TRANSACTION_SUBMITTED', line);
    writeFileSync(journal, line + '\n', { flag: 'a' });
  });
  console.log('ENSv2 root ownership verified:', JSON.stringify(result));
  console.log('Execution journal:', journal);
} catch (error) {
  let message = error instanceof Error ? error.message : 'ENSv2 registration failed';
  for (const secret of [process.env.ENS_PUBLISHER_PRIVATE_KEY, process.env.SEPOLIA_RPC_URL].filter(Boolean)) message = message.split(secret!).join('[REDACTED]');
  console.error(message.slice(0, 1200));
  process.exitCode = 1;
}
