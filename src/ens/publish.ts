import type { Address, Hex } from 'viem';
import { buildPublicationPlan, type EnsPublicationReader, type PublicationPlan } from './plan.js';

export interface EnsPublicationWallet {
  address: Address;
  getChainId(): Promise<number>;
  send(transaction: { to: Address; data: Hex; value: '0x0' }): Promise<Hex>;
  wait(hash: Hex): Promise<{ status: 'success' | 'reverted' }>;
}

/** Revalidate approved records, then submit and verify each exact-node transaction in order. */
export async function publishApprovedPlan(
  saved: PublicationPlan,
  approvedDigest: string,
  reader: EnsPublicationReader,
  wallet: EnsPublicationWallet,
  onSubmitted?: (name: string, hash: Hex) => void,
): Promise<{ name: string; hash: Hex }[]> {
  if (saved.version !== 1) throw new Error('Unsupported ENS publication plan version.');
  if (saved.chainId !== 11155111) throw new Error('ENS publication requires Sepolia (11155111).');
  if (!saved.publisher || saved.publisher.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error('ENS publication wallet does not match the approved publisher.');
  }
  if (approvedDigest !== saved.approvalDigest) throw new Error('ENS publication approval digest does not match the saved plan.');
  let walletChain: number;
  try { walletChain = await wallet.getChainId(); }
  catch { throw new Error('Unable to check the ENS publication wallet chain.'); }
  if (walletChain !== 11155111) throw new Error('ENS publication wallet must use Sepolia (11155111).');

  // The saved unsigned transaction is untrusted: only freshly rebuilt transactions may be sent.
  const fresh = await buildPublicationPlan({
    backend: saved.backend,
    publisher: saved.publisher,
    records: saved.entries.map(entry => ({ name: entry.name, texts: entry.proposed })),
  }, reader);
  if (!fresh.ready || fresh.approvalDigest !== approvedDigest) {
    throw new Error('ENS publication state changed or is blocked; preview and approve a fresh plan.');
  }

  const completed: { name: string; hash: Hex }[] = [];
  for (const entry of fresh.entries) {
    if (!entry.transaction) continue;
    let hash: Hex;
    try { hash = await wallet.send(entry.transaction); }
    catch { throw new Error('ENS publication transaction submission failed; reconcile wallet activity before trying again.'); }
    onSubmitted?.(entry.name, hash);
    let receipt: { status: 'success' | 'reverted' };
    try { receipt = await wallet.wait(hash); }
    catch { throw new Error('ENS publication receipt check failed; reconcile the submitted transaction before trying again.'); }
    if (receipt.status !== 'success') throw new Error('ENS publication transaction reverted.');
    for (const [key, expected] of Object.entries(entry.proposed)) {
      let actual: string | null;
      try { actual = await reader.text(entry.resolver, entry.name, key); }
      catch { throw new Error('ENS publication RPC readback failed; reconcile the submitted transaction before trying again.'); }
      if (actual !== expected) throw new Error('ENS publication readback does not match the approved records.');
    }
    completed.push({ name: entry.name, hash });
  }
  return completed;
}
