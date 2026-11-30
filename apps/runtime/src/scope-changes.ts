/**
 * Scope requests and Scope Grants (ADR-0081, ADR-0102): the `scope_change`
 * Approval an agent's request opens, a human's decision on it, and the rules
 * the path Gate applies. The rules themselves are in `@factory/domain`. The
 * Plan, the Task's definition, the Repository Profile and the Job's frozen
 * configuration never change here.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  BlockerSchema,
  checkScopeDecision,
  InboxDecisionSchema,
  isExactPath,
  PlanProposalSchema,
  SCOPE_CHANGE_OPTIONS,
  scopeConflicts,
  ScopeRequestSchema,
  scopeRequestPaths,
  REPLAN_OPTION,
  TaskDefinitionSchema,
  TaskPacketSchema,
  TaskStateSchema,
  type ApprovalKind,
  type DecideInput,
  type ExpiresPolicy,
  type GrantedPaths,
  type InboxQuestion,
  type PlanProposal,
  type ScopeConflict,
  type ScopeDecision,
  type ScopeGrantRules,
  type ScopeLimits,
  type ScopeRequest,
  type ScopeRequestView,
  type ScopeTask,
} from '@factory/domain';
import { and, eq, inArray } from 'drizzle-orm';
import type { ArtifactStore } from './artifacts.js';
import { readJobState } from './engine.js';
import { ApiFailure } from './errors.js';
import type { ApprovalRow } from './inbox-items.js';
import { newId } from './ids.js';
import { sensitivePathsOf } from './plans.js';
import { openQuestionItem } from './questions.js';
import { refuseUnlessReplannable } from './replan.js';
import { grantedTo, grantsOf } from './scope-grants.js';
import { latestStageRunOfTask } from './task-stage.js';

type TaskRow = typeof schema.tasks.$inferSelect;
type Plans = Pick<ArtifactStore, 'readJson'>;

function readPlan(plans: Plans, artifactId: string): PlanProposal {
  return PlanProposalSchema.parse(plans.readJson(artifactId));
}

/** The Plan Tasks whose work an Integration Task's branch holds. */
function integratedTasks(db: FactoryDb | Tx, task: TaskRow): TaskRow[] {
  return db
    .select()
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.jobId, task.jobId),
        eq(schema.tasks.kind, 'plan'),
        eq(schema.tasks.repositoryId, task.repositoryId),
        inArray(schema.tasks.state, ['approved', 'integrated']),
      ),
    )
    .all();
}

/**
 * The Plan's own forbidden globs for a Task, read from the stored Plan: its
 * definition also holds the Sensitive Paths. For the Integration Task, those
 * of every Task it integrates, since none of them may be granted to it.
 */
function planForbidden(db: FactoryDb | Tx, plans: Plans, task: TaskRow): string[] {
  const own = task.kind === 'integration' ? integratedTasks(db, task) : [task];
  return own.flatMap(
    (t) =>
      readPlan(plans, t.planArtifactId).tasks.find((e) => e.key === t.key)?.scope.forbidden ?? [],
  );
}

function sensitiveOf(db: FactoryDb | Tx, task: TaskRow): readonly string[] {
  const job = db.select().from(schema.jobs).where(eq(schema.jobs.id, task.jobId)).get();
  if (job === undefined) throw new Error(`no Job ${task.jobId}`);
  return sensitivePathsOf(db, job, [{ id: task.repositoryId }]).get(task.repositoryId) ?? [];
}

function limitsOf(db: FactoryDb | Tx, plans: Plans, task: TaskRow): ScopeLimits {
  return { sensitive: sensitiveOf(db, task), planForbidden: planForbidden(db, plans, task) };
}

/**
 * The grants the path Gate applies to a Task's whole diff (`all`), and those
 * that are its own. They differ only for the Integration Task: its branch
 * holds its Plan Tasks' granted paths, but its agent may not change them.
 */
