import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync, type Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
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
