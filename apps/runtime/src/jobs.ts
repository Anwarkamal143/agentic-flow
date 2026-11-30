/**
 * Jobs: creation (intake), reads, and the explicit operations on them. The
 * API never exposes a generic "set state" (ARCHITECTURE §4.5).
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  AttemptSchema,
  chooseProject,
  BlockerSchema,
  evidenceSource,
  ReviewSchema,
  type Review,
  WorktreeSchema,
  type Attempt,
  type Worktree,
  canTransitionStageRun,
  currentStageOf,
  DeliveryOrderSchema,
  EffectiveConfigSchema,
  featureRecipe,
  FEATURE_RECIPE,
  type FeatureRecipeVersion,
  JobStatusSchema,
  JobTypeSchema,
  resolveMergePolicy,
  MergePolicySchema,
  RepositorySetBySchema,
  type RepositorySetBy,
  StageFailureSchema,
  StageIdSchema,
  StageRunStateSchema,
  TaskDefinitionSchema,
  TaskKindSchema,
  TaskCancelReasonSchema,
  TaskStateSchema,
  TERMINAL_JOB_STATUSES,
  WorkflowSnapshotSchema,
  type AcceptanceCriterion,
  type CancelJobInput,
  type ResumeJobInput,
  type CreateJobInput,
  type RequestReplanInput,
  type Job,
  type JobRepository,
  type JobSummary,
  type StageRun,
  type Task,
  type WorkflowSnapshot,
  type PullRequestRecord,
  SourceIssueSchema,
  type SourceIssue,
  type ScopeGrant,
} from '@factory/domain';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { pullRequestsOf } from './pull-request.js';
import { changeJob, changeJobIn, readJobState, stepTask, type JobState } from './engine.js';
import { recordAudit } from './audit.js';
import { ApiFailure } from './errors.js';
import { attemptFindings } from './findings.js';
import type { ArtifactStore } from './artifacts.js';
import { openCleanupItem } from './cleanup.js';
import { currentCriteria } from './criteria.js';
import { cancelOpenItems } from './inbox.js';
import { requestReplanIn } from './replan.js';
import { newId } from './ids.js';
import { resolveProjectConfig } from './effective-config.js';
import { endPause, pausedByRestore } from './restore-hold.js';
import { grantsOf } from './scope-grants.js';
import { setupRunsOfAttempts } from './setup.js';

const OPERATOR = 'user:local';

/** What `requestReplan` returns: the Job, and the Replan cap Approval when one holds the request. */
export interface ReplanResult {
  job: Job;
  capApprovalId?: string;
}

export class JobService {
  constructor(
    private readonly db: FactoryDb,
    /** Called after every committed change, so the outbox publishes promptly. */
    private readonly onCommit: () => void = () => undefined,
    /**
     * Stops a cancelled Job's work in flight (its Harness Run or verification
     * command, by process group) and records it; settles once that is done.
     */
    private readonly stopWork: (jobId: string) => Promise<void> = () => Promise.resolve(),
    /** Where a Replan request is stored (`requestReplan`); none: Replans can't be requested. */
    private readonly artifacts?: ArtifactStore,
    /**
     * The `feature` Recipe version new Jobs freeze: the current one, unless a
     * test pinned an earlier one (`FACTORY_TEST_RECIPE_VERSION`, ADR-0034).
     */
    private readonly recipeVersion: FeatureRecipeVersion = FEATURE_RECIPE.recipeVersion as FeatureRecipeVersion,
  ) {}

  /**
   * `requestReplan` (ARCHITECTURE §4.7, ADR-0029): the operator asks for a
   * Replan of a Job in execution, with feedback for the planner. Under
   * `maxReplans` it is counted and `replan_requested` set (no Task or Rework
   * is dispatched from then on; planning starts once no Attempt is in
   * flight); at the cap a `replan_cap_reached` Blocker Approval holds it.
   */
  requestReplan(id: string, input: RequestReplanInput): ReplanResult {
    const artifacts = this.artifacts;
    if (artifacts === undefined) throw new Error('no Artifact store configured');
    const outcome = changeJob(
      this.db,
      { jobId: id, expectedVersion: input.expectedVersion, actor: OPERATOR },
      (tx, _state, step) =>
        requestReplanIn(
          tx,
          artifacts,
          { jobId: id, feedback: input.feedback, actor: OPERATOR, approvalId: null },
          step,
        ),
    );
    this.onCommit();
    return {
      job: this.get(id),
      ...(outcome.kind === 'capped' ? { capApprovalId: outcome.approvalId } : {}),
    };
  }

