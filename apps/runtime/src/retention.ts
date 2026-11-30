/**
 * Retention (ADR-0083, ADR-0101): deletes the contents of non-essential
 * Artifacts of finished Jobs, once a human previewed a period and turned
 * exactly that one on. It runs at each start and once a day, never catches up,
 * and never runs beside a backup or in Restore Hold. Rows, events and audit
 * entries always stay.
 *
 * Each file is deleted in three steps, so a crash is always explained:
 * 1. one transaction checks everything again and marks its Artifacts `removing`;
 * 2. the file is deleted;
 * 3. the Artifacts are `removed`, each with its event.
 *
 * If it is cut short (a crash, or a file that can't be deleted), what is left
 * `removing` is settled by what happened to its file: gone means removed, and
 * still there means kept. Settling never deletes anything. A later run checks
 * a kept file like any other.
 */
import { lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  ArtifactKindSchema,
  JobStatusSchema,
  OPEN_HARNESS_RUN_STATES,
  retentionKeeps,
  type AuditEntry,
  type EnableRetentionInput,
  type Retention,
  type RetentionPreview,
} from '@factory/domain';
import { and, desc, eq, inArray, notExists, or, sql } from 'drizzle-orm';
import type { ArtifactStore } from './artifacts.js';
import { auditOf, recordAudit } from './audit.js';
import { pendingCleanups } from './cleanup.js';
import type { Clock } from './clock.js';
import type { CrashPoint } from './closure.js';
import { ApiFailure } from './errors.js';
import { newId } from './ids.js';
import { unreleasedRestore } from './restore-hold.js';

const ACTOR = 'system:retention';
const ROW_ID = 'retention';
const DAY_MS = 86_400_000;
/** The only files retention ever deletes: an Artifact's content, by its hash. */
const CONTENT_PATH = /^artifacts\/sha256\/[0-9a-f]{2}\/[0-9a-f]{64}\.json$/;

type RetentionRow = typeof schema.retention.$inferSelect;
type RunRow = typeof schema.retentionRuns.$inferSelect;
type ArtifactRow = typeof schema.artifacts.$inferSelect;

/** A content file retention may delete, and every Artifact that has it. */
interface Content {
  path: string;
  contentHash: string;
  bytes: number;
  artifacts: ArtifactRow[];
}

export interface RetentionDeps {
  db: FactoryDb;
  clock: Clock;
  homeRoot: string;
  /** Knows the contents written but not recorded yet. */
  artifacts: Pick<ArtifactStore, 'isUnrecorded'>;
  crashAt: CrashPoint | undefined;
  onCommit: () => void;
  log: (message: string) => void;
}

/**
 * Starts a run, or goes on with the one a crash cut short, in one transaction
 * that no backup can start in between. The reason when it may not run now.
 * Exported for the integration tier, which races it against a backup.
 */
export function beginRetentionRun(
  db: FactoryDb,
  input: { days: number; now: string },
): RunRow | 'backup_running' | 'restore_hold' {
  return db.transaction(
    (tx) => {
      if (unreleasedRestore(tx) !== undefined) return 'restore_hold';
      const backup = tx
        .select({ id: schema.backups.id })
        .from(schema.backups)
        .where(eq(schema.backups.state, 'running'))
        .get();
      if (backup !== undefined) return 'backup_running';
      const left = runningRun(tx);
      if (left !== undefined) return left;
      const run: RunRow = {
        ...{ id: newId('ret'), state: 'running', days: input.days, startedAt: input.now },
        ...{ finishedAt: null, files: 0, bytes: 0 },
      };
      tx.insert(schema.retentionRuns).values(run).run();
      retentionEvent(tx, 'retention.run_started', ACTOR, { runId: run.id, days: run.days });
      return run;
    },
    { behavior: 'immediate' },
  );
}

