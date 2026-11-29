/**
 * The Inbox (PRODUCT_SPEC §10, ADR-0016): Inbox Items, their versioned
 * decisions, defer and undefer, `answerQuestion` (ADR-0023), and the plan operations `approvePlan`,
 * `rejectPlan`, `requestPlanChanges` and `editPlan` (ADR-0019) with the plan
 * approval view. Every decision names the item's version and subject, and only
 * a human actor decides.
 */
import { approveForeignRewrite } from './foreign-push.js';
import { approveIntegrationRewrite } from './pull-request.js';
import {
  appendEvent,
  jobBound,
  schema,
  type FactoryDb,
  type JobApprovalRow,
  type Tx,
} from '@factory/db';
import { rmSync } from 'node:fs';
import {
  ApprovalKindSchema,
  ApprovalOptionSchema,
  ApprovalSchema,
  AttemptCauseSchema,
  AuditEntrySchema,
  attemptsCountedForRework,
  BlockerSchema,
  checkBlockerDecision,
  describeNotRerun,
  rerunPlan,
  type RerunPlan,
  grantedCap,
  KILL_AND_RETRY_OPTIONS,
  retriesAfterRetryNow,
  retryNowCheck,
  checkAnswers,
  checkInboxChange,
  InboxQuestionSchema,
  checkPlanChangeRequest,
  checkMergeChangeRequest,
  EffectiveConfigSchema,
  humanDecisionPoints,
  RepositorySetBySchema,
  InboxDecisionSchema,
  IntakeItemOptionSchema,
  JobStatusSchema,
  TERMINAL_JOB_STATUSES,
  parallelWaves,
  planEstimate,
  PlanProposalSchema,
  ReplanRequestContentSchema,
  RiskSchema,
  schemaIssues,
  TaskDefinitionSchema,
  TriageProposalSchema,
  validatePlan,
  WorkflowSnapshotSchema,
  type AnswerQuestionInput,
  type AnswerRefusal,
  type Approval,
  type ApprovalKind,
  type AuditEntry,
  type Blocker,
  type CancelJobInput,
  type RetryNowProcess,
  type Billing,
  type DecideInput,
  type DeferInput,
  type EditPlanInput,
  type InboxRefusal,
  type PlanChangeRefusal,
  type PlanDecisionInput,
  type PlanView,
  type RequestPlanChangesInput,
  integrationBranch,
} from '@factory/domain';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ArtifactStore } from './artifacts.js';
import { inspectSpool } from '@factory/harness';
import { openBlockerItem, raiseCap, replaceBlocker } from './blocker-approvals.js';
import { clarificationCapHolder, continueAfterAnswers, grantRounds } from './clarification.js';
import { applyCleanupDecision, checkCleanupAnswersOf } from './cleanup.js';
import {
  coordinatesOf,
  ciFailedHolder,
  label as pullRequestLabel,
  requireFailedChecks,
  requiredChecksOf,
  recordReopened,
  requireClosedPullRequests,
  approveMerge,
  retryMerge,
} from './merge-approval.js';
import { requestPullRequestChanges, reworkFailedChecks } from './pr-feedback.js';
import { describeGitHubFailure, type GitHubFailure, type GitHubPort } from '@factory/github';
import { currentSpec } from './criteria.js';
import {
  changeJob,
  readJobState,
  stepTask,
  stepWorktree,
  type JobState,
  type StageRunStepper,
} from './engine.js';
import { ApiFailure } from './errors.js';
import { startContractJob, type CreateJobIn } from './contract-job.js';
import { decideIssueJob, intakeOfItem } from './issue-intake.js';
import { parseProcess } from './execution.js';
import { openQuestionItem } from './questions.js';
import { recheckHeldRepository, startRecheckedRepositories } from './recheck.js';
import { stopIfAlive, worktreeStatus } from './recovery.js';
import { requireWorktree } from './worktree.js';
import { latestArtifact, openPlanItem, queueNextStage, startReplan } from './plan-approval.js';
import { cancelPlanTasks, persistPlanTasks, planContextOf, repositoriesOf } from './plans.js';
import { grantReplanIn, latestStageRun, requestReplanIn } from './replan.js';
import { applySpecChangeDecision, grantRespecificationIn } from './spec-route.js';
import { stageIdOfTask } from './task-stage.js';

/** An item of a Job: every kind but `issue_job` (#112). */
type ApprovalRow = JobApprovalRow;
/** Any item, an `issue_job` item (no Job yet) included. */
type AnyApprovalRow = typeof schema.approvals.$inferSelect;
type Decider = (
  item: ApprovalRow,
  input: DecideInput,
  actor: string,
) => Approval | Promise<Approval>;

/** A workflow run `rerun_checks` re-ran the failed jobs of, as its event says. */
interface RequestedRerun {
  pullRequest: string;
  headSha: string;
  workflowRunId: number;
  workflow: string;
  checks: string[];
}

/** Between an item's own reason and what the factory last reported on it. */
const REPORT_SEPARATOR = ' Last attempt: ';

const REFUSAL_STATUS: Readonly<Record<InboxRefusal['code'], 400 | 403 | 409>> = {
  actor_not_allowed: 403,
  item_not_open: 409,
  version_conflict: 409,
  subject_mismatch: 409,
  unknown_option: 400,
};

const ANSWER_STATUS: Readonly<Record<AnswerRefusal['code'], 400>> = {
  answer_missing: 400,
  unknown_question: 400,
  invalid_answer: 400,
};

const PLAN_CHANGE_STATUS: Readonly<Record<PlanChangeRefusal['code'], 400 | 409>> = {
  feedback_required: 400,
  replan_limit_reached: 409,
};

export class InboxService {
  constructor(
    private readonly db: FactoryDb,
    private readonly artifacts: ArtifactStore,
    /** Called after every committed change (wakes the outbox and the schedulers). */
    private readonly onCommit: () => void,
    /** The configured Harness's billing, for the estimate; `null` when it has none. */
    private readonly billing: Billing | null,
    /** The Job cancel operation (`JobService.cancel`), for a Blocker Approval's "cancel the Job". */
    private readonly cancelJob: (jobId: string, input: CancelJobInput) => Promise<unknown> = () =>
      Promise.reject(new Error('no cancel operation configured')),
    /** GitHub, for `rerun_checks` (#61) and `reopen_pr` (#64); `null` without one. */
    private readonly github: Pick<
      GitHubPort,
      'listCheckRuns' | 'listWorkflowRuns' | 'rerunFailedJobs' | 'reopenPullRequest'
    > | null = null,
    /** Job creation in a transaction, for a contract step's follow-up Job (#110). */
    private readonly createJob: CreateJobIn = () => {
      throw new Error('no Job creation configured');
    },
  ) {}

