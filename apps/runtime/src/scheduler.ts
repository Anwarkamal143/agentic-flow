/**
 * The Stage scheduler, Phase A: one concurrency slot, proposal Stages only
 * (triage, discovery, specification, planning). The Task scheduler that runs
 * `execution` is a separate concern (#7).
 *
 * Each proposal is a Harness Run whose output is untrusted: it is parsed,
 * schema-checked and validated in code. One re-prompt, carrying the problems,
 * is allowed; a second invalid output fails the Stage Run with
 * `invalid_output`. A valid proposal is stored as an immutable Artifact in
 * the same transaction that completes the Stage Run, so a finished Stage is
 * never run (or generated) again.
 */
import { join } from 'node:path';
import { schema, type FactoryDb, type Tx } from '@factory/db';
import {
  ClarificationQuestionSchema,
  outsideExitReason,
  PlanProposalSchema,
  schemaIssues,
  SpecificationProposalSchema,
  TriageProposalSchema,
  type ArtifactKind,
  type HarnessWaitReason,
  type HarnessWaitState,
  type PlanContext,
  type RuleIssue,
  type StageFailure,
  type StageRunState,
  toolPolicyOf,
  type ToolPolicy,
} from '@factory/domain';
import {
  describeHarnessExit,
  guardrailEnv,
  type AgentHarness,
  type HarnessRawResult,
  type HarnessRun,
} from '@factory/harness';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { claimNextProposalStage, resumeProposalSlot } from './claim.js';
import type { ArtifactStore } from './artifacts.js';
import { changeJob, changeJobIn, readJobState, stepTask, type JobState } from './engine.js';
import { parseWait, releasePlace, stagePlace } from './harness-admission.js';
import { unheldStageRun, type HarnessRuns, type HookExit } from './harness-runs.js';
import { holdStage } from './hook-holds.js';
import { newId } from './ids.js';
import { PassLoop } from './pass-loop.js';
import {
  clarificationRouteOf,
  recordDecisions,
  roundsOf,
  roundsSummary,
  stopOnQuestions,
  type StageRound,
} from './clarification.js';
import { currentSpec } from './criteria.js';
import { queueNextStage } from './plan-approval.js';
import { applyTriageRepositorySet, repositoryCandidatesOf } from './repository-set.js';
import {
  commandsOf,
  persistPlanTasks,
  planContextOf,
  sensitivePathsOf,
  replanRequestOf,
  repositoriesOf,
  type JobRepository,
  type ReplanRequest,
  cancelTaskItems,
} from './plans.js';
import {
  CLARIFYING_STAGE_IDS,
  PROMPT_TEMPLATE_HASH,
  PROMPT_TEMPLATE_ID,
  PROPOSAL_STAGE_IDS,
  proposalStage,
  renderPrompt,
  type ProposalStage,
  type RepositoryPromptProfile,
} from './proposals.js';
import {
  awaitSpecChange,
  respecificationFailed,
  respecRequestOf,
  type RespecRequest,
} from './spec-route.js';

const ACTOR = 'system:scheduler';
const POLL_MS = 1_000;
/** Harness Runs per proposal: the first, plus one re-prompt. */
const MAX_RUNS = 2;
/** Turns a proposal Harness Run may take (reading the Repository, then answering). */
const PROPOSAL_MAX_TURNS = 30;

export interface SchedulerOptions {
  db: FactoryDb;
  /** The holder of the Project slots its claims take (`runtime:<pid>`, ADR-0050). */
  holder: string;
  /** `undefined`: no Harness is configured, so queued Stages wait. */
  harness: AgentHarness | undefined;
  /** Starts and finishes every Harness Run; shared with the Task scheduler. */
  harnessRuns: HarnessRuns;
  artifacts: ArtifactStore;
  onCommit: () => void;
  /** Where each Harness Run's spool directory goes (ADR-0012). */
  spoolRoot: string;
  /** Wall-clock limit of one proposal Harness Run. */
  wallClockMs?: number;
  /** Reports an unexpected error (the scheduler keeps going). */
  log: (message: string) => void;
}

type StageRunRow = typeof schema.stageRuns.$inferSelect;

