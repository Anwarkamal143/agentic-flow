/**
 * Deciding a Blocker Approval (ARCHITECTURE §8.1, ADR-0026): one method per
 * option. What an option does to the Task is in `blocker-effects.ts`.
 */
import { existsSync, rmSync } from 'node:fs';
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  checkBlockerDecision,
  KILL_AND_RETRY_OPTIONS,
  ReplanRequestContentSchema,
  retryNowCheck,
  type DecideInput,
  type IntegrationRewriteRoute,
  type RetryNowProcess,
} from '@factory/domain';
import { describeGitHubFailure, type GitHubPort } from '@factory/github';
import { inspectSpool } from '@factory/harness';
import { eq } from 'drizzle-orm';
import {
  applyGrant,
  applyRescan,
  applyRetry,
  applyRework,
  blockedTaskOf,
  requeueExecution,
  retryWritabilityCheck,
} from './blocker-effects.js';
import { planReruns, recordReruns, requestReruns } from './check-reruns.js';
import { clarificationCapHolder, grantRounds } from './clarification.js';
import { readJobState } from './engine.js';
import { ApiFailure } from './errors.js';
import { allStopped, processStopped } from './harness-runs.js';
import { heldReview, heldStage, retryReview } from './hook-holds.js';
import { parseProcess } from './execution.js';
import { approveForeignRewrite } from './foreign-push.js';
import {
  bumpItem,
  refuseUnless,
  requireItem,
  type ApprovalRow,
  type ItemDecisions,
} from './inbox-items.js';
import {
  ciFailedHolder,
  coordinatesOf,
  label as pullRequestLabel,
  recordReopened,
  requireClosedPullRequests,
  requireFailedChecks,
  retryMerge,
} from './merge-approval.js';
import { reworkFailedChecks } from './pr-feedback.js';
import { approveIntegrationRewrite } from './pull-request.js';
import { startRecheckedRepositories } from './recheck.js';
import { stopIfAlive, worktreeStatus } from './recovery.js';
import { grantReplanIn } from './replan.js';
import { decideCheckAgain } from './secret-exposure.js';
import { decideRebuild } from './secret-rebuild.js';
import type { SecretScanDeps } from './secret-scan.js';
import { grantRespecificationIn } from './spec-route.js';
import { requireWorktree } from './worktree.js';

/** What the Blocker Approvals ask of GitHub: `rerun_checks` (#61) and `reopen_pr` (#64). */
export type BlockerGitHub = Pick<
  GitHubPort,
  'listCheckRuns' | 'listWorkflowRuns' | 'rerunFailedJobs' | 'reopenPullRequest'
>;

export class BlockerDecisions {
  constructor(
    private readonly decisions: ItemDecisions,
    private readonly github: BlockerGitHub | null,
    private readonly scan: SecretScanDeps,
  ) {}

  /**
   * Decides a Blocker Approval (ARCHITECTURE §8.1, ADR-0026). `grant` raises
   * the Task's cap by +N (audited) and the Task goes on: Rework is readied, a
   * capped Question is opened for its answer. `retry_now` / `kill_and_retry`
   * re-check the recorded process (pid plus start time) before a Retry, and
   * never start one beside a live process. `cancel_job` decides the item, then
   * runs the Job cancel operation.
   */
  async decide(item: ApprovalRow, input: DecideInput, actor: string): Promise<void> {
    refuseUnless(item, { actor, ...input });
    const check = checkBlockerDecision({ option: input.option, grant: input.grant });
    if (!check.ok) throw new ApiFailure(400, check.code, check.message);
    switch (input.option) {
      case 'cancel_job':
        return this.decisions.cancelJobOf(item, input, actor);
      case 'replan':
        this.decisions.replan(item, input, actor);
        return;
      case 'retry_merge':
        this.retryMerge(item, input, actor);
        return;
      case 'retry_check':
        this.retryCheck(item, input, actor);
        return;
      case 'rebuild':
        return decideRebuild(this.decisions, this.scan, item, input, actor);
      case 'check_again':
        return decideCheckAgain(this.decisions, this.scan, item, input, actor);
      case 'rescan':
        if (heldByMergeApproval(this.decisions.db, item)) {
          // What didn't finish was a scan of what is on the remote, so it is read again.
          return decideCheckAgain(this.decisions, this.scan, item, input, actor);
        }
        this.decisions.decideOnly(item, input, actor, null, (tx, state, step) => {
          applyRescan(tx, { item, actor }, state, step);
        });
        return;
      case 'grant_replan':
        this.grantReplan(item, input, actor);
        return;
      case 'rework':
        this.rework(item, input, actor);
        return;
      case 'rerun_checks':
        return this.rerunChecks(item, input, actor);
      case 'reopen_pr':
        return this.reopen(item, input, actor);
      case 'force_push_with_lease':
      case 'new_pr':
        this.publishRewrite(item, input, actor, input.option);
        return;
      case 'adopt_rewrite':
        this.adoptRewrite(item, input, actor);
        return;
      case 'grant':
        this.grant(item, input, actor, check.grant ?? 1);
        return;
      default:
        return this.retry(item, input, actor);
    }
  }

