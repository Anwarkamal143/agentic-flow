/**
 * Re-running the failed checks of a Job's PRs (`rerun_checks`, #61, #77,
 * ADR-0040), in three steps: plan (reads only), request, and record. The
 * Blocker Approval's decision runs them in that order (`blocker-decisions.ts`).
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import { describeNotRerun, rerunPlan, type RerunPlan } from '@factory/domain';
import { describeGitHubFailure, type GitHubFailure, type GitHubPort } from '@factory/github';
import { inArray, sql } from 'drizzle-orm';
import { readJobState } from './engine.js';
import { ApiFailure } from './errors.js';
import {
  coordinatesOf,
  label as pullRequestLabel,
  requiredChecksOf,
  type requireFailedChecks,
} from './merge-approval.js';
import { rechecking } from './recheck.js';
import { latestStageRun } from './replan.js';

type FailedChecks = ReturnType<typeof requireFailedChecks>;

/** A PR with a failed check, and what can be re-run on it. */
export interface PullRequestRerun {
  pr: FailedChecks[number]['pr'];
  plan: RerunPlan;
}

/** A workflow run `rerun_checks` re-ran the failed jobs of, as its event says. */
export interface RequestedRerun {
  pullRequest: string;
  headSha: string;
  workflowRunId: number;
  workflow: string;
  checks: string[];
}

/** What can't be re-run, by PR, as the event says. */
function notRerunOf(plans: readonly PullRequestRerun[]) {
  return plans.flatMap(({ pr, plan }) =>
    plan.notRerun.map((n) => ({ pullRequest: pullRequestLabel(pr), ...n })),
  );
}

/** Reads each failing PR's check and workflow runs afresh; refused (409) when nothing can be re-run. */
export async function planReruns(
  db: FactoryDb,
  github: Pick<GitHubPort, 'listCheckRuns' | 'listWorkflowRuns'>,
  failed: FailedChecks,
): Promise<PullRequestRerun[]> {
  const prs = [...new Map(failed.map((f) => [f.pr.id, f.pr])).values()];
  // Every read first: nothing is asked of GitHub until the whole plan is known.
  const plans: PullRequestRerun[] = [];
  for (const pr of prs) {
    const repo = coordinatesOf(pr);
    const readFailed = (what: string, failure?: GitHubFailure) =>
      new ApiFailure(
        502,
        'github_failed',
        `could not read the ${what} of ${pullRequestLabel(pr)}${failure === undefined ? ' (not modified on a fresh read)' : ` (${describeGitHubFailure(failure)})`}; nothing was re-run or decided`,
      );
    const runs = await github.listCheckRuns(repo, pr.headSha);
    if (!runs.ok) throw readFailed('check runs', runs.failure);
    if (runs.notModified) throw readFailed('check runs');
    const workflowRuns = await github.listWorkflowRuns(repo, pr.headSha);
    if (!workflowRuns.ok) throw readFailed('Actions workflow runs', workflowRuns.failure);
    plans.push({
      pr,
      plan: rerunPlan({
        runs: runs.value,
        failedStatuses: failed
          .filter((f) => f.pr.id === pr.id && f.check.source === 'status')
          .map((f) => f.check.name),
        workflowRuns: workflowRuns.value,
        requiredChecks: requiredChecksOf(db, pr),
      }),
    });
  }
  const notRerun = notRerunOf(plans);
  const named = notRerun.map((n) => `${n.name} (${describeNotRerun(n)})`).join(', ');
  if (plans.every(({ plan }) => plan.workflowRuns.length === 0)) {
    throw new ApiFailure(
      409,
      'nothing_to_rerun',
      `no failed check can be re-run with the factory's GitHub token${named === '' ? '' : `: ${named}`}. Re-run ${notRerun.length === 1 ? 'it' : 'them'} where ${notRerun.length === 1 ? 'it was' : 'they were'} made, rework, or cancel the Job`,
    );
  }
  return plans;
}

/** Asks GitHub to re-run each planned workflow run's failed jobs. */
export async function requestReruns(
  github: Pick<GitHubPort, 'rerunFailedJobs'>,
  plans: readonly PullRequestRerun[],
): Promise<RequestedRerun[]> {
  const requested: RequestedRerun[] = [];
  for (const { pr, plan } of plans) {
    const repo = coordinatesOf(pr);
    for (const run of plan.workflowRuns) {
      const res = await github.rerunFailedJobs(repo, run.id);
      if (!res.ok) {
        const already =
          requested.length === 0
            ? ''
            : ` (re-run already requested: ${requested.flatMap((r) => r.checks).join(', ')})`;
        throw new ApiFailure(
          502,
          'github_failed',
          `GitHub did not re-run the failed jobs of workflow run ${run.name} (${run.checks.join(', ')}) on ${pullRequestLabel(pr)} (${describeGitHubFailure(res.failure)}); nothing was decided${already}`,
        );
      }
      requested.push({
        pullRequest: pullRequestLabel(pr),
        headSha: pr.headSha,
        workflowRunId: run.id,
        workflow: run.name,
        checks: run.checks,
      });
    }
  }
  return requested;
}

/** Records what was re-run, and invalidates any poll that read GitHub before it. */
export function recordReruns(
  tx: Tx,
  op: { jobId: string; approvalId: string; actor: string },
  plans: readonly PullRequestRerun[],
  requested: readonly RequestedRerun[],
): void {
  const [first] = plans;
  if (first === undefined) throw new Error(`ci_failed item ${op.approvalId} names no pull request`);
  const r = { ...op, prs: plans.map((p) => p.pr), requested, notRerun: notRerunOf(plans) };
  // A poll that read GitHub before the re-run was asked for would record the old failure
  // after it and raise a new ci_failed item: the bump makes the poller drop it, unrecorded.
  // A poll records only while `merge_approval` waits or a held Repository is checked again
  // (ADR-0076). Otherwise the row may be the `pull_request` Stage's, which is guarded by its
  // version, so it is left alone.
  const state = readJobState(tx, r.jobId);
  const waiting = latestStageRun(state, 'merge_approval')?.state === 'waiting_human';
  if (waiting || rechecking(tx, state)) {
    tx.update(schema.pullRequests)
      .set({ version: sql`${schema.pullRequests.version} + 1` })
      .where(
        inArray(
          schema.pullRequests.id,
          r.prs.map((p) => p.id),
        ),
      )
      .run();
  }
  appendEvent(tx, {
    entityKind: 'pull_request',
    entityId: first.pr.id,
    jobId: r.jobId,
    type: 'pull_request.checks_rerun_requested',
    actor: r.actor,
    payload: {
      approvalId: r.approvalId,
      checks: r.requested.flatMap((run) => run.checks),
      requested: r.requested,
      notRerun: r.notRerun,
    },
  });
}