export function gateRules(
  db: FactoryDb | Tx,
  plans: Plans,
  task: TaskRow,
): { all: ScopeGrantRules; own: ScopeGrantRules } {
  const sensitive = sensitiveOf(db, task);
  const rulesOf = (t: TaskRow) => {
    const grants = grantsOf(db, [t.id]);
    if (grants.length === 0) return [];
    const forbidden = planForbidden(db, plans, t);
    return grants.map((g) => ({ ...g, planForbidden: forbidden }));
  };
  const own = rulesOf(task);
  const inherited = task.kind === 'integration' ? integratedTasks(db, task).flatMap(rulesOf) : [];
  return {
    own: { grants: own, sensitive },
    all: { grants: [...own, ...inherited], sensitive },
  };
}

/**
 * Opens the `scope_change` Approval of an Attempt that asked for paths. Its
 * subject is that Attempt, and it recommends nothing. Returns its id.
 */
function openScopeItem(
  tx: Tx,
  plans: Plans,
  input: {
    task: TaskRow;
    attemptId: string;
    request: ScopeRequest;
    evidence: readonly string[];
    requestedBy: string;
    actor: string;
  },
): string {
  const { task, attemptId } = input;
  const execution = latestStageRunOfTask(tx, task.jobId, task.id);
  const id = newId('apr');
  const kind: ApprovalKind = 'scope_change';
  const expiresPolicy: ExpiresPolicy = 'remain_pending';
  const asked = scopeRequestPaths(input.request.paths, limitsOf(tx, plans, task));
  const { approve, approve_selected, reject } = SCOPE_CHANGE_OPTIONS;
  const options = [
    ...(asked.some((p) => p.kind === 'ordinary') ? [approve] : []),
    ...(asked.some((p) => p.kind !== 'refused') ? [approve_selected] : []),
    reject,
    REPLAN_OPTION,
  ];
  tx.insert(schema.approvals)
    .values({
      id,
      jobId: task.jobId,
      taskId: task.id,
      stageRunId: execution?.id ?? null,
      kind,
      subjectRef: attemptId,
      question: `Task ${task.key} asks to write ${String(asked.length)} more path${asked.length === 1 ? '' : 's'}`,
      scopeRequestJson: JSON.stringify(input.request),
      why:
        `The developer of Task ${task.key} says it needs paths its Plan does not allow. ` +
        'The paths and the reason come from an agent: they can inform your decision, and grant nothing. ' +
        'The Task waits with no process alive. Whatever you grant is for this Task only, and the Plan does not change. ' +
        'Your decision uses one question round, and no Rework or Retry.',
      optionsJson: JSON.stringify(options),
      recommended: null,
      evidenceJson: JSON.stringify(input.evidence),
      state: 'open',
      deferred: false,
      requestedBy: input.requestedBy,
      expiresPolicy,
      createdAt: new Date().toISOString(),
      version: 0,
    })
    .run();
  appendEvent(tx, {
    entityKind: 'approval',
    entityId: id,
    jobId: task.jobId,
    type: 'approval.opened',
    actor: input.actor,
    payload: {
      kind,
      subjectRef: attemptId,
      taskId: task.id,
      stageRunId: execution?.id ?? null,
      planArtifactId: input.request.planArtifactId,
      paths: asked.length,
    },
  });
  return id;
}

/**
 * Opens everything an Attempt asked a human, in the caller's transaction: its
 * ordinary questions as one Question, and its scope request as one
 * `scope_change` Approval. Returns the items.
 */
export function openAskedItems(
  tx: Tx,
  plans: Plans,
  input: {
    task: TaskRow;
    attemptId: string;
    questions: readonly InboxQuestion[];
    request: ScopeRequest | null;
    evidence: readonly string[];
    requestedBy: string;
    actor: string;
  },
): { id: string; kind: ApprovalKind }[] {
  const { task, request, questions, ...asked } = input;
  return [
    ...(questions.length === 0
      ? []
      : [
          {
            kind: 'question' as const,
            id: openQuestionItem(tx, {
              ...asked,
              ...{ jobId: task.jobId, taskId: task.id, taskKey: task.key, questions },
            }),
          },
        ]),
    ...(request === null
      ? []
      : [
          {
            kind: 'scope_change' as const,
            id: openScopeItem(tx, plans, { ...asked, task, request }),
          },
        ]),
  ];
}

