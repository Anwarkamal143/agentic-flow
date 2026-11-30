/**
 * Checks a backup without changing it: every file against the manifest, the
 * database with SQLite's own checks, that it is marked as a backup's and has
 * all it needs, and every bundle by reading all its objects. It restores nothing.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSnapshot, schema } from '@factory/db';
import { checkBundle } from '@factory/git';
import { eq, isNull } from 'drizzle-orm';
import { entriesUnder, hashFile } from './files.js';
import { MANIFEST_FILE, readManifest, type Manifest } from './manifest.js';
import { neededCommits } from './needed-commits.js';

export type VerifyResult =
  | { ok: true; manifest: Manifest }
  /** At least one problem. */
  | { ok: false; problems: string[] };

export async function verifyBackup(dir: string): Promise<VerifyResult> {
  const read = await readManifest(dir);
  if (!read.ok) return { ok: false, problems: [read.problem] };
  const { manifest } = read;
  const files = await fileProblems(dir, manifest);
  // Nothing is read out of a file that isn't what was backed up.
  if (files.length > 0) return { ok: false, problems: files };
  const problems = [...databaseProblems(dir, manifest), ...(await bundleProblems(dir, manifest))];
  return problems.length === 0 ? { ok: true, manifest } : { ok: false, problems };
}

async function fileProblems(dir: string, manifest: Manifest): Promise<string[]> {
  const problems: string[] = [];
  const found = await entriesUnder(dir);
  found.delete(MANIFEST_FILE);
  for (const file of manifest.files) {
    const entry = found.get(file.path);
    found.delete(file.path);
    if (entry === undefined) problems.push(`${file.path} is missing`);
    else if (!entry.isFile()) problems.push(`${file.path} is not a regular file`);
    else {
      const { sha256, bytes } = await hashFile(join(dir, file.path));
      if (sha256 !== file.sha256 || bytes !== file.bytes) {
        problems.push(`${file.path} is damaged or changed`);
      }
    }
  }
  return [...problems, ...[...found.keys()].map((path) => `${path} is not part of the backup`)];
}

function databaseProblems(dir: string, manifest: Manifest): string[] {
  const listed = new Set(manifest.files.map((f) => f.path));
  if (!listed.has('factory.db') || !listed.has('config.json')) {
    return ['the manifest lists no factory.db or no config.json'];
  }
  let snapshot;
  try {
    snapshot = openSnapshot(join(dir, 'factory.db'), { readonly: true });
  } catch (err) {
    return [`factory.db can't be read: ${err instanceof Error ? err.message : String(err)}`];
  }
  try {
    const { db } = snapshot;
    const problems = snapshot.problems().map((p) => `factory.db: ${p}`);
    if (problems.length > 0) return problems;
    if (snapshot.appliedMigrations !== manifest.migrations) {
      problems.push('factory.db has other migrations than the manifest says');
    }
    const marker = db
      .select({ id: schema.restores.id })
      .from(schema.restores)
      .where(eq(schema.restores.state, 'snapshot'))
      .get();
    if (marker?.id !== manifest.id) problems.push('factory.db is not marked as this backup');
    for (const { path } of db
      .select({ path: schema.artifacts.path })
      .from(schema.artifacts)
      .leftJoin(
        schema.artifactRemovals,
        eq(schema.artifactRemovals.artifactId, schema.artifacts.id),
      )
      .where(isNull(schema.artifactRemovals.artifactId))
      .all()) {
      if (!listed.has(path)) problems.push(`Artifact content ${path} is missing`);
    }
    for (const [id, { required }] of neededCommits(db)) {
      const repo = manifest.repositories.find((r) => r.id === id);
      if (repo === undefined) {
        problems.push(`Repository ${id} is missing`);
        continue;
      }
      const has = new Set(repo.commits);
      for (const sha of required) {
        if (!has.has(sha)) problems.push(`commit ${sha} of ${repo.name} is missing`);
      }
    }
    return [...new Set(problems)];
  } finally {
    snapshot.close();
  }
}

async function bundleProblems(dir: string, manifest: Manifest): Promise<string[]> {
  const listed = new Set(manifest.files.map((f) => f.path));
  const work = await mkdtemp(join(tmpdir(), 'factory-verify-'));
  try {
    const problems: string[] = [];
    for (const repo of manifest.repositories) {
      if (repo.bundle === null) {
        if (repo.commits.length > 0) problems.push(`${repo.name} has commits, but no bundle`);
        continue;
      }
      if (!listed.has(repo.bundle)) {
        problems.push(`${repo.bundle} is missing`);
        continue;
      }
      const found = await checkBundle({
        file: join(dir, repo.bundle),
        work: join(work, repo.id),
        refs: repo.refs,
        commits: repo.commits,
      });
      problems.push(...found.map((p) => `${repo.bundle ?? ''} (${repo.name}): ${p}`));
    }
    return problems;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