  /**
   * Intake: records the Job with its frozen Workflow Snapshot and Effective
   * Configuration, completes `intake`, and queues `triage`. One transaction.
   */
  create(input: CreateJobInput): Job {
    const id = this.db.transaction((tx) => this.createIn(tx, input), { behavior: 'immediate' });
    this.onCommit();
    return this.get(id);
  }

  /**
   * {@link create} inside the caller's transaction, returning the new Job's id.
   * A contract step's follow-up Job (#110) is created by the human who
   * approved it, and names the Job it follows up. A Job from a GitHub issue
   * (#112) is linked to it.
   */
  createIn(
    tx: Tx,
    input: CreateJobInput,
    opts: { actor: string; followUpOf?: string; sourceIssue?: SourceIssue } = { actor: OPERATOR },
  ): string {
    const actor = opts.actor;
    const { project, repos, setBy } = jobTarget(tx, input);
    // A set triage chooses may be any of the Project's Repositories (ADR-0067).
    const candidates =
      setBy === 'triage'
        ? tx
            .select()
            .from(schema.repositories)
            .where(eq(schema.repositories.projectId, project.id))
            .all()
        : repos;

    // Copies, never references: later edits to the Recipe or config can't reach the Job.
    const snapshot: WorkflowSnapshot = WorkflowSnapshotSchema.parse(
      structuredClone(featureRecipe(this.recipeVersion)),
    );
    // The Job's Merge Policy override must be at least as strict as every Repository's
    // it may touch: for a set triage chooses, every one of the Project's.
    for (const repo of candidates) {
      const mergePolicy = resolveMergePolicy(
        MergePolicySchema.parse(repo.mergePolicy),
        input.mergePolicy,
      );
      if (!mergePolicy.ok) throw new ApiFailure(409, mergePolicy.code, mergePolicy.message);
    }
    // Every Repository of the Project gets a section, frozen like the rest: a later
    // config or profile change can't reach this Job (ADR-0047, ADR-0049).
    const resolution = resolveProjectConfig(tx, project, {
      concurrency: input.concurrency,
      mergePolicy: input.mergePolicy,
    });
    if (!resolution.ok) throw new ApiFailure(409, resolution.code, resolution.message);
    const effectiveConfig = resolution.config;
    const jobId = newId('job');
    const now = new Date().toISOString();
    tx.insert(schema.jobs)
      .values({
        id: jobId,
        projectId: project.id,
        title: input.title,
        description: input.description,
        type: JobTypeSchema.enum.feature,
        priority: 'normal',
        status: JobStatusSchema.enum.draft,
        workflowSnapshotJson: JSON.stringify(snapshot),
        configSnapshotJson: JSON.stringify(effectiveConfig),
        createdBy: actor,
        createdAt: now,
        version: 0,
        repositorySetBy: setBy,
        sourceIssueJson: opts.sourceIssue === undefined ? null : JSON.stringify(opts.sourceIssue),
      })
      .run();
    for (const repo of repos) {
      tx.insert(schema.jobRepositories).values({ jobId, repositoryId: repo.id }).run();
    }
    tx.insert(schema.stageRuns)
      .values(
        snapshot.stages.map((stage, position) => {
          // Intake is this request itself: done once the Job record exists.
          const intake = stage.id === 'intake';
          return {
            id: newId('stg'),
            jobId,
            stageId: stage.id,
            position,
            state: intake ? 'succeeded' : 'pending',
            attempt: 1,
            startedAt: intake ? now : null,
            finishedAt: intake ? now : null,
            version: 0,
          };
        }),
      )
      .run();
    appendEvent(tx, {
      entityKind: 'job',
      entityId: jobId,
      jobId,
      type: 'job.created',
      actor,
      payload: {
        ...(opts.followUpOf === undefined ? {} : { followUpOf: opts.followUpOf }),
        ...(opts.sourceIssue === undefined ? {} : { sourceIssue: opts.sourceIssue }),
        projectId: project.id,
        // The first by name, as before multi-repo Jobs; `repositoryIds` lists them all.
        repositoryId: repos[0]?.id,
        repositoryIds: repos.map((r) => r.id),
        repositorySetBy: setBy,
        title: input.title,
        recipe: { id: snapshot.recipeId, version: snapshot.recipeVersion },
      },
    });
    changeJobIn(tx, { jobId, expectedVersion: 'current', actor }, (_, state, step) => {
      const next = state.stageRuns.find((r) => r.state === 'pending');
      if (next !== undefined) step(next, 'queued');
    });
    return jobId;
  }

