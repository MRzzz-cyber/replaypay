/** Read-only ENSv2 root registration preview; no signer is created here. */
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { getAddress, parseUnits, formatUnits, formatEther, toHex } from 'viem';
import { normalize } from 'viem/ens';
import { buildRegistrationPlan, normalizeRegistrationInput, computeRegistrationCommitment } from '../src/ens/register.js';
import { createRegistrationReader } from '../src/ens/register-rpc.js';

try {
  const { values } = parseArgs({ options: { name: { type: 'string' }, publisher: { type: 'string' }, subregistry: { type: 'string' }, resolver: { type: 'string' }, days: { type: 'string' }, 'max-usdc': { type: 'string' }, 'max-gwei': { type: 'string' }, out: { type: 'string' } } });
  const address = values.publisher ?? process.env.ENS_PUBLISHER_ADDRESS;
  if (!address) throw new Error('Provide --publisher or configure the public ENS_PUBLISHER_ADDRESS locally.');
  const days = values.days ?? '365';
  const rent = values['max-usdc'] ?? '9';
  const gwei = values['max-gwei'] ?? '1';
  if (!/^[1-9]\d*$/.test(days) || !/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(rent) || !/^[1-9]\d*$/.test(gwei)) throw new Error('Use positive integer days/gwei and a positive USDC budget with at most 6 decimals.');
  const input = normalizeRegistrationInput({ name: normalize(values.name ?? 'replaypay.eth'), owner: getAddress(address), secret: toHex(randomBytes(32)), durationSeconds: BigInt(days) * 86400n,
    maxRent: parseUnits(rent, 6), maxFeePerGas: BigInt(gwei) * 1_000_000_000n,
    ...(values.subregistry ? { subregistry: getAddress(values.subregistry) } : {}), ...(values.resolver ? { resolver: getAddress(values.resolver) } : {}),
  });
  const reader = createRegistrationReader(process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com', input.owner);
  const state = await reader.snapshot(input, computeRegistrationCommitment(input));
  const plan = buildRegistrationPlan(input, state);
  const out = resolve(values.out ?? `.tmp/ens-registration-${Date.now()}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  console.log(`Sepolia ENSv2 root ownership plan: ${input.name}`);
  console.log(`Owner: ${plan.publisher}`);
  console.log(`Duration: ${days} days · available: ${state.available}`);
  console.log(`Initial subregistry: ${input.subregistry}`);
  console.log(`Initial resolver: ${input.resolver}`);
  console.log(`Observed rent: ${formatUnits(state.quote, 6)} test USDC · approved ceiling: ${formatUnits(input.maxRent, 6)} test USDC`);
  console.log(`Maximum gas budget: ${formatEther(BigInt(plan.maxGasCost))} Sepolia ETH at ${gwei} gwei`);
  console.log(`Gas balance: ${formatEther(state.gasBalance)} Sepolia ETH`);
  console.log(`Conditional phases: ${plan.steps.map(step => step.phase).join(' → ')}`);
  console.log(`Ready: ${plan.ready}`);
  for (const reason of plan.prerequisites) console.log(`Required: ${reason}`);
  console.log(`Approval digest: ${plan.approvalDigest}`);
  console.log(`Local registration plan (contains commitment preimage): ${out}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'ENSv2 registration preview failed');
  process.exitCode = 1;
}