/** What one Harness Run's output is worth. */
type Outcome =
  | { kind: 'valid'; value: unknown }
  | { kind: 'invalid'; issues: RuleIssue[] }
  | { kind: 'harness_failed'; message: string }
  /** The Harness Run can't start yet. */
  | { kind: 'waiting'; reasons: HarnessWaitReason[] };

/**
 * What a proposal Harness Run is asked besides its Stage: why the previous
 * output was rejected (a re-prompt), and the Replan or re-specification
 * request it answers. Each is recorded on `harness_run.started`.
 */
interface StageRunContext {
  rejected: RuleIssue[] | undefined;
  replan: ReplanRequest | undefined;
  respec: RespecRequest | undefined;
  /** The Stage's earlier rounds it reads (ADR-0071). */
  rounds: readonly StageRound[];
}

export class StageScheduler {
  private readonly loop = new PassLoop(() => this.pass(), POLL_MS);
  private current: HarnessRun | undefined;
  /** The Job whose Stage the slot runs, and when that work ends. */
  private inflight: { jobId: string; done: Promise<unknown> } | undefined;
  private closed = false;
  /** Stage Runs left `running` by a previous runtime; resumed first. */
  private orphans: string[] = [];

  constructor(private readonly opts: SchedulerOptions) {}

  start(): void {
    if (this.opts.harness === undefined) return;
    // A previous runtime died during a Harness Run. That Harness Run lived in its
    // process, so it is gone, and nothing was stored for it: the Stage starts again.
    this.orphans = this.opts.db
      .select({ id: schema.stageRuns.id })
      .from(schema.stageRuns)
      .where(
        and(
          eq(schema.stageRuns.state, 'running'),
          inArray(schema.stageRuns.stageId, [...PROPOSAL_STAGE_IDS]),
        ),
      )
      .all()
      .map((r) => r.id)
      .filter((id) => !this.holdUnheld(id));
    // A resumed Stage keeps its Job in flight: its Project slot passes to this runtime.
    for (const id of this.orphans) {
      resumeProposalSlot(this.opts.db, this.stageRun(id).jobId, this.opts.holder);
    }
    this.loop.start();
  }

  /** Whether a crash came between an unconfirmed hook and its Stage's wait. It waits now. */
  private holdUnheld(stageRunId: string): boolean {
    const unheld = unheldStageRun(this.opts.db, stageRunId);
    const run = this.stageRun(stageRunId);
    if (unheld === undefined) return false;
    this.opts.db.transaction(
      (tx) => {
        this.hold(tx, run, unheld.exit, unheld.wait);
      },
      { behavior: 'immediate' },
    );
    this.opts.onCommit();
    return true;
  }

  /** Asks for a scheduling pass soon. Call after committing a state change. */
  wake(): void {
    if (this.closed || this.opts.harness === undefined) return;
    this.loop.wake();
  }

  /**
   * Stops scheduling and cancels a Harness Run in flight. Its Stage Run stays
   * `running` and is resumed at the next start.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.loop.halt();
    await this.current?.cancel();
    await this.loop.idle();
  }

  /**
   * Stops a cancelled Job's running Stage (#12): its Harness Run is cancelled
   * (a process group gets SIGTERM, then SIGKILL), and nothing is recorded for
   * the Stage Run beyond the Run's end: the cancellation already ended it.
   * Settles when the slot is free of the Job.
   */
  async cancelJob(jobId: string): Promise<void> {
    const inflight = this.inflight;
    if (inflight?.jobId !== jobId) return;
    await this.current?.cancel();
    await inflight.done;
  }