  get(id: string): Job {
    const state = readJobState(this.db, id);
    return {
      ...toJob(state, this.repositoriesOf([id]).get(id) ?? []),
      pausedByRestore: pausedByRestore(this.db, id),
    };
  }

  list(): JobSummary[] {
    const rows = this.db.select().from(schema.jobs).orderBy(desc(schema.jobs.createdAt)).all();
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const runs = this.db
      .select()
      .from(schema.stageRuns)
      .where(inArray(schema.stageRuns.jobId, ids))
      .orderBy(asc(schema.stageRuns.position), asc(schema.stageRuns.attempt))
      .all();
    const repos = this.repositoriesOf(ids);
    return rows.map((job) =>
      toSummary(
        { job, stageRuns: runs.filter((r) => r.jobId === job.id) },
        repos.get(job.id) ?? [],
      ),
    );
  }

  /**
   * Cancels a Job that the caller saw at `expectedVersion` (PRODUCT_SPEC §12).
   * One versioned transaction cancels every unfinished Stage Run, running ones
   * included, and the Tasks not in flight. Then the work in flight is stopped:
   * its process group gets SIGTERM, then SIGKILL after a grace period, and its
   * Attempt and Task are recorded `cancelled` with the Worktree preserved and
   * the leases released. Only then, in a last transaction, is anything the
   * stopped work moved on or opened cancelled, and the Job's one `cleanup`
   * Inbox Item opened (PRODUCT_SPEC §12, ADR-0027) when a Worktree is left
   * preserved. Settles when all of that is recorded.
   */
  async cancel(id: string, input: CancelJobInput): Promise<Job> {
    changeJob(
      this.db,
      { jobId: id, expectedVersion: input.expectedVersion, actor: OPERATOR, whilePaused: true },
      (tx, state, step) => {
        endPause(tx, id, 'ended');
        const status = JobStatusSchema.parse(state.job.status);
        if (TERMINAL_JOB_STATUSES.includes(status)) {
          throw new ApiFailure(409, 'job_terminal', `Job ${id} is already ${status}`);
        }
        for (const run of state.stageRuns) {
          if (canTransitionStageRun(StageRunStateSchema.parse(run.state), 'cancelled')) {
            step(run, 'cancelled', { reason: input.reason });
          }
        }
        cancelOpenTasks(tx, id, input.reason);
        cancelOpenItems(tx, id, OPERATOR);
        // A Replan waiting for the work in flight never starts on a cancelled Job.
        tx.update(schema.jobs).set({ replanRequested: false }).where(eq(schema.jobs.id, id)).run();
        appendEvent(tx, {
          entityKind: 'job',
          entityId: id,
          jobId: id,
          type: 'job.cancelled',
          actor: OPERATOR,
          payload: input.reason === undefined ? {} : { reason: input.reason },
        });
      },
    );
    this.onCommit();
    await this.stopWork(id);
    // A Task the work in flight moved on (say, to Rework), or an item it opened (say, a
    // Question), just before it stopped is cancelled too. Then, last, the cleanup item.
    changeJob(this.db, { jobId: id, expectedVersion: 'current', actor: OPERATOR }, (tx) => {
      cancelOpenTasks(tx, id, input.reason);
      cancelOpenItems(tx, id, OPERATOR);
      openCleanupItem(tx, id, OPERATOR);
    });
    this.onCommit();
    return this.get(id);
  }

