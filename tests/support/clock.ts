/**
 * The test clock (#132): a file holding how many milliseconds ahead of the
 * real time the runtime's clock is. A runtime started with `env` follows it,
 * also after a restart. Leases and process timeouts keep the real time.
 */
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestHome } from './factory.js';

export interface TestClock {
  /** Pass to `startRuntime`. */
  readonly env: NodeJS.ProcessEnv;
  readonly path: string;
  /** What the runtime's clock shows now (ms since the epoch), once it has seen the last move. */
  now(): number;
  /** Moves the clock forward. */
  advance(ms: number): void;
}

export function testClock(home: TestHome): TestClock {
  const path = join(home.dir, '..', 'test-clock');
  let ahead = 0;
  const save = () => {
    // Renamed into place, so the runtime never reads a half-written number.
    writeFileSync(`${path}.new`, `${String(ahead)}\n`);
    renameSync(`${path}.new`, path);
  };
  save();
  return {
    env: { FACTORY_TEST_CLOCK: path },
    path,
    now: () => Date.now() + ahead,
    advance: (ms) => {
      ahead += ms;
      save();
    },
  };
}
