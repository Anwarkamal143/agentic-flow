/**
 * The Inbox (PRODUCT_SPEC §10, ADR-0016): Inbox Items, their versioned
 * decisions, defer and undefer, `answerQuestion` (ADR-0023), and the plan operations `approvePlan`,
 * `rejectPlan`, `requestPlanChanges` and `editPlan` (ADR-0019) with the plan
 * approval view. Every decision names the item's version and subject, and only
 * a human actor decides.
 */
import { appendEvent, jobBound, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  ApprovalKindSchema,
  ApprovalOptionSchema,
  ApprovalSchema,
  AuditEntrySchema,
  checkAnswers,
  InboxQuestionSchema,
  checkPlanChangeRequest,
  checkMergeChangeRequest,
  EffectiveConfigSchema,
  humanDecisionPoints,
  RepositorySetBySchema,
  IntakeItemOptionSchema,
  parallelWaves,
  planEstimate,
  PlanProposalSchema,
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
  type CancelJobInput,
  type Billing,
  type DecideInput,
  type DeferInput,
  type EditPlanInput,
  type PlanChangeRefusal,
  type PlanDecisionInput,
  type PlanView,
  type RequestPlanChangesInput,
  integrationBranch,
} from '@factory/domain';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ArtifactStore } from './artifacts.js';
import { BlockerDecisions, type BlockerGitHub } from './blocker-decisions.js';
import { continueAfterAnswers } from './clarification.js';
import { applyCleanupDecision, checkCleanupAnswersOf } from './cleanup.js';
import { approveMerge } from './merge-approval.js';
import { requestPullRequestChanges } from './pr-feedback.js';
import { currentSpec } from './criteria.js';
import { changeJob, type StageRunStepper } from './engine.js';
import { ApiFailure } from './errors.js';
import type { SecretScanDeps } from './secret-scan.js';
import {
  bumpItem,
  ItemDecisions,
  markDecided,
  refuseUnless,
  shownSubject,
  requireAnyItem,
  requireItem,
  requireJob,
  type AnyApprovalRow,
  type ApprovalRow,
} from './inbox-items.js';
import { budgetProject, decideBudget } from './budgets.js';
import type { Clock } from './clock.js';
import { startContractJob, type CreateJobIn } from './contract-job.js';
import { decideIssueJob, intakeOfItem } from './issue-intake.js';
import { latestArtifact, openPlanItem, queueNextStage, startReplan } from './plan-approval.js';
import { cancelPlanTasks, persistPlanTasks, planContextOf, repositoriesOf } from './plans.js';
import { applyScopeDecision, scopeRequestView } from './scope-changes.js';
import { applySpecChangeDecision } from './spec-route.js';
import { continueOnceDecided, supersedeItemsOf } from './waiting-decisions.js';
import { refusePaused } from './restore-hold.js';

