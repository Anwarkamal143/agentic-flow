/**
 * Rebuilding work whose commits hold a secret (ADR-0080, ADR-0089): what a
 * rebuild would undo, kept on the Blocker Approval so the human sees it, and
 * the decision itself. Detection never starts one. Nothing is deleted: old
 * commits go under a quarantine ref, old Worktrees are quarantined and
 * replaced results are marked `invalidated`.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  affectedTasks,
  AttemptStateSchema,
  describeSecretMatches,
  integrationBranch,
  namesRebuild,
  REBUILD_OPTIONS,
  retryNowCheck,
  secretBlocker,
  type Blocker,
  RebuildPreviewSchema,
  TaskKindSchema,
  TaskStateSchema,
  type DecideInput,
  type RebuildPreview,
  type SecretReach,
  type SecretScan,
  type TaskState,
} from '@factory/domain';
import { inspectSpool } from '@factory/harness';
import { isAncestor, releaseBranch, remoteBranches, resolveCommit, updateRef } from '@factory/git';

import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { openBlockerItem, replaceBlocker } from './blocker-approvals.js';
import {
  changeJob,
  readJobState,
  stepAttempt,
  stepTask,
  stepWorktree,
  type JobState,
  type StageRunStepper,
} from './engine.js';
import { ApiFailure } from './errors.js';
import { parseProcess } from './execution.js';
import { newId } from './ids.js';
import { bumpItem, requireItem, type ApprovalRow, type ItemDecisions } from './inbox-items.js';
import { replaceStageBlocker } from './merge-approval.js';
import { latestArtifact } from './plan-approval.js';
import { githubRemoteUrl } from './pull-request.js';
import { addStageRun, latestStageRun } from './replan.js';
import { fetchJobBranches } from './secret-exposure.js';
import { findSecrets, secretScansOf, secretReachOf, type SecretScanDeps } from './secret-scan.js';

type TaskRow = typeof schema.tasks.$inferSelect;
type RepositoryRow = typeof schema.repositories.$inferSelect;

/** Where the old commits are kept: outside `refs/heads`, so no branch holds them. */
function quarantineRef(attemptId: string): string {
  return `refs/factory/quarantine/${attemptId}`;
}

/**
 * Frees `branch` to be built again: its tip is first kept under the quarantine
 * ref of `attemptId` (the Attempt being replaced), and the Worktree that has
 * it checked out is detached at the same commit, its files untouched. Done
 * again after a crash, it keeps the first tip. Call under the clone's lock.
 */
export async function quarantineBranch(
  clone: string,
  branch: string,
  attemptId: string,
): Promise<string[]> {
  const ref = quarantineRef(attemptId);
  if ((await resolveCommit(clone, ref)) === undefined) {
    const tip = await resolveCommit(clone, `refs/heads/${branch}`);
    if (tip !== undefined) await updateRef(clone, ref, tip);
  }
  return releaseBranch(clone, branch);
}

/** The redacted Finding a rebuild was approved with: all its new Attempt is told. */
export function rebuildFinding(db: FactoryDb | Tx, approvalId: string): string {
  const item = requireItem(db, approvalId);
  return previewOf(item)?.finding ?? 'the earlier commits held a secret';
}

// ---- what a rebuild would undo ------------------------------------------------------------

/** The Tasks of the Job's newest Plan and its Integration Tasks, in order. */
function currentTasks(db: FactoryDb | Tx, jobId: string): TaskRow[] {
  const plan = latestArtifact(db, jobId, 'plan');
  return db
    .select()
    .from(schema.tasks)
    .where(and(eq(schema.tasks.jobId, jobId), eq(schema.tasks.planArtifactId, plan?.id ?? '')))
    .orderBy(asc(sql`"tasks"."rowid"`))
    .all();
}

/** The Task's head: the approved one, else its newest Attempt's. */
function headOf(db: FactoryDb | Tx, task: TaskRow): string | null {
  const { attempts } = schema;
  const passed = task.state === 'approved' ? [eq(attempts.state, 'passed')] : [];
  const row = db
    .select({ headSha: attempts.headSha })
    .from(attempts)
    .where(and(eq(attempts.taskId, task.id), ...passed))
    .orderBy(desc(attempts.n))
    .get();
  return row?.headSha ?? null;
}

