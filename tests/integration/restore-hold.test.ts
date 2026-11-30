/**
 * Each place Restore Hold turns off (#142, ADR-0098), on its own, through the
 * built code. In a running factory they overlap, so a scenario can't show that
 * each one works. Each has a control: it works before the hold.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  fetchRemote,
  git as factoryGit,
  limitGit,
  remoteBranchHead,
  resolveCommit,
  updateRef,
} from '@factory/git';
import { GitHubPort } from '@factory/github';
import { spawnGuarded } from '@factory/harness';
import { expect, it } from 'vitest';
import { PassLoop } from '../../apps/runtime/dist/pass-loop.js';
import {
  enterRestoreHold,
  refusedInHold,
  refuseGitHub,
} from '../../apps/runtime/dist/restore-hold.js';
import { git, tempDir } from '../support/factory.js';
import { fakeGitHub } from '../support/github.js';

it('turns off loops, processes, GitHub, API changes and every git command but a read', async () => {
  const base = tempDir('factory-hold-');
  const [remote, clone] = [join(base, 'remote'), join(base, 'clone')];
  git('/', ['init', '-q', '-b', 'main', remote]);
  git(remote, ['commit', '-q', '--allow-empty', '-m', 'first']);
  git('/', ['clone', '-q', remote, clone]);
  const head = git(clone, ['rev-parse', 'HEAD']).trim();
  const push = () => factoryGit(['-C', clone, '-c', 'a.b=c', 'push', remote, 'HEAD:refs/heads/x']);
  const start = (name: string) =>
    spawnGuarded({
      ...{
        command: 'touch',
        args: [join(base, name)],
        cwd: base,
        env: { PATH: process.env['PATH'] ?? '' },
      },
      ...{ spool: join(base, `spool-${name}`), timeoutMs: 10_000 },
    }).exit;
  let passes = 0;
  const loop = new PassLoop(() => {
    passes++;
    return Promise.resolve(false);
  }, 20);
  const gh = await fakeGitHub();
  gh.addRepository('acme/repo', remote);
  const port = new GitHubPort({
    apiBaseUrl: gh.url,
    token: () => Promise.resolve({ ok: true, token: 'fake' }),
    refuse: refuseGitHub,
  });
  const read = () => port.findPullRequestByHead({ owner: 'acme', name: 'repo' }, 'x');

  // Controls: before the hold, each of them works.
  await fetchRemote(clone);
  await updateRef(clone, 'refs/factory/before', head);
  await push();
  await start('before');
  expect(existsSync(join(base, 'before'))).toBe(true);
  loop.start();
  await expect.poll(() => passes).toBeGreaterThan(1);
  expect((await read()).ok).toBe(true);
  expect(refusedInHold('POST', '/v1/jobs')).toBe(false);

  enterRestoreHold();
  const hold = /Restore Hold/;
  for (const body of [
    () => fetchRemote(clone),
    () => updateRef(clone, 'refs/factory/held', head),
    () => remoteBranchHead(clone, remote, 'main'),
    () => factoryGit(['-C', clone, 'config', 'a.b', 'c']),
    () => factoryGit(['clone', remote, join(base, 'other')]),
    push,
  ]) {
    await expect(body()).rejects.toThrow(hold);
  }
  expect(await resolveCommit(clone, 'HEAD')).toBe(head); // a local read still works
  expect(() => start('held')).toThrow(hold);
  expect(existsSync(join(base, 'held'))).toBe(false);
  const calls = gh.requests.length;
  expect(await read()).toMatchObject({ ok: false, failure: { kind: 'refused' } });
  expect(gh.requests.length).toBe(calls);
  await new Promise((r) => setTimeout(r, 50)); // one already running ends
  const before = passes;
  loop.wake();
  await new Promise((r) => setTimeout(r, 200));
  expect(passes).toBe(before);
  loop.halt();
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    expect(refusedInHold(method, '/v1/jobs')).toBe(true);
  }
  expect(refusedInHold('GET', '/v1/doctor')).toBe(true);
  expect(refusedInHold('GET', '/v1/jobs')).toBe(false);
  expect(refusedInHold('POST', '/v1/shutdown')).toBe(false);

  // The checks a human asked for may read a remote, and still change nothing.
  limitGit('remote_reads');
  expect(await remoteBranchHead(clone, remote, 'main')).toBe(head);
  await expect(push()).rejects.toThrow(hold);
  await expect(fetchRemote(clone)).rejects.toThrow(hold);
});
