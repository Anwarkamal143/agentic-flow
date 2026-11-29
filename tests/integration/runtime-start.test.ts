/**
 * The runtime's start (ADR-0077): Node looks up each drizzle-orm file again
 * for every import of it, re-reading its 179 KB `package.json`. The shipped
 * entry answers the repeats itself and changes nothing else: exactly the same
 * modules load. Counted, never timed. The entry runs on a home that was never
 * initialized, so it loads every module and then exits.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { emptyHome } from '../support/factory.js';
import { runtimeEntry } from '../support/paths.js';

const recorder = new URL('./record-modules.mjs', import.meta.url).href;
const plainEntry = fileURLToPath(new URL('../../apps/runtime/dist/main.js', import.meta.url));

interface Recorded {
  drizzleLookups: number;
  loaded: string[];
}

function modulesOf(entry: string): Recorded {
  const home = emptyHome();
  const file = join(home.dir, '..', `modules-${String(process.pid)}-${String(Date.now())}.json`);
  const run = spawnSync(process.execPath, ['--import', recorder, entry], {
    env: { ...home.env, RECORD_MODULES: file },
    encoding: 'utf8',
  });
  expect(run.stderr).toContain('is not initialized');
  expect(run.status).toBe(1);
  return JSON.parse(readFileSync(file, 'utf8')) as Recorded;
}

it('looks drizzle-orm up a few times, not once per import, and loads the same modules', () => {
  const plain = modulesOf(plainEntry);
  const shipped = modulesOf(runtimeEntry);

  expect(plain.drizzleLookups).toBeGreaterThan(300);
  expect(shipped.drizzleLookups).toBeLessThan(20);
  const entries = /\/apps\/runtime\/dist\/(start|resolve-once)\.js$/;
  expect(shipped.loaded.filter((m) => !entries.test(m))).toEqual(plain.loaded);
  expect(plain.loaded.filter((m) => m.includes('/drizzle-orm/')).length).toBeGreaterThan(50);
});

it('is the entry `factory start` runs', () => {
  const fromCli = createRequire(new URL('../../apps/cli/package.json', import.meta.url));
  expect(fromCli.resolve('@factory/runtime')).toBe(runtimeEntry);
});
