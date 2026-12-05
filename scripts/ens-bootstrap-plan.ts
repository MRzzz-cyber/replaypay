/** Build the complete ENSv2 deployment + registration proposal using public reads only. */
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { formatEther, formatUnits, getAddress, parseUnits, toHex } from 'viem';
import { normalize } from 'viem/ens';
import { DEFAULT_BACKEND, loadPublicationRecords } from '../src/ens/catalog.js';
import { buildSetupPlan } from '../src/ens/setup.js';
import { createSetupReader } from '../src/ens/setup-rpc.js';
import { buildRegistrationPlan, normalizeRegistrationInput, computeRegistrationCommitment } from '../src/ens/register.js';
import { createRegistrationReader } from '../src/ens/register-rpc.js';
import { buildBootstrapPlan } from '../src/ens/bootstrap.js';

try {
  const { values } = parseArgs({ options: { name: { type: 'string' }, publisher: { type: 'string' }, url: { type: 'string' }, days: { type: 'string' }, 'max-usdc': { type: 'string' }, 'max-gwei': { type: 'string' }, out: { type: 'string' } } });
  const address = values.publisher ?? process.env.ENS_PUBLISHER_ADDRESS;
  if (!address) throw new Error('Provide --publisher or the public ENS_PUBLISHER_ADDRESS.');
  const owner = getAddress(address);
  const name = normalize((values.name ?? process.env.ENS_ROOT_NAME ?? 'replaypay.eth').trim());
  const days = values.days ?? '365';
  const rent = values['max-usdc'] ?? '9';
  const gwei = values['max-gwei'] ?? '1';
  if (!/^[1-9]\d*$/.test(days) || !/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(rent) || !/^[1-9]\d*$/.test(gwei)) throw new Error('Use positive integer days/gwei and a positive USDC budget with at most 6 decimals.');
  const base = normalizeRegistrationInput({ name, owner, secret: toHex(randomBytes(32)), durationSeconds: BigInt(days) * 86400n, maxRent: parseUnits(rent, 6), maxFeePerGas: BigInt(gwei) * 1_000_000_000n });
  const catalog = await loadPublicationRecords(values.url ?? process.env.ENS_BACKEND_URL ?? DEFAULT_BACKEND, `skills.${name}`);
  const rpc = process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com';
  const setupReader = createSetupReader(rpc, owner);
  const initial = await setupReader.environment();
  const salt = () => BigInt(toHex(randomBytes(32)));
  const setup = await buildSetupPlan({ name, owner, records: catalog.records, salts: { resolver: salt(), rootRegistry: salt(), skillsRegistry: salt() }, registryExpiry: initial.timestamp + base.durationSeconds, maxFeePerGas: base.maxFeePerGas }, setupReader);
  const registrationInput = normalizeRegistrationInput({ ...base, subregistry: setup.addresses.rootRegistry, resolver: setup.addresses.resolver });
  const registrationReader = createRegistrationReader(rpc, owner);
  const state = await registrationReader.snapshot(registrationInput, computeRegistrationCommitment(registrationInput));
  const registration = buildRegistrationPlan(registrationInput, state);
  const plan = buildBootstrapPlan(catalog.backend, setup, registration, state.gasBalance);
  if (!state.available && (state.subregistry?.toLowerCase() !== setup.addresses.rootRegistry.toLowerCase() || state.resolver?.toLowerCase() !== setup.addresses.resolver.toLowerCase())) {
    plan.ready = false;
    plan.prerequisites.push('The existing root uses a different hierarchy; review its configuration before deploying another tree.');
  }
  const out = resolve(values.out ?? `.tmp/ens-bootstrap-${Date.now()}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  console.log(`Complete Sepolia ENSv2 proposal: ${name} · owner ${owner}`);
  console.log(`Backend: ${plan.backend}`);
  console.log(`Annual rent quote: ${formatUnits(state.quote, 6)} test USDC · approved ceiling: ${formatUnits(base.maxRent, 6)} test USDC`);
  console.log(`Maximum total gas: ${formatEther(BigInt(plan.maxGasCost))} Sepolia ETH at ${gwei} gwei`);
  console.log(`Wallet gas balance: ${formatEther(state.gasBalance)} Sepolia ETH`);
  console.log(`Resolver: ${setup.addresses.resolver}`);
  console.log(`Root registry: ${setup.addresses.rootRegistry}`);
  console.log(`Skills registry: ${setup.addresses.skillsRegistry}`);
  for (const record of setup.intent.records) console.log(`Skill: ${record.name} · ${formatUnits(BigInt(record.texts['x402.price']), 8)} HBAR/run · ${record.texts.url}`);
  console.log(`Ready: ${plan.ready}`);
  for (const reason of plan.prerequisites) console.log(`Required: ${reason}`);
  console.log(`Approval digest: ${plan.approvalDigest}`);
  console.log(`Local plan (contains commitment preimage): ${out}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'ENSv2 complete proposal failed');
  process.exitCode = 1;
}
