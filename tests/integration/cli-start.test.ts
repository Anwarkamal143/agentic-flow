/**
 * The CLI's start (ADR-0097): only `backup verify` and `restore` read a
 * database, and loading what that takes makes a start about three times
 * slower. So no other command may load it. Counted, never timed.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { emptyHome } from '../support/factory.js';
import { cliEntry } from '../support/paths.js';

const recorder = new URL('./record-modules.mjs', import.meta.url).href;

/** How many of SQLite's and drizzle-orm's modules a command loads. */
function databaseModules(args: string[]): number {
  const home = emptyHome();
  const file = join(home.dir, '..', 'modules.json');
  spawnSync(process.execPath, ['--import', recorder, cliEntry, ...args], {
    env: { ...home.env, RECORD_MODULES: file },
  });
  const { loaded } = JSON.parse(readFileSync(file, 'utf8')) as { loaded: string[] };
  expect(loaded.some((m) => m.includes('/apps/cli/dist/main.js'))).toBe(true);
  return loaded.filter((m) => /\/(drizzle-orm|better-sqlite3)\//.test(m)).length;
}

it('loads nothing of a database, except to verify or restore a backup', () => {
  for (const args of [['help'], ['status'], ['backup', 'list'], ['job', 'list']]) {
    expect(databaseModules(args), args.join(' ')).toBe(0);
  }
  expect(databaseModules(['backup', 'verify', '/nowhere'])).toBeGreaterThan(50); // control
});