  /** Runs at most one Stage. `true` when it did some work. */
  private async pass(): Promise<boolean> {
    const harness = this.opts.harness;
    if (harness === undefined) return false;
    let stageRunId: string | undefined;
    try {
      stageRunId = this.orphans.shift() ?? this.claimNext();
      if (stageRunId === undefined) return false;
      const done = this.runStage(harness, stageRunId);
      this.inflight = { jobId: this.stageRun(stageRunId).jobId, done: done.catch(() => undefined) };
      try {
        await done;
      } finally {
        releasePlace(this.opts.db, stagePlace(stageRunId));
        this.inflight = undefined;
      }
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.opts.log(`stage scheduler: ${err instanceof Error ? (err.stack ?? message) : message}`);
      // Never leave a claimed Stage Run silently `running`: fail it where it can be seen.
      if (
        stageRunId !== undefined &&
        !this.closed &&
        this.stageRun(stageRunId).state === 'running'
      ) {
        try {
          this.fail(this.stageRun(stageRunId), {
            reason: 'factory_error',
            message: `the factory could not run this Stage: ${message}`,
            issues: [],
          });
        } catch (failErr) {
          this.opts.log(`stage scheduler: could not record the failure: ${String(failErr)}`);
        }
      }
      return stageRunId !== undefined;
    }
  }

  /**
   * Moves the first queued proposal Stage Run in the fair order whose Project
   * has room (ADR-0050) to `running`, and returns its id.
   */
  private claimNext(): string | undefined {
    const claimed = claimNextProposalStage(this.opts.db, {
      holder: this.opts.holder,
      actor: ACTOR,
      now: this.opts.harnessRuns.clockNow(),
    });
    if (claimed === undefined) return undefined;
    this.opts.onCommit();
    return claimed.stageRunId;
  }

  private async runStage(harness: AgentHarness, stageRunId: string): Promise<void> {
    const run = this.stageRun(stageRunId);
    const stage = proposalStage(run.stageId);
    if (stage === undefined) throw new Error(`Stage ${run.stageId} is not a proposal Stage`);
    const { job } = readJobState(this.opts.db, run.jobId);
    // Triage chooses the set of a Job created with none named (ADR-0067): it sees the
    // Project's Repositories, and reads in the first one's Factory Clone.
    const candidates =
      stage.stageId === 'triage' ? repositoryCandidatesOf(this.opts.db, job.id) : null;
    const repositories = candidates ?? this.repositoriesOf(job.id);
    const [cwd] = repositories.map((r) => r.clonePath);
    if (cwd === undefined) throw new Error(`Job ${job.id} has no Repository`);
    // A replan or re-specification request reaches its Stage as a section below, not as an
    // input; of the spec Artifacts only the current Specification is one (ADR-0031).
    const spec = currentSpec(this.opts.db, job.id)?.id;
    const inputs = this.opts.artifacts
      .listForJob(job.id)
      // A Stage's own earlier rounds reach it as their own section (ADR-0071).
      .filter(
        (a) =>
          a.kind !== 'replan_request' && a.kind !== 'respec_request' && a.kind !== 'clarification',
      )
      .filter((a) => a.kind !== 'spec' || a.id === spec)
      .map((a) => ({ kind: a.kind, content: this.opts.artifacts.readJson(a.id) }));

    // A Replan (ADR-0019): the planner re-plans from the current Plan and the human's feedback.
    const replan =
      stage.stageId === 'planning'
        ? replanRequestOf(this.opts.db, job.id, (id) => this.opts.artifacts.readJson(id))
        : undefined;
    const replanInput =
      replan === undefined
        ? undefined
        : { ...replan, plan: this.opts.artifacts.readJson(replan.planArtifactId) };
    // A re-specification (ADR-0031): the specifier revises a Specification from the feedback.
    const respec = respecRequestOf(this.opts.db, run, (id) => this.opts.artifacts.readJson(id));
    const respecInput =
      respec === undefined
        ? undefined
        : {
            specArtifactId: respec.specArtifactId,
            feedback: respec.feedback,
            spec: this.opts.artifacts.readJson(respec.specArtifactId),
          };

    // A clarifying Stage re-run reads its earlier rounds and their answers (ADR-0071); a
    // re-specification asks no human (it answers a Finding).
    const rounds =
      CLARIFYING_STAGE_IDS.includes(stage.stageId) && respec === undefined
        ? roundsOf(this.opts.db, job.id, stage.stageId, (id) => this.opts.artifacts.readJson(id))
        : [];

    // The planner is told each Repository's frozen profile commands and Sensitive Paths.
    const profiles =
      stage.stageId === 'planning' ? this.promptProfiles(job, repositories) : undefined;

    // It may have waited to start its re-prompt (ADR-0093).
    const wait = run.waitJson === null ? undefined : parseWait(run.waitJson);
    let rejected = wait?.rejected;
    for (let n = wait?.run ?? 1; n <= MAX_RUNS; n++) {
      const prompt = renderPrompt(stage, {
        job,
        repositories,
        ...(candidates === null ? {} : { chooseRepositories: true }),
        ...(profiles === undefined ? {} : { profiles }),
        inputs,
        ...(rounds.length === 0 ? {} : { rounds }),
        ...(rejected === undefined ? {} : { rejected }),
        ...(replanInput === undefined ? {} : { replan: replanInput }),
        ...(respecInput === undefined ? {} : { respec: respecInput }),
      });
      const outcome = await this.harnessRun(harness, stage, run, {
        n,
        prompt,
        cwd,
        policy: toolPolicyOf(job.configSnapshotJson, stage.role),
        repositories,
        candidates,
        context: { rejected, replan, respec, rounds },
      });
      if (this.closed) return; // shutdown: left running, resumed at the next start
      if (this.stageRun(stageRunId).state !== 'running') return; // the Job was cancelled
      if (outcome.kind === 'waiting') {
        this.waitForHarness(run, { role: stage.role, run: n, rejected }, outcome.reasons);
        return;
      }
      if (outcome.kind === 'valid') {
        this.succeed(run, stage, outcome.value, respec);
        return;
      }
      if (outcome.kind === 'harness_failed') {
        this.fail(run, { reason: 'harness_failed', message: outcome.message, issues: [] });
        return;
      }
      rejected = outcome.issues;
    }
    this.fail(run, {
      reason: 'invalid_output',
      message: `the ${stage.stageId} proposal was invalid after ${String(MAX_RUNS - 1)} re-prompt: ${(rejected ?? []).map((i) => `[${i.rule}] ${i.message}`).join('; ')}`,
      issues: rejected ?? [],
    });
  }

