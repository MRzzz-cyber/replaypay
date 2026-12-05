import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, type Address, type Hex } from 'viem';
import { buildRegistrationPlan, executeApprovedRegistration, ENS_V2_USDC_ABI, type RegistrationSnapshot } from '../src/ens/register.js';
const owner: Address = '0x1111111111111111111111111111111111111111';
const input = { name: 'replaypay.eth', owner, secret: `0x${'12'.repeat(32)}` as Hex };
const state = (): RegistrationSnapshot => ({ chainId: 11155111, timestamp: 1000n, authorized: true, available: false, owner, quote: 0n, tokenBalance: 0n, allowance: 0n, gasBalance: 0n, commitmentTimestamp: 0n, minCommitmentAge: 60n, maxCommitmentAge: 86400n });

test('already owned root with no allowance performs a genuine no-op even with no ETH', async () => {
  const snapshot = state();
  const plan = buildRegistrationPlan(input, snapshot);
  assert.equal(plan.ready, true);
  const result = await executeApprovedRegistration(plan, plan.approvalDigest, {
    snapshot: async () => snapshot,
    simulate: async () => { throw new Error('must not simulate a no-op'); },
    waitUntil: async () => { throw new Error('must not wait'); },
  }, { address: owner, getChainId: async () => 11155111, send: async () => { throw new Error('must not submit'); }, wait: async () => { throw new Error('must not wait for receipt'); } });
  assert.equal(result.status, 'already-owned');
  assert.deepEqual(result.transactions, []);
});

test('already owned root requires only the bounded revocation gas when allowance remains', async () => {
  const snapshot = { ...state(), allowance: 100n, gasBalance: 80000n * 5000000000n };
  const plan = buildRegistrationPlan(input, snapshot);
  assert.equal(plan.ready, true);
  let submissions = 0;
  const result = await executeApprovedRegistration(plan, plan.approvalDigest, { snapshot: async () => snapshot, simulate: async () => {}, waitUntil: async () => { throw new Error('must not wait'); } }, {
    address: owner, getChainId: async () => 11155111,
    send: async tx => {
      submissions++;
      const decoded = decodeFunctionData({ abi: ENS_V2_USDC_ABI, data: tx.data });
      assert.equal(decoded.functionName, 'approve');
      assert.equal(decoded.args[1], 0n);
      return `0x${'34'.repeat(32)}` as Hex;
    },
    wait: async () => { snapshot.allowance = 0n; snapshot.gasBalance = 0n; return { status: 'success' }; },
  });
  assert.equal(submissions, 1);
  assert.deepEqual(result.transactions.map(tx => tx.phase), ['revoke']);
});
