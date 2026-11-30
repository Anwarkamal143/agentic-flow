/**
 * What the secret-scan Gate reads (ADR-0088): every commit reachable from a
 * head but not from the fetched base, from git's own objects. Diff text is
 * never parsed, so neither attributes nor the content itself can hide a file.
 */
import { spawn } from 'node:child_process';
import { assertGitAllowed } from './limits.js';

export interface AddedFile {
  path: string;
  content: string;
  /** The same path in each parent that has it. */
  parents: string[];
}

export interface AddedCommit {
  sha: string;
  /** The commit object as git stores it: parents, author and message. */
  raw: string;
  /** The files it adds or changes: for a merge, those that differ from every parent. */
  files: AddedFile[];
}

/**
 * A Worktree shares the Factory Clone's `.git`, which a Harness can write to
 * (Tier 0). So nothing there may change which commits and objects are read:
 * not a replacement object, a graft, a shallow file, a commit-graph or config.
 */
const ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_GRAFT_FILE: '/dev/null',
  GIT_SHALLOW_FILE: '',
};
const CONFIG = [
  ...['-c', 'core.hooksPath=/dev/null'],
  ...['-c', 'core.fsmonitor=false'],
  ...['-c', 'core.commitGraph=false'],
];

const TIMEOUT_MS = 10 * 60_000;
/** GitHub refuses larger files; reading one fails, so it never passes unread. */
const MAX_BLOB_BYTES = 100 * 1024 * 1024;

/**
 * The commits in `head` but not in `base`, newest first, one at a time.
 * Throws when anything can't be read: a partial answer is never given.
 */
export async function* readAddedCommits(
  repo: string,
  head: string,
  base: string,
): AsyncGenerator<AddedCommit> {
  const range = [head, '--not', base, '--'];
  const shas = lines(await run(repo, ['rev-list', '--topo-order', ...range]));
  if (shas.length === 0) return;
  // An unchanged file that only moved has the base's object, so it isn't read again.
  const added = new Set(
    lines(await run(repo, ['rev-list', '--objects', '--no-object-names', ...range])),
  );
  for (const sha of shas) {
    const entries = changes(
      await run(repo, [
        'diff-tree',
        ...['-r', '-c', '--root', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-commit-id'],
        '--ignore-submodules=none',
        sha,
      ]),
    ).filter((e) => added.has(e.blob));
    const wanted = new Set([sha, ...entries.flatMap((e) => [e.blob, ...e.parents])]);
    const objects = await readObjects(repo, [...wanted]);
    const content = (id: string) => {
      const object = objects.get(id);
      if (object === undefined) throw new Error(`git object ${id} could not be read`);
      return object;
    };
    yield {
      sha,
      raw: content(sha),
      files: entries.map((e) => ({
        path: e.path,
        content: content(e.blob),
        parents: e.parents.map(content),
      })),
    };
  }
}

function lines(out: Buffer): string[] {
  return out
    .toString('utf8')
    .split('\n')
    .filter((l) => l !== '');
}

interface Change {
  path: string;
  blob: string;
  parents: string[];
}

const NONE = /^0+$/;
const SUBMODULE = '160000';

/** `diff-tree --raw -z`: one colon, mode and object ID per parent, then the new one's. */
function changes(out: Buffer): Change[] {
  const fields = out.toString('utf8').split('\0');
  const found: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i] ?? '';
    const parents = /^:+/.exec(meta)?.[0].length ?? 0;
    const parts = meta.slice(parents).split(' ');
    if (parents === 0 || parts.length !== 2 * (parents + 1) + 1) {
      throw new Error('git diff-tree printed something unexpected');
    }
    const modes = parts.slice(0, parents + 1);
    const ids = parts.slice(parents + 1, 2 * (parents + 1));
    const blob = ids[parents] ?? '';
    // A deleted path adds nothing, and a submodule's ID names no object here.
    if (NONE.test(blob) || modes[parents] === SUBMODULE) continue;
    found.push({
      path: fields[i + 1] ?? '',
      blob,
      parents: ids.slice(0, parents).filter((id, n) => !NONE.test(id) && modes[n] !== SUBMODULE),
    });
  }
  return found;
}

/** The objects' contents as text, by ID (`cat-file --batch`). */
async function readObjects(repo: string, ids: readonly string[]): Promise<Map<string, string>> {
  const sizes = lines(await run(repo, ['cat-file', '--batch-check'], ids.join('\n') + '\n'));
  for (const line of sizes) {
    const [id = '', type = '', size = ''] = line.split(' ');
    if (type === 'missing' || size === '') throw new Error(`git object ${id} is missing`);
    if (Number(size) > MAX_BLOB_BYTES) {
      throw new Error(`git object ${id} is too large to scan (${size} bytes)`);
    }
  }
  const out = await run(repo, ['cat-file', '--batch'], ids.join('\n') + '\n');
  const objects = new Map<string, string>();
  for (let at = 0; at < out.length;) {
    const end = out.indexOf(0x0a, at);
    const [id = '', , size = ''] = out.toString('utf8', at, end).split(' ');
    const start = end + 1;
    objects.set(id, out.toString('utf8', start, start + Number(size)));
    at = start + Number(size) + 1;
  }
  return objects;
}

function run(repo: string, args: readonly string[], input = ''): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    assertGitAllowed(args);
    const child = spawn('git', ['-C', repo, ...CONFIG, ...args], {
      env: { PATH: process.env['PATH'], ...ENV },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: TIMEOUT_MS,
    });
    const out: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', reject);
    child.stdin.on('error', () => undefined); // git ended first: its exit code says why
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`git ${args[0] ?? ''} failed: ${stderr.trim().slice(0, 1000)}`));
    });
    child.stdin.end(input);
  });
}