function requestOf(item: Pick<ApprovalRow, 'id' | 'scopeRequestJson'>): ScopeRequest {
  if (item.scopeRequestJson === null) throw new Error(`item ${item.id} has no scope request`);
  return ScopeRequestSchema.parse(JSON.parse(item.scopeRequestJson));
}

function taskOfItem(db: FactoryDb | Tx, item: Pick<ApprovalRow, 'id' | 'taskId'>): TaskRow {
  const task =
    item.taskId === null
      ? undefined
      : db.select().from(schema.tasks).where(eq(schema.tasks.id, item.taskId)).get();
  if (task === undefined) throw new Error(`scope_change item ${item.id} names no Task`);
  return task;
}

/** Where granting `paths` to the Task now would overlap a Task that could run in parallel. */
function conflictsOf(db: FactoryDb | Tx, task: TaskRow, paths: readonly string[]): ScopeConflict[] {
  const rows = db.select().from(schema.tasks).where(eq(schema.tasks.jobId, task.jobId)).all();
  const edges = db
    .select()
    .from(schema.taskDependencies)
    .where(
      inArray(
        schema.taskDependencies.taskId,
        rows.map((t) => t.id),
      ),
    )
    .all();
  const grants = grantsOf(
    db,
    rows.map((t) => t.id),
  );
  const tasks = rows.map((t): ScopeTask => {
    const own = grants.filter((g) => g.taskId === t.id);
    return {
      id: t.id,
      key: t.key,
      repositoryId: t.repositoryId,
      state: TaskStateSchema.parse(t.state),
      writable: [
        ...TaskDefinitionSchema.parse(JSON.parse(t.definitionJson)).scope.writable,
        ...own.flatMap((g) => [...g.paths, ...g.sensitivePaths]),
      ],
      dependsOn: edges.filter((e) => e.taskId === t.id).map((e) => e.dependsOnTaskId),
    };
  });
  return scopeConflicts(task.id, paths, tasks);
}

/** The item's request as people see it, with the overlaps as they are now while it is open. */
export function scopeRequestView(
  db: FactoryDb | Tx,
  plans: Plans,
  item: Pick<ApprovalRow, 'id' | 'taskId' | 'scopeRequestJson' | 'state'>,
): ScopeRequestView {
  const request = requestOf(item);
  const task = taskOfItem(db, item);
  const paths = scopeRequestPaths(request.paths, limitsOf(db, plans, task));
  const conflicts =
    item.state === 'open'
      ? conflictsOf(
          db,
          task,
          paths.filter((p) => p.kind !== 'refused').map((p) => p.path),
        )
      : [];
  return {
    planArtifactId: request.planArtifactId,
    reason: request.reason,
    paths: paths.map((p) => ({ ...p, conflicts: conflicts.filter((c) => c.path === p.path) })),
  };
}

/**
 * Applies an `approve`, `approve_selected` or `reject` decision on a
 * `scope_change` item, in the transaction that records it: the same Task must
 * still wait for it under the same Plan, nothing may be wider than requested,
 * and no Task that could run in parallel may write what is granted. Returns
 * what was granted, or `null` for a rejection.
 */
