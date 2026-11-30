/**
 * The git part of a backup (ADR-0097): one bundle of a Factory Clone's refs
 * and of the commits its records need, even those no ref reaches.
 *
 * A Harness can write to the clone's `.git` (Tier 0), so nothing is written
 * there: refs are only read, and the bundle is made in an empty repository that
 * borrows the clone's objects. The clone's configuration, hooks, grafts and
 * replacement objects are never used for it.
 */
import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitError } from './index.js';
import { assertGitAllowed } from './limits.js';

/** Where a needed commit that no ref reaches is kept, in the bundle and in a restored clone. */
export const KEPT_COMMIT_PREFIX = 'refs/factory/kept/';

const ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_GRAFT_FILE: '/dev/null',
};
const CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0'];
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

export interface BundleInput {
  /** The Factory Clone. */
  clone: string;
  /** A directory for the temporary repository; it must not exist, and is removed. */
  work: string;
  /** The bundle to write. */
  file: string;
  /** Commits the records need: one that is missing fails the backup. */
  required: ReadonlySet<string>;
  /** Commits the clone may never have had (only seen on GitHub): included when it has them. */
  optional: ReadonlySet<string>;
  /** Stops git when the runtime stops. */
  signal: AbortSignal;
}

export type BundleResult =
  | {
      kind: 'bundled';
      /** Every ref in the bundle, with what it points at. */
      refs: Record<string, string>;
    }
  /** A repository with no commit: git can't bundle it, and there is nothing to keep. */
  | { kind: 'empty' }
  | { kind: 'missing'; commits: string[] };

