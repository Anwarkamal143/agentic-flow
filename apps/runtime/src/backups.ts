/**
 * Backups of the running factory (ADR-0083, ADR-0097). A human asks for one; it
 * runs beside the Jobs. The order matters:
 *
 * 1. Ref deletion is paused, then the database is copied first (`VACUUM INTO`).
 *    Everything else is what that copy needs.
 * 2. In the factory home, the copy is redacted again and marked as a backup's,
 *    so whatever is made from it can't start work.
 * 3. The Artifact contents, the configuration and one git bundle for each
 *    Factory Clone are written. Anything missing or changed fails the backup.
 * 4. The manifest is written last, and only then is the backup `succeeded`.
 *
 * A failed backup's files are removed. One that a crash cut short has no
 * manifest, and the next start records it as failed.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';
import {
  BACKUP_FORMAT,
  ClaimedDirectory,
  hashFile,
  isInside,
  realTarget,
  MANIFEST_FILE,
  neededCommits,
  sealManifest,
  writeFileSynced,
  type Manifest,
  type ManifestRepository,
} from '@factory/backup';
import {
  appendEvent,
  openSnapshot,
  redactSnapshot,
  schema,
  type DatabaseHandle,
  type FactoryDb,
  type Snapshot,
} from '@factory/db';
import {
  BackupStateSchema,
  redactJson,
  type Backup,
  type BackupsState,
  type Redactor,
} from '@factory/domain';
import { bundleClone, git, pauseRefDeletion } from '@factory/git';
import { FactoryConfigSchema, type FactoryHome } from '@factory/home';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { renderContent, sha256 } from './artifacts.js';
import type { Clock } from './clock.js';
import type { CrashPoint } from './closure.js';
import { ApiFailure } from './errors.js';
import { newId } from './ids.js';

const ACTOR = 'system:backup';
/** What a backup's directory holds, besides the manifest. */
const PARTS = ['factory.db', 'config.json', 'artifacts', 'git'];

type BackupRow = typeof schema.backups.$inferSelect;

export interface BackupDeps {
  database: DatabaseHandle;
  home: FactoryHome;
  workspaceRoot: string;
  /** The factory's version. */
  version: string;
  redact: Redactor;
  /** When the copy was made decides which Budget periods a restore affects (ADR-0091). */
  clock: Clock;
  crashAt: CrashPoint | undefined;
  onCommit: () => void;
  log: (message: string) => void;
}

/** Something a backup needs is missing or changed, in words the operator reads. */
class BackupFailed extends Error {}

export class BackupService {
  private readonly stopping = new AbortController();
  private inFlight: Promise<void> | undefined;
  /** The running backup's directory, once it is its alone. */
  private claimed: ClaimedDirectory | undefined;

  constructor(private readonly deps: BackupDeps) {}

  /** At start: a backup the last runtime left running is failed, and its working files are removed. */
  recover(): void {
    const { db } = this.deps.database;
    rmSync(this.deps.home.backupWorkDir, { recursive: true, force: true });
    const left = db.select().from(schema.backups).where(eq(schema.backups.state, 'running')).all();
    for (const row of left) {
      this.end(row.id, {
        state: 'failed',
        error: `the runtime stopped before it was complete; delete what is in ${row.directory}`,
      });
    }
  }

  state(): BackupsState {
    return {
      running: this.newest('running'),
      lastSucceeded: this.newest('succeeded'),
      lastFailed: this.newest('failed'),
    };
  }

  list(): Backup[] {
    return this.deps.database.db
      .select()
      .from(schema.backups)
      .orderBy(desc(sql`rowid`))
      .all()
      .map(toBackup);
  }

  get(id: string): Backup {
    const row = this.deps.database.db
      .select()
      .from(schema.backups)
      .where(eq(schema.backups.id, id))
      .get();
    if (row === undefined) throw new ApiFailure(404, 'backup_not_found', `no backup ${id}`);
    return toBackup(row);
  }

