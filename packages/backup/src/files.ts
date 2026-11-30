import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync, type Dirent } from 'node:fs';
import { chmod, mkdir, open, readdir, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

/** The SHA-256 (hex) and the size of a file. */
export async function hashFile(path: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

/** Writes a new file that only the user can read, and waits until it is on disk. */
export async function writeFileSynced(path: string, content: string | Buffer): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Everything under `dir` that is not a directory, by its path relative to `dir`. */
export async function entriesUnder(dir: string, at = ''): Promise<Map<string, Dirent>> {
  const found = new Map<string, Dirent>();
  for (const entry of await readdir(join(dir, at), { withFileTypes: true })) {
    const path = at === '' ? entry.name : `${at}/${entry.name}`;
    if (!entry.isDirectory()) {
      found.set(path, entry);
      continue;
    }
    for (const [inner, child] of await entriesUnder(dir, path)) found.set(inner, child);
  }
  return found;
}

/** `path` with the links of every part that exists resolved. */
export function realTarget(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realTarget(parent), basename(path));
}

/** Whether `path` is `parent` or inside it. Both must have their links resolved. */
export function isInside(path: string, parent: string): boolean {
  const rel = relative(parent, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** In a directory while a backup or a restore writes to it. */
const CLAIM_FILE = '.factory-incomplete';

/** Someone else uses the directory, or put something in it. */
export class DirectoryTaken extends Error {}

/**
 * Claims an empty (or missing) directory, so two writers can never share one:
 * the claim file can be created only once. Throws {@link DirectoryTaken}, and
 * changes nothing already there, if it isn't empty.
 */
export class ClaimedDirectory {
  private constructor(
    readonly path: string,
    private readonly existed: boolean,
  ) {}

  static async claim(path: string): Promise<ClaimedDirectory> {
    const existed = existsSync(path);
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o700);
    const claim = join(path, CLAIM_FILE);
    try {
      await writeFileSynced(claim, '');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      throw new DirectoryTaken(`${path} is in use`);
    }
    // Someone may have written to it since it was last checked.
    if ((await readdir(path)).length > 1) {
      await rm(claim);
      throw new DirectoryTaken(`${path} is not empty`);
    }
    return new ClaimedDirectory(path, existed);
  }

  /** Everything is written: the directory is only what was asked for. */
  async complete(): Promise<void> {
    await rm(join(this.path, CLAIM_FILE));
  }

  /** Deletes only the entries named, then the directory if the claim made it and it is empty. */
  async undo(entries: readonly string[]): Promise<void> {
    for (const entry of entries) await rm(join(this.path, entry), { recursive: true, force: true });
    await rm(join(this.path, CLAIM_FILE), { force: true });
    if (!this.existed) await rmdir(this.path).catch(() => undefined);
  }
}