  /** A human lets a Job held by an account change use the new account (ADR-0096). */
  resume(id: string, input: ResumeJobInput, actor: string): Job {
    changeJob(
      this.db,
      { jobId: id, expectedVersion: input.expectedVersion, actor },
      (tx, { job }) => {
        const change = job.heldByAccountChange;
        if (change === null) throw new ApiFailure(409, 'job_not_held', `Job ${id} is not held`);
        tx.update(schema.jobs)
          .set({ heldByAccountChange: null })
          .where(eq(schema.jobs.id, id))
          .run();
        const auditId = recordAudit(tx, {
          ...{ actor, action: 'job.resumed', target: `job:${id}`, jobId: id },
          ...{ before: { heldByAccountChange: change }, after: { heldByAccountChange: null } },
          correlationId: change,
        });
        appendEvent(tx, {
          ...{ entityKind: 'job', entityId: id, jobId: id },
          ...{ type: 'job.resumed', actor, payload: { auditId, accountChangeId: change } },
        });
      },
    );
    this.onCommit();
    return this.get(id);
  }

  /** The current Specification's criteria (a spec waiting on its `spec_change` Approval is not, ADR-0031). */
  acceptanceCriteria(jobId: string): AcceptanceCriterion[] {
    this.get(jobId); // 404 for an unknown Job
    return currentCriteria(this.db, jobId);
  }

