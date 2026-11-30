/**
 * The first start of a restored home (ADR-0098). One transaction takes the
 * backup's database over, so a crash leaves it undone or done:
 *
 * - the Factory Clones and Worktrees get paths of their own, so nothing of the
 *   original is ever touched, and every Worktree that existed is `lost`;
 * - every recorded process, Session wait and lease of the original is dropped:
 *   its Harness Runs are `lost`, with unknown usage;
 * - work in progress is `interrupted` and blocked for recovery, never retried
 *   by itself, and a running Stage waits again;
 * - each unfinished Job is paused, and the factory is held.
 *
 * Usage Windows stay as they are, until their reset.
 */
import { isAbsolute, join, relative } from 'node:path';
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  AttemptStateSchema,
  JobStatusSchema,
  OPEN_HARNESS_RUN_STATES,
  TERMINAL_JOB_STATUSES,
  UNKNOWN_USAGE,
  WorktreeStateSchema,
  type Blocker,
} from '@factory/domain';
import { readRestoreRecord, type FactoryHome, type RestoreRecord } from '@factory/home';
import { and, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import type { Clock } from './clock.js';
import { openBlockerItem, replaceBlocker } from './blocker-approvals.js';
import {
  changeJobIn,
  stepAttempt,
  stepTask,
  stepWorktree,
  type JobState,
  type StageRunStepper,
} from './engine.js';
import { cancelTaskItems } from './plans.js';
import { settleExecution } from './keep-going.js';
import { turnRetentionOff } from './retention.js';
import { endPause, unreleasedRestore, type RestoreRow } from './restore-hold.js';
import { latestStageRunOfTask } from './task-stage.js';

const ACTOR = 'system:restore';

export interface TakeoverOptions {
  db: FactoryDb;
  home: FactoryHome;
  workspaceRoot: string;
  clock: Clock;
}

/**
 * Takes over a restored database at its first start. `held`: the factory is in
 * Restore Hold. `refused`: it is a backup's database, but not in a home that
 * `factory restore` made from that backup, or such a home without its database.
 */
export function takeOverRestore(
  opts: TakeoverOptions,
): { kind: 'normal' } | { kind: 'held' } | { kind: 'refused'; problem: string } {
  const { db, home } = opts;
  const restore = unreleasedRestore(db);
  const record = readRestoreRecord(home);
  if (record !== undefined && !hasRestore(db, record.backupId)) {
    return {
      kind: 'refused',
      problem: `this home was restored from backup ${record.backupId}, but ${home.dbPath} is not its database. Restore it again into an empty directory`,
    };
  }
  if (restore === undefined) return { kind: 'normal' };
  if (restore.state !== 'snapshot') return { kind: 'held' };
  if (record?.backupId !== restore.id) {
    return {
      kind: 'refused',
      problem: `${home.dbPath} is the database of backup ${restore.id}. Use it only through: factory restore <backup>`,
    };
  }
  db.transaction(
    (tx) => {
      takeOver(tx, opts, restore, record);
    },
    { behavior: 'immediate' },
  );
  return { kind: 'held' };
}

/** Whether the database is, or was made from, that backup's. */
function hasRestore(db: FactoryDb, backupId: string): boolean {
  const { restores } = schema;
  const row = db.select({ id: restores.id }).from(restores).where(eq(restores.id, backupId)).get();
  return row !== undefined;
}

function takeOver(tx: Tx, opts: TakeoverOptions, restore: RestoreRow, record: RestoreRecord): void {
  const { home, workspaceRoot, clock } = opts;
  const now = new Date(clock.now()).toISOString();
  for (const repo of tx.select().from(schema.repositories).all()) {
    const clonePath = record.clones[repo.id];
    if (clonePath === undefined) throw new Error(`restore.json has no clone of ${repo.id}`);
    tx.update(schema.repositories)
      .set({ clonePath })
      .where(eq(schema.repositories.id, repo.id))
      .run();
  }
  for (const { id, path } of tx.select().from(schema.worktrees).all()) {
    const inside = relative(record.previousWorkspaceRoot, path);
    const own =
      inside === '' || inside.startsWith('..') || isAbsolute(inside) ? join('lost', id) : inside;
    tx.update(schema.worktrees)
      .set({ path: join(workspaceRoot, own) })
      .where(eq(schema.worktrees.id, id))
      .run();
  }

  // The original's processes, files and leases are never this factory's.
  tx.delete(schema.leases).run();
  for (const run of tx.select().from(schema.harnessRuns).all()) {
    const open = OPEN_HARNESS_RUN_STATES.some((s) => s === run.state);
    const { tag, ...usage } = UNKNOWN_USAGE;
    tx.update(schema.harnessRuns)
      .set({
        pid: null,
        spool: join(home.spoolDir, 'restored', run.id),
        ...(open ? { state: 'lost', finishedAt: now, usageTag: tag, ...usage } : {}),
      })
      .where(eq(schema.harnessRuns.id, run.id))
      .run();
    if (!open) continue;
    appendEvent(tx, {
      ...{ entityKind: 'harness_run_record', entityId: run.id, jobId: run.jobId },
      ...{ type: 'harness_run_record.lost', actor: ACTOR },
      payload: { harnessRunId: run.id, from: run.state, to: 'lost', restoreId: restore.id },
    });
  }
  tx.update(schema.attempts)
    .set({ processJson: null })
    .where(isNotNull(schema.attempts.processJson))
    .run();

  const jobs = tx.select().from(schema.jobs).all();
  const unfinished = jobs.filter(
    (j) => !TERMINAL_JOB_STATUSES.includes(JobStatusSchema.parse(j.status)),
  );
  for (const { id: jobId } of jobs) {
    if (!hasWorkToStop(tx, jobId)) continue;
    changeJobIn(
      tx,
      { jobId, expectedVersion: 'current', actor: ACTOR, whilePaused: true },
      (inner, state, step) => {
        stopWork(inner, { state, step, restore, now });
      },
    );
  }
  for (const { id: jobId } of unfinished) {
    // The backup may be of a restored factory, whose own pause this one replaces.
    endPause(tx, jobId, 'ended');
    tx.insert(schema.restoredJobs).values({ restoreId: restore.id, jobId, state: 'paused' }).run();
    appendEvent(tx, {
      ...{ entityKind: 'job', entityId: jobId, jobId, type: 'job.paused_by_restore' },
      ...{ actor: ACTOR, payload: { restoreId: restore.id } },
    });
  }

  // Permission to delete is never inherited: it needs a new preview here.
  turnRetentionOff(tx, ACTOR, 'restored from a backup');

  // The items opened above are this restore's own: they aren't replaced at its release.
  tx.update(schema.approvals)
    .set({ restoreId: restore.id })
    .where(
      and(
        eq(schema.approvals.requestedBy, ACTOR),
        eq(schema.approvals.state, 'open'),
        isNull(schema.approvals.restoreId),
      ),
    )
    .run();

  // Its own row was still running when its database was copied. What it ended with isn't known here.
  const own = tx
    .update(schema.backups)
    .set({ state: 'succeeded' })
    .where(and(eq(schema.backups.id, restore.id), eq(schema.backups.state, 'running')))
    .run();
  if (own.changes === 1) {
    appendEvent(tx, {
      ...{ entityKind: 'backup', entityId: restore.id, type: 'backup.succeeded', actor: ACTOR },
      payload: { restored: true },
    });
  }
  const updated = tx
    .update(schema.restores)
    .set({ state: 'held', startedAt: now, version: sql`${schema.restores.version} + 1` })
    .where(and(eq(schema.restores.id, restore.id), eq(schema.restores.state, 'snapshot')))
    .run();
  if (updated.changes !== 1) throw new Error(`restore ${restore.id} changed during its takeover`);
  appendEvent(tx, {
    ...{ entityKind: 'restore', entityId: restore.id, type: 'restore.held', actor: ACTOR },
    payload: {
      backedUpAt: restore.backedUpAt,
      restoredAt: record.restoredAt,
      pausedJobs: unfinished.map((j) => j.id),
    },
  });
}

const WORKING_TASKS = ['claimed', 'running', 'verifying', 'in_review'];
const WORKING_ATTEMPTS = ['running', 'verifying', 'in_review'];
const KEPT_WORKTREES = ['active', 'preserved', 'quarantined'];
/** These end with their Tasks; every other running Stage is done by the factory itself, and starts again. */
const TASK_STAGES = ['execution', 'integration', 'integration_review'];

function hasWorkToStop(tx: Tx, jobId: string): boolean {
  const task = tx
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.jobId, jobId), inArray(schema.tasks.state, WORKING_TASKS)))
    .get();
  const stage = tx
    .select({ id: schema.stageRuns.id })
    .from(schema.stageRuns)
    .where(
      and(
        eq(schema.stageRuns.jobId, jobId),
        eq(schema.stageRuns.state, 'running'),
        notInArray(schema.stageRuns.stageId, TASK_STAGES),
      ),
    )
    .get();
  const worktree = tx
    .select({ id: schema.worktrees.id })
    .from(schema.worktrees)
    .where(and(eq(schema.worktrees.jobId, jobId), inArray(schema.worktrees.state, KEPT_WORKTREES)))
    .get();
  return task !== undefined || stage !== undefined || worktree !== undefined;
}