/**
 * What a rebuild undoes, from the database alone: `contains` holds the Tasks
 * whose heads git says hold a matched commit. `null` when it can't be offered,
 * because an affected Repository's work was published: a published branch is
 * never rewritten this way. `heads` are ones not stored yet.
 */
function previewFrom(
  db: FactoryDb | Tx,
  jobId: string,
  contains: ReadonlySet<string>,
  finding: string,
  heads: ReadonlyMap<string, string>,
): RebuildPreview | null {
  const tasks = currentTasks(db, jobId);
  const edges = db.select().from(schema.taskDependencies).all();
  const affected = affectedTasks(
    tasks.map((t) => ({
      id: t.id,
      kind: TaskKindSchema.parse(t.kind),
      repositoryId: t.repositoryId,
      state: TaskStateSchema.parse(t.state),
      dependsOn: edges.filter((e) => e.taskId === t.id).map((e) => e.dependsOnTaskId),
    })),
    contains,
  );
  const shown = affected.flatMap(({ id, why }) => {
    const task = tasks.find((t) => t.id === id);
    return task === undefined ? [] : [{ task, why, headSha: heads.get(id) ?? headOf(db, task) }];
  });
  if (shown.length === 0) return null;
  const repositoryIds = [...new Set(shown.map((s) => s.task.repositoryId))];
  const published = db
    .select({ id: schema.pullRequests.id })
    .from(schema.pullRequests)
    .where(
      and(
        eq(schema.pullRequests.jobId, jobId),
        inArray(schema.pullRequests.repositoryId, repositoryIds),
      ),
    )
    .get();
  if (published !== undefined) return null;
  return {
    finding,
    tasks: shown.map(({ task, why, headSha }) => ({
      ...{ taskId: task.id, key: task.key, repositoryId: task.repositoryId },
      ...{ headSha, why },
    })),
    branches: shown
      .filter(({ task }) => task.kind === 'integration')
      .map(({ task, headSha }) => ({
        repositoryId: task.repositoryId,
        branch: integrationBranch(jobId),
        headSha,
      })),
  };
}

interface Contamination {
  contains: Set<string>;
  finding: string;
}

/**
 * Reads git for the Tasks that hold what the newest scan of `taskId` matched:
 * its head is scanned again for every matched commit (a stored result has at
 * most 50), and each Task whose head reaches one is contaminated.
 */
async function contaminationOf(
  deps: SecretScanDeps,
  jobId: string,
  taskId: string,
): Promise<Contamination | undefined> {
  const { db } = deps;
  const { secretScans } = schema;
  const task = db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId)).get();
  const scan = db
    .select()
    .from(secretScans)
    .where(and(eq(secretScans.taskId, taskId), eq(secretScans.status, 'found')))
    .orderBy(desc(sql`"secret_scans"."rowid"`))
    .get();
  if (task === undefined || scan === undefined) return undefined;
  const found = await findSecrets(deps, task.repositoryId, scan.headSha);
  if (found.error !== null) throw new Error(found.error);
  if (found.matches.length === 0) return undefined;
  const commits = [...new Set(found.matches.map((m) => m.commit))];
  const clone = cloneOf(db, task.repositoryId);
  // With no Attempt, the secret is in the Task's Dependency Base, not in work of its own.
  const contains = new Set(scan.attemptId === null ? [] : [taskId]);
  for (const other of currentTasks(db, jobId)) {
    if (other.repositoryId !== task.repositoryId || contains.has(other.id)) continue;
    const head = headOf(db, other);
    if (head === null) continue;
    for (const commit of commits) {
      if (!(await isAncestor(clone, commit, head))) continue;
      contains.add(other.id);
      break;
    }
  }
  return { contains, finding: describeSecretMatches(found.matches, found.matches.length) };
}

function cloneOf(db: FactoryDb, repositoryId: string): string {
  return requireRepository(db, repositoryId).clonePath;
}