  /** One Harness Run, recorded as `harness_run.started` / `harness_run.finished` events. */
  private async harnessRun(
    harness: AgentHarness,
    stage: ProposalStage,
    run: StageRunRow,
    input: {
      n: number;
      prompt: string;
      cwd: string;
      policy: ToolPolicy;
      repositories: readonly JobRepository[];
      /** The Project's Repositories triage chooses from; `null`: the set is fixed. */
      candidates: readonly JobRepository[] | null;
      context: StageRunContext;
    },
  ): Promise<Outcome> {
    const { rejected, replan, respec, rounds } = input.context;
    const clarification = roundsSummary(rounds);
    // A proposal Run is never re-attached: a Stage Run left running starts again.
    // Its spool is its own: an earlier one may still show whether its process stopped.
    const spool = join(this.opts.spoolRoot, newId('proposal'));
    const subject = { stageRunId: run.id, n: input.n };
    const started = await this.opts.harnessRuns.start(harness, {
      owner: { stageRunId: run.id },
      n: input.n,
      place: stagePlace(run.id),
      start: {
        role: stage.role,
        prompt: input.prompt,
        cwd: input.cwd,
        env: guardrailEnv(process.env, { FACTORY_JOB_ID: run.jobId }),
        subject: { jobId: run.jobId, stageId: run.stageId },
        limits: { wallClockMs: this.opts.wallClockMs ?? 600_000, maxTurns: PROPOSAL_MAX_TURNS },
        policy: input.policy,
        spool,
      },
      payload: {
        ...subject,
        template: { id: PROMPT_TEMPLATE_ID, hash: PROMPT_TEMPLATE_HASH },
        ...(rejected === undefined ? {} : { reprompt: { issues: rejected } }),
        ...(clarification === undefined ? {} : { clarification }),
        ...(replan === undefined ? {} : { replan }),
        ...(respec === undefined
          ? {}
          : {
              respec: {
                specArtifactId: respec.specArtifactId,
                feedback: respec.feedback,
                requestArtifactId: respec.requestArtifactId,
              },
            }),
      },
      starting: (tx) => {
        tx.update(schema.stageRuns)
          .set({ waitJson: null })
          .where(eq(schema.stageRuns.id, run.id))
          .run();
      },
    });
    if (started.kind === 'waiting') return started;
    if (started.kind === 'not_started') {
      return {
        kind: 'harness_failed',
        message: `the ${harness.id} Harness did not start: ${started.message}`,
      };
    }
    const { result, judged: outcome } = await this.opts.harnessRuns.finish(harness, {
      id: started.id,
      jobId: run.jobId,
      run: started.run,
      spool,
      payload: { ...subject, stageId: run.stageId },
      inFlight: (current) => {
        this.current = current;
      },
      judge: async (result) =>
        respecAsks(
          this.evaluate(stage, result, {
            ...(await this.planContext(stage, run, input.repositories)),
            repositoryCandidates: input.candidates,
          }),
          respec,
        ),
      record: (tx, result, judged) => {
        if (result.exit.kind === 'hook_unconfirmed') {
          // Held with its end, so no crash can come before it. Not if its Job was cancelled.
          const { exit } = result;
          if (this.stageRun(run.id).state !== 'running') return { outcome: 'hook_unconfirmed' };
          const wait: HarnessWaitState = { role: stage.role, run: input.n, rejected };
          this.hold(tx, run, exit, wait);
          return { outcome: 'hook_unconfirmed' };
        }
        if (outsideExitReason(result.exit) !== undefined) {
          // Saved with its end, so a crash now still repeats only this Harness Run.
          const wait: HarnessWaitState = { role: stage.role, run: input.n, rejected };
          tx.update(schema.stageRuns)
            .set({ waitJson: JSON.stringify(wait) })
            .where(eq(schema.stageRuns.id, run.id))
            .run();
          return { outcome: 'interrupted' };
        }
        return {
          outcome: judged.kind,
          ...(judged.kind === 'invalid' ? { issues: judged.issues } : {}),
        };
      },
    });
    if (outsideExitReason(result.exit) === undefined) return outcome;
    const reasons = this.opts.harnessRuns.waitReasons({ jobId: run.jobId, stageRunId: run.id });
    return { kind: 'waiting', reasons };
  }

