import { createPublicClient, http } from 'viem';
import { sepolia } from 'viem/chains';
import { normalize } from 'viem/ens';
import { ENS_KEYS, recordFromTexts, type SkillRecord } from './records.js';

export interface EnsReadClient {
  getChainId(): Promise<number>;
  getEnsResolver(input: { name: string }): Promise<string | null>;
  getEnsText(input: { name: string; key: string; strict?: boolean }): Promise<string | null>;
}

/** A missing record is distinct from a transport failure or wrong-chain RPC. No payment occurs here. */
export async function resolveEnsSkillWithClient(name: string, client: EnsReadClient): Promise<SkillRecord> {
  const ens = normalize(name.trim());
  let chainId: number;
  try { chainId = await client.getChainId(); }
  catch { throw new Error('ENS RPC request failed while checking the Sepolia chain.'); }
  if (chainId !== sepolia.id) throw new Error(`ENS RPC is on chain ${chainId}; expected Sepolia (${sepolia.id}).`);
  let resolver: string | null;
  try { resolver = await client.getEnsResolver({ name: ens }); }
  catch { throw new Error(`ENS RPC or resolver lookup failed for ${ens}.`); }
  if (!resolver || /^0x0+$/.test(resolver)) throw new Error(`${ens} has no effective ENS resolver on Sepolia. Check registration and resolver setup.`);
  let values: (string | null)[];
  try { values = await Promise.all(ENS_KEYS.map(key => client.getEnsText({ name: ens, key, strict: true }))); }
  catch { throw new Error(`ENS RPC or resolver text lookup failed for ${ens}; records could not be verified.`); }
  return recordFromTexts(ens, Object.fromEntries(ENS_KEYS.map((key, i) => [key, values[i]])));
}

export async function resolveEnsSkill(name: string, rpcUrl = process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com'): Promise<SkillRecord> {
  const client = createPublicClient({ chain: sepolia, transport: http(rpcUrl, { timeout: 15_000, retryCount: 1 }) });
  return resolveEnsSkillWithClient(name, client);
}