function requireRepository(db: FactoryDb, id: string): RepositoryRow {
  const repo = db.select().from(schema.repositories).where(eq(schema.repositories.id, id)).get();
  if (repo === undefined) throw new Error(`no Repository ${id}`);
  return repo;
}

/** What a secret Blocker is about: the matched commits, and what a rebuild would undo. */
export interface SecretHold {
  commits: readonly string[];
  /** `null`: no rebuild can be offered. */
  preview: RebuildPreview | null;
}

/**
 * Works out the hold for a scan that found a secret in `scan.taskId`. If git
 * can't be read, only that Task is shown. A decision reads git again, so it is
 * refused and shows the rest before anything can be rebuilt.
 */
export async function secretHold(
  deps: SecretScanDeps,
  scan: SecretScan,
  reach: SecretReach,
): Promise<SecretHold> {
  const { jobId, taskId } = scan;
  const commits = scan.commits.map((c) => c.sha);
  if (reach === 'pushed') return { commits, preview: null };
  const heads = new Map(scan.attemptId === null ? [] : [[taskId, scan.headSha]]);
  try {
    const c = await contaminationOf(deps, jobId, taskId);
    if (c !== undefined) {
      return { commits, preview: previewFrom(deps.db, jobId, c.contains, c.finding, heads) };
    }
  } catch (err) {
    deps.log(`secret scan: what a rebuild of ${taskId} would undo is unknown: ${String(err)}`);
  }
  const finding = describeSecretMatches(scan.matches, scan.matchCount);
  return { commits, preview: previewFrom(deps.db, jobId, new Set([taskId]), finding, heads) };
}

/**
 * The Job's open item about any of the same commits: one secret is decided
 * once, however many Tasks it stops (ADR-0089). What that item shows is
 * updated to include the Task being blocked. `undefined` when there is none,
 * or only one of them can be rebuilt. Call before that Task is stepped.
 */
export function joinSecretItem(tx: Tx, jobId: string, hold: SecretHold): string | undefined {
  const { approvals } = schema;
  const item = tx
    .select()
    .from(approvals)
    .where(and(eq(approvals.jobId, jobId), eq(approvals.state, 'open')))
    .all()
    .find((row) => {
      const about = commitsOf(row);
      return (
        (row.rebuildJson === null) === (hold.preview === null) &&
        hold.commits.some((sha) => about.includes(sha))
      );
    });
  if (item === undefined) return undefined;
  const shown = previewOf(item);
  if (shown === null || hold.preview === null) return item.id;
  const contains = new Set(
    [...shown.tasks, ...hold.preview.tasks]
      .filter((t) => t.why === 'contains')
      .map((t) => t.taskId),
  );
  const findings = [...new Set([shown.finding, hold.preview.finding])];
  const preview = previewFrom(tx, jobId, contains, findings.join('; '), new Map()) ?? shown;
  bumpItem(tx, item, {
    rebuildJson: JSON.stringify(preview),
    secretCommitsJson: JSON.stringify([...new Set([...commitsOf(item), ...hold.commits])]),
  });
  appendEvent(tx, {
    entityKind: 'approval',
    entityId: item.id,
    jobId,
    type: 'approval.rebuild_changed',
    actor: 'system:secret-scan',
    payload: { rebuild: preview },
  });
  return item.id;
}

/** `blocker`, when the item `itemId` already asks about it. */
export function joinedBlocker<B extends Pick<Blocker, 'requiredAction'>>(
  blocker: B,
  itemId: string,
): B {
  return {
    ...blocker,
    requiredAction: `decide Inbox Item ${itemId}, which is about the same commits`,
  };
}

/**
 * Puts `hold` on the Blocker Approval just opened for `taskId`, in the same
 * transaction, so the item is never shown without it.
 */
