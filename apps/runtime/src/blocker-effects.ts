/**
 * What a decided Blocker Approval does to the Task it holds (ADR-0026): a
 * grant, Rework with guidance, a Retry, or checking a Repository's writability
 * again. Each runs inside the decision's transaction (`blocker-decisions.ts`).
 */
import { schema, type FactoryDb, type Tx } from '@factory/db';
import {
  AttemptCauseSchema,
  attemptsCountedForRework,
  BlockerSchema,
  grantedCap,
  InboxQuestionSchema,
  retriesAfterRetryNow,
  ScopeRequestSchema,
  type Blocker,
  type RetryNowProcess,
} from '@factory/domain';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { ArtifactStore } from './artifacts.js';
import { openBlockerItem, raiseCap, replaceBlocker } from './blocker-approvals.js';
import { stepTask, stepWorktree, type JobState, type StageRunStepper } from './engine.js';
import type { ApprovalRow } from './inbox-items.js';
import { recheckHeldRepository } from './recheck.js';
import { decideAction } from './questions.js';
import { openAskedItems } from './scope-changes.js';
import { stageIdOfTask } from './task-stage.js';
import { requireWorktree } from './worktree.js';

/** The `blocked` Task a Blocker Approval holds, and the Blocker it was opened for. */
export function blockedTaskOf(
  db: FactoryDb | Tx,
  item: ApprovalRow,
): { task: typeof schema.tasks.$inferSelect; blocker: Blocker } {
  const task =
    item.taskId === null
      ? undefined
      : db.select().from(schema.tasks).where(eq(schema.tasks.id, item.taskId)).get();
  const blocker =
    task?.blockerJson == null ? undefined : BlockerSchema.parse(JSON.parse(task.blockerJson));
  if (task?.state !== 'blocked' || blocker?.attemptId !== item.subjectRef) {
    throw new Error(`Blocker Approval ${item.id} holds no Task blocked by it`);
  }
  return { task, blocker };
}

function requireAttemptRow(tx: Tx, id: string): typeof schema.attempts.$inferSelect {
  const row = tx.select().from(schema.attempts).where(eq(schema.attempts.id, id)).get();
  if (row === undefined) throw new Error(`no Attempt ${id}`);
  return row;
}

/**
 * `retry_check` on a `repository_not_writable` Blocker Approval (#108,
 * ADR-0068). A refused push: `pull_request` is queued again (the PRs already
 * open are left as they are). A Task the preflight blocked: it is readied, so
 * the preflight runs again before its first Attempt, and its Stage queued
 * again. Once `execution` went on without it (a Partial Completion), its
 * Repository's Stages run again instead, for it alone (`recheck.ts`).
 */
export function retryWritabilityCheck(
  tx: Tx,
  op: { item: ApprovalRow; actor: string },
  state: JobState,
  step: StageRunStepper,
): void {
  const { item, actor } = op;
  const reason = `Blocker Approval ${item.id}: ${actor} asked to check again`;
  const pr = state.stageRuns.filter((r) => r.stageId === 'pull_request').at(-1);
  const prBlocker =
    pr?.blockerJson == null ? undefined : BlockerSchema.parse(JSON.parse(pr.blockerJson));
  if (
    pr?.state === 'blocked' &&
    prBlocker?.reason === 'repository_not_writable' &&
    prBlocker.attemptId === item.subjectRef
  ) {
    step(pr, 'queued', { reason });
    return;
  }
  const { task, blocker } = blockedTaskOf(tx, item);
  if (blocker.reason !== 'repository_not_writable') {
    throw new Error(`Blocker Approval ${item.id} holds no repository_not_writable Blocker`);
  }
  const stageId = stageIdOfTask(tx, task.id);
  const stage = state.stageRuns.filter((r) => r.stageId === stageId).at(-1);
  if (stage === undefined || !['running', 'blocked', 'waiting_human'].includes(stage.state)) {
    recheckHeldRepository(tx, { jobId: item.jobId, actor, approvalId: item.id }, task, step);
    return;
  }
  stepTask(tx, { jobId: item.jobId, actor }, task, 'ready', {
    reason: 'retry_check',
    payload: { approvalId: item.id },
  });
  requeueExecution(tx, state, step, reason, task);
}

/**
 * `rescan` on a `secret_scan_failed` Blocker Approval (ADR-0088). Held by
 * `pull_request`: it is queued again, and scans before anything else. Held by
 * a Task: it is readied, and its next Attempt repeats only the factory's checks.
 */
