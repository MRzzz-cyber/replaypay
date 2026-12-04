/** Read-only Sepolia publication preflight. Generates unsigned transactions for review. */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { resolve, dirname } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { getAddress, zeroAddress, formatUnits } from 'viem';
import { loadPublicationRecords, DEFAULT_BACKEND } from '../src/ens/catalog.js';
import { createPublicationReader, buildPublicationPlan } from '../src/ens/plan.js';

try {
  const { values } = parseArgs({ options: { url: { type: 'string' }, parent: { type: 'string' }, publisher: { type: 'string' }, out: { type: 'string' }, json: { type: 'boolean' } } });
  const address = values.publisher ?? process.env.ENS_PUBLISHER_ADDRESS;
  const publisher = address ? getAddress(address) : undefined;
  if (publisher === zeroAddress) throw new Error('Publisher must be a nonzero wallet address');
  const input = await loadPublicationRecords(values.url ?? process.env.ENS_BACKEND_URL ?? DEFAULT_BACKEND, values.parent ?? process.env.ENS_PARENT_NAME);
  const reader = createPublicationReader(process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com');
  const plan = await buildPublicationPlan({ ...input, publisher }, reader);
  const out = resolve(values.out ?? `.tmp/ens-publication-${Date.now()}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(plan, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  if (values.json) console.log(JSON.stringify(plan, null, 2));
  else {
    console.log(`Sepolia (${plan.chainId}) · ENS ${plan.protocol ?? 'v1'} unsigned publication plan`);
    console.log(`Backend: ${plan.backend}`);
    console.log(`Publisher: ${plan.publisher ?? '(select your Sepolia wallet)'}`);
    for (const entry of plan.entries) {
      console.log(`\n${entry.name} · ${formatUnits(BigInt(entry.proposed['x402.price']), 8)} HBAR/run`);
      console.log(`  payTo: ${entry.proposed['x402.payTo']}`);
      console.log(`  endpoint: ${entry.proposed.url}`);
      console.log(`  changed fields: ${entry.changes.length} · simulation: ${entry.simulation}`);
      for (const condition of entry.prerequisites) console.log(`  Required: ${condition}`);
    }
    console.log(`\nReady: ${plan.ready}`);
    console.log(`Approval digest: ${plan.approvalDigest}`);
    console.log(`Unsigned plan: ${out}`);
  }
} catch (error) {
  console.error('ENS publication preflight failed:', error instanceof Error ? error.message : 'Unknown preflight failure');
  process.exitCode = 1;
}