export function applyScopeDecision(
  tx: Tx,
  plans: Plans,
  item: ApprovalRow,
  input: Pick<DecideInput, 'option' | 'comment' | 'paths' | 'sensitivePaths'>,
  actor: string,
): GrantedPaths | null {
  const request = requestOf(item);
  const task = taskOfItem(tx, item);
  const blocker =
    task.blockerJson === null ? undefined : BlockerSchema.parse(JSON.parse(task.blockerJson));
  if (
    task.state !== 'blocked' ||
    blocker?.reason !== 'awaiting_human' ||
    blocker.attemptId !== item.subjectRef ||
    task.planArtifactId !== request.planArtifactId
  ) {
    throw new ApiFailure(
      409,
      'scope_request_stale',
      `Task ${task.key} no longer waits for this request under the Plan it was made in. Re-read the item`,
    );
  }
  // A Plan that is being replaced can't be decided on: the new one may change the Task.
  refuseUnlessReplannable(tx, readJobState(tx, item.jobId));
  const limits = limitsOf(tx, plans, task);
  const check = checkScopeDecision(scopeRequestPaths(request.paths, limits), limits, input);
  if (!check.ok) throw new ApiFailure(400, check.code, check.message);
  const { granted } = check;
  if (granted === null) return null;

  const all = [...granted.paths, ...granted.sensitivePaths];
  const conflicts = conflictsOf(tx, task, all);
  if (conflicts.length > 0) {
    throw new ApiFailure(
      409,
      'scope_overlap',
      `nothing was granted: ${conflicts
        .map((c) => `'${c.path}' overlaps '${c.writable}' of unfinished Task ${c.taskKey}`)
        .join('; ')}. No dependency orders these Tasks. Grant less, or choose a Replan`,
    );
  }
  recordGrant(tx, { item, task, request, granted, actor });
  return granted;
}

function recordGrant(
  tx: Tx,
  input: {
    item: ApprovalRow;
    task: TaskRow;
    request: ScopeRequest;
    granted: GrantedPaths;
    actor: string;
  },
): void {
  const { item, task, request, granted, actor } = input;
  const before = grantedTo(tx, task.id);
  const id = newId('sgr');
  const now = new Date().toISOString();
  tx.insert(schema.scopeGrants)
    .values({
      id,
      jobId: item.jobId,
      taskId: task.id,
      planArtifactId: request.planArtifactId,
      attemptId: item.subjectRef,
      approvalId: item.id,
      pathsJson: JSON.stringify(granted.paths),
      sensitivePathsJson: JSON.stringify(granted.sensitivePaths),
      grantedBy: actor,
      createdAt: now,
    })
    .run();
  const auditId = newId('aud');
  const policyRef = `inbox:${item.id}`;
  tx.insert(schema.auditLog)
    .values({
      id: auditId,
      ts: now,
      actor,
      action: 'scope.granted',
      target: `task:${task.id}`,
      jobId: item.jobId,
      beforeJson: JSON.stringify(before),
      afterJson: JSON.stringify(grantedTo(tx, task.id)),
      policyRef,
      correlationId: item.id,
    })
    .run();
  appendEvent(tx, {
    entityKind: 'task',
    entityId: task.id,
    jobId: item.jobId,
    type: 'task.scope_granted',
    actor,
    payload: {
      ...{ key: task.key, grantId: id, approvalId: item.id, auditId, policyRef },
      ...{ planArtifactId: request.planArtifactId, ...granted },
      // Exact paths are precise; a glob is what a human should look at again.
      globs: granted.paths.filter((p) => !isExactPath(p)),
    },
  });
}

/**
 * The decided scope requests the next Attempt after `previous` carries: those
 * the Attempts before it carried, plus `previous`'s own.
 */
export function scopeDecisionsAfter(
  db: FactoryDb | Tx,
  previous: { id: string; n: number; packetJson: string },
): ScopeDecision[] {
  const carried = TaskPacketSchema.parse(JSON.parse(previous.packetJson)).context.scopeDecisions;
  const item = db
    .select()
    .from(schema.approvals)
    .where(
      and(
        eq(schema.approvals.kind, 'scope_change'),
        eq(schema.approvals.subjectRef, previous.id),
        eq(schema.approvals.state, 'decided'),
      ),
    )
    .get();
  if (item?.decisionJson == null) return carried;
  const decision = InboxDecisionSchema.parse(JSON.parse(item.decisionJson));
  const { paths, reason } = requestOf(item);
  return [
    ...carried,
    {
      attemptN: previous.n,
      requested: paths,
      reason,
      granted: decision.granted ?? null,
      guidance: decision.comment,
      approvalId: item.id,
    },
  ];
}