  /** Open items not deferred, oldest first; `all` lists every item. */
  list(opts: { all: boolean }): Approval[] {
    const rows = this.db
      .select()
      .from(schema.approvals)
      .where(
        opts.all
          ? undefined
          : and(eq(schema.approvals.state, 'open'), eq(schema.approvals.deferred, false)),
      )
      .orderBy(asc(schema.approvals.createdAt), asc(sql`"approvals"."rowid"`))
      .all();
    return rows.map((r) => this.toApproval(r));
  }

  get(id: string): Approval {
    return this.toApproval(requireAnyItem(this.db, id));
  }

  /** The Job's audit log, oldest first (cap raises by Blocker Approvals, ADR-0026). */
  audit(jobId: string): AuditEntry[] {
    requireJob(this.db, jobId);
    return this.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.jobId, jobId))
      .orderBy(asc(schema.auditLog.ts), asc(sql`"audit_log"."rowid"`))
      .all()
      .map((r) =>
        AuditEntrySchema.parse({
          id: r.id,
          ts: r.ts,
          actor: r.actor,
          action: r.action,
          target: r.target,
          before: JSON.parse(r.beforeJson) as unknown,
          after: JSON.parse(r.afterJson) as unknown,
          policyRef: r.policyRef,
          correlationId: r.correlationId,
        }),
      );
  }

  /** Decides an item, refused unless it names the open item's version and subject. */
  async decide(id: string, input: DecideInput, actor: string): Promise<Approval> {
    const item = requireAnyItem(this.db, id);
    const kind = ApprovalKindSchema.parse(item.kind);
    if (kind !== 'blocker' && input.grant !== undefined) {
      throw new ApiFailure(400, 'invalid_grant', `a ${kind} item takes no grant size`);
    }
    if (kind === 'issue_job') return this.decideIssueJob(item, input, actor);
    return this.deciders[kind](jobBound(item), input, actor);
  }

  /**
   * An `issue_job` item (#112, ADR-0072): `start_job` creates the Job from
   * the issue, in the decision's transaction, by the human who decided;
   * `decline` creates none. Either way the issue is never offered again.
   */
  private decideIssueJob(item: AnyApprovalRow, input: DecideInput, actor: string): Approval {
    this.db.transaction(
      (tx) => {
        const row = requireAnyItem(tx, item.id);
        refuseUnless(row, { actor, ...input });
        const jobId = decideIssueJob(tx, {
          approvalId: row.id,
          option: IntakeItemOptionSchema.parse(input.option),
          actor,
          createJob: this.createJob,
        });
        // The item is now the Job's: it links the Job to the decision that started it.
        markDecided(tx, { ...row, jobId: jobId ?? null }, actor, {
          option: input.option,
          comment: input.comment ?? null,
          ...(jobId === undefined ? {} : { jobId }),
        });
      },
      { behavior: 'immediate' },
    );
    this.onCommit();
    return this.get(item.id);
  }

  /** How each kind of item of a Job is decided (`issue_job` has no Job yet: `decideIssueJob`). */
  private readonly deciders: Readonly<Record<Exclude<ApprovalKind, 'issue_job'>, Decider>> = {
    blocker: (item, input, actor) => this.decideBlocker(item, input, actor),
    question: (item, input, actor) => {
      if (input.option === 'replan') return this.replanFromItem(item, input, actor);
      throw new ApiFailure(
        409,
        'answer_required',
        'a question item is answered, not decided: POST /v1/inbox/:id/answer (factory inbox answer)',
      );
    },
    plan: (item, input, actor) => {
      this.decideOnly(item, input, actor, null, (tx, _state, step, row) => {
        if (input.option === 'request_changes') refuseReplanUnless(tx, row.jobId, input.comment);
        applyPlanDecision(tx, row, input.option, step, actor);
      });
      return this.get(item.id);
    },
    spec_change: (item, input, actor) => {
      this.decideOnly(item, input, actor, null, (tx, _state, step, row) => {
        if (input.option === 'request_changes') refuseReplanUnless(tx, row.jobId, input.comment);
        applySpecChangeDecision(
          tx,
          {
            item: row,
            option: input.option,
            comment: input.comment,
            actor,
            artifacts: this.artifacts,
            readJson: (artifactId) => this.artifacts.readJson(artifactId),
          },
          step,
        );
      });
      return this.get(item.id);
    },
    // `merge` (human_approval only, offered while the rest of the gate passes): audited, and
    // the merger merges (ADR-0038). Otherwise the only decision is to cancel the Job; under
    // never_auto the merge is the human's, on GitHub, and the poller closes the item (ADR-0037).
    merge: async (item, input, actor) => {
      // `request_changes` (comment required): Rework on the Integration Branch, the PR
      // updated in place (ADR-0039).
      if (input.option === 'request_changes') {
        const refusal = checkMergeChangeRequest(input.comment);
        if (refusal !== undefined) throw new ApiFailure(400, refusal.code, refusal.message);
        const comment = input.comment ?? '';
        this.decideOnly(item, input, actor, null, (tx, state, step, row) => {
          requestPullRequestChanges(tx, row, comment, actor, state, step);
        });
        return this.get(item.id);
      }
      if (input.option === 'merge') {
        this.decideOnly(item, input, actor, null, (tx, state, step, row) => {
          approveMerge(tx, row, actor, state, step);
        });
        return this.get(item.id);
      }
      this.decideOnly(item, input, actor, null, (tx) => {
        const job = requireJob(tx, item.jobId);
        if (TERMINAL_JOB_STATUSES.includes(JobStatusSchema.parse(job.status))) {
          throw new ApiFailure(409, 'job_terminal', `Job ${job.id} is already ${job.status}`);
        }
      });
      await this.cancelFromItem(item);
      return this.get(item.id);
    },
    // The contract step's follow-up Job (#110, ADR-0052): `start_job` creates it with the
    // decision, in one transaction; `decline` creates nothing.
    contract_job: (item, input, actor) => {
      changeJob(this.db, { jobId: item.jobId, expectedVersion: 'current', actor }, (tx) => {
        const row = requireItem(tx, item.id);
        refuseUnless(row, { actor, ...input });
        const followUpJobId =
          input.option === 'start_job'
            ? startContractJob(tx, {
                item: row,
                actor,
                readJson: (id) => this.artifacts.readJson(id),
                createJob: this.createJob,
              })
            : undefined;
        markDecided(tx, row, actor, {
          option: input.option,
          comment: input.comment ?? null,
          ...(followUpJobId === undefined ? {} : { followUpJobId }),
        });
      });
      this.onCommit();
      return Promise.resolve(this.get(item.id));
    },
    cleanup: (item, input, actor) => {
      if (item.questionsJson !== null) {
        throw new ApiFailure(
          409,
          'answer_required',
          'a cleanup Approval is decided per question: POST /v1/inbox/:id/answer (factory inbox answer <id> --answer worktrees=discard …); a question left unanswered keeps',
        );
      }
      this.decideOnly(item, input, actor, null, (tx, _state, _step, row) => {
        applyCleanupDecision(tx, row, input.option);
      });
      return this.get(item.id);
    },
  };

  /**
   * `answerQuestion` (ARCHITECTURE §8 step 3): answers each question of an
   * open `question` item (an offered option or free text) in one transaction.
   * A `cleanup` item's questions are answered here too (ADR-0043): only the
   * decision is recorded, and the cleanup worker carries it out.
   * The item is decided, its Task goes `blocked → ready` and `execution`
   * queued again, so a fresh Attempt (`cause: answer`) starts on the same Task
   * Branch with the answers in its packet. The answers are guidance only:
   * nothing here changes a scope, a cap or a policy.
   */
  answer(id: string, input: AnswerQuestionInput, actor: string): Approval {
    const any = requireAnyItem(this.db, id);
    if (any.jobId === null) {
      throw new ApiFailure(
        409,
        'decision_required',
        'this item has no questions: decide it with POST /v1/inbox/:id/decide (factory inbox decide)',
      );
    }
    const item = jobBound(any);
    changeJob(
      this.db,
      { jobId: item.jobId, expectedVersion: 'current', actor },
      (tx, state, step) => {
        const row = requireItem(tx, id);
        if (row.kind === 'cleanup' && row.questionsJson !== null) {
          // The cancel cleanup's questions (ADR-0043): recorded here, carried out by the worker.
          refuseUnless(row, {
            actor,
            expectedVersion: input.expectedVersion,
            subjectRef: input.subjectRef,
            option: 'answer',
          });
          checkCleanupAnswersOf(tx, row, input.answers);
          markDecided(tx, row, actor, { option: 'answer', comment: null, answers: input.answers });
          return;
        }
        if (row.kind !== 'question') {
          throw new ApiFailure(
            409,
            'not_a_question',
            `the item is a ${row.kind} item; decide it instead (POST /v1/inbox/:id/decide)`,
          );
        }
        refuseUnless(row, {
          actor,
          expectedVersion: input.expectedVersion,
          subjectRef: input.subjectRef,
          option: 'answer',
        });
        const questions = z.array(InboxQuestionSchema).parse(JSON.parse(row.questionsJson ?? '[]'));
        const refusal = checkAnswers(questions, input.answers);
        if (refusal !== undefined) {
          throw new ApiFailure(ANSWER_STATUS[refusal.code], refusal.code, refusal.message);
        }
        markDecided(tx, row, actor, { option: 'answer', comment: null, answers: input.answers });
        if (row.taskId === null && row.stageRunId !== null) {
          // A proposal Stage's Question (ADR-0071): a new Stage Run reads the answers.
          continueAfterAnswers(state, step, { itemId: id, stageRunId: row.stageRunId, actor }, tx);
          return;
        }
        const task =
          row.taskId === null
            ? undefined
            : tx.select().from(schema.tasks).where(eq(schema.tasks.id, row.taskId)).get();
        const blocker =
          task?.blockerJson == null ? undefined : BlockerSchema.parse(JSON.parse(task.blockerJson));
        if (
          task?.state !== 'blocked' ||
          blocker?.reason !== 'awaiting_human' ||
          blocker.attemptId !== row.subjectRef
        ) {
          throw new Error(`question item ${id} holds no Task waiting for its answer`);
        }
        stepTask(tx, { jobId: row.jobId, actor }, task, 'ready', {
          reason: 'answered',
          payload: { approvalId: id, answeredAttemptId: row.subjectRef },
        });
        requeueExecution(tx, state, step, `Question ${id} answered by ${actor}`, task);
      },
    );
    this.onCommit();
    return this.get(id);
  }

  /**
   * Decides a Blocker Approval (ARCHITECTURE §8.1, ADR-0026). `grant` raises
   * the Task's cap by +N (audited) and the Task goes on: Rework is readied, a
   * capped Question is opened for its answer. `retry_now` / `kill_and_retry`
   * re-check the recorded process (pid plus start time) before a Retry, and
   * never start one beside a live process. `cancel_job` decides the item, then
   * runs the Job cancel operation.
   */
  private async decideBlocker(
    item: ApprovalRow,
    input: DecideInput,
    actor: string,
  ): Promise<Approval> {
    refuseUnless(item, { actor, ...input });
    const check = checkBlockerDecision({ option: input.option, grant: input.grant });
    if (!check.ok) throw new ApiFailure(400, check.code, check.message);

    if (input.option === 'cancel_job') {
      this.decideOnly(item, input, actor, null, (tx) => {
        const job = requireJob(tx, item.jobId);
        if (TERMINAL_JOB_STATUSES.includes(JobStatusSchema.parse(job.status))) {
          throw new ApiFailure(409, 'job_terminal', `Job ${job.id} is already ${job.status}`);
        }
      });
      await this.cancelFromItem(item);
      return this.get(item.id);
    }

    if (input.option === 'replan') return this.replanFromItem(item, input, actor);

    if (input.option === 'retry_merge') {
      this.decideOnly(item, input, actor, null, (_tx, state, step) => {
        retryMerge(state, step, actor);
      });
      return this.get(item.id);
    }

    if (input.option === 'retry_check') {
      // The permission was fixed: check again (#108, ADR-0068).
      this.decideOnly(item, input, actor, null, (tx, state, step) => {
        retryWritabilityCheck(tx, { item, actor }, state, step);
      });
      return this.get(item.id);
    }

    if (input.option === 'grant_replan') {
      // The held request is a Replan's, or a re-specification's (ADR-0031).
      if (this.artifacts.get(item.subjectRef).kind === 'respec_request') {
        this.decideOnly(item, input, actor, null, (tx, _state, step) => {
          grantRespecificationIn(tx, item, actor, (id) => this.artifacts.readJson(id), step);
        });
        return this.get(item.id);
      }
      this.decideOnly(item, input, actor, null, (tx, _state, step) => {
        grantReplanIn(
          tx,
          item,
          actor,
          (artifactId) => ReplanRequestContentSchema.parse(this.artifacts.readJson(artifactId)),
          step,
        );
      });
      return this.get(item.id);
    }

    if (input.option === 'rework') {
      this.decideOnly(item, input, actor, null, (tx, state, step) => {
        // A failed check goes to the PR feedback Rework (#61); a Specification Finding to its own.
        if (ciFailedHolder(state, item) !== undefined) {
          reworkFailedChecks(tx, item, actor, state, step);
        } else {
          applyRework(tx, { item, actor }, state, step);
        }
      });
      return this.get(item.id);
    }

    if (input.option === 'rerun_checks') return this.rerunChecksFromItem(item, input, actor);

    if (input.option === 'reopen_pr') return this.reopenFromItem(item, input, actor);

    if (input.option === 'force_push_with_lease' || input.option === 'new_pr') {
      // A human chooses how a rebuilt Integration Branch is published (#65).
      const route = input.option;
      this.decideOnly(item, input, actor, null, (tx, state, step) => {
        approveIntegrationRewrite(tx, state, step, { item, route, actor });
      });
      return this.get(item.id);
    }

    if (input.option === 'adopt_rewrite') {
      // A human approves the foreign rewrite of the Integration Branch (ADR-0042).
      this.decideOnly(item, input, actor, null, (tx, state, step) => {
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
      return this.get(item.id);
    }

    if (input.option === 'grant') {
      const grant = check.grant ?? 1;
      this.decideOnly(item, input, actor, grant, (tx, state, step) => {
        // A proposal Stage past its question cap holds no Task (ADR-0071).
        const run = clarificationCapHolder(state, item);
        if (run === undefined) {
          applyGrant(tx, { item, grant, actor }, state, step);
          return;
        }
        const readJson = (id: string) => this.artifacts.readJson(id);
        grantRounds(tx, { item, run, job: state.job, grant, actor, readJson });
      });
      return this.get(item.id);
    }

    // retry_now or kill_and_retry: the process is checked (and, if asked, stopped) first.
    const { blocker } = blockedTaskOf(this.db, item);
    const attempt = this.db
      .select()
      .from(schema.attempts)
      .where(eq(schema.attempts.id, blocker.attemptId))
      .get();
    if (attempt === undefined) throw new Error(`Blocker Approval ${item.id} names no Attempt`);
    const recorded = attempt.processJson === null ? undefined : parseProcess(attempt.processJson);
    let process: RetryNowProcess =
      recorded === undefined ? 'unrecorded' : inspectSpool(recorded.spool).state;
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
    const worktree = requireWorktree(this.db, attempt.worktreeId);
    if (worktree.state === 'quarantined' && (await worktreeStatus(worktree.path)) === 'unknown') {
      throw new ApiFailure(
        409,
        'worktree_unknown',
        `the quarantined Worktree ${worktree.path} is still missing or unreadable by git, so a Retry can't run there; restore it, or cancel the Job`,
      );
    }
    this.decideOnly(item, input, actor, null, (tx, state, step) => {
      applyRetry(tx, { item, process, actor }, state, step);
    });
    // The process is gone: its spool (raw output) goes too.
    if (recorded !== undefined) rmSync(recorded.spool, { recursive: true, force: true });
    return this.get(item.id);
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
  private async rerunChecksFromItem(
    item: ApprovalRow,
    input: DecideInput,
    actor: string,
  ): Promise<Approval> {
    const failed = requireFailedChecks(this.db, readJobState(this.db, item.jobId), item);
    const github = this.github;
    if (github === null) {
      throw new ApiFailure(
        409,
        'no_github',
        'the runtime has no GitHub port to re-run checks with',
      );
    }
    const prs = [...new Map(failed.map((f) => [f.pr.id, f.pr])).values()];
    // Every read first: nothing is asked of GitHub until the whole plan is known.
    const plans: { pr: (typeof prs)[number]; plan: RerunPlan }[] = [];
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
          requiredChecks: requiredChecksOf(this.db, pr),
        }),
      });
    }
    const notRerun = plans.flatMap(({ pr, plan }) =>
      plan.notRerun.map((n) => ({ pullRequest: pullRequestLabel(pr), ...n })),
    );
    const named = notRerun.map((n) => `${n.name} (${describeNotRerun(n)})`).join(', ');
    if (plans.every(({ plan }) => plan.workflowRuns.length === 0)) {
      throw new ApiFailure(
        409,
        'nothing_to_rerun',
        `no failed check can be re-run with the factory's GitHub token${named === '' ? '' : `: ${named}`}. Re-run ${notRerun.length === 1 ? 'it' : 'them'} where ${notRerun.length === 1 ? 'it was' : 'they were'} made, rework, or cancel the Job`,
      );
    }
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
    const [first] = prs;
    if (first === undefined) throw new Error(`ci_failed item ${item.id} names no pull request`);
    const recordRerun = (tx: Tx) => {
      // A poll that read GitHub before the re-run was asked for would record the old failure
      // after it and raise a new ci_failed item: the bump makes the poller drop it, unrecorded.
      // A poll records only while `merge_approval` waits. Once it no longer does, the row may be
      // the `pull_request` Stage's, which is guarded by its version, so it is left alone.
      const holder = latestStageRun(readJobState(tx, item.jobId), 'merge_approval');
      if (holder?.state === 'waiting_human') {
        tx.update(schema.pullRequests)
          .set({ version: sql`${schema.pullRequests.version} + 1` })
          .where(
            inArray(
              schema.pullRequests.id,
              prs.map((p) => p.id),
            ),
          )
          .run();
      }
      appendEvent(tx, {
        entityKind: 'pull_request',
        entityId: first.id,
        jobId: item.jobId,
        type: 'pull_request.checks_rerun_requested',
        actor,
        payload: {
          approvalId: item.id,
          checks: requested.flatMap((r) => r.checks),
          requested,
          notRerun,
        },
      });
    };
    if (!this.decideUnlessSuperseded(item, input, actor, recordRerun)) {
      // The re-run was still asked for, so it is recorded. The poll that superseded the item may
      // have done so before GitHub was asked, and the next one may already hold an older read,
      // so the rows are bumped here too.
      this.db.transaction(recordRerun, { behavior: 'immediate' });
      this.onCommit();
    }
    return this.get(item.id);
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
  private async reopenFromItem(
    item: ApprovalRow,
    input: DecideInput,
    actor: string,
  ): Promise<Approval> {
    const closed = requireClosedPullRequests(this.db, readJobState(this.db, item.jobId), item);
    const github = this.github;
    if (github === null) {
      throw new ApiFailure(409, 'no_github', 'the runtime has no GitHub port to reopen PRs with');
    }
    const reopened: (typeof closed)[number][] = [];
    for (const pr of closed) {
      const res = await github.reopenPullRequest(coordinatesOf(pr), pr.number);
      if (!res.ok) {
        const answer = describeGitHubFailure(res.failure);
        this.reportOnItem(item, actor, {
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
    this.decideUnlessSuperseded(item, input, actor, (tx, state, step) => {
      recordReopened(tx, state, reopened, item.id, actor);
      // A Repository checked again meanwhile goes next (ADR-0068).
      startRecheckedRepositories(tx, item.jobId, step, actor);
    });
    return this.get(item.id);
  }

  /**
   * Reports on an open item what the factory could not do for its decision:
   * its `why` gains the note (replacing an earlier one), its version is bumped
   * so the human re-reads it, and the event says what happened. Its options stay.
   */
  private reportOnItem(
    item: ApprovalRow,
    actor: string,
    report: { type: string; note: string; payload: Record<string, unknown> },
  ): void {
    changeJob(this.db, { jobId: item.jobId, expectedVersion: 'current', actor }, (tx) => {
      const row = requireItem(tx, item.id);
      if (row.state !== 'open') return;
      const base = row.why.split(REPORT_SEPARATOR)[0] ?? row.why;
      bumpItem(tx, row, { why: `${base}${REPORT_SEPARATOR}${report.note}` });
      appendEvent(tx, {
        entityKind: 'approval',
        entityId: row.id,
        jobId: row.jobId,
        type: report.type,
        actor,
        payload: { ...report.payload, note: report.note },
      });
    });
    this.onCommit();
  }

  /**
   * An Inbox Item's "replan" option (a cap Blocker, or a scope change
   * Question): the item is decided and a Replan requested with the item (and
   * the comment) as feedback, in one transaction (ADR-0029). The Task it
   * holds is then affected: the carry-over cancels it, never keeps it.
   */
  private replanFromItem(item: ApprovalRow, input: DecideInput, actor: string): Approval {
    this.decideOnly(item, input, actor, null, (tx, _state, step) => {
      requestReplanIn(
        tx,
        this.artifacts,
        {
          jobId: item.jobId,
          feedback: replanFeedback(item, input.comment),
          actor,
          approvalId: item.id,
        },
        step,
      );
    });
    return this.get(item.id);
  }

  /**
   * Decides `item` in one versioned Job transaction: the version, subject and
   * option are checked again inside it, then `body` applies the decision.
   */
  private decideOnly(
    item: ApprovalRow,
    input: DecideInput,
    actor: string,
    grant: number | null,
    body: (tx: Tx, state: JobState, step: StageRunStepper, row: ApprovalRow) => void,
  ): void {
    changeJob(
      this.db,
      { jobId: item.jobId, expectedVersion: 'current', actor },
      (tx, state, step) => {
        const row = requireItem(tx, item.id);
        refuseUnless(row, { actor, ...input });
        markDecided(tx, row, actor, {
          option: input.option,
          comment: input.comment ?? null,
          ...(grant === null ? {} : { grant }),
        });
        body(tx, state, step, row);
      },
    );
    this.onCommit();
  }

  /**
   * {@link decideOnly} for a decision GitHub already carried out. `false`,
   * with nothing decided, when a poll superseded the item meanwhile: the item
   * is then returned as it now is. Any other refusal is thrown.
   */
  private decideUnlessSuperseded(
    item: ApprovalRow,
    input: DecideInput,
    actor: string,
    body: (tx: Tx, state: JobState, step: StageRunStepper) => void,
  ): boolean {
    try {
      this.decideOnly(item, input, actor, null, body);
      return true;
    } catch (err) {
      if (!(err instanceof ApiFailure) || requireItem(this.db, item.id).state !== 'superseded') {
        throw err;
      }
      return false;
    }
  }

  /** Swaps "retry now" for "kill and retry" on the item; returns its new version. */
  private offerKillAndRetry(item: ApprovalRow, actor: string): number {
    this.db.transaction(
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
    this.onCommit();
    return requireItem(this.db, item.id).version;
  }

  /** Runs the Job cancel operation at the Job's current version (re-read on a race). */
  private async cancelFromItem(item: ApprovalRow): Promise<void> {
    for (let tries = 0; ; tries++) {
      const job = requireJob(this.db, item.jobId);
      try {
        await this.cancelJob(item.jobId, {
          expectedVersion: job.version,
          reason: `cancelled from Inbox item ${item.id}`,
        });
        return;
      } catch (err) {
        const conflict = err instanceof ApiFailure && err.code === 'version_conflict';
        if (!conflict || tries >= 4) throw err;
      }
    }
  }

  defer(id: string, input: DeferInput, actor: string, deferred: boolean): Approval {
    this.db.transaction(
      (tx) => {
        const row = requireAnyItem(tx, id);
        refuseUnless(row, { actor, expectedVersion: input.expectedVersion });
        if (row.deferred === deferred) {
          throw new ApiFailure(
            409,
            deferred ? 'already_deferred' : 'not_deferred',
            `the item is ${deferred ? 'already' : 'not'} deferred`,
          );
        }
        bumpItem(tx, row, { deferred });
        appendEvent(tx, {
          entityKind: 'approval',
          entityId: id,
          ...(row.jobId === null ? {} : { jobId: row.jobId }),
          type: deferred ? 'approval.deferred' : 'approval.undeferred',
          actor,
          payload: { kind: row.kind },
        });
      },
      { behavior: 'immediate' },
    );
    this.onCommit();
    return this.get(id);
  }

  /** `approvePlan` / `rejectPlan`: decides the Job's open `plan` item. */
  decidePlan(
    jobId: string,
    option: 'approve' | 'reject',
    input: PlanDecisionInput,
    actor: string,
  ): Promise<Approval> {
    const item = this.openPlanItemOf(jobId);
    return this.decide(
      item.id,
      {
        expectedVersion: input.expectedVersion,
        subjectRef: input.planArtifactId,
        option,
        ...(input.comment === undefined ? {} : { comment: input.comment }),
      },
      actor,
    );
  }

  /**
   * `requestPlanChanges`: a Replan of the waiting Plan with the human's
   * feedback (ARCHITECTURE §4.7). Refused at `maxReplans`.
   */
  requestPlanChanges(
    jobId: string,
    input: RequestPlanChangesInput,
    actor: string,
  ): Promise<Approval> {
    const item = this.openPlanItemOf(jobId);
    return this.decide(
      item.id,
      {
        expectedVersion: input.expectedVersion,
        subjectRef: input.planArtifactId,
        option: 'request_changes',
        comment: input.feedback,
      },
      actor,
    );
  }

  /**
   * `editPlan` (a Plan Edit, not a Replan): the human's whole replacement Plan,
   * checked by the planner's validator. Invalid: refused with every issue, and
   * nothing changes (no re-prompt; the planner is not involved). Valid: a new
   * plan Artifact by `actor`, the replaced Plan's Tasks cancelled and the new
   * Plan's created, the open item `superseded` and a new one opened on the
   * same Stage Run. Returns the new item.
   */
  async editPlan(jobId: string, input: EditPlanInput, actor: string): Promise<Approval> {
    const item = this.openPlanItemOf(jobId);
    const change = {
      actor,
      expectedVersion: input.expectedVersion,
      subjectRef: input.planArtifactId,
    };
    refuseUnless(item, change);
    const parsed = PlanProposalSchema.safeParse(input.plan);
    if (!parsed.success) throw invalidPlan(schemaIssues(parsed.error));
    const plan = parsed.data;
    const issues = validatePlan(
      plan,
      await planContextOf(this.db, jobId, repositoriesOf(this.db, jobId)),
    );
    if (issues.length > 0) throw invalidPlan(issues);
    const content = this.artifacts.writeContent(plan);
    const newItemId = changeJob(this.db, { jobId, expectedVersion: 'current', actor }, (tx) => {
      const row = requireItem(tx, item.id);
      refuseUnless(row, change);
      if (row.stageRunId === null) throw new Error(`plan item ${row.id} holds no Stage Run`);
      const artifact = this.artifacts.record(tx, { jobId, kind: 'plan', content }, actor);
      // The carry-over keeps the Tasks the edit leaves unchanged and cancels the rest (ADR-0029).
      persistPlanTasks(tx, plan, {
        jobId,
        artifactId: artifact.id,
        actor,
        readPlan: (artifactId) => PlanProposalSchema.parse(this.artifacts.readJson(artifactId)),
      });
      bumpItem(tx, row, { state: 'superseded' });
      const opened = openPlanItem(tx, jobId, row.stageRunId, actor);
      appendEvent(tx, {
        entityKind: 'approval',
        entityId: row.id,
        jobId,
        type: 'approval.superseded',
        actor,
        payload: {
          kind: row.kind,
          subjectRef: row.subjectRef,
          reason: 'plan_edited',
          planArtifactId: artifact.id,
          supersededBy: opened,
        },
      });
      return opened;
    });
    this.onCommit();
    return this.get(newItemId);
  }

  /** The Job's open `plan` item, or 409 `no_open_plan_approval`. */
  private openPlanItemOf(jobId: string): ApprovalRow {
    const item = this.db
      .select()
      .from(schema.approvals)
      .where(
        and(
          eq(schema.approvals.jobId, jobId),
          eq(schema.approvals.kind, 'plan'),
          eq(schema.approvals.state, 'open'),
        ),
      )
      .get();
    if (item === undefined) {
      requireJob(this.db, jobId);
      throw new ApiFailure(
        409,
        'no_open_plan_approval',
        `Job ${jobId} has no Plan waiting for approval`,
      );
    }
    return jobBound(item);
  }

  /** The plan approval view of the Job's newest Plan (PRODUCT_SPEC §7). */
  planView(jobId: string): PlanView {
    const job = requireJob(this.db, jobId);
    const plan = latestArtifact(this.db, jobId, 'plan');
    if (plan === undefined) throw new ApiFailure(404, 'no_plan', `Job ${jobId} has no Plan yet`);
    const spec = currentSpec(this.db, jobId);
    const triage = latestArtifact(this.db, jobId, 'triage');
    const config = EffectiveConfigSchema.parse(JSON.parse(job.configSnapshotJson));
    const rows = this.db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.planArtifactId, plan.id))
      .orderBy(asc(sql`"tasks"."rowid"`))
      .all();
    // The Integration Task is the factory's, not the Plan's (ADR-0034): listed apart.
    const integrationTasks = rows
      .filter((t) => t.kind === 'integration')
      .map((t) => ({
        id: t.id,
        key: t.key,
        repositoryId: t.repositoryId,
        state: t.state,
        branch: integrationBranch(jobId),
      }));
    const tasks = rows
      .filter((t) => t.kind === 'plan')
      .map((t) => {
        const d = TaskDefinitionSchema.parse(JSON.parse(t.definitionJson));
        return {
          id: t.id,
          key: t.key,
          title: t.title,
          objective: d.objective,
          repositoryId: t.repositoryId,
          state: t.state,
          risk: d.risk,
          dependsOn: d.dependsOn,
          acceptance: d.acceptance,
          writable: d.scope.writable,
          maxAttempts: t.maxAttempts,
          maxRetries: t.maxRetries,
        };
      });
    // The contract step (#110): in the stored Plan only, never Task rows.
    const jobRepositories = this.db
      .select({ id: schema.repositories.id, name: schema.repositories.name })
      .from(schema.jobRepositories)
      .innerJoin(
        schema.repositories,
        eq(schema.repositories.id, schema.jobRepositories.repositoryId),
      )
      .where(eq(schema.jobRepositories.jobId, jobId))
      .all();
    const deferredTasks = PlanProposalSchema.parse(this.artifacts.readJson(plan.id))
      .tasks.filter((t) => t.deferred)
      .map((t) => ({
        key: t.key,
        title: t.title,
        objective: t.objective,
        repositoryId:
          jobRepositories.find((r) => r.id === t.repository || r.name === t.repository)?.id ??
          t.repository,
        dependsOn: t.dependsOn,
        acceptance: t.acceptance,
        writable: t.scope.writable,
      }));
    const repoIds = [...new Set([...tasks, ...deferredTasks].map((t) => t.repositoryId))];
    const repositories =
      repoIds.length === 0
        ? []
        : this.db
            .select({ id: schema.repositories.id, name: schema.repositories.name })
            .from(schema.repositories)
            .where(inArray(schema.repositories.id, repoIds))
            .orderBy(asc(schema.repositories.name), asc(schema.repositories.id))
            .all();
    // Who chose the Job's Repository set: a triage-chosen one of several waits for a human (ADR-0067).
    const repositorySetBy = RepositorySetBySchema.parse(job.repositorySetBy);
    const jobRepositoryCount = this.db
      .select({ id: schema.jobRepositories.repositoryId })
      .from(schema.jobRepositories)
      .where(eq(schema.jobRepositories.jobId, jobId))
      .all().length;
    const item = this.db
      .select()
      .from(schema.approvals)
      .where(and(eq(schema.approvals.kind, 'plan'), eq(schema.approvals.subjectRef, plan.id)))
      .orderBy(asc(sql`"approvals"."rowid"`))
      .all()
      .at(-1);
    const triageRisk =
      triage === undefined
        ? null
        : RiskSchema.parse(TriageProposalSchema.parse(this.artifacts.readJson(triage.id)).risk);
    const created = this.db
      .select({ actor: schema.events.actor })
      .from(schema.events)
      .where(
        and(
          eq(schema.events.entityKind, 'artifact'),
          eq(schema.events.entityId, plan.id),
          eq(schema.events.type, 'artifact.created'),
        ),
      )
      .get();
    if (created === undefined) throw new Error(`Plan ${plan.id} has no artifact.created event`);
    return {
      job: { id: job.id, title: job.title, status: job.status, version: job.version },
      planArtifactId: plan.id,
      planAuthoredBy: created.actor,
      replans: { used: job.replansUsed, max: config.maxReplans.value },
      specification: spec === undefined ? null : this.artifacts.readJson(spec.id),
      specificationArtifactId: spec?.id ?? null,
      triageRisk,
      repositories,
      repositorySetBy,
      tasks,
      integrationTasks,
      deferredTasks,
      parallel: parallelWaves(tasks),
      decisionPoints: humanDecisionPoints(
        WorkflowSnapshotSchema.parse(JSON.parse(job.workflowSnapshotJson)),
        {
          planApproval: config.planApproval.value,
          confirmRepositorySet: repositorySetBy === 'triage' && jobRepositoryCount > 1,
        },
      ),
      estimate: planEstimate(tasks, {
        maxQuestions: config.maxQuestions.value,
        billing: this.billing,
      }),
      approval: item === undefined ? null : this.toApproval(item),
    };
  }

  private toApproval(row: AnyApprovalRow): Approval {
    const job = row.jobId === null ? undefined : requireJob(this.db, row.jobId);
    // An issue_job item has no Job yet: its Repository is the issue's (#112).
    const intake = row.jobId === null ? intakeOfItem(this.db, row.id) : undefined;
    const link =
      row.jobId === null
        ? undefined
        : this.db
            .select()
            .from(schema.jobRepositories)
            .where(eq(schema.jobRepositories.jobId, row.jobId))
            .get();
    const stage =
      row.stageRunId === null
        ? undefined
        : this.db
            .select({ stageId: schema.stageRuns.stageId })
            .from(schema.stageRuns)
            .where(eq(schema.stageRuns.id, row.stageRunId))
            .get();
    return ApprovalSchema.parse({
      id: row.id,
      jobId: row.jobId,
      jobTitle: job?.title ?? null,
      projectId: job?.projectId ?? intake?.projectId ?? '',
      repositoryId: link?.repositoryId ?? intake?.repositoryId ?? '',
      taskId: row.taskId,
      stageId: stage?.stageId ?? null,
      kind: row.kind,
      subjectRef: row.subjectRef,
      question: row.question,
      questions: row.questionsJson === null ? null : (JSON.parse(row.questionsJson) as unknown),
      why: row.why,
      options: ApprovalOptionSchema.array().parse(JSON.parse(row.optionsJson)),
      recommended: row.recommended,
      evidence: JSON.parse(row.evidenceJson) as unknown,
      state: row.state,
      deferred: row.deferred,
      requestedBy: row.requestedBy,
      decidedBy: row.decidedBy,
      decidedAt: row.decidedAt,
      decision: row.decisionJson === null ? null : (JSON.parse(row.decisionJson) as unknown),
      expiresPolicy: row.expiresPolicy,
      version: row.version,
      createdAt: row.createdAt,
    } satisfies Record<keyof Approval, unknown>);
  }
}

/**
 * Approve: `plan_approval` succeeds and the next Stage (execution) is queued.
 * Reject: it ends `rejected`, so the Job is `rejected`; the Plan's Tasks that
 * never ran are cancelled, and every Artifact is kept.
 * Request changes: a Replan (`startReplan`); the cap was checked first.
 */
function applyPlanDecision(
  tx: Tx,
  item: ApprovalRow,
  option: string,
  step: StageRunStepper,
  actor: string,
): void {
  const run =
    item.stageRunId === null
      ? undefined
      : tx.select().from(schema.stageRuns).where(eq(schema.stageRuns.id, item.stageRunId)).get();
  if (run?.state !== 'waiting_human') {
    throw new Error(`plan item ${item.id} holds no waiting Stage Run`);
  }
  if (option === 'approve') {
    step(run, 'succeeded', { reason: `Plan ${item.subjectRef} approved by ${actor}` });
    queueNextStage(tx, item.jobId, step, run.position, actor);
    return;
  }
  if (option === 'request_changes') {
    startReplan(
      tx,
      { jobId: item.jobId, run, planArtifactId: item.subjectRef, approvalId: item.id },
      step,
      actor,
    );
    return;
  }
  step(run, 'rejected', { reason: `Plan ${item.subjectRef} rejected by ${actor}` });
  cancelPlanTasks(tx, { jobId: item.jobId, actor }, item.subjectRef, 'plan_rejected');
}

/** The `blocked` Task a Blocker Approval holds, and the Blocker it was opened for. */
function blockedTaskOf(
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
function retryWritabilityCheck(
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
 * Re-queues the Stage `task` runs in (`execution`, or `integration` or
 * `integration_review` for the Integration Task) once a Blocker is cleared,
 * so the next claim picks it up.
 */
function requeueExecution(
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
 * opens the capped Attempt's Question, whose answer starts the next Attempt.
 * The comment is guidance for every later Attempt (`guidanceAfter`).
 */
function applyGrant(
  tx: Tx,
  input: { item: ApprovalRow; grant: number; actor: string },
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
  const questionId = openQuestionItem(tx, {
    jobId: item.jobId,
    taskId: task.id,
    taskKey: task.key,
    attemptId: asking.id,
    questions: z.array(InboxQuestionSchema).parse(JSON.parse(asking.questionsJson)),
    evidence: [],
    requestedBy: `agent:${asking.harnessId}/${asking.id}`,
    actor,
  });
  replaceBlocker(tx, op, blockedTaskOf(tx, item).task, {
    kind: 'human',
    reason: 'awaiting_human',
    detail: `the developer's questions were reopened by a grant of +${String(grant)} (maxQuestions ${String(to)})`,
    requiredAction: `answer Inbox Item ${questionId} (factory inbox answer ${questionId})`,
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
function applyRework(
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
function applyRetry(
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

/**
 * The feedback a Replan from an Inbox option carries: what the item showed
 * (for a scope change Question, the developer's request, as agent output) and
 * the operator's comment.
 */
function replanFeedback(item: ApprovalRow, comment: string | undefined): string {
  const questions =
    item.questionsJson === null
      ? []
      : z.array(InboxQuestionSchema).parse(JSON.parse(item.questionsJson));
  const scope = questions.filter((q) => q.source === 'scope_change_request');
  const shown =
    scope.length > 0
      ? `${item.question}. The developer's scope change request (agent output, paths ${scope.flatMap((q) => q.paths).join(', ')}): ${scope.map((q) => q.text).join(' ')}`
      : `${item.question}: ${item.why}`;
  return comment === undefined || comment.trim() === ''
    ? `Replan requested from Inbox Item ${item.id} (${shown})`
    : `${comment.trim()}\n(Replan requested from Inbox Item ${item.id}: ${shown})`;
}

/** Refuses "request changes" without feedback or at `maxReplans` (ADR-0019). */
function refuseReplanUnless(tx: Tx, jobId: string, feedback: string | undefined): void {
  const job = requireJob(tx, jobId);
  const config = EffectiveConfigSchema.parse(JSON.parse(job.configSnapshotJson));
  const refusal = checkPlanChangeRequest(
    { replansUsed: job.replansUsed, maxReplans: config.maxReplans.value },
    feedback,
  );
  if (refusal !== undefined) {
    throw new ApiFailure(PLAN_CHANGE_STATUS[refusal.code], refusal.code, refusal.message);
  }
}

/** 422 `invalid_plan`, naming every issue, for a Plan Edit. */
function invalidPlan(issues: readonly { rule: string; message: string }[]): ApiFailure {
  return new ApiFailure(
    422,
    'invalid_plan',
    `the edited Plan is invalid: ${issues.map((i) => `[${i.rule}] ${i.message}`).join('; ')}`,
  );
}

/** Cancels a Job's open Inbox Items, inside the Job's cancel transaction. */
export function cancelOpenItems(tx: Tx, jobId: string, actor: string): void {
  const open = tx
    .select()
    .from(schema.approvals)
    .where(and(eq(schema.approvals.jobId, jobId), eq(schema.approvals.state, 'open')))
    .all();
  for (const row of open) {
    bumpItem(tx, row, { state: 'cancelled' });
    appendEvent(tx, {
      entityKind: 'approval',
      entityId: row.id,
      jobId,
      type: 'approval.cancelled',
      actor,
      payload: { kind: row.kind, reason: 'job_cancelled' },
    });
  }
}

function refuseUnless(
  row: AnyApprovalRow,
  change: { actor: string; expectedVersion: number; subjectRef?: string; option?: string },
): void {
  const refusal = checkInboxChange(
    {
      state: ApprovalSchema.shape.state.parse(row.state),
      version: row.version,
      subjectRef: row.subjectRef,
      options: ApprovalOptionSchema.array().parse(JSON.parse(row.optionsJson)),
    },
    change,
  );
  if (refusal !== undefined) {
    throw new ApiFailure(REFUSAL_STATUS[refusal.code], refusal.code, refusal.message);
  }
}

/**
 * Marks the open item `row` decided by `actor`, with its `approval.decided`
 * event. `row.jobId` is stored with it: for an `issue_job` item, the Job its
 * decision just created.
 */
function markDecided(
  tx: Tx,
  row: AnyApprovalRow,
  actor: string,
  input: z.input<typeof InboxDecisionSchema>,
): void {
  const decision = InboxDecisionSchema.parse(input);
  bumpItem(tx, row, {
    jobId: row.jobId,
    state: 'decided',
    decidedBy: actor,
    decidedAt: new Date().toISOString(),
    decisionJson: JSON.stringify(decision),
  });
  appendEvent(tx, {
    entityKind: 'approval',
    entityId: row.id,
    ...(row.jobId === null ? {} : { jobId: row.jobId }),
    type: 'approval.decided',
    actor,
    payload: { kind: row.kind, subjectRef: row.subjectRef, ...decision },
  });
}

/** Updates the item, guarded by its version, and bumps it. */
function bumpItem(
  tx: Tx,
  row: AnyApprovalRow,
  values: Partial<typeof schema.approvals.$inferInsert>,
): void {
  const updated = tx
    .update(schema.approvals)
    .set({ ...values, version: sql`${schema.approvals.version} + 1` })
    .where(and(eq(schema.approvals.id, row.id), eq(schema.approvals.version, row.version)))
    .run();
  if (updated.changes !== 1) throw new Error(`Inbox Item ${row.id} changed under its own update`);
}

function requireAnyItem(db: FactoryDb | Tx, id: string): AnyApprovalRow {
  const row = db.select().from(schema.approvals).where(eq(schema.approvals.id, id)).get();
  if (row === undefined) throw new ApiFailure(404, 'item_not_found', `no Inbox Item ${id}`);
  return row;
}

/** An item of a Job (never an `issue_job` item). */
function requireItem(db: FactoryDb | Tx, id: string): ApprovalRow {
  return jobBound(requireAnyItem(db, id));
}

function requireJob(db: FactoryDb | Tx, id: string): typeof schema.jobs.$inferSelect {
  const job = db.select().from(schema.jobs).where(eq(schema.jobs.id, id)).get();
  if (job === undefined) throw new ApiFailure(404, 'job_not_found', `no Job ${id}`);
  return job;
}