export function recordSecretItem(tx: Tx, taskId: string, hold: SecretHold): void {
  const { approvals } = schema;
  const item = tx
    .select({ id: approvals.id })
    .from(approvals)
    .where(
      and(eq(approvals.taskId, taskId), eq(approvals.kind, 'blocker'), eq(approvals.state, 'open')),
    )
    .orderBy(desc(sql`"approvals"."rowid"`))
    .get();
  if (item === undefined) throw new Error(`Task ${taskId} has no open Blocker Approval`);
  tx.update(approvals)
    .set({
      secretCommitsJson: JSON.stringify(hold.commits),
      ...(hold.preview === null
        ? {}
        : {
            rebuildJson: JSON.stringify(hold.preview),
            optionsJson: JSON.stringify(REBUILD_OPTIONS),
          }),
    })
    .where(eq(approvals.id, item.id))
    .run();
}

function commitsOf(item: { secretCommitsJson: string | null }): string[] {
  return item.secretCommitsJson === null
    ? []
    : z.array(z.string()).parse(JSON.parse(item.secretCommitsJson));
}

function previewOf(item: Pick<ApprovalRow, 'rebuildJson'>): RebuildPreview | null {
  return item.rebuildJson === null
    ? null
    : RebuildPreviewSchema.parse(JSON.parse(item.rebuildJson));
}

// ---- the decision -------------------------------------------------------------------------

/**
 * `rebuild` on a secret Blocker Approval (ADR-0089). The decision names the
 * item's version and every head it showed. What it would undo, and that
 * nothing was published, is then checked again against git and the remote. If
 * either changed, the item is updated and the decision refused.
 */
export async function decideRebuild(
  decisions: ItemDecisions,
  deps: SecretScanDeps,
  item: ApprovalRow,
  input: DecideInput,
  actor: string,
): Promise<void> {
  const shown = previewOf(item);
  const { heads } = input;
  if (shown === null || item.taskId === null) {
    throw new ApiFailure(409, 'no_rebuild', `Inbox Item ${item.id} offers no rebuild`);
  }
  if (heads === undefined) {
    throw new ApiFailure(
      400,
      'heads_required',
      'a rebuild names the head of every affected Task, as the item shows them (heads)',
    );
  }
  const stale = (why: string) =>
    new ApiFailure(409, 'stale_rebuild', `${why}; nothing was rebuilt`);
  if (!namesRebuild(shown, heads)) {
    throw stale('the decision does not name exactly the Tasks and heads the item shows');
  }
  const published = await publishedOn(deps.db, item.jobId, shown);
  if (published !== undefined) {
    if (!(await becomeExposed(decisions, deps, item, actor))) {
      updateOffer(decisions, item, actor, null);
    }
    throw new ApiFailure(
      409,
      'already_published',
      `${published} is on the remote, and a published branch is never rewritten this way; nothing was rebuilt`,
    );
  }
  let found: Contamination | undefined;
  try {
    found = await contaminationOf(deps, item.jobId, item.taskId);
  } catch (err) {
    deps.log(`secret rebuild: ${item.id}: ${String(err)}`);
  }
  if (found === undefined) {
    // The offer stays: this says nothing about whether the work can be rebuilt.
    throw new ApiFailure(
      409,
      'rebuild_unreadable',
      'the commits that hold the secret could not be read, so nothing was rebuilt; decide again once the Factory Clone can be read',
    );
  }
  const { contains, finding } = found;
  const now = previewFrom(deps.db, item.jobId, contains, finding, new Map());
  if (now === null || !samePreview(now, shown)) {
    updateOffer(decisions, item, actor, now);
    throw stale('what a rebuild would undo has changed since you looked: read the item again');
  }
  decisions.decideOnly(item, input, actor, null, (tx, state, step, row) => {
    // Anything that moved while git and the remote were read.
    const current = previewFrom(tx, row.jobId, contains, finding, new Map());
    if (current === null || !samePreview(current, shown)) {
      throw stale('what a rebuild would undo has just changed: read the item again');
    }
    startRebuild(tx, state, step, { item: row, preview: current, actor });
  });
}

/** The same Tasks, heads and branches. The Finding's wording doesn't count. */
function samePreview(a: RebuildPreview, b: RebuildPreview): boolean {
  return JSON.stringify([a.tasks, a.branches]) === JSON.stringify([b.tasks, b.branches]);
}

