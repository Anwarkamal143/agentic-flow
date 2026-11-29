/**
 * Secrets that are already on the remote (ADR-0080, ADR-0090): noticing one in
 * an open pull request, holding the merge, and "check again", which reads what
 * the remote holds now. The factory never rewrites a published branch to
 * remove a secret, and cleaning one up does not undo the exposure.
 */
import { schema, type FactoryDb, type Tx } from '@factory/db';
import {
  BlockerSchema,
  describeSecretMatches,
  secretBlocker,
  secretScanVersion,
  type Blocker,
  type DecideInput,
  type SecretScan,
} from '@factory/domain';
import { fetchRemoteBranch, remoteBranches } from '@factory/git';
import { and, eq, isNull } from 'drizzle-orm';
import { passedAttemptOf } from './base-change.js';
import { blockedTaskOf, requeueExecution } from './blocker-effects.js';
import { stepTask, type JobState, type StageRunStepper } from './engine.js';
import { ApiFailure } from './errors.js';
import { foreignPushed, startForeignPushAdoption } from './foreign-push.js';
import type { ApprovalRow, ItemDecisions } from './inbox-items.js';
import { resumeMergeApproval } from './merge-approval.js';
import { githubRemoteUrl } from './pull-request.js';
import {
  latestScanOf,
  refreshBase,
  scanForSecrets,
  secretReachOf,
  type SecretScanDeps,
} from './secret-scan.js';

type PullRequestRow = typeof schema.pullRequests.$inferSelect;
type RepositoryRow = typeof schema.repositories.$inferSelect;

/**
 * Every `factory/<job-id>/*` branch the remote has now, fetched into the clone
 * (no ref is written), with its head. Throws when the remote can't be read.
 */
export async function fetchJobBranches(
  repo: RepositoryRow,
  jobId: string,
): Promise<Map<string, string>> {
  const heads = new Map<string, string>();
  if (repo.githubOwner === null || repo.githubName === null) return heads;
  const url = githubRemoteUrl({ owner: repo.githubOwner, name: repo.githubName });
  for (const [branch, sha] of await remoteBranches(repo.clonePath, url, `factory/${jobId}/*`)) {
    await fetchRemoteBranch(repo.clonePath, url, branch, sha);
    heads.set(branch, sha);
  }
  return heads;
}

// ---- noticing one -------------------------------------------------------------------------

