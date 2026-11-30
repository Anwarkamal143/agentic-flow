/**
 * Restoring a backup into a new home (ADR-0083, ADR-0098), with no runtime. It
 * checks the backup first, and makes the home only in directories that are
 * empty or don't exist. It changes nothing in the database: the copy is already
 * marked, so the new home's runtime starts in Restore Hold. The token is
 * written last, so a restore that was cut short can't be started.
 */
import { existsSync, readdirSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { KNOWN_MIGRATIONS, openSnapshot, schema } from '@factory/db';
import { restoreClone } from '@factory/git';
import {
  createToken,
  ensureHomeDirs,
  FactoryConfigSchema,
  writeConfig,
  writeRestoreRecord,
  type FactoryHome,
} from '@factory/home';
import { isInside, realTarget } from './files.js';
import type { Manifest } from './manifest.js';
import { verifyBackup } from './verify.js';

/** Why nothing was restored, in words the operator reads. */
export class RestoreRefused extends Error {}

export interface Restored {
  manifest: Manifest;
  workspaceRoot: string;
}

export async function restoreBackup(input: {
  backup: string;
  home: FactoryHome;
  workspaceRoot: string;
}): Promise<Restored> {
  const backup = realTarget(input.backup);
  const { home, workspaceRoot } = input;
  for (const dir of [home.root, workspaceRoot]) {
    const path = realTarget(dir);
    if (isInside(path, backup) || isInside(backup, path)) {
      throw new RestoreRefused(`${dir} and the backup must be apart`);
    }
    if (!isEmpty(dir)) throw new RestoreRefused(`${dir} is not empty`);
  }
  if (isInside(realTarget(home.root), realTarget(workspaceRoot))) {
    throw new RestoreRefused('the factory home must not be inside the workspace root');
  }
  const verified = await verifyBackup(backup);
  if (!verified.ok) {
    throw new RestoreRefused(`this backup is not whole: ${verified.problems.join('; ')}`);
  }
  const { manifest } = verified;
  if (manifest.migrations > KNOWN_MIGRATIONS) {
    throw new RestoreRefused(
      `a newer version of the factory made this backup (${manifest.versions.factory}): restore it with that one`,
    );
  }
  const made = [home.root, workspaceRoot].map((dir) => ({ dir, existed: existsSync(dir) }));
  try {
    await write({ backup, home, workspaceRoot, manifest });
  } catch (err) {
    // Both were empty, so everything in them is this restore's.
    for (const { dir, existed } of made) {
      if (!existed) await rm(dir, { recursive: true, force: true });
      else {
        for (const entry of readdirSync(dir)) {
          await rm(join(dir, entry), { recursive: true, force: true });
        }
      }
    }
    throw err;
  }
  return { manifest, workspaceRoot };
}

async function write(input: {
  backup: string;
  home: FactoryHome;
  workspaceRoot: string;
  manifest: Manifest;
}): Promise<void> {
  const { backup, home, workspaceRoot, manifest } = input;
  ensureHomeDirs(home);
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
  for (const { path } of manifest.files.filter((f) => f.path.startsWith('artifacts/'))) {
    const target = join(home.root, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(join(backup, path), target);
    await chmod(target, 0o400);
  }
  await copyFile(join(backup, 'factory.db'), home.dbPath);
  await chmod(home.dbPath, 0o600);

  const clones: Record<string, string> = {};
  for (const repo of repositoriesOf(backup)) {
    const clone = join(workspaceRoot, 'clones', repo.id);
    clones[repo.id] = clone;
    const bundle = manifest.repositories.find((r) => r.id === repo.id)?.bundle;
    if (bundle === undefined) throw new Error(`the manifest has no Repository ${repo.id}`);
    await restoreClone({
      bundle: bundle === null ? null : join(backup, bundle),
      clone,
      defaultBranch: repo.defaultBranch,
      // As when it was registered, never from the old clone, whose configuration an agent can change.
      origin: repo.remoteUrl ?? repo.source,
    });
  }
  const config: unknown = JSON.parse(await readFile(join(backup, 'config.json'), 'utf8'));
  writeRestoreRecord(home, {
    version: 1,
    backupId: manifest.id,
    restoredAt: new Date().toISOString(),
    previousWorkspaceRoot: manifest.workspaceRoot,
    clones,
  });
  writeConfig(home, { ...FactoryConfigSchema.parse(config), workspaceRoot });
  createToken(home);
}

function repositoriesOf(backup: string) {
  const { repositories: r } = schema;
  const snapshot = openSnapshot(join(backup, 'factory.db'), { readonly: true });
  try {
    return snapshot.db
      .select({
        ...{ id: r.id, source: r.source, remoteUrl: r.remoteUrl },
        defaultBranch: r.defaultBranch,
      })
      .from(r)
      .all();
  } finally {
    snapshot.close();
  }
}

function isEmpty(dir: string): boolean {
  if (!existsSync(dir)) return true;
  try {
    return readdirSync(dir).length === 0;
  } catch {
    throw new RestoreRefused(`${dir} is not a readable directory`);
  }
}
