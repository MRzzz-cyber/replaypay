import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zeroAddress, type Address } from 'viem';
import { ENS_V2_ETH_REGISTRY, ENS_V2_ROOT_REGISTRY, resolveV2ExactResolver } from '../src/ens/v2.js';

const exampleRegistry = '0x1111111111111111111111111111111111111111' as Address;
const skillsRegistry = '0x2222222222222222222222222222222222222222' as Address;
const leafResolver = '0x3333333333333333333333333333333333333333' as Address;
type Call = ['subregistry' | 'resolver', Address, string];
type Gateway = Parameters<typeof resolveV2ExactResolver>[1];

function fixture() {
  const calls: Call[] = [];
  const subregistries = new Map<string, Address>([
    [`${ENS_V2_ROOT_REGISTRY}:eth`, ENS_V2_ETH_REGISTRY],
    [`${ENS_V2_ETH_REGISTRY}:example`, exampleRegistry],
    [`${exampleRegistry}:skills`, skillsRegistry],
  ]);
  const gateway: Gateway = {
    getSubregistry: async (registry, label) => {
      calls.push(['subregistry', registry, label]);
      return subregistries.get(`${registry}:${label}`) ?? zeroAddress;
    },
    getResolver: async (registry, label) => {
      calls.push(['resolver', registry, label]);
      return registry === skillsRegistry && label === 'news' ? leafResolver : zeroAddress;
    },
  };
  return { gateway, calls, subregistries };
}

const exactCalls: Call[] = [
  ['subregistry', ENS_V2_ROOT_REGISTRY, 'eth'],
  ['subregistry', ENS_V2_ETH_REGISTRY, 'example'],
  ['subregistry', exampleRegistry, 'skills'],
  ['resolver', skillsRegistry, 'news'],
];

test('V2 exact resolver traverses right-to-left to the parent and reads only the leaf resolver', async () => {
  const { gateway, calls } = fixture();
  assert.equal(await resolveV2ExactResolver('news.skills.example.eth', gateway), leafResolver);
  assert.deepEqual(calls, exactCalls);
});

test('V2 missing leaf resolver returns zero without falling back to an ancestor resolver', async () => {
  const { gateway, calls } = fixture();
  gateway.getResolver = async (registry, label) => {
    calls.push(['resolver', registry, label]);
    return registry === skillsRegistry ? zeroAddress : leafResolver;
  };
  assert.equal(await resolveV2ExactResolver('news.skills.example.eth', gateway), zeroAddress);
  assert.deepEqual(calls, exactCalls);
});

test('V2 missing intermediate subregistry stops before further subregistry or resolver calls', async () => {
  const { gateway, calls, subregistries } = fixture();
  subregistries.delete(`${ENS_V2_ETH_REGISTRY}:example`);
  assert.equal(await resolveV2ExactResolver('news.skills.example.eth', gateway), zeroAddress);
  assert.deepEqual(calls, exactCalls.slice(0, 2));
});

test('V2 missing TLD subregistry stops immediately', async () => {
  const { gateway, calls, subregistries } = fixture();
  subregistries.delete(`${ENS_V2_ROOT_REGISTRY}:eth`);
  assert.equal(await resolveV2ExactResolver('news.skills.example.eth', gateway), zeroAddress);
  assert.deepEqual(calls, exactCalls.slice(0, 1));
});

test('V2 subregistry RPC exceptions propagate unchanged and stop traversal', async () => {
  const { gateway, calls } = fixture();
  const failure = new Error('subregistry RPC unavailable');
  const getSubregistry = gateway.getSubregistry;
  gateway.getSubregistry = async (registry, label) => {
    if (label === 'example') {
      calls.push(['subregistry', registry, label]);
      throw failure;
    }
    return getSubregistry(registry, label);
  };
  await assert.rejects(resolveV2ExactResolver('news.skills.example.eth', gateway), error => error === failure);
  assert.deepEqual(calls, exactCalls.slice(0, 2));
});

test('V2 leaf resolver RPC exceptions propagate unchanged', async () => {
  const { gateway, calls } = fixture();
  const failure = new Error('resolver RPC unavailable');
  gateway.getResolver = async (registry, label) => {
    calls.push(['resolver', registry, label]);
    throw failure;
  };
  await assert.rejects(resolveV2ExactResolver('news.skills.example.eth', gateway), error => error === failure);
  assert.deepEqual(calls, exactCalls);
});

test('V2 exact resolver normalizes case and surrounding whitespace before gateway calls', async () => {
  const { gateway, calls } = fixture();
  assert.equal(await resolveV2ExactResolver('  NEWS.Skills.Example.ETH  ', gateway), leafResolver);
  assert.deepEqual(calls, exactCalls);
});

test('V2 exact resolver normalizes Unicode labels before querying the leaf', async () => {
  const { gateway, calls } = fixture();
  assert.equal(await resolveV2ExactResolver(' E\u0301.Example.ETH ', gateway), zeroAddress);
  assert.deepEqual(calls, [
    ['subregistry', ENS_V2_ROOT_REGISTRY, 'eth'],
    ['subregistry', ENS_V2_ETH_REGISTRY, 'example'],
    ['resolver', exampleRegistry, 'é'],
  ]);
});

test('V2 TLD resolver is queried directly on the root registry', async () => {
  const { gateway, calls } = fixture();
  assert.equal(await resolveV2ExactResolver(' ETH ', gateway), zeroAddress);
  assert.deepEqual(calls, [['resolver', ENS_V2_ROOT_REGISTRY, 'eth']]);
});

test('V2 invalid names reject before gateway calls', async () => {
  const { gateway, calls } = fixture();
  await assert.rejects(resolveV2ExactResolver('example..eth', gateway));
  assert.deepEqual(calls, []);
});