/** The Blocker of a scan of what is on the remote that did not pass. */
async function publishedBlocker(
  deps: SecretScanDeps,
  pr: PullRequestRow,
  scan: SecretScan,
): Promise<Blocker> {
  const attempt = passedAttemptOf(deps.db, pr.taskId);
  const stage = await secretReachOf(deps.db, scan, pr.repositoryId, [scan.headSha]);
  return {
    ...secretBlocker(scan, stage),
    taskId: pr.taskId,
    attemptId: attempt?.id ?? pr.taskId,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Scans the head of an open pull request the factory pushed, unless its
 * newest scan used the same SHAs and rules. Returns the Blocker to hold the
 * merge with unless that scan passed. A recorded scan that didn't pass still
 * holds it: the runtime may have stopped between recording it and the hold.
 */
export async function scanOpenPullRequest(
  deps: SecretScanDeps,
  pr: PullRequestRow,
): Promise<Blocker | undefined> {
  // A foreign head isn't fetched yet: its own Attempt scans it (ADR-0042).
  if (pr.headSha !== pr.pushedSha) return undefined;
  const { headSha, baseSha } = pr;
  const latest = latestScanOf(deps.db, pr.taskId, headSha);
  if (
    latest?.baseSha !== baseSha ||
    latest.rulesVersion !== secretScanVersion(deps.knownSecrets())
  ) {
    return scanBeforeMerge(deps, pr, { headSha, baseSha });
  }
  return latest.status === 'passed' ? undefined : publishedBlocker(deps, pr, latest);
}

/** Scans a head on the remote; the Blocker to hold the merge with, unless the scan passed. */
export async function scanBeforeMerge(
  deps: SecretScanDeps,
  pr: PullRequestRow,
  at: { headSha: string; baseSha: string },
): Promise<Blocker | undefined> {
  const scan = await scanForSecrets(deps, {
    ...{ jobId: pr.jobId, taskId: pr.taskId, attemptId: null },
    purpose: 'published',
    repositoryId: pr.repositoryId,
    ...at,
  });
  return scan.status === 'passed' ? undefined : publishedBlocker(deps, pr, scan);
}

// ---- check again --------------------------------------------------------------------------

/**
 * `check_again` (and `rescan`, when `merge_approval` holds it): every commit
 * of every branch this Job has on the remote now is scanned. While one still
 * holds a secret, the item stays open and says so. Once none does, a head the
 * factory doesn't have goes through the foreign push route, where a rewrite
 * needs its own Approval and is scanned again (ADR-0042). Otherwise the Stage
 * it held goes on.
 */
export async function decideCheckAgain(
  decisions: ItemDecisions,
  deps: SecretScanDeps,
  item: ApprovalRow,
  input: DecideInput,
  actor: string,
): Promise<void> {
  const { db } = deps;
  const { task, repo, pr } = subjectOf(db, item);
  let heads: Map<string, string>;
  let baseSha: string | undefined;
  try {
    // The base first: a branch may have merged in a newer one, whose history doesn't count.
    baseSha = await refreshBase(db, repo);
    heads = await fetchJobBranches(repo, item.jobId);
  } catch {
    throw new ApiFailure(
      502,
      'remote_unreadable',
      "the Job's branches could not be read from GitHub, so nothing was checked",
    );
  }
  if (baseSha === undefined) {
    throw new ApiFailure(
      409,
      'no_base',
      `the Factory Clone has no ${repo.defaultBranch} to leave out, so nothing was checked`,
    );
  }
  for (const [branch, headSha] of heads) {
    const scan = await scanForSecrets(deps, {
      ...{ jobId: item.jobId, taskId: task.id, attemptId: null },
      purpose: 'published',
      repositoryId: repo.id,
      ...{ headSha, baseSha },
    });
    if (scan.status === 'passed') continue;
    const why =
      scan.status === 'found'
        ? `${branch} at ${headSha} still holds a secret: ${describeSecretMatches(scan.matches, scan.matchCount)}. Changing the newest file contents is not enough: no commit on the branch may hold it`
        : `${branch} at ${headSha} could not be scanned (${scan.error ?? 'no reason recorded'})`;
    decisions.reportOnItem(item, actor, {
      type: 'approval.still_exposed',
      note: `Checked again: ${why}.`,
      payload: { scanId: scan.id, branch, headSha },
    });
    throw new ApiFailure(409, 'still_exposed', `${why}; nothing was decided`);
  }
  const head = pr === undefined ? undefined : heads.get(pr.headBranch);
  if (pr === undefined || head === undefined) {
    throw new ApiFailure(
      409,
      'no_published_branch',
      'no commit on GitHub holds the secret now, but this Job has no pull request branch there to go on from: cancel the Job',
    );
  }
  if (task.kind !== 'integration') {
    throw new ApiFailure(
      409,
      'still_held',
      `GitHub is clean, but Task ${task.key}'s own commits still hold the secret, and a Job with a pull request can't be rebuilt: cancel the Job`,
    );
  }
  decisions.decideOnly(item, input, actor, null, (tx, state, step, row) => {
    goOnFrom(tx, state, step, { item: row, pr, head, actor });
  });
}

function subjectOf(db: FactoryDb, item: ApprovalRow) {
  const task =
    item.taskId === null
      ? undefined
      : db.select().from(schema.tasks).where(eq(schema.tasks.id, item.taskId)).get();
  if (task === undefined) throw new Error(`Blocker Approval ${item.id} names no Task`);
  const repo = db
    .select()
    .from(schema.repositories)
    .where(eq(schema.repositories.id, task.repositoryId))
    .get();
  if (repo === undefined) throw new Error(`Task ${task.id} has no Repository`);
  const pr = db
    .select()
    .from(schema.pullRequests)
    .where(
      and(
        eq(schema.pullRequests.jobId, item.jobId),
        eq(schema.pullRequests.repositoryId, task.repositoryId),
        isNull(schema.pullRequests.replacedById),
      ),
    )
    .get();
  return { task, repo, pr };
}

/** The remote is clean at `head`: the Job goes on from there. */
function goOnFrom(
  tx: Tx,
  state: JobState,
  step: StageRunStepper,
  input: { item: ApprovalRow; pr: PullRequestRow; head: string; actor: string },
): void {
  const { item, pr, head, actor } = input;
  const reason = `Blocker Approval ${item.id}: ${actor} checked again and no commit on GitHub holds the secret`;
  const run = state.stageRuns.find((r) => r.id === item.stageRunId);
  const held =
    run?.blockerJson == null ? undefined : BlockerSchema.parse(JSON.parse(run.blockerJson));
  const stageHolds =
    run?.state === 'waiting_human' &&
    (run.stageId === 'merge_approval' || run.stageId === 'pull_request') &&
    (held?.reason === 'secret_exposed' || held?.reason === 'secret_scan_failed');
  if (run === undefined || !stageHolds) {
    // The Integration Task holds it: its next Attempt fetches the remote head and verifies it.
    const { task } = blockedTaskOf(tx, item);
    tx.update(schema.tasks)
      .set({ foreignHeadSha: head, foreignRewriteApprovedSha: null, baseMergeRequested: false })
      .where(eq(schema.tasks.id, task.id))
      .run();
    stepTask(tx, { jobId: item.jobId, actor }, task, 'ready', {
      reason: 'check_again',
      payload: { approvalId: item.id, headSha: head },
    });
    requeueExecution(tx, state, step, reason, task);
    return;
  }
  const foreign = { taskId: pr.taskId, pushedSha: pr.pushedSha };
  if (
    foreignPushed(tx, { ...foreign, headSha: head }) &&
    startForeignPushAdoption(tx, state, step, { ...foreign, foreignHeadSha: head, actor })
  ) {
    return;
  }
  if (run.stageId === 'pull_request') step(run, 'queued', { reason });
  else resumeMergeApproval(tx, state, actor);
}
