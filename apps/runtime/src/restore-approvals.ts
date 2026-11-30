/**
 * Old Approvals of external actions (ADR-0083, ADR-0100). The original may
 * have carried one out after the backup, or may still be about to. So the
 * release's own transaction ends every one that isn't proven carried out, open
 * or already decided: it becomes `cancelled` (superseded by the restore), never
 * approved or rejected, and keeps its decision as history. What still needs a
 * decision gets a new item, with another id, version and subject. No old
 * decision can be used, and no old Merge Gate result counts.
 */
import { appendEvent, schema, type Tx } from '@factory/db';
import {
  BlockerSchema,
  InboxDecisionSchema,
  IntegrationRewriteRouteSchema,
  mergeItemOptions,
  type ApprovalKind,
} from '@factory/domain';
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { openCleanupItem, pendingCleanups } from './cleanup.js';
import { changeJobIn, readJobState, type JobState, type StageRunStepper } from './engine.js';
import { newId } from './ids.js';
import { bumpItem, type AnyApprovalRow } from './inbox-items.js';
import { approvedMergeItem, mergePolicyOf, openMergeApproval } from './merge-approval.js';
import { addStageRun, latestStageRun } from './replan.js';
import { pausedByRestore } from './restore-hold.js';

const ACTOR = 'system:restore';
type PullRequestRow = typeof schema.pullRequests.$inferSelect;

/** The Stages whose decisions reach GitHub. */
const DELIVERY = ['pull_request', 'merge_approval', 'merge'];
/** How a human can decide to publish a rewritten Integration Branch. */
const REWRITES: readonly string[] = IntegrationRewriteRouteSchema.options;
const EXTERNAL_KINDS: readonly ApprovalKind[] = ['merge', 'cleanup', 'blocker'];

/** Ends every unfinished Approval of an external action, in the release's transaction. */
export function supersedeExternalApprovals(tx: Tx, restoreId: string): void {
  const cleanups = new Set(pendingCleanups(tx).map((i) => i.id));
  for (const { id: jobId, status } of tx.select().from(schema.jobs).all()) {
    if (status === 'cancelled') {
      restartCleanup(tx, { jobId, restoreId, pending: cleanups });
      continue;
    }
    if (pausedByRestore(tx, jobId) === null) continue;
    const op = { jobId, expectedVersion: 'current', actor: ACTOR, whilePaused: true } as const;
    changeJobIn(tx, op, (inner, state, step) => {
      restartDelivery(inner, { state, step, restoreId });
    });
  }
}

function restartCleanup(
  tx: Tx,
  input: { jobId: string; restoreId: string; pending: ReadonlySet<string> },
): void {
  const { jobId, restoreId, pending } = input;
  const old = tx
    .select()
    .from(schema.approvals)
    .where(and(eq(schema.approvals.jobId, jobId), eq(schema.approvals.kind, 'cleanup')))
    .all()
    .filter((i) => i.state === 'open' || pending.has(i.id));
  if (old.length === 0) return;
  for (const item of old) cancel(tx, item, restoreId);
  openCleanupItem(tx, jobId, ACTOR);
  markReplacements(tx, jobId, restoreId, old);
}