/** Bundles every ref of the clone and every commit asked for. */
export async function bundleClone(input: BundleInput): Promise<BundleResult> {
  const { clone, work, signal } = input;
  const refs = await refsOf(clone, signal);
  try {
    await borrowObjects(clone, work, signal);
    const wanted = [...new Set([...input.required, ...input.optional])];
    const missing = new Set(await missingCommits(work, wanted, signal));
    const lost = [...input.required].filter((sha) => missing.has(sha)).sort();
    if (lost.length > 0) return { kind: 'missing', commits: lost };
    const needed = wanted.filter((sha) => !missing.has(sha));
    for (const sha of await unreachable(work, needed, refs, signal)) {
      refs[`${KEPT_COMMIT_PREFIX}${sha}`] = sha;
    }
    if (Object.keys(refs).length === 0) return { kind: 'empty' };
    await writeRefs(work, refs, signal);
    // Fails if any object of any of them is missing.
    await run(work, ['bundle', 'create', '--quiet', input.file, '--all'], { signal });
    return { kind: 'bundled', refs };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Reads a bundle into a temporary repository (removed afterwards), which
 * checks every object, and says what is wrong with it: a ref that differs from
 * `refs`, or a commit of `commits` that it doesn't have. Empty when it is whole.
 */
export async function checkBundle(input: {
  file: string;
  work: string;
  refs: Readonly<Record<string, string>>;
  commits: readonly string[];
}): Promise<string[]> {
  const { work } = input;
  try {
    await initBare(work);
    await run(work, ['fetch', '--quiet', '--no-tags', input.file, '+refs/*:refs/*']);
    const found = await refsOf(work);
    const problems = Object.entries(input.refs)
      .filter(([ref, sha]) => found[ref] !== sha)
      .map(([ref]) => `ref ${ref} is missing or differs`);
    const missing = await missingCommits(work, input.commits);
    return [...problems, ...missing.map((sha) => `commit ${sha} is missing`)];
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    return [err.message];
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Makes a Factory Clone again from its bundle (none: it had no commit), at
 * `clone`, which must not exist: every ref, `origin`, and the default branch
 * checked out, as a new clone has them. Nothing is fetched from `origin`.
 */
export async function restoreClone(input: {
  bundle: string | null;
  clone: string;
  defaultBranch: string;
  origin: string;
}): Promise<void> {
  const { bundle, clone, defaultBranch, origin } = input;
  await mkdir(clone, { recursive: true, mode: 0o700 });
  await run(clone, ['init', '--quiet', '--template=', `--initial-branch=${defaultBranch}`, '.']);
  await run(clone, ['remote', 'add', 'origin', origin]);
  if (bundle === null) return;
  const fetch = ['fetch', '--quiet', '--no-tags', '--update-head-ok', bundle];
  await run(clone, [...fetch, '+refs/*:refs/*']);
  await run(clone, ['reset', '--quiet', '--hard']);
}

/** Every ref of `repo` and the object it points at. A symbolic ref only names another, so it is left out. */
async function refsOf(repo: string, signal?: AbortSignal): Promise<Record<string, string>> {
  const format = '--format=%(objectname) %(refname) %(symref)';
  const out = await run(repo, ['for-each-ref', format], { signal });
  const refs: Record<string, string> = {};
  for (const line of out.split('\n')) {
    const [sha, ref, symref] = line.split(' ');
    if (sha !== undefined && ref !== undefined && !symref) refs[ref] = sha;
  }
  return refs;
}

/** An empty repository at `work` that reads the clone's objects, and nothing else of it. */
async function borrowObjects(clone: string, work: string, signal: AbortSignal): Promise<void> {
  const objects = (
    await run(clone, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { signal })
  ).replace(/\n$/, '');
  await initBare(work, signal);
  await mkdir(join(work, 'objects', 'info'), { recursive: true });
  await writeFile(join(work, 'objects', 'info', 'alternates'), `${objects}\n`);
}

async function initBare(work: string, signal?: AbortSignal): Promise<void> {
  await mkdir(work, { recursive: true, mode: 0o700 });
  await run(work, ['init', '--quiet', '--bare', '--template=', '.'], { signal });
}

/** Creates each ref; git refuses one whose object is missing. */
async function writeRefs(
  repo: string,
  refs: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<void> {
  const input = Object.entries(refs)
    .map(([ref, sha]) => `create ${ref}\0${sha}\0`)
    .join('');
  await run(repo, ['update-ref', '-z', '--stdin'], { signal, input });
}

/** The ones of `shas` that are not commits `repo` has. Reads only. */
export async function missingCommits(
  repo: string,
  shas: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  if (shas.length === 0) return [];
  const input = shas.map((sha) => `${sha}\n`).join('');
  const out = await run(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    signal,
    input,
  });
  const present = new Set(
    out
      .split('\n')
      .filter((line) => line.endsWith(' commit'))
      .map((line) => line.slice(0, line.indexOf(' '))),
  );
  return shas.filter((sha) => !present.has(sha));
}

/** The ones of `commits` that none of `refs` reaches. */
async function unreachable(
  repo: string,
  commits: readonly string[],
  refs: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<string[]> {
  if (commits.length === 0) return [];
  // A ref can point at a tag, or at something that is no commit and so reaches none.
  const tips = await run(repo, ['cat-file', '--batch-check=%(objectname)'], {
    signal,
    input: [...new Set(Object.values(refs))].map((sha) => `${sha}^{commit}\n`).join(''),
  });
  const reached = tips.split('\n').filter((line) => /^[0-9a-f]+$/.test(line));
  const input = [...commits, ...reached.map((sha) => `^${sha}`)].map((l) => `${l}\n`).join('');
  const out = await run(repo, ['rev-list', '--stdin'], { signal, input });
  const found = new Set(out.split('\n'));
  return commits.filter((sha) => found.has(sha));
}

function run(
  repo: string,
  command: readonly string[],
  opts: { input?: string | undefined; signal?: AbortSignal | undefined } = {},
): Promise<string> {
  const args = ['-C', repo, ...CONFIG, ...command];
  return new Promise((resolve, reject) => {
    assertGitAllowed(args);
    const child = execFile(
      'git',
      args,
      {
        env: { ...ENV, PATH: process.env['PATH'] },
        maxBuffer: MAX_OUTPUT_BYTES,
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve(stdout);
          return;
        }
        const detail = stderr.trim().split('\n').at(-1) ?? '';
        const code = typeof err.code === 'number' ? err.code : null;
        reject(
          new GitError(
            `git ${command[0] ?? ''} failed: ${detail === '' ? err.message : detail}`,
            [...args],
            code,
            stderr,
            stdout,
          ),
        );
      },
    );
    // git may end before it has read everything; its exit code says why.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(opts.input ?? '');
  });
}