  private retryMerge(item: ApprovalRow, input: DecideInput, actor: string): void {
    this.decisions.decideOnly(item, input, actor, null, (_tx, state, step) => {
      retryMerge(state, step, actor);
    });
  }

  private retryCheck(item: ApprovalRow, input: DecideInput, actor: string): void {
    // The permission was fixed: check again (#108, ADR-0068).
    this.decisions.decideOnly(item, input, actor, null, (tx, state, step) => {
      retryWritabilityCheck(tx, { item, actor }, state, step);
    });
  }

  private grantReplan(item: ApprovalRow, input: DecideInput, actor: string): void {
    // The held request is a Replan's, or a re-specification's (ADR-0031).
    if (this.decisions.artifacts.get(item.subjectRef).kind === 'respec_request') {
      this.decisions.decideOnly(item, input, actor, null, (tx, _state, step) => {
        grantRespecificationIn(
          tx,
          item,
          actor,
          (id) => this.decisions.artifacts.readJson(id),
          step,
        );
      });
      return;
    }
    this.decisions.decideOnly(item, input, actor, null, (tx, _state, step) => {
      grantReplanIn(
        tx,
        item,
        actor,
        (artifactId) =>
          ReplanRequestContentSchema.parse(this.decisions.artifacts.readJson(artifactId)),
        step,
      );
    });
  }

  private rework(item: ApprovalRow, input: DecideInput, actor: string): void {
    this.decisions.decideOnly(item, input, actor, null, (tx, state, step) => {
      // A failed check goes to the PR feedback Rework (#61); a Specification Finding to its own.
      if (ciFailedHolder(state, item) !== undefined) {
        reworkFailedChecks(tx, item, actor, state, step);
      } else {
        applyRework(tx, { item, actor }, state, step);
      }
    });
  }

  private publishRewrite(
    item: ApprovalRow,
    input: DecideInput,
    actor: string,
    route: IntegrationRewriteRoute,
  ): void {
    // A human chooses how a rebuilt Integration Branch is published (#65).
    this.decisions.decideOnly(item, input, actor, null, (tx, state, step) => {
      approveIntegrationRewrite(tx, state, step, { item, route, actor });
    });
  }

  private adoptRewrite(item: ApprovalRow, input: DecideInput, actor: string): void {
    // A human approves the foreign rewrite of the Integration Branch (ADR-0042).
    this.decisions.decideOnly(item, input, actor, null, (tx, state, step) => {
      const { task, blocker } = blockedTaskOf(tx, item);
      approveForeignRewrite(tx, { task, blocker, approvalId: item.id, actor });
      requeueExecution(
        tx,
        state,
        step,
        `Blocker Approval ${item.id}: ${actor} adopted the foreign rewrite`,
        task,
      );
    });
  }

  private grant(item: ApprovalRow, input: DecideInput, actor: string, grant: number): void {
    this.decisions.decideOnly(item, input, actor, grant, (tx, state, step) => {
      // A proposal Stage past its question cap holds no Task (ADR-0071).
      const run = clarificationCapHolder(state, item);
      if (run === undefined) {
        applyGrant(tx, { item, grant, actor, artifacts: this.decisions.artifacts }, state, step);
        return;
      }
      const readJson = (id: string) => this.decisions.artifacts.readJson(id);
      grantRounds(tx, { item, run, job: state.job, grant, actor, readJson });
    });
  }