function restartDelivery(
  tx: Tx,
  ctx: { state: JobState; step: StageRunStepper; restoreId: string },
): void {
  const { state, step, restoreId } = ctx;
  const jobId = state.job.id;
  const prs = tx
    .select()
    .from(schema.pullRequests)
    .where(
      and(
        eq(schema.pullRequests.jobId, jobId),
        isNull(schema.pullRequests.replacedById),
        ne(schema.pullRequests.state, 'merged'),
      ),
    )
    .all();
  // Read before the approvals are ended, which is what makes them count.
  const approved = prs.flatMap((pr) => approvedMergeItem(tx, pr) ?? []);
  for (const pr of prs) clearGate(tx, pr, restoreId);

  const stages = new Map(state.stageRuns.map((r) => [r.id, r.stageId]));
  const merge = latestStageRun(state, 'merge');
  const merging =
    merge !== undefined && ['queued', 'running', 'waiting_human'].includes(merge.state);
  const options = JSON.stringify(mergeItemOptions(mergePolicyOf(tx, state), null));
  for (const item of openExternalItems(tx, { jobId, stages, restoreId })) {
    cancel(tx, item, restoreId);
    // One the merge held goes with it: the whole merge is approved again below.
    if (merging && item.stageRunId === merge.id) continue;
    reopen(tx, item, restoreId, item.kind === 'merge' ? { optionsJson: options } : {});
  }
  for (const item of approved) cancel(tx, item, restoreId);

  if (merging) {
    // The approved merge wasn't proven carried out: it is approved again, from the start.
    const reason = 'the factory was restored: the merge needs a new Approval';
    const approval = latestStageRun(state, 'merge_approval');
    step(merge, 'superseded', { reason });
    if (approval !== undefined) addStageRun(tx, jobId, approval, ACTOR, 'restored');
    addStageRun(tx, jobId, merge, ACTOR, 'restored');
    openMergeApproval(tx, readJobState(tx, jobId), step);
    markReplacements(tx, jobId, restoreId, approved);
  } else {
    for (const item of approved) reopen(tx, item, restoreId, { optionsJson: options });
  }

  // One whose pull request isn't this Task's yet wasn't published, whatever `pull_request` is
  // doing. With none decided, it asks again by itself.
  for (const task of integrationTasks(tx, jobId)) {
    if (prs.some((pr) => pr.repositoryId === task.repositoryId && pr.taskId === task.id)) continue;
    for (const item of decidedWith(tx, task.id, REWRITES)) cancel(tx, item, restoreId);
  }
  askAgainToPush(tx, { state, step, restoreId });
  forgetAdoptedRewrites(tx, jobId, restoreId);
}

/** The Job's open `merge` items, and the Blocker Approvals its delivery or an Integration Task holds. */
function openExternalItems(
  tx: Tx,
  input: { jobId: string; stages: ReadonlyMap<string, string>; restoreId: string },
): AnyApprovalRow[] {
  const { jobId, stages, restoreId } = input;
  const integration = new Set(integrationTasks(tx, jobId).map((t) => t.id));
  return (
    tx
      .select()
      .from(schema.approvals)
      .where(
        and(
          eq(schema.approvals.jobId, jobId),
          eq(schema.approvals.state, 'open'),
          inArray(schema.approvals.kind, ['merge', 'blocker']),
        ),
      )
      .all()
      // This restore's own are new already. An earlier one's are old, like any other.
      .filter((i) => i.restoreId !== restoreId)
      .filter(
        (i) =>
          i.kind === 'merge' ||
          DELIVERY.includes(stages.get(i.stageRunId ?? '') ?? '') ||
          integration.has(i.taskId ?? ''),
      )
  );
}

function integrationTasks(tx: Tx, jobId: string) {
  return tx
    .select()
    .from(schema.tasks)
    .where(and(eq(schema.tasks.jobId, jobId), eq(schema.tasks.kind, 'integration')))
    .all();
}

/** An approved rewrite of the Integration Branch that wasn't adopted yet needs a new Approval. */
function forgetAdoptedRewrites(tx: Tx, jobId: string, restoreId: string): void {
  for (const task of integrationTasks(tx, jobId)) {
    if (task.foreignRewriteApprovedSha === null) continue;
    tx.update(schema.tasks)
      .set({ foreignRewriteApprovedSha: null })
      .where(eq(schema.tasks.id, task.id))
      .run();
    appendEvent(tx, {
      ...{ entityKind: 'task', entityId: task.id, jobId, type: 'task.rewrite_approval_dropped' },
      ...{ actor: ACTOR, payload: { restoreId, rewriteSha: task.foreignRewriteApprovedSha } },
    });
    const adopted = decidedWith(tx, task.id, ['adopt_rewrite']).at(-1);
    if (adopted !== undefined) cancel(tx, adopted, restoreId);
  }
}

/**
 * A retry a human decided on `pull_request`'s Blocker, which would push once the
 * Job is resumed: the Stage goes back to its Blocker, and it is asked again.
 */
function askAgainToPush(
  tx: Tx,
  ctx: { state: JobState; step: StageRunStepper; restoreId: string },
): void {
  const { state, step, restoreId } = ctx;
  const run = latestStageRun(state, 'pull_request');
  if (run?.state !== 'queued' || run.blockerJson === null) return;
  const blocker = BlockerSchema.parse(JSON.parse(run.blockerJson));
  const item = decidedWith(tx, blocker.taskId, ['retry_check', 'rescan'])
    .filter((i) => i.stageRunId === run.id)
    .at(-1);
  if (item === undefined) return;
  cancel(tx, item, restoreId);
  const reason = 'the factory was restored: trying the push again needs a new Approval';
  step(run, 'running', { reason });
  const running = readJobState(tx, state.job.id).stageRuns.find((r) => r.id === run.id);
  if (running === undefined) throw new Error(`no Stage Run ${run.id}`);
  const back = blocker.reason === 'repository_not_writable' ? 'blocked' : 'waiting_human';
  step(running, back, { reason, blocker });
  reopen(tx, item, restoreId, {});
}

