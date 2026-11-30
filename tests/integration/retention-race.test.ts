/**
 * Retention never overlaps a backup (#145, ADR-0101): two real processes race
 * to start each, against one real SQLite file. Neither ever runs while the
 * other does. Two processes writing one database exist only in this tier
 * (ADR-0025).
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openDatabase, schema } from '@factory/db';
import { expect, it } from 'vitest';
import { beginBackup } from '../../apps/runtime/dist/backups.js';
import { beginRetentionRun } from '../../apps/runtime/dist/retention.js';
import { tempDir } from '../support/factory.js';

const racer = fileURLToPath(new URL('./maintenance-racer.mjs', import.meta.url));
const ROUNDS = 400;

interface Result {
  started: number;
  refused: number;
  overlaps: number;
}

async function race(dbPath: string, kind: string): Promise<Result> {
  const run = await promisify(execFile)(process.execPath, [racer, dbPath, kind, String(ROUNDS)]);
  return JSON.parse(run.stdout) as Result;
}

it('a retention run and a backup never run at once, whichever starts first', async () => {
  const dbPath = join(tempDir('factory-race-'), 'factory.db');
  openDatabase(dbPath).close();
  const [retention, backup] = await Promise.all([
    race(dbPath, 'retention'),
    race(dbPath, 'backup'),
  ]);
  for (const result of [retention, backup]) {
    expect(result.overlaps).toBe(0);
    expect(result.started).toBeGreaterThan(0);
    expect(result.started + result.refused).toBe(ROUNDS);
  }
  // They really did meet.
  expect(retention.refused + backup.refused).toBeGreaterThan(0);
});

it('neither starts while the other runs, nor retention in Restore Hold', () => {
  const handle = openDatabase(join(tempDir('factory-race-'), 'factory.db'));
  const { db } = handle;
  const now = new Date().toISOString();
  const backup = {
    ...{ id: 'bak_1', directory: '/nowhere', state: 'running', requestedBy: 'test' },
    ...{ startedAt: now, finishedAt: null, error: null, files: null, bytes: null },
  };
  beginBackup(db, backup);
  expect(beginRetentionRun(db, { days: 30, now })).toBe('backup_running');
  db.delete(schema.backups).run();
  expect(beginRetentionRun(db, { days: 30, now })).toMatchObject({ state: 'running' });
  expect(() => {
    beginBackup(db, backup);
  }).toThrow(/retention is deleting/);
  db.delete(schema.retentionRuns).run();
  db.insert(schema.restores)
    .values({ id: 'bak_0', state: 'held', backedUpAt: now, version: 1 })
    .run();
  expect(beginRetentionRun(db, { days: 30, now })).toBe('restore_hold');
  handle.close();
});
