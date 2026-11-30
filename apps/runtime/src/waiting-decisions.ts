/**
 * Joining the decisions an Attempt waits for (ADR-0081, ADR-0102): its
 * Question and its scope request are decided separately, in any order, and
 * the Task continues once. Each decision calls this in its own immediate
 * transaction, so the last one starts the one new Attempt.
 */
import { appendEvent, schema, type Tx } from '@factory/db';
import { BlockerSchema, InboxQuestionSchema } from '@factory/domain';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { replaceBlocker } from './blocker-approvals.js';
import { requeueExecution } from './blocker-effects.js';
import { stepTask, type JobState, type StageRunStepper } from './engine.js';
import { bumpItem, type ApprovalRow } from './inbox-items.js';
import { decideAction } from './questions.js';

/** The Attempt's items that are still open, the one being decided not among them. */
function openItemsOf(tx: Tx, attemptId: string): ApprovalRow[] {
  return tx
    .select()
    .from(schema.approvals)
    .where(
      and(
        eq(schema.approvals.subjectRef, attemptId),
        inArray(schema.approvals.kind, ['question', 'scope_change']),
        eq(schema.approvals.state, 'open'),
      ),
    )
    .all()
    .map((row) => row as ApprovalRow);
}

/** A scope request always needs its decision; a Question does when any of it is blocking. */
function isRequired(item: ApprovalRow): boolean {
  if (item.kind === 'scope_change') return true;
  return z
    .array(InboxQuestionSchema)
    .parse(JSON.parse(item.questionsJson ?? '[]'))
    .some((q) => q.blocking);
}

/**
 * After `item` was decided: while the Attempt still waits for another
 * required decision, its Task's Blocker names what is left. Otherwise any
 * optional Question left is closed, and the Task goes `ready` for its one new
 * Attempt.
 */
export function continueOnceDecided(
  tx: Tx,
  state: JobState,
  step: StageRunStepper,
  item: ApprovalRow,
  actor: string,
): void {
  const op = { jobId: item.jobId, actor };
  const task =
    item.taskId === null
      ? undefined
      : tx.select().from(schema.tasks).where(eq(schema.tasks.id, item.taskId)).get();
  const blocker =
    task?.blockerJson == null ? undefined : BlockerSchema.parse(JSON.parse(task.blockerJson));
  if (
    task?.state !== 'blocked' ||
    blocker?.reason !== 'awaiting_human' ||
    blocker.attemptId !== item.subjectRef
  ) {
    throw new Error(`${item.kind} item ${item.id} holds no Task waiting for its decision`);
  }
  const open = openItemsOf(tx, item.subjectRef);
  const left = open.filter(isRequired);
  if (left.length > 0) {
    replaceBlocker(tx, op, task, {
      ...blocker,
      detail: `${actor} decided Inbox Item ${item.id}; the Task still waits for the rest`,
      requiredAction: decideAction(left),
    });
    return;
  }
  supersede(tx, op, open, 'continued_without_answer');
  stepTask(tx, op, task, 'ready', {
    reason: 'answered',
    payload: { approvalId: item.id, answeredAttemptId: item.subjectRef },
  });
  requeueExecution(tx, state, step, `Inbox Item ${item.id} decided by ${actor}`, task);
}

/** A Replan makes the Attempt's open items old: they can no longer be decided. */
export function supersedeItemsOf(
  tx: Tx,
  op: { jobId: string; actor: string },
  attemptId: string,
): void {
  supersede(tx, op, openItemsOf(tx, attemptId), 'replan');
}

function supersede(
  tx: Tx,
  op: { jobId: string; actor: string },
  items: readonly ApprovalRow[],
  reason: string,
): void {
  for (const row of items) {
    bumpItem(tx, row, { state: 'superseded' });
    appendEvent(tx, {
      entityKind: 'approval',
      entityId: row.id,
      jobId: op.jobId,
      type: 'approval.superseded',
      actor: op.actor,
      payload: { kind: row.kind, subjectRef: row.subjectRef, reason },
    });
  }
}
