/**
 * One racing operator for `scope-race.test.ts` (ADR-0025): a real process with
 * its own connection to the shared database, deciding `scope_change` items
 * through the built `InboxService`. Test-only: in production one runtime
 * makes every decision.
 *
 * Usage: `node scope-decider.mjs <home> <db-path>`, then over IPC:
 *   parent → `{ itemId, subjectRef, at }`: approve the item at the time `at` (ms)
 *   child  → `{ itemId, result }`: `granted`, or the refusal's code
 * The child sends `{ ready: true }` once its database is open.
 */
import { openDatabase } from '@factory/db';
import { ArtifactStore } from '../../apps/runtime/dist/artifacts.js';
import { InboxService } from '../../apps/runtime/dist/inbox.js';

const [home, dbPath] = process.argv.slice(2);
const { db, close } = openDatabase(dbPath);
const artifacts = new ArtifactStore(db, home, (text) => text);
const inbox = new InboxService(db, artifacts, () => undefined, null);

process.on('message', async (msg) => {
  if (msg === 'exit') {
    close();
    process.exit(0);
  }
  const { itemId, subjectRef, at } = msg;
  while (Date.now() < at);
  try {
    const input = { expectedVersion: 0, subjectRef, option: 'approve' };
    await inbox.decide(itemId, input, 'user:local');
    process.send({ itemId, result: 'granted' });
  } catch (err) {
    process.send({ itemId, result: err.code ?? String(err) });
  }
});
process.send({ ready: true });
