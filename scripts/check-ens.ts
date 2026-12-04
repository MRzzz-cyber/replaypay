/** Verify usable ReplayPay ENS discovery on Sepolia; optional mainnet mode only checks resolver connectivity. */
import { createPublicClient, http } from 'viem';
import { mainnet } from 'viem/chains';
import { normalize } from 'viem/ens';
import { optional } from '../src/env.js';
import { resolveEnsSkill } from '../src/ens/read.js';

const args = process.argv.slice(2);
const name = args.find(a => a !== 'mainnet' && !a.startsWith('--')) ?? optional('ENS_NAME');
try {
  if (!name) throw new Error('Provide the skill ENS name: npm run check:ens -- news.skills.your-name.eth');
  if (args.includes('mainnet')) {
    const client = createPublicClient({ chain: mainnet, transport: http('https://ethereum-rpc.publicnode.com', { timeout: 15_000, retryCount: 1 }) });
    if (await client.getChainId() !== 1) throw new Error('Expected Ethereum mainnet RPC for connectivity mode');
    const ens = normalize(name.trim());
    const resolver = await client.getEnsResolver({ name: ens });
    if (!resolver) throw new Error(`${ens} has no effective mainnet resolver`);
    console.log(JSON.stringify({ mode: 'mainnet-connectivity-only', name: ens, resolver }, null, 2));
  } else {
    const record = await resolveEnsSkill(name);
    console.log('Sepolia ReplayPay ENS discovery verified:');
    console.log(JSON.stringify(record, null, 2));
  }
} catch (error) {
  console.error('ENS verification failed:', error instanceof Error ? error.message : 'Unknown ENS error');
  process.exitCode = 1;
}