  /** Starts a backup into `directory`, which must be empty or not exist. It goes on after this returns. */
  start(directory: string, actor: string): Backup {
    if (this.stopping.signal.aborted) {
      throw new ApiFailure(409, 'stopping', 'the runtime is stopping');
    }
    const target = this.checkDirectory(directory);
    const row: BackupRow = {
      id: newId('bak'),
      directory: target,
      state: 'running',
      requestedBy: actor,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      files: null,
      bytes: null,
    };
    beginBackup(this.deps.database.db, row);
    this.deps.onCommit();
    this.inFlight = this.run(row);
    return toBackup(row);
  }

  /** Stops the backup in progress, which fails. */
  async close(): Promise<void> {
    this.stopping.abort();
    await this.inFlight;
  }

  private async run(row: BackupRow): Promise<void> {
    const work = join(this.deps.home.backupWorkDir, row.id);
    try {
      const written = await pauseRefDeletion(() => this.write(row, work));
      this.end(row.id, { state: 'succeeded', ...written });
    } catch (err) {
      const reason = this.stopping.signal.aborted
        ? 'the runtime was stopped'
        : err instanceof Error
          ? err.message
          : String(err);
      this.deps.log(`backup ${row.id} failed: ${reason}`);
      await this.claimed?.undo([...PARTS, MANIFEST_FILE, `${MANIFEST_FILE}.new`]);
      this.end(row.id, { state: 'failed', error: this.deps.redact(reason) });
    } finally {
      this.claimed = undefined;
      await rm(work, { recursive: true, force: true });
    }
  }

  private async write(row: BackupRow, work: string): Promise<{ files: number; bytes: number }> {
    const { database, home, workspaceRoot, redact, version } = this.deps;
    await mkdir(work, { recursive: true, mode: 0o700 });
    const copy = join(work, 'factory.db');
    const createdAt = new Date(this.deps.clock.now()).toISOString();
    database.snapshotTo(copy);
    await redactSnapshot(copy, redact, () => this.breathe());

    // Nobody else may write to it, and a failure undoes only this backup's files.
    this.claimed = await ClaimedDirectory.claim(row.directory);
    const files: Manifest['files'] = [];
    const add = async (path: string) => {
      files.push({ path, ...(await hashFile(join(row.directory, path))) });
      this.throwIfStopping();
    };

    const snapshot = openSnapshot(copy, { readonly: false });
    let repositories: ManifestRepository[];
    try {
      snapshot.db
        .insert(schema.restores)
        .values({ id: row.id, state: 'snapshot', backedUpAt: createdAt, version: 0 })
        .run();
      for (const path of await this.copyArtifacts(snapshot, row.directory)) await add(path);
      repositories = await this.bundle(snapshot, row.directory, work);
    } finally {
      snapshot.close();
    }
    for (const { bundle } of repositories) if (bundle !== null) await add(bundle);

    await copyFile(copy, join(row.directory, 'factory.db'));
    await chmod(join(row.directory, 'factory.db'), 0o600);
    await add('factory.db');
    // Only references and paths belong in it, but a field may hold a secret by mistake.
    const config: unknown = JSON.parse(await readFile(home.configPath, 'utf8'));
    const safe = FactoryConfigSchema.safeParse(redactJson(config, redact));
    if (!safe.success) {
      throw new BackupFailed('config.json is not valid once the secrets in it are redacted');
    }
    await writeFileSynced(
      join(row.directory, 'config.json'),
      JSON.stringify(safe.data, null, 2) + '\n',
    );
    await add('config.json');

    for (const { path } of files) await sync(join(row.directory, path));
    const manifest = redactJson(
      {
        format: BACKUP_FORMAT,
        id: row.id,
        createdAt,
        versions: {
          factory: version,
          node: process.version,
          git: (await git(['--version'])).trim(),
        },
        migrations: database.appliedMigrations,
        workspaceRoot,
        files,
        repositories,
      } satisfies Manifest,
      redact,
    ) as Manifest;
    if (this.deps.crashAt === 'backup.before_manifest') process.kill(process.pid, 'SIGKILL');
    this.throwIfStopping();
    // Renamed into place, so a manifest is never half-written.
    const final = join(row.directory, MANIFEST_FILE);
    await writeFileSynced(`${final}.new`, sealManifest(manifest));
    await this.claimed.complete();
    await rename(`${final}.new`, final);
    return { files: files.length, bytes: files.reduce((sum, f) => sum + f.bytes, 0) };
  }

