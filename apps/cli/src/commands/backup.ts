import { join, resolve } from 'node:path';
import { BACKUP_WARNINGS, VERIFY_NOTE, type Backup } from '@factory/domain';
import { resolveHome } from '@factory/home';
import { client } from './job.js';
import { EXIT_NOT_RUNNING } from './lifecycle.js';

/**
 * Loaded only by the commands that read a backup: it brings SQLite, which
 * makes every other command's start about three times slower.
 */
const loadBackup = () => import('@factory/backup');

/** How often a running backup is asked about. */
const POLL_MS = 200;

/** `factory backup create <directory>`: backs up the running factory, and waits for it to end. */
export async function backupCreate(directory: string): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  let backup = await api.json<Backup>('POST', '/v1/backups', {
    body: { directory: resolve(directory) },
  });
  process.stdout.write(`Backing up to ${backup.directory} (${backup.id}). Jobs go on.\n`);
  while (backup.state === 'running') {
    await new Promise((r) => setTimeout(r, POLL_MS));
    // Copying a large database can keep the runtime from answering for a while.
    backup = await api.json<Backup>('GET', `/v1/backups/${backup.id}`, { timeoutMs: 120_000 });
  }
  if (backup.state === 'failed') {
    process.stderr.write(`factory: the backup failed: ${backup.error ?? 'unknown reason'}\n`);
    return 1;
  }
  const size = `${String(backup.files)} files, ${String(backup.bytes)} bytes`;
  process.stdout.write(
    [
      `Backup ${backup.id} is complete: ${size}.`,
      'Before you store it:',
      ...BACKUP_WARNINGS.map((w) => `  - ${w}`),
      `Check it with: factory backup verify ${backup.directory}`,
    ].join('\n') + '\n',
  );
  return 0;
}

/** `factory backup verify <directory>`: needs no runtime, and changes nothing. */
export async function backupVerify(directory: string): Promise<number> {
  const { verifyBackup } = await loadBackup();
  const result = await verifyBackup(resolve(directory));
  if (!result.ok) {
    const problems = result.problems.map((p) => `  - ${p}`);
    process.stderr.write(['factory: this backup is not whole:', ...problems].join('\n') + '\n');
    return 1;
  }
  const { manifest } = result;
  process.stdout.write(
    `Backup ${manifest.id} of ${manifest.createdAt}: its ${String(manifest.files.length)} files, database and git bundles are whole.\n${VERIFY_NOTE}\n`,
  );
  return 0;
}

/** `factory backup list`: every backup the factory made or tried to, newest first. */
export async function backupList(opts: { json: boolean }): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const backups = await api.json<Backup[]>('GET', '/v1/backups/history');
  if (opts.json) process.stdout.write(JSON.stringify(backups, null, 2) + '\n');
  else if (backups.length === 0) process.stdout.write('No backup has been made.\n');
  for (const b of opts.json ? [] : backups) {
    const why = b.error === null ? '' : `: ${b.error}`;
    process.stdout.write(`${b.startedAt}  ${b.state}  ${b.id}  ${b.directory}${why}\n`);
  }
  return 0;
}

/** `factory restore <backup> [--workspace-root <dir>]`: makes a new factory home, and starts nothing. */
export async function restore(
  backup: string,
  opts: { workspaceRoot: string | undefined },
): Promise<number> {
  const { restoreBackup, RestoreRefused } = await loadBackup();
  const home = resolveHome();
  const workspaceRoot = resolve(opts.workspaceRoot ?? join(home.root, 'workspace'));
  try {
    const { manifest } = await restoreBackup({ backup: resolve(backup), home, workspaceRoot });
    process.stdout.write(
      [
        `Restored backup ${manifest.id} of ${manifest.createdAt}.`,
        `  factory home:   ${home.root} (with a new API token)`,
        `  workspace root: ${workspaceRoot}`,
        'Uncommitted work and Worktrees were not in the backup, so they are lost.',
        'It starts in Restore Hold: you can read its history, but nothing runs, and nothing outside it changes.',
        'Next: factory start',
      ].join('\n') + '\n',
    );
    return 0;
  } catch (err) {
    if (!(err instanceof RestoreRefused)) throw err;
    process.stderr.write(`factory: nothing was restored: ${err.message}\n`);
    return 1;
  }
}