  tasks(jobId: string): Task[] {
    this.get(jobId); // 404 for an unknown Job
    const rows = this.db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.jobId, jobId))
      .orderBy(asc(sql`rowid`))
      .all();
    const grants = grantsOf(
      this.db,
      rows.map((row) => row.id),
    );
    return rows.map((row) => toTask(row, grants));
  }

  /** Every Attempt of the Job's Tasks, oldest first, with its verification runs and Evidence. */
  attempts(jobId: string): Attempt[] {
    this.get(jobId); // 404 for an unknown Job
    const rows = this.db
      .select({ attempt: schema.attempts })
      .from(schema.attempts)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.attempts.taskId))
      .where(eq(schema.tasks.jobId, jobId))
      .orderBy(asc(schema.attempts.startedAt), asc(schema.attempts.n))
      .all()
      .map((r) => r.attempt);
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const runs = this.db
      .select()
      .from(schema.verificationRuns)
      .where(inArray(schema.verificationRuns.attemptId, ids))
      .orderBy(asc(sql`rowid`))
      .all();
    const evidence = this.db
      .select({ e: schema.evidence, code: schema.acceptanceCriteria.code })
      .from(schema.evidence)
      .leftJoin(
        schema.acceptanceCriteria,
        eq(schema.acceptanceCriteria.id, schema.evidence.criterionId),
      )
      .where(inArray(schema.evidence.attemptId, ids))
      .orderBy(asc(sql`"evidence"."rowid"`))
      .all();
    const setups = setupRunsOfAttempts(this.db, ids);
    return rows.map((a) => {
      const own = runs.filter((r) => r.attemptId === a.id);
      return AttemptSchema.parse({
        id: a.id,
        taskId: a.taskId,
        n: a.n,
        cause: a.cause,
        state: a.state,
        exitReason: a.exitReason,
        exitDetail: a.exitDetail,
        harness: { id: a.harnessId, version: a.harnessVersion },
        tier: a.tier,
        sessionRef: a.sessionRef,
        promptTemplate: { id: a.promptTemplateId, hash: a.promptTemplateHash },
        packet: JSON.parse(a.packetJson) as unknown,
        worktreeId: a.worktreeId,
        baseSha: a.baseSha,
        headSha: a.headSha,
        commits: JSON.parse(a.commitsJson) as unknown,
        wipCommit: a.wipCommit,
        protocolViolations: JSON.parse(a.protocolViolationsJson) as unknown,
        foreignCommits: JSON.parse(a.foreignCommitsJson ?? '[]') as unknown,
        droppedCommits: JSON.parse(a.droppedCommitsJson ?? '[]') as unknown,
        questions: JSON.parse(a.questionsJson) as unknown,
        scopeRequest:
          a.scopeRequestJson === null ? null : (JSON.parse(a.scopeRequestJson) as unknown),
        scopeExceptions: JSON.parse(a.scopeExceptionsJson) as unknown,
        findings: attemptFindings(this.db, a),
        usage: a.usageJson === null ? null : (JSON.parse(a.usageJson) as unknown),
        startedAt: a.startedAt,
        finishedAt: a.finishedAt,
        verificationRuns: own.map((r) => ({
          id: r.id,
          attemptId: r.attemptId,
          key: r.commandKey,
          command: r.command,
          profileCommand:
            r.commandName === null
              ? null
              : { name: r.commandName, args: JSON.parse(r.commandArgsJson ?? '[]') as string[] },
          required: r.required,
          exitCode: r.exitCode,
          timedOut: r.timedOut,
          headSha: r.headSha,
          baseSha: r.baseSha,
          startedAt: r.startedAt,
          durationMs: r.durationMs,
          outputArtifactId: r.outputArtifactId,
        })),
        setupRuns: setups.filter((r) => r.attemptId === a.id),
        evidence: evidence
          .filter((x) => x.e.attemptId === a.id)
          .map(({ e, code }) => ({
            id: e.id,
            attemptId: e.attemptId,
            kind: e.kind,
            source: evidenceSource(e),
            reviewId: e.reviewId,
            verificationKey: own.find((r) => r.id === e.verificationRunId)?.commandKey ?? null,
            verificationRunId: e.verificationRunId,
            criterionId: e.criterionId,
            criterionCode: code,
            verdict: e.verdict,
            detail: e.detail,
            headSha: e.headSha,
            baseSha: e.baseSha,
          })),
      } satisfies Record<keyof Attempt, unknown>);
    });
  }

  /** Every recorded review of the Job's Attempts, oldest first, with its packet and Findings. */
  reviews(jobId: string): Review[] {
    this.get(jobId); // 404 for an unknown Job
    const rows = this.db
      .select()
      .from(schema.reviews)
      .where(eq(schema.reviews.jobId, jobId))
      .orderBy(asc(schema.reviews.createdAt), asc(sql`rowid`))
      .all();
    if (rows.length === 0) return [];
    const findings = this.db
      .select()
      .from(schema.reviewFindings)
      .where(
        inArray(
          schema.reviewFindings.reviewId,
          rows.map((r) => r.id),
        ),
      )
      .orderBy(asc(schema.reviewFindings.position))
      .all();
    return rows.map((r) =>
      ReviewSchema.parse({
        id: r.id,
        jobId: r.jobId,
        taskId: r.taskId,
        attemptId: r.attemptId,
        reviewer: { harnessId: r.reviewerHarnessId, version: r.reviewerHarnessVersion },
        sessionRef: r.sessionRef,
        promptTemplate: { id: r.promptTemplateId, hash: r.promptTemplateHash },
        headSha: r.headSha,
        baseSha: r.baseSha,
        outcome: r.outcome,
        summary: r.summary,
        artifactId: r.artifactId,
        packet: JSON.parse(r.packetJson) as unknown,
        reanchoredFrom: r.reanchoredFromReviewId,
        findings: findings
          .filter((f) => f.reviewId === r.id)
          .map((f) => ({
            id: f.id,
            severity: f.severity,
            faultOrigin: f.faultOrigin,
            location: f.location,
            problem: f.problem,
            why: f.why,
            recommendation: f.recommendation,
            blocking: f.blocking,
          })),
        createdAt: r.createdAt,
      } satisfies Record<keyof Review, unknown>),
    );
  }

  /** The Job's pull requests, as the runtime recorded them (ADR-0036). */
  pullRequests(jobId: string): PullRequestRecord[] {
    this.get(jobId); // 404 for an unknown Job
    return pullRequestsOf(this.db, jobId);
  }

  worktrees(jobId: string): Worktree[] {
    this.get(jobId); // 404 for an unknown Job
    return this.db
      .select()
      .from(schema.worktrees)
      .where(eq(schema.worktrees.jobId, jobId))
      .orderBy(asc(schema.worktrees.createdAt))
      .all()
      .map((w) =>
        WorktreeSchema.parse({
          id: w.id,
          jobId: w.jobId,
          taskId: w.taskId,
          repositoryId: w.repositoryId,
          path: w.path,
          branch: w.branch,
          baseSha: w.baseSha,
          state: w.state,
          portBase: w.portBase,
          createdAt: w.createdAt,
        } satisfies Record<keyof Worktree, unknown>),
      );
  }

  /** Each Job's Repositories, ordered by name. */
  private repositoriesOf(jobIds: string[]): Map<string, JobRepository[]> {
    const rows = this.db
      .select({
        jobId: schema.jobRepositories.jobId,
        id: schema.repositories.id,
        name: schema.repositories.name,
      })
      .from(schema.jobRepositories)
      .innerJoin(
        schema.repositories,
        eq(schema.repositories.id, schema.jobRepositories.repositoryId),
      )
      .where(inArray(schema.jobRepositories.jobId, jobIds))
      .orderBy(asc(schema.repositories.name), asc(schema.repositories.id))
      .all();
    const byJob = new Map<string, JobRepository[]>();
    for (const { jobId, id, name } of rows) {
      byJob.set(jobId, [...(byJob.get(jobId) ?? []), { id, name }]);
    }
    return byJob;
  }
}