  /** Its Harness Run's hook couldn't be confirmed: a human decides (ADR-0104). */
  private hold(tx: Tx, run: StageRunRow, exit: HookExit, wait: HarnessWaitState): void {
    const op = { jobId: run.jobId, expectedVersion: 'current' as const, actor: ACTOR };
    changeJobIn(tx, op, (inner, state, step) => {
      const current = requireStageRun(state, run.id, 'running');
      holdStage(inner, step, { run: current, exit, wait, actor: ACTOR });
    });
  }

  /** The Stage's next Harness Run can't start yet: it is queued again, at that Harness Run (ADR-0093). */
  private waitForHarness(
    run: StageRunRow,
    wait: HarnessWaitState,
    reasons: readonly HarnessWaitReason[],
  ): void {
    changeJob(
      this.opts.db,
      { jobId: run.jobId, expectedVersion: 'current', actor: ACTOR },
      (tx, state, step) => {
        tx.update(schema.stageRuns)
          .set({ waitJson: JSON.stringify(wait) })
          .where(eq(schema.stageRuns.id, run.id))
          .run();
        step(requireStageRun(state, run.id, 'running'), 'queued', {
          reason: 'waits_for_harness',
          detail: { role: wait.role, run: wait.run, reasons },
        });
      },
    );
    this.opts.onCommit();
  }

  private promptProfiles(
    job: { configSnapshotJson: string },
    repositories: readonly JobRepository[],
  ): RepositoryPromptProfile[] {
    const commands = commandsOf(this.opts.db, job, repositories);
    const sensitive = sensitivePathsOf(this.opts.db, job, repositories);
    return repositories.map((r) => ({
      name: r.name,
      commands: commands.get(r.id) ?? {},
      sensitivePaths: sensitive.get(r.id) ?? [],
    }));
  }

