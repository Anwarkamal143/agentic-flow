/**
 * "Check again" after a Partial Completion (ADR-0068). The other Repositories
 * went on without the held one, so `execution` already succeeded. Checking
 * again readies the held Repository's Tasks; then the Job's Stages from
 * `execution` on get new Stage Runs (`attempt + 1`), in which only those Tasks
 * have anything to do: an Integration Task is created only for a Repository
 * that has none in this Plan, and a pull request already open or merged is
 * left as it is.
 *
 * The new Stage Runs start only while nothing is being delivered: while
 * `merge_approval` waits for a merge, or at `closure`. Until then the readied
 * Tasks wait (a Task is claimed only while `execution` is queued or running),
 * which is what says the check was asked for.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import { BlockerSchema } from '@factory/domain';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { readJobState, stepTask, type JobState, type StageRunStepper } from './engine.js';
import {
  heldOnSecret,
  supersedeHeldBlockerItems,
  supersedeMergeItems,
  type Observation,
} from './merge-approval.js';
import { latestArtifact } from './plan-approval.js';
import { addStageRun, latestStageRun } from './replan.js';
import { notPaused } from './restore-hold.js';

type TaskRow = typeof schema.tasks.$inferSelect;
type PullRequestRow = typeof schema.pullRequests.$inferSelect;

/** The Stages a held Repository goes through once it is writable, in Recipe order. */
const HELD_STAGES = [
  'execution',
  'integration',
  'integration_review',
  'pull_request',
  'merge_approval',
  'merge',
  'closure',
] as const;

/** Why the new Stage Runs were added (the `reason` of their `stage_run.created` events). */
const CAUSE = 'repository_recheck';

/** The Plan Tasks of the Job's newest Plan in `state`. */
function planTasksIn(tx: Tx | FactoryDb, jobId: string, state: 'ready' | 'blocked'): TaskRow[] {
  const plan = latestArtifact(tx, jobId, 'plan');
  return tx
    .select()
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.jobId, jobId),
        eq(schema.tasks.kind, 'plan'),
        eq(schema.tasks.planArtifactId, plan?.id ?? ''),
        eq(schema.tasks.state, state),
      ),
    )
    .orderBy(sql`rowid`)
    .all();
}

/**
 * Readies `task` and its Repository's other Tasks held by
 * `repository_not_writable` (their Blocker Approvals are superseded: one
 * check answers for the Repository), then starts their Stages if it can.
 * Call in the decision's Job transaction, with `execution` already succeeded.
 */
export function recheckHeldRepository(
  tx: Tx,
  op: { jobId: string; actor: string; approvalId: string },
  task: TaskRow,
  step: StageRunStepper,
): void {
  const held = planTasksIn(tx, op.jobId, 'blocked').filter(
    (t) =>
      t.repositoryId === task.repositoryId &&
      t.blockerJson !== null &&
      BlockerSchema.parse(JSON.parse(t.blockerJson)).reason === 'repository_not_writable',
  );
  for (const row of held) {
    stepTask(tx, op, row, 'ready', {
      reason: 'retry_check',
      payload: { approvalId: op.approvalId },
    });
    if (row.id !== task.id) supersedeBlockerItems(tx, op, row.id);
  }
  startRecheckedRepositories(tx, op.jobId, step, op.actor);
}

/** Supersedes the open Blocker Approvals of a Task that another item's check readied. */
function supersedeBlockerItems(
  tx: Tx,
  op: { jobId: string; actor: string; approvalId: string },
  taskId: string,
): void {
  const open = and(
    eq(schema.approvals.taskId, taskId),
    eq(schema.approvals.kind, 'blocker'),
    eq(schema.approvals.state, 'open'),
  );
  const rows = tx.select().from(schema.approvals).where(open).all();
  for (const row of rows) {
    tx.update(schema.approvals)
      .set({ state: 'superseded', version: sql`${schema.approvals.version} + 1` })
      .where(and(eq(schema.approvals.id, row.id), eq(schema.approvals.version, row.version)))
      .run();
    appendEvent(tx, {
      entityKind: 'approval',
      entityId: row.id,
      jobId: op.jobId,
      type: 'approval.superseded',
      actor: op.actor,
      payload: {
        kind: row.kind,
        subjectRef: row.subjectRef,
        reason: `its Repository is checked again (Blocker Approval ${op.approvalId})`,
      },
    });
  }
}

/** Whether a held Repository's Tasks were readied after `execution` ended without them. */
export function recheckAsked(tx: Tx | FactoryDb, state: JobState): boolean {
  return (
    latestStageRun(state, 'execution')?.state === 'succeeded' &&
    planTasksIn(tx, state.job.id, 'ready').length > 0
  );
}

/**
 * Whether a held Repository's new Stage Runs are under way and haven't reached
 * `pull_request` yet: the open PRs are still polled then, to record only
 * ({@link recordsWhileRechecking}; ADR-0076). Not from `pull_request` on: it
 * updates a PR at the version it read.
 */