/**
 * Tasks that have not started, are blocked, or wait for Rework are cancelled
 * with their Job, so the Task scheduler can never pick up work of a cancelled
 * Job. Their Worktrees stay preserved. A Task in flight is the Task
 * scheduler's to stop and record (`TaskScheduler.cancelJob`).
 */
function cancelOpenTasks(tx: Tx, jobId: string, reason: string | undefined): void {
  const open = tx
    .select()
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.jobId, jobId),
        inArray(schema.tasks.state, ['pending', 'ready', 'blocked', 'changes_requested']),
      ),
    )
    .all();
  for (const task of open) {
    stepTask(tx, { jobId, actor: OPERATOR }, task, 'cancelled', { reason });
  }
}

function toTask(row: typeof schema.tasks.$inferSelect, grants: readonly ScopeGrant[]): Task {
  const definition = TaskDefinitionSchema.parse(JSON.parse(row.definitionJson));
  return {
    id: row.id,
    jobId: row.jobId,
    kind: TaskKindSchema.parse(row.kind),
    key: row.key,
    title: row.title,
    repositoryId: row.repositoryId,
    state: TaskStateSchema.parse(row.state),
    cancelReason: row.cancelReason === null ? null : TaskCancelReasonSchema.parse(row.cancelReason),
    ...definition,
    maxAttempts: row.maxAttempts,
    maxRetries: row.maxRetries,
    maxQuestions: row.maxQuestions,
    blocker: row.blockerJson === null ? null : BlockerSchema.parse(JSON.parse(row.blockerJson)),
    scopeGrants: grants.filter((g) => g.taskId === row.id),
    planArtifactId: row.planArtifactId,
    version: row.version,
  };
}

function toStageRun(row: JobState['stageRuns'][number]): StageRun {
  return {
    id: row.id,
    stageId: StageIdSchema.parse(row.stageId),
    state: StageRunStateSchema.parse(row.state),
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    failure:
      row.failureJson === null ? null : StageFailureSchema.parse(JSON.parse(row.failureJson)),
    blocker: row.blockerJson === null ? null : BlockerSchema.parse(JSON.parse(row.blockerJson)),
    version: row.version,
  };
}

function toSummary(state: JobState, repositories: JobRepository[]): JobSummary {
  const { job } = state;
  const repositorySetBy = RepositorySetBySchema.parse(job.repositorySetBy);
  // Only a set triage has yet to choose is empty (ADR-0067).
  if (repositories.length === 0 && repositorySetBy !== 'triage') {
    throw new Error(`Job ${job.id} has no Repository`);
  }
  return {
    id: job.id,
    projectId: job.projectId,
    repositories,
    repositorySetBy,
    title: job.title,
    type: JobTypeSchema.parse(job.type),
    status: JobStatusSchema.parse(job.status),
    currentStage: currentStageOf(state.stageRuns.map(toStageRun)),
    createdBy: job.createdBy,
    createdAt: job.createdAt,
    version: job.version,
  };
}