function stopWork(
  tx: Tx,
  ctx: { state: JobState; step: StageRunStepper; restore: RestoreRow; now: string },
): void {
  const { state, step, restore, now } = ctx;
  const jobId = state.job.id;
  const op = { jobId, actor: ACTOR };
  const payload = { restoreId: restore.id };
  for (const worktree of tx
    .select()
    .from(schema.worktrees)
    .where(and(eq(schema.worktrees.jobId, jobId), inArray(schema.worktrees.state, KEPT_WORKTREES)))
    .all()) {
    stepWorktree(tx, op, worktree, WorktreeStateSchema.parse(worktree.state), 'lost', payload);
  }
  for (const run of state.stageRuns) {
    if (run.state === 'running' && !TASK_STAGES.includes(run.stageId)) {
      step(run, 'queued', { reason: 'restored', detail: payload });
    }
  }
  const tasks = tx
    .select()
    .from(schema.tasks)
    .where(and(eq(schema.tasks.jobId, jobId), inArray(schema.tasks.state, WORKING_TASKS)))
    .all();
  for (const task of tasks) {
    const cancelled = latestStageRunOfTask(tx, jobId, task.id)?.state === 'cancelled';
    const attempt = tx
      .select()
      .from(schema.attempts)
      .where(
        and(eq(schema.attempts.taskId, task.id), inArray(schema.attempts.state, WORKING_ATTEMPTS)),
      )
      .get();
    if (attempt !== undefined) {
      const ended = cancelled ? 'cancelled' : 'interrupted';
      stepAttempt(
        tx,
        op,
        attempt.id,
        AttemptStateSchema.parse(attempt.state),
        { state: ended, exitReason: ended, exitDetail: detailOf(restore), finishedAt: now },
        { exitReason: ended, ...payload },
      );
    }
    if (cancelled) {
      stepTask(tx, op, task, 'cancelled', { reason: 'job_cancelled', cancelReason: 'human' });
    } else if (attempt === undefined) {
      // Claimed, but its Attempt never started.
      stepTask(tx, op, task, 'ready', { reason: 'restored', payload });
    } else {
      const blocker = restoredBlocker(ctx, task.id, attempt.id);
      stepTask(tx, op, task, 'blocked', {
        reason: blocker.reason,
        payload: { attemptId: attempt.id, ...payload },
        blocker,
      });
    }
  }
  if (tasks.length > 0) settleExecution(tx, state, step);
  stopHeldReviews(tx, ctx);
}

