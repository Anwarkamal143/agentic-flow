/**
 * What the secret-scan Gate reads (ADR-0088), through the built
 * `@factory/git`: every commit reachable from a head but not from the fetched
 * base, whatever the Repository's attributes, replacement objects, grafts or
 * shallow file say. The controls show that git itself is misled by each.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readAddedCommits, type AddedCommit } from '@factory/git';
import { expect, it } from 'vitest';
import { git, tempDir } from '../support/factory.js';

function repo(): {
  dir: string;
  commit: (files: Record<string, string>, message?: string) => string;
} {
  const dir = tempDir('factory-added-');
  git(dir, ['init', '-q', '-b', 'main']);
  return {
    dir,
    commit: (files, message = 'change') => {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-q', '--allow-empty', '-m', message]);
      return git(dir, ['rev-parse', 'HEAD']).trim();
    },
  };
}

async function read(dir: string, head: string, base: string): Promise<AddedCommit[]> {
  const commits: AddedCommit[] = [];
  for await (const c of readAddedCommits(dir, head, base)) commits.push(c);
  return commits;
}

const files = (commits: AddedCommit[]) =>
  commits.flatMap((c) => c.files.map((f) => [f.path, f.content, f.parents]));

it('reads every added commit with each file before and after, and its message', async () => {
  const r = repo();
  const base = r.commit({ 'a.txt': 'old\n', 'same.txt': 'same\n' });
  const first = r.commit({ 'a.txt': 'new\n', 'dir/with space\t"q".txt': '++ b/x\n' }, 'the first');
  git(r.dir, ['rm', '-q', 'a.txt']);
  const second = r.commit({}, 'deleted again');

  const commits = await read(r.dir, second, base);
  expect(commits.map((c) => c.sha)).toEqual([second, first]);
  expect(commits.map((c) => c.raw.includes('the first'))).toEqual([false, true]);
  expect(files(commits)).toEqual([
    ['a.txt', 'new\n', ['old\n']],
    ['dir/with space\t"q".txt', '++ b/x\n', []],
  ]);
});

it('reads binary files and files an attribute hides from diffs', async () => {
  const r = repo();
  const base = r.commit({ '.gitattributes': '*.txt -diff\n' });
  const head = r.commit({ 'hidden.txt': 'one\n', 'data.bin': 'a\0b\n' });
  expect(git(r.dir, ['show', head])).not.toContain('+one'); // control
  expect(files(await read(r.dir, head, base))).toEqual([
    ['data.bin', 'a\0b\n', []],
    ['hidden.txt', 'one\n', []],
  ]);
});

it('leaves out what a merge took from the base, but reads what the merge itself adds', async () => {
  const r = repo();
  const fork = r.commit({ 'a.txt': 'a\n' });
  git(r.dir, ['checkout', '-q', '-b', 'job']);
  const work = r.commit({ 'job.txt': 'job\n' });
  git(r.dir, ['checkout', '-q', 'main']);
  const base = r.commit({ 'main.txt': 'from main\n' });
  git(r.dir, ['checkout', '-q', 'job']);
  git(r.dir, ['merge', '-q', '--no-ff', '--no-commit', 'main']);
  const merge = r.commit({ 'evil.txt': 'only in the merge\n' }, 'merge');

  const commits = await read(r.dir, merge, base);
  expect(commits.map((c) => c.sha).sort()).toEqual([merge, work].sort());
  expect(
    files(commits)
      .map(([path]) => path)
      .sort(),
  ).toEqual(['evil.txt', 'job.txt']);
  expect(fork).not.toBe(base);
});

it('is not misled by replacement objects, grafts or a shallow file', async () => {
  const r = repo();
  const base = r.commit({ 'a.txt': 'a\n' });
  const bad = r.commit({ 'bad.txt': 'bad\n' });
  git(r.dir, ['rm', '-q', 'bad.txt']);
  const head = r.commit({ 'b.txt': 'b\n' });
  const seen = () => git(r.dir, ['rev-list', head, '--not', base]);
  const expected = [head, bad];
  const check = async () => {
    expect((await read(r.dir, head, base)).map((c) => c.sha)).toEqual(expected);
  };
  expect(seen()).toContain(bad);

  git(r.dir, ['replace', '--graft', head, base]);
  expect(seen()).not.toContain(bad); // control
  await check();
  git(r.dir, ['replace', '-d', head]);

  mkdirSync(join(r.dir, '.git/info'), { recursive: true });
  writeFileSync(join(r.dir, '.git/info/grafts'), `${head} ${base}\n`);
  expect(seen()).not.toContain(bad); // control
  await check();
  writeFileSync(join(r.dir, '.git/info/grafts'), '');

  appendFileSync(join(r.dir, '.git/shallow'), `${head}\n`);
  expect(seen()).not.toContain(bad); // control
  await check();
});

it('fails when the base or the head is missing, rather than reading nothing', async () => {
  const r = repo();
  const head = r.commit({ 'a.txt': 'a\n' });
  await expect(read(r.dir, head, '1'.repeat(40))).rejects.toThrow(/git rev-list failed/);
  await expect(read(r.dir, '1'.repeat(40), head)).rejects.toThrow(/git rev-list failed/);
});
