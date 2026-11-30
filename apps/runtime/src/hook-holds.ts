/**
 * Waiting for a human after a Harness Run whose hook couldn't be confirmed
 * (ADR-0104). A developer's run ends its Attempt. These two don't end:
 *
 * - A review: its Attempt stays `in_review`, and its Task is blocked.
 * - A proposal Stage's run: its Stage Run waits.
 *
 * Both save which Harness Run to repeat, hold no Lease or token, and never go
 * on by themselves. Everything here runs in the caller's versioned Job
 * transaction.
 */
import { schema, type Tx } from '@factory/db';
import { BlockerSchema, hookBlocker, type Blocker, type HarnessWaitState } from '@factory/domain';
import { eq } from 'drizzle-orm';
import { openStageBlockerItem } from './clarification.js';
import { stepTask, type JobState, type StageRunStepper } from './engine.js';
import { requeueExecution } from './blocker-effects.js';
import { markHookHeld, type HookExit } from './harness-runs.js';
import type { ApprovalRow } from './inbox-items.js';
import { settleExecution } from './keep-going.js';
import { releaseAttemptTokens, requireWorktree } from './worktree.js';

type StageRunRow = JobState['stageRuns'][number];

/** Blocks the Task of an Attempt whose review's hook couldn't be confirmed. */
export function holdReview(
  tx: Tx,
  state: JobState,
  step: StageRunStepper,
  input: { attemptId: string; exit: HookExit; wait: HarnessWaitState; actor: string },
): void {
  const { attemptId, exit, wait, actor } = input;
  const attempt = tx.select().from(schema.attempts).where(eq(schema.attempts.id, attemptId)).get();
  const task =
    attempt === undefined
      ? undefined
      : tx.select().from(schema.tasks).where(eq(schema.tasks.id, attempt.taskId)).get();
  if (attempt?.state !== 'in_review' || task?.state !== 'in_review') {
    throw new Error(`Attempt ${attemptId} and its Task are not in review`);
  }
  const jobId = state.job.id;
  markHookHeld(tx, { attemptId });
  tx.update(schema.attempts)
    .set({ waitJson: JSON.stringify(wait), ...(exit.stopped ? { processJson: null } : {}) })
    .where(eq(schema.attempts.id, attemptId))
    .run();
  const blocker: Blocker = {
    ...hookBlocker(exit),
    taskId: task.id,
    attemptId,
    createdAt: new Date().toISOString(),
  };
  stepTask(tx, { jobId, actor }, task, 'blocked', {
    reason: blocker.reason,
    payload: { attemptId, role: wait.role, run: wait.run },
    blocker,
  });
  releaseAttemptTokens(tx, task.id, requireWorktree(tx, attempt.worktreeId).portBase);
  settleExecution(tx, state, step);
}

/** The Attempt still in review that a Blocker Approval's Task holds, if it does. */
export function heldReview(
  tx: Tx,
  blocker: Blocker,
): typeof schema.attempts.$inferSelect | undefined {
  const attempt = tx
    .select()
    .from(schema.attempts)
    .where(eq(schema.attempts.id, blocker.attemptId))
    .get();
  return attempt?.state === 'in_review' && attempt.waitJson !== null ? attempt : undefined;
}

/** "Retry now" for a held review: the same Attempt goes on with that Harness Run, and no Retry is used. */
export function retryReview(
  tx: Tx,
  state: JobState,
  step: StageRunStepper,
  input: { task: typeof schema.tasks.$inferSelect; item: ApprovalRow; actor: string },
): void {
  const { task, item, actor } = input;
  tx.update(schema.attempts)
    .set({ processJson: null })
    .where(eq(schema.attempts.id, item.subjectRef))
    .run();
  stepTask(tx, { jobId: item.jobId, actor }, task, 'in_review', {
    reason: 'retry_now',
    payload: { approvalId: item.id, attemptId: item.subjectRef },
  });
  requeueExecution(
    tx,
    state,
    step,
    `Blocker Approval ${item.id}: ${actor} retried the review`,
    task,
  );
}

/** Makes a proposal Stage Run wait, at the Harness Run whose hook couldn't be confirmed. */
export function holdStage(
  tx: Tx,
  step: StageRunStepper,
  input: { run: StageRunRow; exit: HookExit; wait: HarnessWaitState; actor: string },
): void {
  const { run, exit, wait, actor } = input;
  markHookHeld(tx, { stageRunId: run.id });
  tx.update(schema.stageRuns)
    .set({ waitJson: JSON.stringify(wait) })
    .where(eq(schema.stageRuns.id, run.id))
    .run();
  const blocker: Blocker = {
    ...hookBlocker(exit),
    // A proposal Stage's Blocker has no Task or Attempt: the Stage Run owns it.
    taskId: run.id,
    attemptId: run.id,
    createdAt: new Date().toISOString(),
  };
  step(run, 'waiting_human', { blocker });
  openStageBlockerItem(tx, {
    ...{ run, blocker, actor, evidence: [] },
    title: `The ${run.stageId} Stage was stopped: the factory's hook can't be confirmed`,
  });
}

/** The proposal Stage Run a Blocker Approval holds because of its hook, if it does. */
export function heldStage(
  state: JobState,
  item: Pick<ApprovalRow, 'stageRunId' | 'subjectRef'>,
): StageRunRow | undefined {
  const run = state.stageRuns.find((r) => r.id === item.stageRunId);
  if (run?.state !== 'waiting_human' || run.blockerJson === null) return undefined;
  const blocker = BlockerSchema.parse(JSON.parse(run.blockerJson));
  return blocker.attemptId === run.id && item.subjectRef === run.id ? run : undefined;
}