  private async retry(item: ApprovalRow, input: DecideInput, actor: string): Promise<void> {
    if (heldStage(readJobState(this.decisions.db, item.jobId), item) !== undefined) {
      this.retryStage(item, input, actor);
      return;
    }
    // retry_now or kill_and_retry: the process is checked (and, if asked, stopped) first.
    const { blocker } = blockedTaskOf(this.decisions.db, item);
    const attempt = this.decisions.db
      .select()
      .from(schema.attempts)
      .where(eq(schema.attempts.id, blocker.attemptId))
      .get();
    if (attempt === undefined) throw new Error(`Blocker Approval ${item.id} names no Attempt`);
    const recorded = attempt.processJson === null ? undefined : parseProcess(attempt.processJson);
    let process: RetryNowProcess =
      recorded === undefined ? 'unrecorded' : inspectSpool(recorded.spool).state;
    if (recorded?.harnessRunId !== undefined && process === 'none') {
      // Its process group, or a restart of the computer, can still prove it stopped (ADR-0092).
      const run = this.decisions.db
        .select()
        .from(schema.harnessRuns)
        .where(eq(schema.harnessRuns.id, recorded.harnessRunId))
        .get();
      if (run !== undefined && existsSync(run.spool) && processStopped(run)) process = 'dead';
    }
    if (recorded !== undefined && process === 'alive' && input.option === 'kill_and_retry') {
      // Proven ours (pid plus start time), so its group is stopped; the stop settles only
      // once the group is gone. Its spool may be cleaned up meanwhile, so what was seen
      // alive and then stopped counts as dead unless it still shows alive.
      await stopIfAlive(recorded.spool, recorded.startedAt);
      process = inspectSpool(recorded.spool).state === 'alive' ? 'alive' : 'dead';
    }
    const verdict = retryNowCheck(process);
    if (verdict === 'kill_first') {
      if (input.option === 'kill_and_retry') {
        throw new ApiFailure(
          409,
          'process_alive',
          `the recorded process of Attempt ${attempt.id} is still alive after it was stopped; nothing was retried`,
        );
      }
      const version = this.offerKillAndRetry(item, actor);
      throw new ApiFailure(
        409,
        'process_alive',
        `the recorded process of Attempt ${attempt.id} is still alive (pid and start time match), so no Retry starts beside it. The item now offers kill_and_retry (version ${String(version)})`,
      );
    }
    if (verdict === 'unconfirmed') {
      throw new ApiFailure(
        409,
        'process_unconfirmed',
        `the recorded process of Attempt ${attempt.id} can't be checked (its spool has no readable pid), so it may still be running. No Retry starts until it is proven gone (it writes its exit status when it ends); cancelling the Job remains`,
      );
    }
    if (blocker.reason === 'hook_unconfirmed') {
      this.refuseUnlessStopped({ attemptId: attempt.id });
    }
    const worktree = requireWorktree(this.decisions.db, attempt.worktreeId);
    if (worktree.state === 'quarantined' && (await worktreeStatus(worktree.path)) === 'unknown') {
      throw new ApiFailure(
        409,
        'worktree_unknown',
        `the quarantined Worktree ${worktree.path} is still missing or unreadable by git, so a Retry can't run there; restore it, or cancel the Job`,
      );
    }
    this.decisions.decideOnly(item, input, actor, null, (tx, state, step) => {
      const held = blockedTaskOf(tx, item);
      if (heldReview(tx, held.blocker) !== undefined) {
        retryReview(tx, state, step, { task: held.task, item, actor });
        return;
      }
      applyRetry(tx, { item, process, actor }, state, step);
    });
    // The process is gone: its spool (raw output) goes too.
    if (recorded !== undefined) rmSync(recorded.spool, { recursive: true, force: true });
  }

  /** "Retry now" for a proposal Stage (ADR-0104): it is queued, at the Harness Run to repeat. */
  private retryStage(item: ApprovalRow, input: DecideInput, actor: string): void {
    this.refuseUnlessStopped({ stageRunId: item.subjectRef });
    this.decisions.decideOnly(item, input, actor, null, (_tx, state, step) => {
      const run = heldStage(state, item);
      if (run === undefined) throw new Error(`item ${item.id} holds no waiting Stage Run`);
      step(run, 'queued', { reason: `Blocker Approval ${item.id}: ${actor} chose to retry` });
    });
  }

  /** 409 unless every Harness Run of the owner is proven stopped. */
  private refuseUnlessStopped(owner: { attemptId: string } | { stageRunId: string }): void {
    if (allStopped(this.decisions.db, owner)) return;
    throw new ApiFailure(
      409,
      'process_unconfirmed',
      'the old process is not proven stopped, so nothing starts beside it. Try again once it is gone, or cancel the Job',
    );
  }

