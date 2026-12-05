import { config } from 'dotenv';
config({ path: '.env.local' });

import { buildOverview, loadDataset } from '../src/analytics.js';
import { getStore } from '../src/store.js';
import { syncWithX3 } from '../src/x3-sync.js';

async function main() {
  const store = getStore();
  console.log(`Syncing into storage backend: ${store.backend}`);

  let round = 0;
  let result;
  do {
    round += 1;
    result = await syncWithX3({ timeBudgetMs: 60_000, pageLimit: 50 });
    console.log(`Sync round ${round}:`, JSON.stringify(result));
  } while (!result.complete && round < 10);

  const dataset = await loadDataset();
  const meta = await store.getSyncMeta();
  const overview = buildOverview(dataset, meta.lastSyncedAt);

  console.log('\n=== X3 Force Overview ===');
  console.log(JSON.stringify(overview, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