  /**
   * Writes the content of every Artifact the snapshot has, after checking it
   * against its hash. One that holds a secret marked since it was stored is
   * redacted, and the snapshot then names it by its new hash.
   */
  private async copyArtifacts(snapshot: Snapshot, directory: string): Promise<string[]> {
    const { artifacts } = schema;
    const rows = snapshot.db
      .selectDistinct({ path: artifacts.path, contentHash: artifacts.contentHash })
      .from(artifacts)
      // What retention deleted isn't needed, and the copy says it is gone.
      .leftJoin(schema.artifactRemovals, eq(schema.artifactRemovals.artifactId, artifacts.id))
      .where(isNull(schema.artifactRemovals.artifactId))
      .all();
    const written = new Set<string>();
    for (const { path, contentHash } of rows) {
      let bytes: Buffer;
      try {
        bytes = await readFile(join(this.deps.home.root, path));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? 'unreadable';
        throw new BackupFailed(`Artifact content ${path} is missing (${code})`);
      }
      if (`sha256:${sha256(bytes)}` !== contentHash) {
        throw new BackupFailed(`Artifact content ${path} does not match its hash`);
      }
      const value: unknown = JSON.parse(bytes.toString('utf8'));
      let target = path;
      if (JSON.stringify(redactJson(value, this.deps.redact)) !== JSON.stringify(value)) {
        const redacted = renderContent(value, this.deps.redact);
        bytes = redacted.bytes;
        target = redacted.path;
        snapshot.db
          .update(artifacts)
          .set({ path: target, contentHash: `sha256:${redacted.hex}` })
          .where(and(eq(artifacts.path, path), eq(artifacts.contentHash, contentHash)))
          .run();
      }
      // Two contents can be the same once redacted.
      if (written.has(target)) continue;
      written.add(target);
      await mkdir(dirname(join(directory, target)), { recursive: true, mode: 0o700 });
      await writeFileSynced(join(directory, target), bytes);
      await this.breathe();
    }
    return [...written];
  }

  /** Bundles each Factory Clone; a missing commit the snapshot needs fails the backup. */
  private async bundle(
    snapshot: Snapshot,
    directory: string,
    work: string,
  ): Promise<ManifestRepository[]> {
    await mkdir(join(directory, 'git'), { mode: 0o700 });
    const needed = neededCommits(snapshot.db);
    const repositories: ManifestRepository[] = [];
    for (const repo of snapshot.db.select().from(schema.repositories).all()) {
      const commits = needed.get(repo.id);
      if (commits === undefined) throw new Error(`no commits for Repository ${repo.id}`);
      const bundle = `git/${repo.id}.bundle`;
      if (!existsSync(repo.clonePath)) {
        throw new BackupFailed(`the Factory Clone of ${repo.name} is missing: ${repo.clonePath}`);
      }
      const result = await bundleClone({
        clone: repo.clonePath,
        work: join(work, `${repo.id}.git`),
        file: join(directory, bundle),
        ...commits,
        signal: this.stopping.signal,
      });
      if (result.kind === 'missing') {
        throw new BackupFailed(
          `the Factory Clone of ${repo.name} is missing commits the history needs: ${result.commits.join(', ')}`,
        );
      }
      const about = { id: repo.id, name: repo.name, commits: [...commits.required].sort() };
      if (result.kind === 'empty') {
        repositories.push({ ...about, bundle: null, refs: {} });
        continue;
      }
      await chmod(join(directory, bundle), 0o600);
      repositories.push({ ...about, bundle, refs: result.refs });
    }
    return repositories;
  }