type Decider = (
  item: ApprovalRow,
  input: DecideInput,
  actor: string,
) => Approval | Promise<Approval>;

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
  private readonly decisions: ItemDecisions;
  private readonly blockers: BlockerDecisions;

  constructor(
    private readonly db: FactoryDb,
    private readonly artifacts: ArtifactStore,
    /** Called after every committed change (wakes the outbox and the schedulers). */
    private readonly onCommit: () => void,
    /** The configured Harness's billing, for the estimate; `null` when it has none. */
    private readonly billing: Billing | null,
    /** The Job cancel operation (`JobService.cancel`), for a Blocker Approval's "cancel the Job". */
    cancelJob: (jobId: string, input: CancelJobInput) => Promise<unknown>,
    /** GitHub, for a Blocker Approval's `rerun_checks` and `reopen_pr`; `null` without one. */
    github: BlockerGitHub | null,
    /** Job creation in a transaction, for a contract step's follow-up Job (#110). */
    private readonly createJob: CreateJobIn,
    /** The secret-scan Gate, for a Blocker Approval's `rebuild` (ADR-0089). */
    scan: SecretScanDeps,
    /** The clock of Budget periods (ADR-0091). */
    private readonly clock: Clock,
  ) {
    this.decisions = new ItemDecisions(db, artifacts, onCommit, cancelJob);
    this.blockers = new BlockerDecisions(this.decisions, github, scan);
  }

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
    // Before anything else: some decisions ask GitHub first. A Budget's only adds to a limit.
    if (kind !== 'budget') refusePaused(this.db, item.jobId);
    if (kind !== 'blocker' && input.grant !== undefined) {
      throw new ApiFailure(400, 'invalid_grant', `a ${kind} item takes no grant size`);
    }
    if (kind !== 'budget' && input.amount !== undefined) {
      throw new ApiFailure(400, 'invalid_amount', `a ${kind} item takes no amount`);
    }
    if (
      kind !== 'scope_change' &&
      (input.paths !== undefined || input.sensitivePaths !== undefined)
    ) {
      throw new ApiFailure(400, 'paths_not_taken', `a ${kind} item takes no paths`);
    }
    if (kind === 'budget') {
      this.db.transaction(
        (tx) => {
          decideBudget(tx, requireAnyItem(tx, id), input, { actor, now: this.clock.now() });
        },
        { behavior: 'immediate' },
      );
      this.onCommit();
      return this.get(id);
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

  /**
   * A `scope_change` item (ADR-0081): a grant or a rejection is a decision its
   * Task may still wait on others for. A Replan closes the Attempt's Question too.
   */
  private decideScopeChange(item: ApprovalRow, input: DecideInput, actor: string): Approval {
    if (input.option === 'replan') {
      if (input.paths !== undefined || input.sensitivePaths !== undefined) {
        throw new ApiFailure(400, 'paths_not_taken', 'a Replan takes no paths: it grants none');
      }
      this.decisions.replan(item, input, actor, (tx) => {
        supersedeItemsOf(tx, { jobId: item.jobId, actor }, item.subjectRef);
      });
      return this.get(item.id);
    }
    changeJob(
      this.db,
      { jobId: item.jobId, expectedVersion: 'current', actor },
      (tx, state, step) => {
        const row = requireItem(tx, item.id);
        refuseUnless(row, { actor, ...input });
        const granted = applyScopeDecision(tx, this.artifacts, row, input, actor);
        markDecided(tx, row, actor, {
          option: input.option,
          comment: input.comment ?? null,
          ...(granted === null ? {} : { granted }),
        });
        continueOnceDecided(tx, state, step, row, actor);
      },
    );
    this.onCommit();
    return this.get(item.id);
  }

  /** How each kind of item of a Job is decided (`issue_job` and `budget` need none: see `decide`). */
  private readonly deciders: Readonly<
    Record<Exclude<ApprovalKind, 'issue_job' | 'budget'>, Decider>
  > = {
    blocker: async (item, input, actor) => {
      await this.blockers.decide(item, input, actor);
      return this.get(item.id);
    },
    question: (item, input, actor) => {
      if (input.option === 'replan') {
        this.decisions.replan(item, input, actor);
        return this.get(item.id);
      }
      throw new ApiFailure(
        409,
        'answer_required',
        'a question item is answered, not decided: POST /v1/inbox/:id/answer (factory inbox answer)',
      );
    },
    scope_change: (item, input, actor) => this.decideScopeChange(item, input, actor),
    plan: (item, input, actor) => {
      this.decisions.decideOnly(item, input, actor, null, (tx, _state, step, row) => {
        if (input.option === 'request_changes') refuseReplanUnless(tx, row.jobId, input.comment);
        applyPlanDecision(tx, row, input.option, step, actor);
      });
      return this.get(item.id);
    },
    spec_change: (item, input, actor) => {
      this.decisions.decideOnly(item, input, actor, null, (tx, _state, step, row) => {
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
        this.decisions.decideOnly(item, input, actor, null, (tx, state, step, row) => {
          requestPullRequestChanges(tx, row, comment, actor, state, step);
        });
        return this.get(item.id);
      }
      if (input.option === 'merge') {
        this.decisions.decideOnly(item, input, actor, null, (tx, state, step, row) => {
          approveMerge(tx, row, actor, state, step);
        });
        return this.get(item.id);
      }
      await this.decisions.cancelJobOf(item, input, actor);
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
      this.decisions.decideOnly(item, input, actor, null, (tx, _state, _step, row) => {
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
   * The item is decided. Once nothing else its Attempt asked is left to decide,
   * its Task goes `blocked → ready` and `execution` queued again, so a fresh Attempt (`cause: answer`) starts on the same Task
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
        continueOnceDecided(tx, state, step, row, actor);
      },
    );
    this.onCommit();
    return this.get(id);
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
      projectId: job?.projectId ?? intake?.projectId ?? budgetProject(this.db, row) ?? '',
      repositoryId: link?.repositoryId ?? intake?.repositoryId ?? '',
      taskId: row.taskId,
      stageId: stage?.stageId ?? null,
      kind: row.kind,
      subjectRef: shownSubject(row),
      question: row.question,
      questions: row.questionsJson === null ? null : (JSON.parse(row.questionsJson) as unknown),
      why: row.why,
      options: ApprovalOptionSchema.array().parse(JSON.parse(row.optionsJson)),
      recommended: row.recommended,
      scopeRequest:
        row.scopeRequestJson === null
          ? null
          : scopeRequestView(this.db, this.artifacts, jobBound(row)),
      rebuild: row.rebuildJson === null ? null : (JSON.parse(row.rebuildJson) as unknown),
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