/** Ends a run with what it deleted, in one transaction with its audit entry and event. */
export function finishRetentionRun(db: FactoryDb, id: string, now: string): void {
  db.transaction(
    (tx) => {
      const { artifactRemovals } = schema;
      const removed = tx
        .select()
        .from(artifactRemovals)
        .where(and(eq(artifactRemovals.runId, id), eq(artifactRemovals.state, 'removed')))
        .all();
      const sizes = new Map(removed.map((r) => [r.contentHash, r.bytes]));
      const result = {
        files: sizes.size,
        bytes: [...sizes.values()].reduce((sum, n) => sum + n, 0),
      };
      const updated = tx
        .update(schema.retentionRuns)
        .set({ ...result, state: 'finished', finishedAt: now })
        .where(and(eq(schema.retentionRuns.id, id), eq(schema.retentionRuns.state, 'running')))
        .run();
      if (updated.changes !== 1) throw new Error(`retention run ${id} is not running`);
      if (removed.length > 0) {
        recordAudit(tx, {
          ...{ actor: ACTOR, action: 'retention.deleted', target: ROW_ID, correlationId: id },
          ...{ before: {}, after: { ...result, artifacts: removed.map((r) => r.artifactId) } },
        });
      }
      retentionEvent(tx, 'retention.run_finished', ACTOR, { runId: id, ...result });
    },
    { behavior: 'immediate' },
  );
}

/** Turns retention off and forgets its preview. Nothing changes when both already are. */
export function turnRetentionOff(tx: Tx, actor: string, reason: string): void {
  const row = readRow(tx);
  if (row.enabledDays === null && row.previewId === null) return;
  const off = { enabledDays: null, enabledAt: null, enabledBy: null };
  writeRow(tx, row, { ...off, previewId: null, previewDays: null });
  if (row.enabledDays === null) {
    retentionEvent(tx, 'retention.preview_dropped', actor, { previewId: row.previewId, reason });
    return;
  }
  const auditId = recordAudit(tx, {
    ...{ actor, action: 'retention.disabled', target: ROW_ID },
    ...{ before: { enabledDays: row.enabledDays }, after: { enabledDays: null, reason } },
  });
  retentionEvent(tx, 'retention.disabled', actor, { auditId, reason, days: row.enabledDays });
}