/**
 * A branch of the Job that an affected Repository's remote already has, if
 * any. It asks the remote itself, since a push can be there with nothing recorded.
 */
async function publishedOn(
  db: FactoryDb,
  jobId: string,
  preview: RebuildPreview,
): Promise<string | undefined> {
  for (const id of new Set(preview.tasks.map((t) => t.repositoryId))) {
    const repo = requireRepository(db, id);
    if (repo.githubOwner === null || repo.githubName === null) continue;
    const name = `${repo.githubOwner}/${repo.githubName}`;
    const url = githubRemoteUrl({ owner: repo.githubOwner, name: repo.githubName });
    let branches: Map<string, string>;
    try {
      branches = await remoteBranches(repo.clonePath, url, `factory/${jobId}/*`);
    } catch {
      throw new ApiFailure(
        502,
        'remote_unreadable',
        `the branches of ${name} could not be read, so nothing proves this work was not published; nothing was rebuilt`,
      );
    }
    const [branch] = branches.keys();
    if (branch !== undefined) return `${branch} of ${name}`;
  }
  return undefined;
}

/**
 * The work was published since the item opened. If its secret is among what
 * the remote has now, the Blocker becomes `secret_exposed`, with its own
 * Approval. `false` when it isn't, or the remote can't be read.
 */
async function becomeExposed(
  decisions: ItemDecisions,
  deps: SecretScanDeps,
  item: ApprovalRow,
  actor: string,
): Promise<boolean> {
  const { db } = deps;
  const scan = secretScansOf(db, item.jobId)
    .filter((s) => s.taskId === item.taskId && s.status === 'found')
    .at(-1);
  const task =
    item.taskId === null
      ? undefined
      : db.select().from(schema.tasks).where(eq(schema.tasks.id, item.taskId)).get();
  if (scan === undefined || task === undefined) return false;
  const repo = requireRepository(db, task.repositoryId);
  let heads: string[];
  try {
    heads = [...(await fetchJobBranches(repo, item.jobId)).values()];
  } catch {
    return false;
  }
  if ((await secretReachOf(db, scan, repo.id, heads)) !== 'pushed') return false;
  const { jobId } = item;
  const op = { jobId, actor };
  const hold = { commits: scan.commits.map((c) => c.sha), preview: null };
  changeJob(db, { jobId, expectedVersion: 'current', actor }, (tx, state) => {
    if (requireItem(tx, item.id).state !== 'open') return;
    const blocker: Blocker = {
      ...secretBlocker(scan, 'pushed'),
      taskId: task.id,
      attemptId: item.subjectRef,
      createdAt: new Date().toISOString(),
    };
    supersedeOtherItems(tx, op, task.id, null, 'its commits are on GitHub now');
    const run = state.stageRuns.find((r) => r.id === item.stageRunId);
    if (run?.stageId === 'pull_request') {
      replaceStageBlocker(tx, run, blocker, actor);
      openBlockerItem(tx, op, task, blocker, { stageRunId: run.id });
      recordSecretItem(tx, task.id, hold);
      return;
    }
    const current = tx.select().from(schema.tasks).where(eq(schema.tasks.id, task.id)).get();
    if (current?.state !== 'blocked') throw new Error(`Task ${task.id} is not blocked`);
    replaceBlocker(tx, op, current, blocker);
    openBlockerItem(tx, op, current, blocker);
    recordSecretItem(tx, task.id, hold);
  });
  decisions.onCommit();
  return true;
}

/** Updates what the open item offers; its version changes, so a decision must read it again. */
function updateOffer(
  decisions: ItemDecisions,
  item: ApprovalRow,
  actor: string,
  preview: RebuildPreview | null,
): void {
  const { db } = decisions;
  changeJob(db, { jobId: item.jobId, expectedVersion: 'current', actor }, (tx) => {
    const row = requireItem(tx, item.id);
    if (row.state !== 'open') return;
    const options =
      preview === null ? REBUILD_OPTIONS.filter((o) => o.id !== 'rebuild') : REBUILD_OPTIONS;
    bumpItem(tx, row, {
      rebuildJson: preview === null ? null : JSON.stringify(preview),
      optionsJson: JSON.stringify(options),
    });
    appendEvent(tx, {
      entityKind: 'approval',
      entityId: row.id,
      jobId: row.jobId,
      type: 'approval.rebuild_changed',
      actor,
      payload: { rebuild: preview },
    });
  });
  decisions.onCommit();
}

