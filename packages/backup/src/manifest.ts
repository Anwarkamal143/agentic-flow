/** A backup's manifest: what it must hold, checked by its own checksum too. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const MANIFEST_FILE = 'manifest.json';
/** Bumped by a change an older `verify` or `restore` can't read. */
export const BACKUP_FORMAT = 1;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const commit = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
/** A path inside the backup: it can't name anything outside it. */
const innerPath = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/);

const RepositorySchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]+$/),
    name: z.string(),
    /** Null for a repository with no commit: git can't bundle it. */
    bundle: innerPath.nullable(),
    refs: z.record(z.string(), commit),
    /** The commits the database needs. */
    commits: z.array(commit),
  })
  .strict();
export type ManifestRepository = z.infer<typeof RepositorySchema>;

const ManifestSchema = z
  .object({
    format: z.literal(BACKUP_FORMAT),
    id: z.string().min(1),
    /** When the database was copied. */
    createdAt: z.string(),
    versions: z.object({ factory: z.string(), node: z.string(), git: z.string() }).strict(),
    /** How many migrations the database has. */
    migrations: z.number().int().positive(),
    /** Where the Factory Clones and Worktrees were. */
    workspaceRoot: z.string(),
    files: z.array(
      z.object({ path: innerPath, sha256, bytes: z.number().int().nonnegative() }).strict(),
    ),
    repositories: z.array(RepositorySchema),
  })
  .strict();
export type Manifest = z.infer<typeof ManifestSchema>;

const SealedSchema = ManifestSchema.extend({ checksum: sha256 });

/** The manifest file's text: its content, and a checksum of it. */
export function sealManifest(manifest: Manifest): string {
  const content = ManifestSchema.parse(manifest);
  return JSON.stringify({ ...content, checksum: checksumOf(content) }, null, 2) + '\n';
}

/** Reads a backup's manifest; `problem` says why it can't be used. */
export async function readManifest(
  dir: string,
): Promise<{ ok: true; manifest: Manifest } | { ok: false; problem: string }> {
  let text: string;
  try {
    text = await readFile(join(dir, MANIFEST_FILE), 'utf8');
  } catch {
    return {
      ok: false,
      problem: `there is no readable ${MANIFEST_FILE}, which is written last: this isn't a complete backup`,
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, problem: `${MANIFEST_FILE} is damaged` };
  }
  const format = z.looseObject({ format: z.number() }).safeParse(value);
  if (format.success && format.data.format !== BACKUP_FORMAT) {
    return {
      ok: false,
      problem: `it is in format ${String(format.data.format)}, and this version reads only ${String(BACKUP_FORMAT)}`,
    };
  }
  const parsed = SealedSchema.safeParse(value);
  if (!parsed.success) return { ok: false, problem: `${MANIFEST_FILE} is damaged or changed` };
  const { checksum, ...manifest } = parsed.data;
  // The text too: a change that JSON ignores is still a change.
  if (checksum !== checksumOf(manifest) || text !== sealManifest(manifest)) {
    return { ok: false, problem: `${MANIFEST_FILE} is damaged or changed` };
  }
  return { ok: true, manifest };
}

function checksumOf(manifest: Manifest): string {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}
