/** Print verified live-backend ENS records. This command produces an unsigned publication preview. */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { loadPublicationRecords, DEFAULT_BACKEND } from '../src/ens/catalog.js';

try {
  const { values } = parseArgs({ options: { url: { type: 'string' }, parent: { type: 'string' }, json: { type: 'boolean' } } });
  const result = await loadPublicationRecords(values.url ?? process.env.ENS_BACKEND_URL ?? DEFAULT_BACKEND, values.parent ?? process.env.ENS_PARENT_NAME ?? undefined);
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Sepolia ENS record preview · live backend: ${result.backend}`);
    for (const record of result.records) {
      console.log(`\n# ${record.name}`);
      for (const [key, value] of Object.entries(record.texts)) console.log(`${key.padEnd(14)} ${value}`);
    }
    console.log('\nRun npm run ens:plan for ownership, resolver, current-value and transaction checks.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'ENS record preview failed');
  process.exitCode = 1;
}