export function applyRescan(
  tx: Tx,
  op: { item: ApprovalRow; actor: string },
  state: JobState,
  step: StageRunStepper,
): void {
  const { item, actor } = op;
  const reason = `Blocker Approval ${item.id}: ${actor} asked to scan again`;
  const run = state.stageRuns.find((r) => r.id === item.stageRunId);
  if (run?.stageId === 'pull_request') {
    const held =
      run.blockerJson === null ? undefined : BlockerSchema.parse(JSON.parse(run.blockerJson));
    if (run.state !== 'waiting_human' || held?.reason !== 'secret_scan_failed') {
      throw new Error(`Blocker Approval ${item.id} holds no failed secret scan`);
    }
    step(run, 'queued', { reason });
    return;
  }
  const { task, blocker } = blockedTaskOf(tx, item);
  if (blocker.reason !== 'secret_scan_failed') {
    throw new Error(`Blocker Approval ${item.id} holds no failed secret scan`);
  }
  stepTask(tx, { jobId: item.jobId, actor }, task, 'ready', {
    reason: 'rescan',
    payload: { approvalId: item.id, attemptId: blocker.attemptId },
  });
  requeueExecution(tx, state, step, reason, task);
}

/**
 * Re-queues the Stage `task` runs in (`execution`, or `integration` or
 * `integration_review` for the Integration Task) once a Blocker is cleared,
 * so the next claim picks it up.
 */
export function requeueExecution(
  tx: Tx,
  state: JobState,
  step: StageRunStepper,
  reason: string,
  task: { id: string },
): void {
  const stageId = stageIdOfTask(tx, task.id);
  const stage = state.stageRuns.filter((r) => r.stageId === stageId).at(-1);
  if (stage?.state === 'waiting_human' || stage?.state === 'blocked') {
    step(stage, 'queued', { reason });
  }
}

/**
 * A grant of +N: the cap is raised to N more than were used (audited). A
 * Rework cap readies the Task for its next Rework Attempt; a question cap
 * opens what the capped Attempt asked, as it was stored: its Question and its
 * scope request. Deciding them starts the next Attempt; this grants no path.
 * The comment is guidance for every later Attempt (`guidanceAfter`).
 */
export function applyGrant(
  tx: Tx,
  input: {
    item: ApprovalRow;
    grant: number;
    actor: string;
    artifacts: Pick<ArtifactStore, 'readJson'>;
  },
  state: JobState,
  step: StageRunStepper,
): void {
  const { item, grant, actor } = input;
  const { task, blocker } = blockedTaskOf(tx, item);
  const op = { jobId: item.jobId, actor };
  const causes = tx
    .select({ cause: schema.attempts.cause })
    .from(schema.attempts)
    .where(eq(schema.attempts.taskId, task.id))
    .all()
    .map((a) => ({ cause: AttemptCauseSchema.parse(a.cause) }));
  const audit = { jobId: item.jobId, taskId: task.id, actor, approvalId: item.id, option: 'grant' };
  if (blocker.reason === 'rework_cap_reached') {
    const to = grantedCap({ used: attemptsCountedForRework(causes), cap: task.maxAttempts }, grant);
    raiseCap(tx, { ...audit, cap: 'maxAttempts', from: task.maxAttempts, to });
    stepTask(tx, op, task, 'ready', {
      reason: 'granted',
      payload: { approvalId: item.id, grant, maxAttempts: to, attemptId: blocker.attemptId },
    });
    requeueExecution(
      tx,
      state,
      step,
      `Blocker Approval ${item.id}: ${actor} granted +${String(grant)}`,
      task,
    );
    return;
  }
  if (blocker.reason !== 'question_cap_reached') {
    throw new Error(`a ${blocker.reason} Blocker takes no grant`);
  }
  const used = causes.filter((c) => c.cause === 'answer').length;
  const to = grantedCap({ used, cap: task.maxQuestions }, grant);
  raiseCap(tx, { ...audit, cap: 'maxQuestions', from: task.maxQuestions, to });
  const asking = requireAttemptRow(tx, blocker.attemptId);
  const opened = openAskedItems(tx, input.artifacts, {
    task,
    attemptId: asking.id,
    questions: z.array(InboxQuestionSchema).parse(JSON.parse(asking.questionsJson)),
    request:
      asking.scopeRequestJson === null
        ? null
        : // Its Task may have been carried over since: it is decided under the Plan it has now.
          {
            ...ScopeRequestSchema.parse(JSON.parse(asking.scopeRequestJson)),
            planArtifactId: task.planArtifactId,
          },
    evidence: [],
    requestedBy: `agent:${asking.harnessId}/${asking.id}`,
    actor,
  });
  replaceBlocker(tx, op, blockedTaskOf(tx, item).task, {
    kind: 'human',
    reason: 'awaiting_human',
    detail: `what the developer asked was reopened by a grant of +${String(grant)} (maxQuestions ${String(to)}), which grants no path`,
    requiredAction: decideAction(opened),
    taskId: task.id,
    attemptId: asking.id,
    createdAt: new Date().toISOString(),
  });
}