  /**
   * `rerun_checks` on a `ci_failed` Blocker Approval (#61, Q14; #77): before
   * the item is decided, the check runs and the Actions workflow runs on each
   * failing PR head are read afresh, and each workflow run holding a failed
   * required Actions check has its failed jobs re-run (`rerunPlan`). GitHub
   * lets only a GitHub App re-run a check run, and nothing re-runs a commit
   * status, so those are named and not re-run; when nothing can be re-run the
   * decision is refused and the item stays open. The Blocker stays until the
   * poller sees the checks no longer failing; a later failure raises a new one.
   */
  private async rerunChecks(item: ApprovalRow, input: DecideInput, actor: string): Promise<void> {
    const { db } = this.decisions;
    const failed = requireFailedChecks(db, readJobState(db, item.jobId), item);
    const github = this.github;
    if (github === null) {
      throw new ApiFailure(
        409,
        'no_github',
        'the runtime has no GitHub port to re-run checks with',
      );
    }
    // Every read first: nothing is asked of GitHub until the whole plan is known.
    const plans = await planReruns(db, github, failed);
    const requested = await requestReruns(github, plans);
    const op = { jobId: item.jobId, approvalId: item.id, actor };
    const record = (tx: Tx) => {
      recordReruns(tx, op, plans, requested);
    };
    if (!this.decisions.decideUnlessSuperseded(item, input, actor, record)) {
      // The re-run was still asked for, so it is recorded. The poll that superseded the item may
      // have done so before GitHub was asked, and the next one may already hold an older read,
      // so the rows are bumped here too.
      db.transaction(record, { behavior: 'immediate' });
      this.decisions.onCommit();
    }
  }

  /**
   * `reopen_pr` on a `pr_closed` Blocker Approval (#64, Q16): GitHub is asked
   * to reopen each closed PR of the Job before the item is decided. A refusal
   * is reported on the item (its `why` says what GitHub answered, its version
   * is bumped, `approval.reopen_refused`) and the item stays open with both
   * options, so cancelling the Job remains; the factory decides nothing alone.
   * Once reopened, the rows are recorded open and `merge_approval` waits on
   * the merge again; the next poll evaluates the Merge Gate.
   */
  private async reopen(item: ApprovalRow, input: DecideInput, actor: string): Promise<void> {
    const closed = requireClosedPullRequests(
      this.decisions.db,
      readJobState(this.decisions.db, item.jobId),
      item,
    );
    const github = this.github;
    if (github === null) {
      throw new ApiFailure(409, 'no_github', 'the runtime has no GitHub port to reopen PRs with');
    }
    const reopened: (typeof closed)[number][] = [];
    for (const pr of closed) {
      const res = await github.reopenPullRequest(coordinatesOf(pr), pr.number);
      if (!res.ok) {
        const answer = describeGitHubFailure(res.failure);
        this.decisions.reportOnItem(item, actor, {
          type: 'approval.reopen_refused',
          note: `GitHub did not reopen ${pullRequestLabel(pr)} (${answer}). Reopen it on GitHub yourself, try again, or cancel the Job.`,
          payload: {
            pullRequest: pullRequestLabel(pr),
            failure: res.failure.kind,
            status: res.failure.status,
            reopened: reopened.map((p) => pullRequestLabel(p)),
          },
        });
        throw new ApiFailure(
          res.failure.kind === 'refused' ? 409 : 502,
          'reopen_refused',
          `GitHub did not reopen ${pullRequestLabel(pr)} (${answer}); nothing was decided, and the item still offers reopen_pr and cancel_job`,
        );
      }
      reopened.push(pr);
    }
    // Superseded: a poll saw it reopened already.
    this.decisions.decideUnlessSuperseded(item, input, actor, (tx, state, step) => {
      recordReopened(tx, state, reopened, item.id, actor);
      // A Repository checked again meanwhile goes next (ADR-0068).
      startRecheckedRepositories(tx, item.jobId, step, actor);
    });
  }

  /** Swaps "retry now" for "kill and retry" on the item; returns its new version. */
  private offerKillAndRetry(item: ApprovalRow, actor: string): number {
    this.decisions.db.transaction(
      (tx) => {
        const row = requireItem(tx, item.id);
        bumpItem(tx, row, { optionsJson: JSON.stringify(KILL_AND_RETRY_OPTIONS) });
        appendEvent(tx, {
          entityKind: 'approval',
          entityId: row.id,
          jobId: row.jobId,
          type: 'approval.options_changed',
          actor,
          payload: {
            kind: row.kind,
            reason: 'process_alive',
            options: KILL_AND_RETRY_OPTIONS.map((o) => o.id),
          },
        });
      },
      { behavior: 'immediate' },
    );
    this.decisions.onCommit();
    return requireItem(this.decisions.db, item.id).version;
  }
}

/** Whether `merge_approval` holds the item (a scan of an open PR's commits, ADR-0090). */
function heldByMergeApproval(db: FactoryDb, item: ApprovalRow): boolean {
  return readJobState(db, item.jobId).stageRuns.some(
    (r) => r.id === item.stageRunId && r.stageId === 'merge_approval',
  );
}