  /**
   * What the validators check a proposal against, read after the Run: the
   * Specification's criteria, the Effective Configuration's `maxAttempts`,
   * and, for planning only, the tracked files at the planning base.
   */
  private planContext(
    stage: ProposalStage,
    run: StageRunRow,
    repositories: readonly JobRepository[],
  ): Promise<PlanContext> {
    return planContextOf(this.opts.db, run.jobId, repositories, {
      trackedFiles: stage.stageId === 'planning',
    });
  }

  /** Decides what a Harness Run's output is worth. The exit code alone proves nothing. */
  private evaluate(
    stage: ProposalStage,
    result: HarnessRawResult,
    ctx: Parameters<ProposalStage['validate']>[1],
  ): Outcome {
    if (result.exit.kind !== 'exited' || result.exit.code !== 0) {
      return {
        kind: 'harness_failed',
        message: `the ${stage.stageId} Harness Run ${describeHarnessExit(result.exit)}`,
      };
    }
    let json: unknown;
    try {
      json = JSON.parse(result.output);
    } catch (err) {
      return {
        kind: 'invalid',
        issues: [
          {
            rule: 'json',
            message: `the output is not a JSON object (${err instanceof Error ? err.message : String(err)})`,
          },
        ],
      };
    }
    const parsed = stage.schema.safeParse(json);
    if (!parsed.success) return { kind: 'invalid', issues: schemaIssues(parsed.error) };
    const issues = stage.validate(parsed.data, ctx);
    return issues.length === 0
      ? { kind: 'valid', value: parsed.data }
      : { kind: 'invalid', issues };
  }

  /**
   * Stores the proposal and everything taken from it, completes the Stage Run
   * and queues the next Stage. One transaction. A re-specification's spec
   * instead waits on its `spec_change` Approval (ADR-0031).
   */
  private succeed(
    run: StageRunRow,
    stage: ProposalStage,
    value: unknown,
    respec: RespecRequest | undefined,
  ): void {
    const content = this.opts.artifacts.writeContent(value);
    changeJob(
      this.opts.db,
      { jobId: run.jobId, expectedVersion: 'current', actor: ACTOR },
      (tx, state, step) => {
        const current = requireStageRun(state, run.id, 'running');
        // Categorized questions are routed in code (ADR-0071). Technical decisions are kept
        // whatever happens; an output that stops on its questions is kept but not applied.
        const questions = questionsOf(value);
        recordDecisions(tx, this.opts.artifacts, { run: current, questions, actor: ACTOR });
        if (respec === undefined && CLARIFYING_STAGE_IDS.includes(stage.stageId)) {
          const route = clarificationRouteOf(tx, {
            job: state.job,
            stageId: stage.stageId,
            questions,
            readJson: (id) => this.opts.artifacts.readJson(id),
          });
          if (route.kind !== 'proceed') {
            stopOnQuestions(
              tx,
              this.opts.artifacts,
              { run: current, route, output: value, questions, actor: ACTOR },
              step,
            );
            return;
          }
        }
        const artifact = this.opts.artifacts.record(
          tx,
          { jobId: run.jobId, stageRunId: run.id, kind: stage.kind, content },
          ACTOR,
        );
        this.persist(tx, stage.kind, value, { jobId: run.jobId, artifactId: artifact.id });
        if (respec !== undefined) {
          awaitSpecChange(
            tx,
            { run: current, specArtifactId: artifact.id, request: respec, actor: ACTOR },
            step,
          );
          return;
        }
        step(current, 'succeeded');
        queueNextStage(tx, run.jobId, step, current.position, ACTOR);
      },
    );
    this.opts.onCommit();
  }