function toJob(state: JobState, repositories: JobRepository[]): Omit<Job, 'pausedByRestore'> {
  const effectiveConfig = EffectiveConfigSchema.parse(JSON.parse(state.job.configSnapshotJson));
  return {
    ...toSummary(state, repositories),
    description: state.job.description,
    workflowSnapshot: WorkflowSnapshotSchema.parse(JSON.parse(state.job.workflowSnapshotJson)),
    effectiveConfig,
    stageRuns: state.stageRuns.map(toStageRun),
    replanRequested: state.job.replanRequested,
    replans: { used: state.job.replansUsed, max: effectiveConfig.maxReplans.value },
    deliveryOrder:
      state.job.deliveryOrderJson === null
        ? null
        : DeliveryOrderSchema.parse(JSON.parse(state.job.deliveryOrderJson)),
    sourceIssue:
      state.job.sourceIssueJson === null
        ? null
        : SourceIssueSchema.parse(JSON.parse(state.job.sourceIssueJson)),
  };
}

/**
 * The Project and Repositories a new Job is for (PRODUCT_SPEC §5, ADR-0055,
 * ADR-0065, ADR-0067). Named Repositories give their Project and must all be
 * of one Project (the named one, if any); otherwise the named Project, or the
 * only one, and then its only Repository, or, with several, none yet: triage
 * chooses the set (`setBy: 'triage'`). The Repositories are ordered by name,
 * then id.
 */
function jobTarget(
  tx: Tx,
  input: CreateJobInput,
): {
  project: typeof schema.projects.$inferSelect;
  repos: (typeof schema.repositories.$inferSelect)[];
  setBy: RepositorySetBy;
} {
  const projects = tx.select().from(schema.projects).all();
  const named =
    input.repositoryIds ?? (input.repositoryId === undefined ? [] : [input.repositoryId]);
  if (named.length > 0) {
    const repos = named.map((id) => {
      const repo = tx
        .select()
        .from(schema.repositories)
        .where(eq(schema.repositories.id, id))
        .get();
      if (repo === undefined) {
        throw new ApiFailure(404, 'repository_not_found', `no Repository ${id}`);
      }
      return repo;
    });
    const projectOf = (repo: (typeof repos)[number]) => {
      const own = projects.find((p) => p.id === repo.projectId);
      if (own === undefined) throw new Error(`Repository ${repo.id} has no Project`);
      return own;
    };
    const [first] = repos;
    if (first === undefined) throw new Error('a named Repository set is not empty');
    // The named Project, or else the first named Repository's.
    const wanted = input.project ?? projectOf(first).id;
    for (const repo of repos) {
      const own = projectOf(repo);
      if (wanted !== own.id && wanted !== own.name) {
        const label = projects.find((p) => p.id === wanted)?.name ?? wanted;
        throw new ApiFailure(
          409,
          'repository_not_in_project',
          `Repository ${repo.name} (${repo.id}) belongs to Project '${own.name}', not '${label}'`,
        );
      }
    }
    repos.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return { project: projectOf(first), repos, setBy: 'operator' };
  }
  const choice = chooseProject(projects, input.project);
  if (!choice.ok) {
    throw new ApiFailure(
      choice.code === 'project_not_found' ? 404 : 409,
      choice.code,
      choice.message,
    );
  }
  const project = choice.project;
  const repos = tx
    .select()
    .from(schema.repositories)
    .where(eq(schema.repositories.projectId, project.id))
    .orderBy(asc(schema.repositories.name))
    .all();
  const [only, ...others] = repos;
  if (only === undefined) {
    throw new ApiFailure(
      409,
      'no_repositories',
      `Project '${project.name}' has no Repositories. Register one with: factory repo add <path> --project ${project.name}`,
    );
  }
  if (others.length > 0) return { project, repos: [], setBy: 'triage' };
  return { project, repos: [only], setBy: 'operator' };
}
