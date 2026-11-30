/**
 * One racing process for `retention-race.test.ts` (ADR-0025): with its own
 * connection, it starts and ends backups or retention runs through the built
 * runtime, as fast as it can. While one of its own is running, it reports
 * whether it saw the other kind running too. Test-only: one writer.
 *
 * Usage: `node maintenance-racer.mjs <db-path> <backup|retention> <rounds>`.
 * Prints `{ started, refused, overlaps }` as JSON.
 */
import { openDatabase, schema } from '@factory/db';
import { eq } from 'drizzle-orm';
import { beginBackup } from '../../apps/runtime/dist/backups.js';
import { beginRetentionRun, finishRetentionRun } from '../../apps/runtime/dist/retention.js';

const [dbPath, kind, rounds] = process.argv.slice(2);
const handle = openDatabase(dbPath);
const { db } = handle;
const result = { started: 0, refused: 0, overlaps: 0 };

/** Up to 3 ms, so a refused process doesn't use up its rounds while the other runs. */
const pause = () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.random() * 3);
};

const running = (table) => db.select().from(table).where(eq(table.state, 'running')).all().length;

for (let i = 0; i < Number(rounds); i++) {
  pause();
  const now = new Date().toISOString();
  if (kind === 'retention') {
    const run = beginRetentionRun(db, { days: 30, now });
    if (typeof run === 'string') {
      result.refused++;
    } else {
      result.started++;
      for (let n = 0; n < 5; n++) if (running(schema.backups) > 0) result.overlaps++;
      finishRetentionRun(db, run.id, now);
    }
  } else {
    const id = `bak_race_${String(i)}`;
    const none = { finishedAt: null, error: null, files: null, bytes: null };
    const row = { id, directory: '/nowhere', state: 'running', requestedBy: 'test', ...none };
    try {
      beginBackup(db, { ...row, startedAt: now });
    } catch (err) {
      if (err.code !== 'retention_running') throw err;
      result.refused++;
      continue;
    }
    result.started++;
    for (let n = 0; n < 5; n++) if (running(schema.retentionRuns) > 0) result.overlaps++;
    db.update(schema.backups).set({ state: 'failed' }).where(eq(schema.backups.id, id)).run();
  }
}
handle.close();
process.stdout.write(JSON.stringify(result));