/** A Task whose Attempt is under way can't be rebuilt under it. */
const IN_PROGRESS: readonly TaskState[] = [
  'claimed',
  'running',
  'verifying',
  'in_review',
  'changes_requested',
];

/** The Stages a rebuild can run again, in order. */
const STAGES = [
  'execution',
  'integration',
  'integration_review',
  'pull_request',
  'merge_approval',
  'merge',
  'closure',
] as const;

const ACTIVE = new Set(['queued', 'running', 'waiting_human', 'blocked']);

/**
 * Carries out an approved rebuild, in the deciding transaction. Each affected
 * Task's approved results are invalidated, its Worktrees quarantined, its
 * other open items superseded, and it waits for its dependencies again, or is
 * ready. The Stages start again from the first one affected. The Plan doesn't
 * change. Git moves later, when each new Attempt starts ({@link quarantineBranch}).
 */
function startRebuild(
  tx: Tx,
  state: JobState,
  step: StageRunStepper,
  input: { item: ApprovalRow; preview: RebuildPreview; actor: string },
): void {
  const { item, preview, actor } = input;
  const { jobId } = item;
  const op = { jobId, actor };
  const tasks = currentTasks(tx, jobId);
  const ids = new Set(preview.tasks.map((t) => t.taskId));
  const affected = tasks.filter((t) => ids.has(t.id));
  const plan = affected.some((t) => t.kind === 'plan');
  const execution = latestStageRun(state, 'execution');
  const inExecution = execution !== undefined && ACTIVE.has(execution.state);
  // The Stages after `execution` are replaced, so nothing may be running in them.
  const busy = tasks.filter(
    (t) =>
      IN_PROGRESS.includes(TaskStateSchema.parse(t.state)) &&
      (ids.has(t.id) || (!inExecution && t.kind === 'integration')),
  );
  if (busy.length > 0) {
    throw new ApiFailure(
      409,
      'affected_task_running',
      `${busy.map((t) => t.key).join(', ')} is still running: decide again once it has stopped`,
    );
  }
  for (const task of affected) confirmStopped(tx, task);
  const reason = `${actor} approved rebuilding work that holds a secret (Inbox Item ${item.id})`;
  const edges = tx.select().from(schema.taskDependencies).all();
  for (const task of affected) {
    const attempts = tx
      .select()
      .from(schema.attempts)
      .where(eq(schema.attempts.taskId, task.id))
      .all();
    for (const attempt of attempts) {
      if (AttemptStateSchema.parse(attempt.state) !== 'passed') continue;
      stepAttempt(tx, op, attempt.id, 'passed', { state: 'invalidated' }, { approvalId: item.id });
    }
    const worktrees = tx
      .select()
      .from(schema.worktrees)
      .where(and(eq(schema.worktrees.taskId, task.id), eq(schema.worktrees.state, 'preserved')))
      .all();
    for (const row of worktrees) {
      stepWorktree(tx, op, row, 'preserved', 'quarantined', { approvalId: item.id });
    }
    supersedeOtherItems(tx, op, task.id, item.id, reason);
    tx.update(schema.tasks)
      .set({
        rebuildApprovalId: attempts.length === 0 ? null : item.id,
        baseMergeRequested: false,
        foreignHeadSha: null,
        foreignRewriteApprovedSha: null,
      })
      .where(eq(schema.tasks.id, task.id))
      .run();
    const waits =
      task.kind === 'integration'
        ? plan
        : edges.some((e) => e.taskId === task.id && ids.has(e.dependsOnTaskId));
    const to = waits ? 'pending' : 'ready';
    if (task.state !== to) {
      stepTask(tx, op, task, to, { reason: 'secret_rebuild', payload: { approvalId: item.id } });
    }
  }
  restartStages(tx, step, { jobId, actor, reason, plan });
  audit(tx, input);
}