  /** Writes the rows a proposal defines: Acceptance Criteria for a spec, Tasks for a plan. */
  private persist(
    tx: Tx,
    kind: ArtifactKind,
    value: unknown,
    ctx: { jobId: string; artifactId: string },
  ): void {
    if (kind === 'spec') {
      const spec = SpecificationProposalSchema.parse(value);
      tx.insert(schema.acceptanceCriteria)
        .values(
          spec.acceptanceCriteria.map((c) => ({
            id: newId('ac'),
            jobId: ctx.jobId,
            artifactId: ctx.artifactId,
            code: c.code,
            text: c.text,
            mandatory: c.mandatory,
            verification: c.verification,
          })),
        )
        .run();
    }
    if (kind === 'triage') {
      applyTriageRepositorySet(tx, {
        jobId: ctx.jobId,
        proposal: TriageProposalSchema.parse(value),
        artifactId: ctx.artifactId,
        actor: ACTOR,
      });
    }
    if (kind === 'plan') {
      persistPlanTasks(tx, PlanProposalSchema.parse(value), {
        ...ctx,
        actor: ACTOR,
        readPlan: (id) => PlanProposalSchema.parse(this.opts.artifacts.readJson(id)),
      });
    }
  }

  private fail(run: StageRunRow, failure: StageFailure): void {
    changeJob(
      this.opts.db,
      { jobId: run.jobId, expectedVersion: 'current', actor: ACTOR },
      (tx, state, step) => {
        // A failed re-specification leaves the Finding to the operator, and the Job goes on
        // under its current Specification: the Stage Run no longer counts (ADR-0031).
        const respec = respecRequestOf(tx, run, (id) => this.opts.artifacts.readJson(id));
        if (respec !== undefined) {
          step(requireStageRun(state, run.id, 'running'), 'superseded', {
            reason: `the re-specification failed (${failure.reason}: ${failure.message}); the current Specification stays`,
          });
          respecificationFailed(tx, { jobId: run.jobId, actor: ACTOR }, respec, failure);
          return;
        }
        step(requireStageRun(state, run.id, 'running'), 'failed', { failure });
        // A failed Replan ends the Job: the Tasks it would have carried over or cancelled
        // are cancelled now, with their open Inbox Items (ADR-0029).
        if (run.stageId === 'planning') cancelUnfinishedTasks(tx, run.jobId, ACTOR);
      },
    );
    this.opts.onCommit();
  }

  private stageRun(id: string): StageRunRow {
    const run = this.opts.db
      .select()
      .from(schema.stageRuns)
      .where(eq(schema.stageRuns.id, id))
      .get();
    if (run === undefined) throw new Error(`no Stage Run ${id}`);
    return run;
  }

  private repositoriesOf(jobId: string): JobRepository[] {
    return repositoriesOf(this.opts.db, jobId);
  }
}

/** The categorized questions a valid proposal carries (triage and specification; none otherwise). */
function questionsOf(value: unknown): z.infer<typeof ClarificationQuestionSchema>[] {
  const questions = (value as { questions?: unknown } | null)?.questions;
  return questions === undefined ? [] : z.array(ClarificationQuestionSchema).parse(questions);
}

/**
 * A re-specification answers a Finding and asks no human (ADR-0071): its
 * output may record Technical decisions only, else the usual re-prompt.
 */
function respecAsks(outcome: Outcome, respec: RespecRequest | undefined): Outcome {
  if (outcome.kind !== 'valid' || respec === undefined) return outcome;
  const asks = questionsOf(outcome.value).filter((q) => q.category !== 'technical');
  if (asks.length === 0) return outcome;
  return {
    kind: 'invalid',
    issues: [
      {
        rule: 'clarification.respecification',
        message: `a re-specification answers the feedback and asks no one: decide technical questions yourself and remove the ${asks.map((q) => q.category).join(', ')} question(s)`,
      },
    ],
  };
}

/** The Stage Run `id` of the Job being changed, which must be in state `expected`. */
function requireStageRun(state: JobState, id: string, expected: StageRunState): StageRunRow {
  const run = state.stageRuns.find((r) => r.id === id);
  if (run?.state !== expected) {
    throw new Error(`Stage Run ${id} is ${String(run?.state)}, not ${expected}`);
  }
  return run;
}

/** Cancels the Job's Tasks that are not finished (none is in flight while planning runs). */
function cancelUnfinishedTasks(tx: Tx, jobId: string, actor: string): void {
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
    stepTask(tx, { jobId, actor }, task, 'cancelled', {
      reason: 'planning_failed',
      cancelReason: 'replan',
    });
    cancelTaskItems(tx, { jobId, actor }, task.id);
  }
}