  /** An absolute path that is empty or doesn't exist, outside everything the factory or a human works in. */
  private checkDirectory(directory: string): string {
    const refuse = (why: string): never => {
      throw new ApiFailure(409, 'directory_refused', `can't back up to ${directory}: ${why}`);
    };
    if (!isAbsolute(directory)) return refuse('it must be an absolute path');
    const target = realTarget(resolve(directory));
    if (existsSync(target)) {
      let entries: string[];
      try {
        entries = readdirSync(target);
      } catch {
        return refuse('it is not a readable directory');
      }
      if (entries.length > 0) return refuse('it is not empty');
    }
    const repositories = this.deps.database.db.select().from(schema.repositories).all();
    const inUse: [string, string][] = [
      ['the factory home', this.deps.home.root],
      ['the workspace root', this.deps.workspaceRoot],
      ...repositories.flatMap((r): [string, string][] => [
        [`the Factory Clone of ${r.name}`, r.clonePath],
        [`the checkout of ${r.name}`, r.source],
      ]),
    ];
    for (const [what, path] of inUse) {
      if (isInside(target, realTarget(path))) return refuse(`it is inside ${what}, ${path}`);
    }
    return target;
  }

  private newest(state: Backup['state']): Backup | null {
    const row = this.deps.database.db
      .select()
      .from(schema.backups)
      .where(eq(schema.backups.state, state))
      .orderBy(desc(sql`rowid`))
      .limit(1)
      .get();
    return row === undefined ? null : toBackup(row);
  }

  private end(
    id: string,
    result:
      { state: 'failed'; error: string } | { state: 'succeeded'; files: number; bytes: number },
  ): void {
    this.deps.database.db.transaction(
      (tx) => {
        const updated = tx
          .update(schema.backups)
          .set({ ...result, finishedAt: new Date().toISOString() })
          .where(and(eq(schema.backups.id, id), eq(schema.backups.state, 'running')))
          .run();
        if (updated.changes !== 1) throw new Error(`backup ${id} is not running`);
        const { state, ...payload } = result;
        appendEvent(tx, {
          ...{ entityKind: 'backup', entityId: id, type: `backup.${state}`, actor: ACTOR },
          payload,
        });
      },
      { behavior: 'immediate' },
    );
    this.deps.onCommit();
  }

  private throwIfStopping(): void {
    if (this.stopping.signal.aborted) throw new BackupFailed('the runtime is stopping');
  }

  /** Lets the runtime's other work run. */
  private async breathe(): Promise<void> {
    this.throwIfStopping();
    await immediate();
  }
}

/**
 * Records a running backup, in one transaction that no retention run can start
 * in between. Refused while another backup or a retention run is running.
 * Exported for the integration tier, which races it against retention.
 */
export function beginBackup(db: FactoryDb, row: BackupRow): void {
  db.transaction(
    (tx) => {
      const running = tx
        .select({ id: schema.backups.id })
        .from(schema.backups)
        .where(eq(schema.backups.state, 'running'))
        .get();
      if (running !== undefined) {
        throw new ApiFailure(409, 'backup_running', `backup ${running.id} is still running`);
      }
      const retention = tx
        .select({ id: schema.retentionRuns.id })
        .from(schema.retentionRuns)
        .where(eq(schema.retentionRuns.state, 'running'))
        .get();
      if (retention !== undefined) {
        throw new ApiFailure(
          409,
          'retention_running',
          'retention is deleting files right now: try again once it has finished',
        );
      }
      tx.insert(schema.backups).values(row).run();
      appendEvent(tx, {
        ...{ entityKind: 'backup', entityId: row.id, type: 'backup.started' },
        ...{ actor: row.requestedBy, payload: { directory: row.directory } },
      });
    },
    { behavior: 'immediate' },
  );
}

/** Waits until a written file is on disk. */
async function sync(path: string): Promise<void> {
  const file = await open(path, 'r');
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

function toBackup(row: BackupRow): Backup {
  return { ...row, state: BackupStateSchema.parse(row.state) };
}