/**
 * Refuses the rebuild unless every recorded process of `task` is proven gone
 * (pid and start time), by the rule "retry now" uses: nothing starts beside a
 * live one. The record of a process that is gone is cleared.
 */
function confirmStopped(tx: Tx, task: TaskRow): void {
  const { attempts } = schema;
  const recorded = tx
    .select({ id: attempts.id, processJson: attempts.processJson })
    .from(attempts)
    .where(and(eq(attempts.taskId, task.id), isNotNull(attempts.processJson)))
    .all();
  for (const { id, processJson } of recorded) {
    if (processJson === null) continue;
    const verdict = retryNowCheck(inspectSpool(parseProcess(processJson).spool).state);
    if (verdict !== 'retry') {
      throw new ApiFailure(
        409,
        verdict === 'kill_first' ? 'process_alive' : 'process_unconfirmed',
        `the process of Attempt ${id} (Task ${task.key}) ${verdict === 'kill_first' ? 'is still alive' : "can't be checked, so it may still be running"}; nothing was rebuilt. Decide that Task's own Inbox Item first`,
      );
    }
    tx.update(attempts).set({ processJson: null }).where(eq(attempts.id, id)).run();
  }
}

/** Starts the Job's Stages again from the first one the rebuild affects. */
function restartStages(
  tx: Tx,
  step: StageRunStepper,
  input: { jobId: string; actor: string; reason: string; plan: boolean },
): void {
  const { jobId, actor, reason } = input;
  const first = input.plan ? 'execution' : 'integration';
  const state = readJobState(tx, jobId);
  const running = latestStageRun(state, first);
  if (running !== undefined && ACTIVE.has(running.state) && input.plan) {
    if (running.state === 'waiting_human' || running.state === 'blocked') {
      step(running, 'queued', { reason });
    }
    return;
  }
  for (const stageId of STAGES.slice(STAGES.indexOf(first))) {
    const run = latestStageRun(state, stageId);
    if (run === undefined || run.state === 'pending') continue; // not in the Recipe, or not started
    if (ACTIVE.has(run.state)) step(run, 'superseded', { reason });
    addStageRun(tx, jobId, run, actor, 'secret_rebuild');
  }
  const next = latestStageRun(readJobState(tx, jobId), first);
  if (next === undefined) throw new Error(`Job ${jobId} has no ${first} Stage Run`);
  step(next, 'queued', { reason });
}

/** One decision answers for every affected Task: its other open items are superseded. */
function supersedeOtherItems(
  tx: Tx,
  op: { jobId: string; actor: string },
  taskId: string,
  /** The item being decided, which is kept; `null` supersedes them all. */
  itemId: string | null,
  reason: string,
): void {
  const { approvals } = schema;
  const rows = tx
    .select()
    .from(approvals)
    .where(and(eq(approvals.taskId, taskId), eq(approvals.state, 'open')))
    .all()
    .filter((row) => row.id !== itemId);
  for (const row of rows) {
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

/** The approved rebuild in `audit_log`, with every head it sets aside, and its event. */
function audit(tx: Tx, input: { item: ApprovalRow; preview: RebuildPreview; actor: string }): void {
  const { item, preview, actor } = input;
  const auditId = newId('aud');
  const action = 'secret_rebuild.approved';
  const policyRef = `inbox:${item.id}/rebuild`;
  tx.insert(schema.auditLog)
    .values({
      id: auditId,
      ts: new Date().toISOString(),
      actor,
      action,
      target: `job:${item.jobId}`,
      jobId: item.jobId,
      beforeJson: JSON.stringify({ tasks: preview.tasks, branches: preview.branches }),
      afterJson: JSON.stringify({ invalidated: preview.tasks.map((t) => t.taskId) }),
      policyRef,
      correlationId: item.id,
    })
    .run();
  appendEvent(tx, {
    entityKind: 'job',
    entityId: item.jobId,
    jobId: item.jobId,
    type: 'audit.recorded',
    actor,
    payload: { auditId, action, policyRef, rebuild: preview },
  });
}