/**
 * A review held because its hook couldn't be confirmed (ADR-0104) can't go on
 * in a lost Worktree. Its Attempt ends, and its Task waits like any other whose
 * Attempt a restore ended.
 */
function stopHeldReviews(tx: Tx, ctx: { state: JobState; restore: RestoreRow; now: string }): void {
  const { restore, now } = ctx;
  const jobId = ctx.state.job.id;
  const op = { jobId, actor: ACTOR };
  const held = tx
    .select({ task: schema.tasks, attempt: schema.attempts })
    .from(schema.tasks)
    .innerJoin(schema.attempts, eq(schema.attempts.taskId, schema.tasks.id))
    .where(
      and(
        eq(schema.tasks.jobId, jobId),
        eq(schema.tasks.state, 'blocked'),
        eq(schema.attempts.state, 'in_review'),
      ),
    )
    .all();
  for (const { task, attempt } of held) {
    stepAttempt(
      tx,
      op,
      attempt.id,
      'in_review',
      {
        ...{ state: 'interrupted', exitReason: 'interrupted', finishedAt: now },
        exitDetail: detailOf(restore),
      },
      { exitReason: 'interrupted', restoreId: restore.id },
    );
    cancelTaskItems(tx, op, task.id);
    const blocker = restoredBlocker(ctx, task.id, attempt.id);
    replaceBlocker(tx, op, task, blocker);
    openBlockerItem(tx, op, task, blocker);
  }
}

function restoredBlocker(
  ctx: { restore: RestoreRow; now: string },
  taskId: string,
  attemptId: string,
): Blocker {
  return {
    kind: 'recovery',
    reason: 'recovery_uncertain',
    detail: detailOf(ctx.restore),
    requiredAction:
      'resume this Job first. Then choose to retry, which goes on from the last commit the factory recorded, or cancel the Job',
    ...{ taskId, attemptId, createdAt: ctx.now },
  };
}

function detailOf(restore: RestoreRow): string {
  return `the factory was restored from a backup of ${restore.backedUpAt}, made while this Attempt was in progress. Its process belongs to the original factory and is never used here. Its Worktree and any uncommitted work in it are lost`;
}