/**
 * "Rework with guidance" on a `spec_finding_unresolved` Blocker (ADR-0031),
 * or on a `foreign_push_out_of_scope` one (ADR-0042, from the foreign head):
 * the current Specification stays and the Task goes `ready` for a Rework
 * Attempt carrying the comment as guidance (`guidanceAfter`). It counts
 * against `maxAttempts`: with no Attempt left, the Task waits on a
 * `rework_cap_reached` Blocker (and its Approval) instead, so no option
 * escapes a cap.
 */
export function applyRework(
  tx: Tx,
  input: { item: ApprovalRow; actor: string },
  state: JobState,
  step: StageRunStepper,
): void {
  const { item, actor } = input;
  const { task, blocker } = blockedTaskOf(tx, item);
  // A foreign push out of scope is reworked on top of the foreign head, never over it (ADR-0042).
  if (
    blocker.reason !== 'spec_finding_unresolved' &&
    blocker.reason !== 'foreign_push_out_of_scope'
  ) {
    throw new Error(`a ${blocker.reason} Blocker offers no Rework`);
  }
  const op = { jobId: item.jobId, actor };
  const used = attemptsCountedForRework(
    tx
      .select({ cause: schema.attempts.cause })
      .from(schema.attempts)
      .where(eq(schema.attempts.taskId, task.id))
      .all()
      .map((a) => ({ cause: AttemptCauseSchema.parse(a.cause) })),
  );
  if (used >= task.maxAttempts) {
    const capped: Blocker = {
      kind: 'human',
      reason: 'rework_cap_reached',
      detail: `${actor} chose Rework in Inbox Item ${item.id}, but Attempt ${String(used)} of at most ${String(task.maxAttempts)} was the last allowed, so no Rework starts`,
      requiredAction:
        'decide the Blocker Approval in the Inbox: grant more Attempts (with guidance), replan, or cancel the Job',
      taskId: task.id,
      attemptId: blocker.attemptId,
      createdAt: new Date().toISOString(),
    };
    replaceBlocker(tx, op, task, capped);
    openBlockerItem(tx, op, task, capped);
    return;
  }
  stepTask(tx, op, task, 'ready', {
    reason: 'rework_with_guidance',
    payload: { approvalId: item.id, attemptId: blocker.attemptId, nextAttempt: used + 1 },
  });
  requeueExecution(
    tx,
    state,
    step,
    `Blocker Approval ${item.id}: ${actor} chose Rework with guidance`,
    task,
  );
}

/**
 * "Retry now" once the process is gone: the Task goes `ready` for a Retry in
 * its Worktree (a quarantined one, readable again, is preserved first), with
 * `maxRetries` raised by one (audited) when no Retry was left.
 */
export function applyRetry(
  tx: Tx,
  input: { item: ApprovalRow; process: RetryNowProcess; actor: string },
  state: JobState,
  step: StageRunStepper,
): void {
  const { item, process, actor } = input;
  const { task, blocker } = blockedTaskOf(tx, item);
  const op = { jobId: item.jobId, actor };
  const attempt = requireAttemptRow(tx, blocker.attemptId);
  const worktree = requireWorktree(tx, attempt.worktreeId);
  if (worktree.state === 'quarantined') {
    stepWorktree(tx, op, worktree, 'quarantined', 'preserved', { approvalId: item.id });
  }
  // The process is proven gone: its record goes, so nothing checks it again.
  tx.update(schema.attempts)
    .set({ processJson: null })
    .where(eq(schema.attempts.id, attempt.id))
    .run();
  const retriesUsed = tx
    .select({ id: schema.attempts.id })
    .from(schema.attempts)
    .where(and(eq(schema.attempts.taskId, task.id), eq(schema.attempts.cause, 'retry')))
    .all().length;
  const raised = retriesAfterRetryNow({ retriesUsed, maxRetries: task.maxRetries });
  if (raised !== undefined) {
    raiseCap(tx, {
      jobId: item.jobId,
      taskId: task.id,
      cap: 'maxRetries',
      from: task.maxRetries,
      to: raised,
      actor,
      approvalId: item.id,
      option: item.optionsJson.includes('kill_and_retry') ? 'kill_and_retry' : 'retry_now',
    });
  }
  stepTask(tx, op, task, 'ready', {
    reason: 'retry_now',
    payload: { approvalId: item.id, attemptId: attempt.id, process },
  });
  requeueExecution(
    tx,
    state,
    step,
    `Blocker Approval ${item.id}: ${actor} chose a Retry (process ${process})`,
    task,
  );
}
