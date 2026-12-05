/** Sepolia post-Amsterdam caps, verified against live ENSv2 bytecode simulation. */
export const DEFAULT_ENS_MAX_FEE_PER_GAS = 1_000_000_000n;
export const REGISTRATION_GAS = {
  mint: 200_000, approve: 180_000, commit: 180_000, register: 1_200_000, revoke: 100_000,
} as const;
export const SETUP_GAS = {
  deployResolver: 6_500_000, deployRootRegistry: 1_200_000, deploySkillsRegistry: 1_200_000,
  setRootParent: 350_000, setSkillsParent: 350_000,
  registerSkills: 800_000, registerNews: 700_000, registerTarget: 700_000,
} as const;
export const REGISTRATION_MAX_GAS = Object.values(REGISTRATION_GAS).reduce((sum, gas) => sum + BigInt(gas), 0n);
export const SETUP_MAX_GAS = Object.values(SETUP_GAS).reduce((sum, gas) => sum + BigInt(gas), 0n);