export class RetentionService {
  private cancelAlarm: (() => void) | undefined;
  private inFlight: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly deps: RetentionDeps) {}

  show(): Retention {
    const row = readRow(this.deps.db);
    const last = this.deps.db
      .select()
      .from(schema.retentionRuns)
      .orderBy(desc(sql`rowid`))
      .limit(1)
      .get();
    const { state, days, startedAt, finishedAt, files, bytes } = last ?? {};
    return {
      ...{ enabledDays: row.enabledDays, enabledAt: row.enabledAt, enabledBy: row.enabledBy },
      version: row.version,
      preview:
        row.previewId === null || row.previewDays === null
          ? null
          : { id: row.previewId, days: row.previewDays },
      lastRun:
        state === undefined || days === undefined || startedAt === undefined
          ? null
          : {
              ...{ state, days, startedAt, finishedAt: finishedAt ?? null },
              ...{ files: files ?? 0, bytes: bytes ?? 0 },
            },
    };
  }

  audit(): AuditEntry[] {
    return auditOf(this.deps.db, ROW_ID);
  }

  /** What this period would delete now. Only the newest preview can be turned on. */
  preview(days: number, actor: string): RetentionPreview {
    const contents = this.contents(this.deps.db, days);
    const jobs = new Map<string, RetentionPreview['jobs'][number]>();
    for (const content of contents) {
      for (const jobId of new Set(content.artifacts.map((a) => a.jobId))) {
        const job = jobs.get(jobId) ?? { jobId, title: this.title(jobId), files: 0, bytes: 0 };
        jobs.set(jobId, {
          ...job,
          ...{ files: job.files + 1, bytes: job.bytes + content.bytes },
        });
      }
    }
    const preview: RetentionPreview = {
      ...{ id: newId('rpv'), days, files: contents.length },
      bytes: contents.reduce((sum, c) => sum + c.bytes, 0),
      jobs: [...jobs.values()],
    };
    this.deps.db.transaction(
      (tx) => {
        writeRow(tx, readRow(tx), { previewId: preview.id, previewDays: days });
        const { id, files, bytes } = preview;
        retentionEvent(tx, 'retention.previewed', actor, { previewId: id, days, files, bytes });
      },
      { behavior: 'immediate' },
    );
    return preview;
  }

  /** Turns on exactly the period of the newest preview. It first runs a day from now, or at the next start. */
  enable(input: EnableRetentionInput, actor: string): Retention {
    const at = new Date(this.deps.clock.now()).toISOString();
    this.deps.db.transaction(
      (tx) => {
        const row = readRow(tx);
        if (row.previewId !== input.preview || row.previewDays !== input.days) {
          throw new ApiFailure(
            409,
            'preview_needed',
            `preview ${String(input.days)} days first (factory retention preview --days ${String(input.days)}), and turn on the newest preview`,
          );
        }
        const next = { enabledDays: input.days, enabledAt: at, enabledBy: actor };
        writeRow(tx, row, { ...next, previewId: null, previewDays: null });
        const auditId = recordAudit(tx, {
          ...{ actor, action: 'retention.enabled', target: ROW_ID, correlationId: input.preview },
          ...{ before: { enabledDays: row.enabledDays }, after: next },
        });
        retentionEvent(tx, 'retention.enabled', actor, { auditId, days: input.days });
      },
      { behavior: 'immediate' },
    );
    this.deps.onCommit();
    this.schedule();
    return this.show();
  }

  disable(actor: string): Retention {
    this.deps.db.transaction(
      (tx) => {
        turnRetentionOff(tx, actor, 'a human turned it off');
      },
      { behavior: 'immediate' },
    );
    this.deps.onCommit();
    this.cancelAlarm?.();
    return this.show();
  }

  /**
   * Settles every mark left `removing`, and ends a run left behind unless it
   * can go on. At start, before anything reads an Artifact, and after a run
   * that was cut short. A problem is only logged: it never stops a start.
   */
  settle(): void {
    const { db, log } = this.deps;
    try {
      const { artifactRemovals } = schema;
      const left = db
        .select({ artifact: schema.artifacts })
        .from(artifactRemovals)
        .innerJoin(schema.artifacts, eq(schema.artifacts.id, artifactRemovals.artifactId))
        .where(eq(artifactRemovals.state, 'removing'))
        .all()
        .map((l) => l.artifact);
      for (const path of new Set(left.map((a) => a.path))) {
        const marked = left.filter((a) => a.path === path);
        if (this.fileAt(path) === undefined) this.recordRemoved(marked);
        else this.unmark(marked);
      }
      const run = runningRun(db);
      if (run !== undefined && run.days !== readRow(db).enabledDays) {
        finishRetentionRun(db, run.id, this.now());
      }
    } catch (err) {
      log(`retention could not be settled: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Runs once now, if it is on, and then once a day. */
  start(): void {
    this.runAndSchedule();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelAlarm?.();
    await this.inFlight;
  }

  private runAndSchedule(): void {
    this.inFlight = this.run()
      .catch((err: unknown) => {
        this.deps.log(`retention stopped: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        this.schedule();
      });
  }

  /** A day from now, whatever was missed: it never catches up. */
  private schedule(): void {
    this.cancelAlarm?.();
    if (this.closed || readRow(this.deps.db).enabledDays === null) return;
    this.cancelAlarm = this.deps.clock.alarm(this.deps.clock.now() + DAY_MS, () => {
      this.runAndSchedule();
    });
  }

  private async run(): Promise<void> {
    const { db, log } = this.deps;
    const days = readRow(db).enabledDays;
    if (this.closed || days === null) return;
    const run = beginRetentionRun(db, { days, now: this.now() });
    if (typeof run === 'string') {
      log(`retention did not run (${run}); it runs again in a day, or at the next start`);
      return;
    }
    try {
      for (const { path } of this.contents(db, run.days)) {
        if (this.closedNow()) return; // the next start goes on with this run
        this.remove(run, path);
        await immediate();
      }
    } catch (err) {
      log(`retention stopped early: ${err instanceof Error ? err.message : String(err)}`);
      this.settle();
    }
    if (this.closedNow()) return;
    // Whatever happened, a run that stays open would refuse every backup.
    if (runningRun(db)?.id === run.id) finishRetentionRun(db, run.id, this.now());
    this.deps.onCommit();
  }

  private closedNow(): boolean {
    return this.closed;
  }

  /** Deletes one content, if everything still allows it now. Nothing else runs in between. */
  private remove(run: RunRow, path: string): void {
    const marked = this.deps.db.transaction(
      (tx) => {
        if (readRow(tx).enabledDays !== run.days) return [];
        const [content] = this.contents(tx, run.days, path);
        if (content === undefined) return [];
        tx.insert(schema.artifactRemovals)
          .values(
            content.artifacts.map((a) => ({
              ...{ artifactId: a.id, runId: run.id, contentHash: a.contentHash },
              ...{ bytes: content.bytes, state: 'removing', removedAt: null },
            })),
          )
          .run();
        for (const a of content.artifacts) {
          artifactEvent(tx, a, 'artifact.removing', { contentHash: a.contentHash, runId: run.id });
        }
        return content.artifacts;
      },
      { behavior: 'immediate' },
    );
    if (marked.length === 0) return;
    this.crash('retention.after_marked');
    if (!CONTENT_PATH.test(path)) throw new Error(`${path} is not an Artifact's content`);
    try {
      rmSync(join(this.deps.homeRoot, path));
    } catch (err) {
      this.deps.log(
        `retention could not delete ${path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.crash('retention.after_unlinked');
    // What happened to the file decides, not what was tried.
    if (this.fileAt(path) === undefined) this.recordRemoved(marked);
    else this.unmark(marked);
  }

  private recordRemoved(marked: readonly ArtifactRow[]): void {
    const removedAt = this.now();
    this.deps.db.transaction(
      (tx) => {
        for (const a of marked) {
          const updated = tx
            .update(schema.artifactRemovals)
            .set({ state: 'removed', removedAt })
            .where(stillRemoving(a.id))
            .run();
          if (updated.changes !== 1) throw new Error(`Artifact ${a.id} is not being removed`);
          const { contentHash } = a;
          artifactEvent(tx, a, 'artifact.removed', { contentHash, removedAt });
        }
      },
      { behavior: 'immediate' },
    );
    this.deps.onCommit();
  }

  private unmark(marked: readonly ArtifactRow[]): void {
    this.deps.db.transaction(
      (tx) => {
        for (const a of marked) {
          const deleted = tx.delete(schema.artifactRemovals).where(stillRemoving(a.id)).run();
          if (deleted.changes !== 1) throw new Error(`Artifact ${a.id} is not being removed`);
          artifactEvent(tx, a, 'artifact.kept', { contentHash: a.contentHash });
        }
      },
      { behavior: 'immediate' },
    );
    this.deps.onCommit();
  }

  /** What is at the content's path, if anything. */
  private fileAt(path: string): { size: number; isFile(): boolean } | undefined {
    return lstatSync(join(this.deps.homeRoot, path), { throwIfNoEntry: false });
  }

  /**
   * The contents that may go now: every Artifact that has one must be allowed
   * to lose it, and the file must be there. Only the one at `only`, if given.
   */
  private contents(db: FactoryDb | Tx, days: number, only?: string): Content[] {
    const at = { now: this.deps.clock.now(), days };
    const cleaning = new Set(pendingCleanups(db).map((i) => i.jobId));
    const jobs = new Map<string, { status: string; finishedAt: number | null; inUse: boolean }>();
    const byPath = new Map<string, ArtifactRow[]>();
    for (const row of unremoved(db, only)) {
      byPath.set(row.path, [...(byPath.get(row.path) ?? []), row]);
    }
    const allowed = (row: ArtifactRow): boolean => {
      const kind = ArtifactKindSchema.parse(row.kind);
      const job = jobs.get(row.jobId) ?? jobFacts(db, row.jobId, cleaning);
      jobs.set(row.jobId, job);
      return (
        retentionKeeps(
          {
            ...{ kind, jobStatus: JobStatusSchema.parse(job.status) },
            ...{ jobFinishedAt: job.finishedAt, jobInUse: job.inUse },
            referenced: isReferenced(db, row.id),
          },
          at,
        ) === undefined
      );
    };
    return [...byPath].flatMap(([path, rows]): Content[] => {
      const [first] = rows;
      if (first === undefined || !CONTENT_PATH.test(path)) return [];
      if (this.deps.artifacts.isUnrecorded(first.contentHash) || !rows.every(allowed)) return [];
      const file = this.fileAt(path);
      if (file?.isFile() !== true) return [];
      return [{ path, contentHash: first.contentHash, bytes: file.size, artifacts: rows }];
    });
  }

  private title(jobId: string): string {
    const job = this.deps.db
      .select({ title: schema.jobs.title })
      .from(schema.jobs)
      .where(eq(schema.jobs.id, jobId))
      .get();
    return job?.title ?? jobId;
  }

  private crash(point: CrashPoint): void {
    if (this.deps.crashAt === point) process.kill(process.pid, 'SIGKILL');
  }

  private now(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }
}

function runningRun(db: FactoryDb | Tx): RunRow | undefined {
  return db
    .select()
    .from(schema.retentionRuns)
    .where(eq(schema.retentionRuns.state, 'running'))
    .get();
}

/** The Artifacts (with the content at `path`, if given) that retention hasn't marked or removed. */
function unremoved(db: FactoryDb | Tx, path?: string): ArtifactRow[] {
  return db
    .select()
    .from(schema.artifacts)
    .where(
      and(
        path === undefined ? undefined : eq(schema.artifacts.path, path),
        notExists(
          db
            .select({ id: schema.artifactRemovals.artifactId })
            .from(schema.artifactRemovals)
            .where(eq(schema.artifactRemovals.artifactId, schema.artifacts.id)),
        ),
      ),
    )
    .all();
}

function jobFacts(db: FactoryDb | Tx, jobId: string, cleaning: ReadonlySet<string>) {
  const job = db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId)).get();
  if (job === undefined) throw new Error(`no Job ${jobId}`);
  const finished = db
    .select({ ts: schema.events.ts })
    .from(schema.events)
    .where(and(eq(schema.events.jobId, jobId), eq(schema.events.type, 'job.status_changed')))
    .orderBy(desc(schema.events.seq))
    .limit(1)
    .get();
  // An open item can send a finished Job's held Repository back to work (ADR-0068).
  const open = db
    .select({ id: schema.approvals.id })
    .from(schema.approvals)
    .where(and(eq(schema.approvals.jobId, jobId), eq(schema.approvals.state, 'open')))
    .get();
  const run = db
    .select({ id: schema.harnessRuns.id })
    .from(schema.harnessRuns)
    .where(
      and(
        eq(schema.harnessRuns.jobId, jobId),
        inArray(schema.harnessRuns.state, [...OPEN_HARNESS_RUN_STATES]),
      ),
    )
    .get();
  return {
    status: job.status,
    finishedAt: finished === undefined ? null : Date.parse(finished.ts),
    inUse: open !== undefined || run !== undefined || cleaning.has(jobId),
  };
}

/** Whether any record points at the Artifact. A verification run's output is what its Evidence stands on. */
function isReferenced(db: FactoryDb | Tx, id: string): boolean {
  const { acceptanceCriteria, approvals, evidence, reviews, tasks, verificationRuns } = schema;
  const found = [
    db.select({ id: evidence.id }).from(evidence).where(eq(evidence.artifactId, id)),
    db
      .select({ id: verificationRuns.id })
      .from(verificationRuns)
      .where(eq(verificationRuns.outputArtifactId, id)),
    db.select({ id: reviews.id }).from(reviews).where(eq(reviews.artifactId, id)),
    db
      .select({ id: acceptanceCriteria.id })
      .from(acceptanceCriteria)
      .where(eq(acceptanceCriteria.artifactId, id)),
    db.select({ id: tasks.id }).from(tasks).where(eq(tasks.planArtifactId, id)),
    db
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        or(eq(approvals.subjectRef, id), sql`instr(${approvals.evidenceJson}, ${`"${id}"`}) > 0`),
      ),
  ];
  return found.some((query) => query.limit(1).get() !== undefined);
}

/** The settings as stored, or off before they were ever changed. */
function readRow(db: FactoryDb | Tx): RetentionRow {
  return (
    db.select().from(schema.retention).where(eq(schema.retention.id, ROW_ID)).get() ?? {
      ...{ id: ROW_ID, enabledDays: null, enabledAt: null, enabledBy: null },
      ...{ previewId: null, previewDays: null, version: 0 },
    }
  );
}

function writeRow(tx: Tx, row: RetentionRow, values: Partial<RetentionRow>): void {
  const next = { ...row, ...values, version: row.version + 1 };
  tx.insert(schema.retention)
    .values(next)
    .onConflictDoUpdate({ target: schema.retention.id, set: next })
    .run();
}

function stillRemoving(artifactId: string) {
  return and(
    eq(schema.artifactRemovals.artifactId, artifactId),
    eq(schema.artifactRemovals.state, 'removing'),
  );
}

function artifactEvent(
  tx: Tx,
  artifact: ArtifactRow,
  type: string,
  payload: Record<string, unknown>,
): void {
  appendEvent(tx, {
    ...{ entityKind: 'artifact', entityId: artifact.id, jobId: artifact.jobId },
    ...{ type, actor: ACTOR, payload },
  });
}

function retentionEvent(
  tx: Tx,
  type: string,
  actor: string,
  payload: Record<string, unknown>,
): void {
  appendEvent(tx, { entityKind: ROW_ID, entityId: ROW_ID, type, actor, payload });
}