export function rechecking(tx: Tx | FactoryDb, state: JobState): boolean {
  const next = latestStageRun(state, 'pull_request');
  if (next?.state !== 'pending' || next.attempt === 1) return false;
  const { events } = schema;
  const created = tx
    .select({ payload: events.payloadJson })
    .from(events)
    .where(
      and(
        eq(events.jobId, state.job.id),
        eq(events.entityId, next.id),
        eq(events.type, 'stage_run.created'),
      ),
    )
    .get();
  if (created === undefined) return false;
  return CreatedSchema.parse(JSON.parse(created.payload)).reason === CAUSE;
}

const CreatedSchema = z.object({ reason: z.string() });

/** The open PRs of the Jobs whose held Repository is being checked again ({@link rechecking}). */
export function pullRequestsWhileRechecking(db: FactoryDb): PullRequestRow[] {
  const rows = db
    .selectDistinct({ pr: schema.pullRequests })
    .from(schema.pullRequests)
    .innerJoin(
      schema.stageRuns,
      and(
        eq(schema.stageRuns.jobId, schema.pullRequests.jobId),
        eq(schema.stageRuns.stageId, 'pull_request'),
        eq(schema.stageRuns.state, 'pending'),
        gt(schema.stageRuns.attempt, 1),
      ),
    )
    .where(
      and(
        eq(schema.pullRequests.state, 'open'),
        isNull(schema.pullRequests.replacedById),
        notPaused(db, schema.pullRequests.jobId),
      ),
    )
    .all()
    .map((r) => r.pr);
  return rows.filter((pr) => rechecking(db, readJobState(db, pr.jobId)));
}

/**
 * Whether a poll made while {@link rechecking} is recorded: a merge, or news
 * of the same open head and base. A closed PR, a moved base and a push need a
 * decision or a new verification, so the next `merge_approval` handles them.
 */
export function recordsWhileRechecking(
  pr: Pick<PullRequestRow, 'headSha' | 'baseSha'>,
  seen: Pick<Observation, 'state' | 'headSha' | 'baseSha'>,
): boolean {
  return (
    seen.state === 'merged' ||
    (seen.state === 'open' && seen.headSha === pr.headSha && seen.baseSha === pr.baseSha)
  );
}

/**
 * Whether the new Stage Runs can start now. `merge_approval` waits for the
 * merge (a closed PR is decided first: its Blocker names the PR to reopen), or
 * `closure` ended on the held Repository. A `closure` in progress is
 * superseded only by its own runner (`closing`).
 */
function nothingInDelivery(state: JobState, closing: boolean): boolean {
  const waiting = latestStageRun(state, 'merge_approval');
  if (waiting?.state === 'waiting_human') {
    const blocker =
      waiting.blockerJson === null ? null : BlockerSchema.parse(JSON.parse(waiting.blockerJson));
    // A secret on the remote is decided first too: its Blocker names what to clean up.
    return blocker?.reason !== 'pr_closed' && !heldOnSecret(state);
  }
  const closure = latestStageRun(state, 'closure')?.state;
  return closure === 'blocked' || (closing && closure === 'running');
}

/**
 * Starts the Stages of the Repositories checked again, if any was and nothing
 * is being delivered now. The open `merge` items and what `merge_approval`
 * waits on are superseded (the new `merge_approval` opens them again for the
 * PRs not approved yet; an approval already given stays: it is tied to its
 * SHAs). Call inside the Job's transaction wherever delivery comes to rest.
 * `true` when they started.
 */
export function startRecheckedRepositories(
  tx: Tx,
  jobId: string,
  step: StageRunStepper,
  actor: string,
  opts: { closing?: boolean } = {},
): boolean {
  const state = readJobState(tx, jobId);
  if (!recheckAsked(tx, state) || !nothingInDelivery(state, opts.closing === true)) return false;
  const reason = 'a Repository held by repository_not_writable is checked again';
  const holder = latestStageRun(state, 'merge_approval');
  if (holder?.state === 'waiting_human') {
    supersedeMergeItems(tx, jobId, actor, reason);
    supersedeHeldBlockerItems(tx, holder, actor, reason);
    step(holder, 'superseded', { reason });
  }
  const closure = latestStageRun(state, 'closure');
  if (closure?.state === 'blocked' || closure?.state === 'running') {
    step(closure, 'superseded', { reason });
  }
  for (const stageId of HELD_STAGES) {
    const run = latestStageRun(state, stageId);
    if (run === undefined || run.state === 'pending') continue; // not in the Recipe, or not started
    addStageRun(tx, jobId, run, actor, CAUSE);
  }
  const execution = latestStageRun(readJobState(tx, jobId), 'execution');
  if (execution === undefined) throw new Error(`Job ${jobId} has no execution Stage Run`);
  step(execution, 'queued', { reason });
  return true;
}
