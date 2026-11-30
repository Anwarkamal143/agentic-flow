/**
 * The git part of a backup (#141, ADR-0097), through the built `@factory/git`:
 * ref deletion waits while one runs, and nothing a Harness can change in the
 * shared `.git` hides a commit from the bundle.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addWorktree,
  bundleClone,
  checkBundle,
  fetchRemote,
  KEPT_COMMIT_PREFIX,
  pauseRefDeletion,
  releaseBranch,
  removeWorktree,
} from '@factory/git';
import { expect, it } from 'vitest';
import { git, tempDir } from '../support/factory.js';

function commit(repo: string, message: string): string {
  git(repo, ['commit', '-q', '--allow-empty', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

/** A remote with the branch `gone`, and a clone that fetched it. */
function cloned(): { remote: string; clone: string; head: string } {
  const base = tempDir('factory-bundle-');
  const remote = join(base, 'remote');
  const clone = join(base, 'clone');
  git('/', ['init', '-q', '-b', 'main', remote]);
  const head = commit(remote, 'first');
  git(remote, ['branch', 'gone']);
  git('/', ['clone', '-q', remote, clone]);
  return { remote, clone, head };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bundle = (clone: string, required: string[], optional: string[] = []) => {
  const dir = tempDir('factory-bundle-out-');
  const file = join(dir, 'out.bundle');
  const work = join(dir, 'work');
  return bundleClone({
    ...{ clone, work, file, signal: new AbortController().signal },
    ...{ required: new Set(required), optional: new Set(optional) },
  }).then((result) => ({ result, file, work, dir }));
};

it('holds back each kind of ref deletion until the backup ends, and waits for one in progress', async () => {
  const { remote, clone, head } = cloned();
  const tree = join(tempDir(), 'tree');
  const stale = join(tempDir(), 'stale');
  await addWorktree({ repo: clone, path: tree, branch: 'work', startSha: head });
  await addWorktree({ repo: clone, path: stale, branch: 'stale', startSha: head });
  git('/', ['-C', stale, 'rev-parse', 'HEAD']);
  writeFileSync(join(clone, '.git', 'worktrees', 'stale', 'gitdir'), '/nowhere/.git\n');
  git(remote, ['branch', '-D', 'gone']);
  const refs = () => git(clone, ['for-each-ref', '--format=%(refname)']);
  expect(refs()).toContain('refs/remotes/origin/gone');

  let deletions: Promise<unknown> | undefined;
  await pauseRefDeletion(async () => {
    deletions = Promise.all([
      fetchRemote(clone),
      removeWorktree(clone, tree),
      releaseBranch(clone, 'stale'),
    ]);
    await sleep(500);
    expect(refs()).toContain('refs/remotes/origin/gone');
    expect(existsSync(tree)).toBe(true);
    expect(existsSync(join(clone, '.git', 'worktrees', 'stale'))).toBe(true);
    await expect(pauseRefDeletion(() => Promise.resolve())).rejects.toThrow('already paused');
  });
  await deletions;
  expect(refs()).not.toContain('refs/remotes/origin/gone');
  expect(existsSync(tree)).toBe(false);
  expect(existsSync(join(clone, '.git', 'worktrees', 'stale'))).toBe(false);

  // One already running ends first.
  git(remote, ['branch', 'late']);
  await fetchRemote(clone);
  git(remote, ['branch', '-D', 'late']);
  const running = fetchRemote(clone);
  await pauseRefDeletion(() => {
    expect(refs()).not.toContain('refs/remotes/origin/late');
    return Promise.resolve();
  });
  await running;
});

it('a backup that fails lets ref deletion go on', async () => {
  const { clone } = cloned();
  await expect(pauseRefDeletion(() => Promise.reject(new Error('failed')))).rejects.toThrow(
    'failed',
  );
  await fetchRemote(clone);
});

it("bundles every ref, the factory's own too, and a needed commit no ref reaches", async () => {
  const { clone, head } = cloned();
  const kept = commit(clone, 'kept by a factory ref');
  git(clone, ['update-ref', 'refs/factory/attempts/one', kept]);
  git(clone, ['reset', '-q', '--hard', head]);
  const lost = commit(clone, 'reached by no ref');
  git(clone, ['reset', '-q', '--hard', head]);
  git(clone, ['tag', '-a', 'v1', '-m', 'a tag object']);
  git(clone, ['update-ref', 'refs/odd/tree', git(clone, ['rev-parse', 'HEAD^{tree}']).trim()]);
  const before = git(clone, ['for-each-ref']);

  const unknown = 'f'.repeat(40);
  const { result, file, work } = await bundle(clone, [kept, lost, head], [unknown]);
  if (result.kind !== 'bundled') throw new Error(result.kind);
  expect(result.refs).toMatchObject({
    'refs/factory/attempts/one': kept,
    [`${KEPT_COMMIT_PREFIX}${lost}`]: lost,
    'refs/remotes/origin/gone': head,
  });
  expect(Object.keys(result.refs)).not.toContain(`${KEPT_COMMIT_PREFIX}${kept}`);
  expect(git(clone, ['for-each-ref'])).toBe(before); // the clone isn't changed
  expect(existsSync(work)).toBe(false);

  const check = (refs: Record<string, string>, commits: string[]) =>
    checkBundle({ file, work, refs, commits });
  expect(await check(result.refs, [kept, lost, head])).toEqual([]);
  expect(await check({ ...result.refs, 'refs/heads/x': head }, [])).toHaveLength(1);
  expect(await check(result.refs, [unknown])).toHaveLength(1);

  const missing = await bundle(clone, [head, unknown]);
  expect(missing.result).toEqual({ kind: 'missing', commits: [unknown] });
  expect(existsSync(missing.file)).toBe(false);
});

it('is not misled by a replacement object, a graft or a shallow file', async () => {
  const { clone, head } = cloned();
  const middle = commit(clone, 'middle');
  const tip = commit(clone, 'tip');
  git(clone, ['replace', '--graft', tip]);
  const info = join(clone, '.git', 'info');
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, 'grafts'), `${tip}\n`);
  writeFileSync(join(clone, '.git', 'shallow'), `${tip}\n`);
  expect(git(clone, ['rev-list', tip]).trim().split('\n')).toEqual([tip]); // control: git is misled

  const { result, file, dir } = await bundle(clone, [head, middle, tip]);
  expect(result.kind).toBe('bundled');
  const fresh = join(dir, 'fresh');
  git('/', ['init', '-q', '--bare', fresh]);
  git(fresh, ['fetch', '-q', file, '+refs/heads/*:refs/heads/*']);
  expect(git(fresh, ['rev-list', tip]).trim().split('\n')).toEqual([tip, middle, head]);
});

it('a repository with no commit has nothing to bundle', async () => {
  const dir = join(tempDir(), 'empty');
  git('/', ['init', '-q', dir]);
  expect((await bundle(dir, [])).result).toEqual({ kind: 'empty' });
});
