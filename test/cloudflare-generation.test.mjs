import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { resolve, join, sep } from 'node:path';
import { generateContainerGeneration } from '../scripts/cloudflare-preflight.mjs';

test('generation tracks Docker inputs and excludes runtime secrets and its own generated output', () => {
  const parent = resolve('.tmp');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'generation-test-'));
  try {
    mkdirSync(join(root, 'src')); mkdirSync(join(root, 'skills'));
    for (const file of ['Dockerfile', 'package.json', 'package-lock.json']) writeFileSync(join(root, file), 'fixture');
    writeFileSync(join(root, 'src/main.ts'), 'version1');
    writeFileSync(join(root, 'skills/news.json'), '{}');
    const first = generateContainerGeneration(root);
    assert.equal(generateContainerGeneration(root), first);
    writeFileSync(join(root, '.env'), 'AGENT_PRIVATE_KEY=never-hash-secrets');
    assert.equal(generateContainerGeneration(root), first);
    assert.ok(!readFileSync(join(root, '.tmp/cloudflare-generation.mjs'), 'utf8').includes('never-hash-secrets'));
    writeFileSync(join(root, 'src/main.ts'), 'version2');
    const beforeUi = generateContainerGeneration(root);
    assert.notEqual(beforeUi, first);
    mkdirSync(join(root, 'public/app'), { recursive: true });
    writeFileSync(join(root, 'public/app/index.html'), '<p>ui v1</p>');
    const uiOne = generateContainerGeneration(root);
    assert.notEqual(uiOne, beforeUi, 'adding the web app rolls the container');
    writeFileSync(join(root, 'public/app/index.html'), '<p>ui v2</p>');
    const second = generateContainerGeneration(root);
    assert.notEqual(second, uiOne, 'a UI change rolls the container');
    writeFileSync(join(root, 'wrangler.jsonc'), JSON.stringify({ vars: { D1_DATABASE_ID: 'database-one' } }));
    const configured = generateContainerGeneration(root);
    assert.notEqual(configured, second);
    writeFileSync(join(root, 'wrangler.jsonc'), JSON.stringify({ vars: { D1_DATABASE_ID: 'database-one', CF_D1_API_TOKEN: 'never-hash-secrets' } }));
    assert.equal(generateContainerGeneration(root), configured);
  } finally {
    assert.ok(root.startsWith(parent + sep + 'generation-test-'));
    rmSync(root, { recursive: true });
  }
});