/** The Task's Blocker Approvals decided with one of these options, oldest first. */
function decidedWith(tx: Tx, taskId: string, options: readonly string[]): AnyApprovalRow[] {
  return tx
    .select()
    .from(schema.approvals)
    .where(
      and(
        eq(schema.approvals.taskId, taskId),
        eq(schema.approvals.kind, 'blocker'),
        eq(schema.approvals.state, 'decided'),
      ),
    )
    .orderBy(asc(sql`rowid`))
    .all()
    .filter(
      (i) =>
        i.decisionJson !== null &&
        options.includes(InboxDecisionSchema.parse(JSON.parse(i.decisionJson)).option),
    );
}

/** No old Merge Gate result counts: GitHub is read again first. */
function clearGate(tx: Tx, pr: PullRequestRow, restoreId: string): void {
  if (pr.gateJson === null) return;
  const updated = tx
    .update(schema.pullRequests)
    .set({ gateJson: null, gateEvaluatedAt: null, version: pr.version + 1 })
    .where(and(eq(schema.pullRequests.id, pr.id), eq(schema.pullRequests.version, pr.version)))
    .run();
  if (updated.changes !== 1) throw new Error(`pull request ${pr.id} changed during the release`);
  appendEvent(tx, {
    ...{ entityKind: 'pull_request', entityId: pr.id, jobId: pr.jobId },
    ...{ type: 'merge_gate.cleared', actor: ACTOR, payload: { restoreId } },
  });
}

/** Ends an item. Who decided it, when and how stay on it. */
function cancel(tx: Tx, item: AnyApprovalRow, restoreId: string): void {
  bumpItem(tx, item, { state: 'cancelled' });
  appendEvent(tx, {
    ...{ entityKind: 'approval', entityId: item.id, type: 'approval.cancelled', actor: ACTOR },
    ...(item.jobId === null ? {} : { jobId: item.jobId }),
    payload: { kind: item.kind, reason: 'superseded_by_restore', restoreId, was: item.state },
  });
}

/** Opens an item that asks what the cancelled `old` asked. */
function reopen(
  tx: Tx,
  old: AnyApprovalRow,
  restoreId: string,
  values: Partial<AnyApprovalRow>,
): void {
  const item: AnyApprovalRow = {
    ...old,
    id: newId('apr'),
    state: 'open',
    deferred: false,
    requestedBy: ACTOR,
    ...{ decidedBy: null, decidedAt: null, decisionJson: null },
    createdAt: new Date().toISOString(),
    version: replacementVersion([old]),
    restoreId,
    ...values,
  };
  tx.insert(schema.approvals).values(item).run();
  appendEvent(tx, {
    ...{ entityKind: 'approval', entityId: item.id, type: 'approval.opened', actor: ACTOR },
    ...(item.jobId === null ? {} : { jobId: item.jobId }),
    payload: { kind: item.kind, subjectRef: item.subjectRef, replaces: old.id, restoreId },
  });
}

/** Above every version the old items had, their cancellation included. */
function replacementVersion(old: readonly AnyApprovalRow[]): number {
  return Math.max(...old.map((i) => i.version)) + 2;
}

/** The items the usual code just opened in place of `old` get another version and subject too. */
function markReplacements(
  tx: Tx,
  jobId: string,
  restoreId: string,
  old: readonly AnyApprovalRow[],
): void {
  const kinds = old.map((i) => i.kind).filter((k) => EXTERNAL_KINDS.some((e) => e === k));
  if (kinds.length === 0) return;
  tx.update(schema.approvals)
    .set({ restoreId, version: replacementVersion(old) })
    .where(
      and(
        eq(schema.approvals.jobId, jobId),
        eq(schema.approvals.state, 'open'),
        inArray(schema.approvals.kind, kinds),
        or(isNull(schema.approvals.restoreId), ne(schema.approvals.restoreId, restoreId)),
      ),
    )
    .run();
}
