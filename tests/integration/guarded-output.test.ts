/**
 * Output over the limit loses its start (ADR-0087). What is kept begins at a
 * whole word, since redaction can't know a token by the end of it alone.
 */
import { join } from 'node:path';
import { spawnGuarded } from '@factory/harness';
import { expect, it } from 'vitest';
import { tempDir } from '../support/factory.js';
import { fakeGitHubToken } from '../support/secrets.js';

it('never begins inside a token', async () => {
  const token = fakeGitHubToken();
  const dir = tempDir('factory-guarded-');
  const run = (maxOutputBytes: number, n: number) =>
    spawnGuarded({
      command: 'printf',
      args: ['%s', `first ${token} kept words`],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '' },
      timeoutMs: 10_000,
      spool: join(dir, `spool-${String(n)}`),
      maxOutputBytes,
    }).exit;
  expect((await run(1000, 1)).output).toContain(token); // control
  // The cut falls 10 characters into the token.
  const cut = await run(' kept words'.length + token.length - 10, 2);
  expect(cut).toMatchObject({ output: ' kept words', truncated: true });
});
