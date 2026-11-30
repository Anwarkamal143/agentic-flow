/**
 * The Task scheduler, multi-slot (ADR-0020): every Task it can claim under
 * the global, per-Repository and per-Job limits (`claim.ts`) runs at once.
 * It runs the `execution` Stage (claim a ready Task, give it a Worktree from
 * its Dependency Base, run the developer Harness, verify the result itself,
 * then hand it to the review flow in `review.ts`) and the `closure` Stage
 * (`closure.ts`). ARCHITECTURE §7, §10, §12. The proposal scheduler keeps
 * its one slot.
 *
 * After a Harness Run the factory trusts nothing it said: the head commit and
 * the commits come from git, leftovers become a flagged WIP commit, and every
 * verification command is run again by the factory, its exit code recorded as
 * Evidence tied to `(head_sha, base_sha)`.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  AttemptCauseSchema,
  AttemptStateSchema,
  criterionVerdict,
  evaluatePathScope,
  hookBlocker,
  addUsage,
  attemptsCountedForRework,
  HarnessExitSchema,
  inboxQuestionsOf,
  questionProtocolIssues,
  questionRoute,
  resultAsks,
  UsageSchema,
  type HarnessExit,
  type HarnessWaitReason,
  type HarnessWaitState,
  outsideExitReason,
  routeFailedAttempt,
  foreignPushAdoption,
  type AttemptCause,
  type ForeignCommit,
  type AnsweredQuestion,
  type GrantGuidance,
  type PrFeedbackEntry,
  type AttemptFinding,
  type Blocker,
  type HarnessLogContent,
  type VerificationLogContent,
  verificationProblems,
  RESULT_FILE,
  RuleIssueSchema,
  schemaIssues,
  SpecificationProposalSchema,
  DiscoveryProposalSchema,
  TaskDefinitionSchema,
  resolveVerification,
  TaskPacketSchema,
  TaskResultSchema,
  type RuleIssue,
  type TaskDefinition,
  type TaskPacket,
  type UpstreamContextItem,
  type PathScopeViolation,
  type ScopeDecision,
  type ScopeException,
  type ScopeGrantRules,
  type TaskResult,
  type Usage,
  toolPolicyOf,
  type SecurityTier,
  integrationReviewSkip,
  type IntegrationReviewSkip,
  type Redactor,
  type ReworkRoute,
  secretBlocker,
  type Secret,
  type SecretScan,
  setupEnvironment,
  setupNeeded,
  neutraliseClosingKeywords,
  type SetupLogContent,
} from '@factory/domain';
import type { GitHubPort } from '@factory/github';
import {
  addWorktree,
  authoredCommitsBetween,
  changedPathKinds,
  changedPaths,
  commitsBetween,
  fetchBranchHead,
  isAncestor,
  releaseBranch,
  rewordCommits,
  type RewordedCommits,
  resetWorktreeTo,
  resolveCommit,
  treeOf,
  uncommittedPaths,
  updateRef,
} from '@factory/git';
import {
  attachGuarded,
  describeHarnessExit,
  guardrailEnv,
  inspectSpool,
  spawnGuarded,
  type AgentHarness,
  type GuardedProcess,
  type HarnessRawResult,
  type HarnessRun,
} from '@factory/harness';
import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ArtifactStore, StoredContent } from './artifacts.js';
import { claimNextTask, heartbeatIntervalMs, leaseExpiry, taskLeaseId } from './claim.js';
import { heartbeatTick, sweptAttempt } from './sweeper.js';
import { criteriaCoveredBy, currentSpec } from './criteria.js';
import { blockOnBaseConflict, makeDependencyBase } from './dependency-base.js';
import { blockNotWritable, checkWritable, recordUnchecked } from './writability.js';
import { settleExecution } from './keep-going.js';
import {
  blockOnIntegrationConflict,
  enterIntegrationReview,
  integrationSources,
  mergeTaskBranches,
} from './integration.js';
import { latestArtifact } from './plan-approval.js';
import { latestStageRun } from './replan.js';
import {
  failClosure,
  nextClosure,
  runClosure,
  runningClosures,
  type CrashPoint,
} from './closure.js';
import { attemptFindings, gateFinding, scopeFinding } from './findings.js';
import {
  changeJob,
  changeJobIn,
  readJobState,
  stepAttempt,
  stepTask,
  stepWorktree,
  type JobState,
  type StageRunStepper,
} from './engine.js';
import { parseWait } from './harness-admission.js';
import { markHookHeld, type HarnessRuns, type HookExit } from './harness-runs.js';
import { newId } from './ids.js';
import { latestStageRunOfTask, stageIdOfTask } from './task-stage.js';
import { PassLoop } from './pass-loop.js';
import {
  failPullRequest,
  githubRemoteUrl,
  nextPullRequest,
  runningPullRequests,
  runPullRequest,
  type PullRequestDeps,
} from './pull-request.js';
import { routeByFaultOrigin, type FaultRouteInput } from './fault-route.js';
import { holdReview } from './hook-holds.js';
import { answersAfter, decideAction } from './questions.js';
import { gateRules, openAskedItems, scopeDecisionsAfter } from './scope-changes.js';
import { grantedTo } from './scope-grants.js';
import { guidanceAfter } from './blocker-approvals.js';
import { feedbackForAttempt, markFeedbackCarried } from './pr-feedback.js';
import {
  finishReview,
  recordedRuns,
  runReview,
  type AttemptOutcome,
  type Reviewed,
} from './review.js';
import {
  baseMergeReview,
  blockOnBaseMergeConflict,
  mergeBaseIn,
  passedAttemptOf,
} from './base-change.js';
import { FACTORY_MADE, latestAttempt, repeats } from './attempt-plan.js';
import { parseProcess, type AttemptProcess } from './attempt-process.js';
import { withCloneLock } from './clone-lock.js';
import { blockOnForeignRewrite } from './foreign-push.js';
import {
  joinedBlocker,
  joinSecretItem,
  quarantineBranch,
  rebuildFinding,
  recordSecretItem,
  secretHold,
} from './secret-rebuild.js';
import { frozenRepositoryConfig } from './repositories.js';
import {
  fetchBase,
  hasPassedScan,
  scanForSecrets,
  secretReachOf,
  type SecretScanDeps,
} from './secret-scan.js';
import { dependencyHashOf, diskUsageBytes, recordSetupRun, setupRunsOf } from './setup.js';
import { renderTaskPrompt, TASK_TEMPLATE_HASH, TASK_TEMPLATE_ID } from './task-packet.js';
import { upstreamContext } from './upstream-context.js';
import {
  allocatePortBlock,
  commitLeftovers,
  excludeResultFile,
  integrationWorktree,
  releaseAttemptTokens,
  requireWorktree,
  taskWorktree,
  pinInterruptedHead,
} from './worktree.js';
import { mergesAgain } from './restore-resume.js';

const ACTOR = 'system:scheduler';
const POLL_MS = 1_000;
const MAX_TURNS = 50;
/** Default wall-clock limit of one developer Harness Run. */
const DEFAULT_HARNESS_WALL_CLOCK_MS = 30 * 60_000;
/** Default wall-clock limit of one verification command. */
const DEFAULT_VERIFY_TIMEOUT_MS = 10 * 60_000;
/** Default wall-clock limit of one reviewer Harness Run. */
const DEFAULT_REVIEW_WALL_CLOCK_MS = 10 * 60_000;
/** Developer Harness Runs per Attempt: the first, plus one re-prompt for an invalid Task Result. */
const DEVELOPER_RUNS = 2;
/** The security tier every Harness Run runs under in Phase A: Tier 0, the local guardrail. */
const TIER: SecurityTier = 'local';
/** A merge Attempt's `harness_id`: the factory merged, no Harness ran (ADR-0034). */
const MERGE_HARNESS_ID = 'factory';
/** A merge Attempt sends no prompt: its template is recorded as none. */
const MERGE_TEMPLATE = { id: 'none', hash: 'none' };

export { LEASE_HEARTBEAT_MS, LEASE_TTL_MS, leaseExpiry } from './claim.js';
export { claimNextTask, type Claim, type ClaimOptions } from './claim.js';

export interface TaskSchedulerOptions {
  db: FactoryDb;
  /** `undefined`: no Harness is configured, so ready Tasks wait. */
  harness: AgentHarness | undefined;
  /** Starts and finishes every Harness Run; shared with the proposal-Stage scheduler. */
  harnessRuns: HarnessRuns;
  /** The Factory Level's `concurrency.global`, read at each claim: Tasks in flight at once, over every Job. */
  globalConcurrency: () => number;
  harnessVersion: string | null;
  artifacts: ArtifactStore;
  workspaceRoot: string;
  /** The runtime's environment; only allowlisted variables reach a guarded process. */
  runtimeEnv: NodeJS.ProcessEnv;
  onCommit: () => void;
  log: (message: string) => void;
  /** Wall-clock limit of one developer Harness Run. */
  wallClockMs?: number;
  /** Wall-clock limit of one verification command. */
  verifyTimeoutMs?: number;
  /** Wall-clock limit of one reviewer Harness Run. */
  reviewWallClockMs?: number;
  /** Where each process's spool directory goes (ADR-0012). */
  spoolRoot: string;
  /** The package managers' shared cache, for the Worktree setup step (ADR-0047). */
  cacheDir: string;
  /** What recovery found to carry on with, before any new claim (ADR-0012). */
  recovered?: readonly Resumption[];
  /**
   * Test-only fault injection: the runtime kills itself (SIGKILL) at this
   * point. Unset in normal use. `closure.after_report`: once the Delivery
   * Report is recorded.
   */
  crashAt?: CrashPoint;
  /**
   * The GitHub port, for the `pull_request` Stage (ADR-0036). `undefined`:
   * queued `pull_request` Stage Runs wait (only tests leave it out).
   */
  github?: GitHubPort;
  /** The runtime's redactor: what the factory sends GitHub is redacted first. Required with `github`. */
  redact?: Redactor;
  /** The secret values redaction knows, for the secret-scan Gate. They are never stored. */
  knownSecrets: () => readonly Secret[];
}

export { CRASH_POINTS, type CrashPoint } from './closure.js';

/** An Attempt (or a closure) a previous runtime left in progress, to carry on with. */
export type Resumption =
  | { kind: 'reattach'; attemptId: string }
  | { kind: 'resume'; from: 'verification' | 'review'; attemptId: string }
  | { kind: 'closure'; stageRunId: string; jobId: string }
  | { kind: 'pull_request'; stageRunId: string; jobId: string };

/**
 * One unit of work in flight (an Attempt or a closure), and the process it
 * waits on now, so a cancel or a shutdown can stop it.
 */
interface Slot {
  jobId: string;
  done: Promise<void>;
  run: HarnessRun | undefined;
  proc: GuardedProcess | undefined;
}

/** Everything an Attempt's steps need, rebuilt from the database when it is resumed. */
interface AttemptContext {
  harness: AgentHarness;
  slot: Slot;
  job: typeof schema.jobs.$inferSelect;
  task: TaskRow;
  definition: TaskDefinition;
  repo: typeof schema.repositories.$inferSelect;
  attemptId: string;
  n: number;
  path: string;
  baseSha: string;
  worktreeId: string;
  env: Record<string, string>;
  packet: TaskPacket;
  /** It now waits for its next Harness Run (ADR-0093): its slot records nothing more. */
  waiting?: boolean;
}

/**
 * Where an Attempt's Harness Run loop goes on: at a re-attached Harness Run, or
 * at the one it waited to start, with what was wrong with the output before it.
 */
type GoOnFrom =
  | { kind: 'reattached'; run: number; reattached: HarnessRun | undefined }
  | { kind: 'waited'; run: number; rejected: RuleIssue[] | undefined };

type TaskRow = typeof schema.tasks.$inferSelect;

/** What the setup step found (ADR-0047). */
type SetupStep = { kind: 'ready' } | { kind: 'stopped' } | { kind: 'failed'; detail: string };

/** The Finding of a secret scan: rules and places, never a value. */
function secretFinding(attempt: { id: string; n: number }, problem: string): AttemptFinding {
  return gateFinding(attempt, 'secret_scan', problem, {
    why: 'a secret in any commit stays in git history, even when a later commit deletes it',
    recommendation:
      'never write a secret to a file, a file name or a commit message: read it from the environment, and generate fake ones when tests run',
  });
}

/** The approved rebuild is carried out by the Attempt recorded in this transaction. */
function clearRebuild(tx: Tx, taskId: string): void {
  tx.update(schema.tasks).set({ rebuildApprovalId: null }).where(eq(schema.tasks.id, taskId)).run();
}

function scanFailedOutcome(
  scan: Pick<SecretScan, 'status' | 'matches' | 'matchCount' | 'error'>,
): Outcome {
  const blocker = secretBlocker(scan, 'unapproved');
  return { state: 'failed', exitReason: 'secret_scan_failed', detail: blocker.detail, blocker };
}

function setupFailedOutcome(detail: string): Outcome {
  return { state: 'failed', exitReason: 'setup_failed', detail };
}

/** What the factory read from git about an Attempt (as stored on its row). */
interface GitFacts {
  headSha: string;
  commits: string[];
  wipCommit: string | null;
  violations: RuleIssue[];
}

/** What the factory found in the Worktree after the Harness Run. */
interface Inspection extends GitFacts {
  result:
    | { kind: 'missing' }
    | { kind: 'invalid'; issues: RuleIssue[]; content: unknown }
    | { kind: 'valid'; value: TaskResult };
  /** The Attempt's commits whose closing keywords were broken, if any. */
  reworded?: RewordedCommits | undefined;
}

interface VerificationRunRecord {
  key: string;
  /** The shell command that ran. */
  command: string;
  /** The profile command and arguments the entry named; `null`: free shell. */
  profileCommand: { name: string; args: string[] } | null;
  required: boolean;
  criteria: string[];
  exitCode: number | null;
  timedOut: boolean;
  startedAt: string;
  durationMs: number;
  /** The command's output, as stored in `content`. */
  output: string;
  content: StoredContent;
}

/** One Harness Run of an Attempt's loop (developer or reviewer). */
interface RunInput {
  role: 'developer' | 'reviewer';
  template: { id: string; hash: string };
  /** 1, or 2 for the re-prompt. */
  run: number;
  prompt: string;
  wallClockMs: number;
  reprompt?: readonly RuleIssue[];
}

export { parseProcess } from './attempt-process.js';

type Outcome = AttemptOutcome;

/** Where a pinned ref keeps each Attempt's head, so later Attempts can't lose its commits. */
export function attemptRef(attemptId: string): string {
  return `${ATTEMPT_REFS}${attemptId}`;
}
const ATTEMPT_REFS = 'refs/factory/attempts/';

/** Where the head an Attempt's developer left is kept, once its closing keywords were broken. */
function rewordedRef(attemptId: string): string {
  return `refs/factory/reworded/${attemptId}`;
}

/** Where the WIP commit the factory made of an Attempt's leftovers is kept (before any rewording). */
function wipRef(attemptId: string): string {
  return `refs/factory/wip/${attemptId}`;
}

export class TaskScheduler {
  private readonly loop = new PassLoop(() => this.pass(), POLL_MS);
  /** The work in flight, by Task id (an Attempt) or `closure:<Stage Run id>`. */
  private readonly slots = new Map<string, Slot>();
  private closed = false;
  private readonly holder = `runtime:${String(process.pid)}`;
  private readonly wallClockMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly reviewWallClockMs: number;
  /** Work a previous runtime left in progress; carried on with before any new claim. */
  private readonly resumptions: Resumption[];
  private heartbeat: NodeJS.Timeout | undefined;

  constructor(private readonly opts: TaskSchedulerOptions) {
    this.wallClockMs = opts.wallClockMs ?? DEFAULT_HARNESS_WALL_CLOCK_MS;
    this.verifyTimeoutMs = opts.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
    this.reviewWallClockMs = opts.reviewWallClockMs ?? DEFAULT_REVIEW_WALL_CLOCK_MS;
    this.resumptions = [...(opts.recovered ?? [])];
    // Never a pass-through: an unredacted PR body must not reach GitHub.
    if (opts.github !== undefined && opts.redact === undefined) {
      throw new Error('the GitHub port needs the runtime redactor');
    }
  }

  /** The lease holder of this runtime: recovery hands the leases it takes over to it. */
  get leaseHolder(): string {
    return this.holder;
  }

  start(): void {
    if (this.opts.harness === undefined) return;
    // A closure left running resumes too (it never writes its report twice).
    for (const run of runningClosures(this.opts.db)) {
      this.resumptions.push({ kind: 'closure', stageRunId: run.id, jobId: run.jobId });
    }
    // So does a `pull_request` (it adopts the PR it opened, never opening a second one).
    for (const run of runningPullRequests(this.opts.db)) {
      this.resumptions.push({ kind: 'pull_request', stageRunId: run.id, jobId: run.jobId });
    }
    this.renewLeases();
    this.heartbeat = setInterval(() => {
      this.renewLeases();
    }, heartbeatIntervalMs());
    this.heartbeat.unref();
    this.loop.start();
  }

  wake(): void {
    if (this.closed || this.opts.harness === undefined) return;
    this.loop.wake();
  }

  /**
   * Stops scheduling and stops every process in flight (Harness Runs and
   * verification commands). Their Attempts are left as they are, for
   * recovery at the next start (ADR-0012). The leases stop being renewed.
   */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.heartbeat);
    this.loop.halt();
    const slots = [...this.slots.values()];
    await Promise.all(slots.map((s) => Promise.all([s.run?.cancel(), s.proc?.cancel()])));
    await Promise.all(slots.map((s) => s.done));
    await this.loop.idle();
  }

  /**
   * Stops a cancelled Job's work in flight (#12): each process group gets
   * SIGTERM, then SIGKILL after the grace period; each Attempt and its Task
   * are then recorded `cancelled`, the Worktree preserved and the leases
   * released. Settles once all of that is recorded. The Job's own
   * cancellation is already committed.
   */
  async cancelJob(jobId: string): Promise<void> {
    for (const r of this.resumptions.filter((r) => this.jobOf(r) === jobId)) {
      this.resumptions.splice(this.resumptions.indexOf(r), 1);
      // A closure or a pull_request the cancellation already ended has nothing left to stop.
      if (r.kind !== 'closure' && r.kind !== 'pull_request') {
        await this.cancelLeftAttempt(r.attemptId);
      }
    }
    const slots = [...this.slots.values()].filter((s) => s.jobId === jobId);
    await Promise.all(slots.map((s) => Promise.all([s.run?.cancel(), s.proc?.cancel()])));
    await Promise.all(slots.map((s) => s.done));
    // One that waits for its next Harness Run has no slot (ADR-0093).
    const waiting = this.opts.db
      .select({ id: schema.attempts.id })
      .from(schema.attempts)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.attempts.taskId))
      .where(and(eq(schema.tasks.jobId, jobId), isNotNull(schema.attempts.waitJson)))
      .all();
    for (const { id } of waiting) await this.recordCancelled(id);
  }

  /** The heartbeat tick: renews every lease this runtime holds, then sweeps expired ones (ADR-0024). */
  private renewLeases(): void {
    if (this.closed) return;
    heartbeatTick({
      db: this.opts.db,
      holder: this.holder,
      spoolRoot: this.opts.spoolRoot,
      inFlight: (taskId) => this.slots.get(taskId)?.done,
      closed: () => this.closed,
      onCommit: this.opts.onCommit,
      log: this.opts.log,
    });
    this.opts.harnessRuns.check();
  }

  private jobOf(r: Resumption): string | undefined {
    if (r.kind === 'closure' || r.kind === 'pull_request') return r.jobId;
    const attempt = this.opts.db
      .select({ jobId: schema.tasks.jobId })
      .from(schema.attempts)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.attempts.taskId))
      .where(eq(schema.attempts.id, r.attemptId))
      .get();
    return attempt?.jobId;
  }

  /**
   * Starts all the work that can start now, without waiting for it: what a
   * previous runtime left in progress, every queued closure, then every
   * ready Task the concurrency limits let it claim. `true` when it started some.
   */
  private pass(): Promise<boolean> {
    try {
      return Promise.resolve(this.startWork());
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private startWork(): boolean {
    const harness = this.opts.harness;
    if (harness === undefined) return false;
    let started = false;
    for (let r = this.resumptions.shift(); r !== undefined; r = this.resumptions.shift()) {
      const resumption = r;
      const jobId = this.jobOf(resumption);
      if (jobId === undefined) continue;
      started = true;
      if (resumption.kind === 'closure') {
        this.launch(`closure:${resumption.stageRunId}`, jobId, () =>
          this.guard(jobId, () => runClosure(this.opts, resumption.stageRunId, jobId, 'running'), {
            closureId: resumption.stageRunId,
          }),
        );
        continue;
      }
      if (resumption.kind === 'pull_request') {
        this.launchPullRequest(resumption.stageRunId, jobId, 'running');
        continue;
      }
      const { taskId } = requireAttempt(this.opts.db, resumption.attemptId);
      this.launch(taskId, jobId, (slot) =>
        this.guard(jobId, () => this.resumeAttempt(harness, resumption, slot), { taskId }),
      );
    }
    // A closure moves to `running` before its first await, so the next lookup finds the next one.
    for (
      let closure = nextClosure(this.opts.db);
      closure !== undefined && !this.slots.has(`closure:${closure.id}`);
      closure = nextClosure(this.opts.db)
    ) {
      const { id, jobId } = closure;
      started = true;
      this.launch(`closure:${id}`, jobId, () =>
        this.guard(jobId, () => runClosure(this.opts, id, jobId, 'queued'), { closureId: id }),
      );
    }
    // A pull_request moves to `running` before its first await, like a closure.
    for (
      let pr =
        this.opts.github === undefined || this.opts.redact === undefined
          ? undefined
          : nextPullRequest(this.opts.db);
      pr !== undefined && !this.slots.has(`pull_request:${pr.id}`);
      pr = nextPullRequest(this.opts.db)
    ) {
      started = true;
      this.launchPullRequest(pr.id, pr.jobId, 'queued');
    }
    for (;;) {
      const claimed = claimNextTask(this.opts.db, {
        holder: this.holder,
        globalLimit: this.opts.globalConcurrency(),
        actor: ACTOR,
        now: this.opts.harnessRuns.clockNow(),
      });
      if (claimed === undefined) break;
      this.opts.onCommit();
      started = true;
      const { jobId, taskId, attemptId } = claimed;
      this.launch(taskId, jobId, (slot) =>
        this.guard(
          jobId,
          () =>
            attemptId === undefined
              ? this.runAttempt(harness, taskId, slot)
              : this.goOnWaiting(harness, attemptId, slot),
          { taskId },
        ),
      );
    }
    return started;
  }

  /** Runs a `pull_request` Stage Run in a new slot (ADR-0036). */
  private launchPullRequest(stageRunId: string, jobId: string, from: 'queued' | 'running'): void {
    const { github, redact } = this.opts;
    if (github === undefined || redact === undefined) return;
    const deps: PullRequestDeps = {
      db: this.opts.db,
      artifacts: this.opts.artifacts,
      github,
      redact,
      scan: this.scanDeps,
      onCommit: this.opts.onCommit,
      log: this.opts.log,
      closed: () => this.closed,
      crashAt: this.opts.crashAt,
    };
    this.launch(`pull_request:${stageRunId}`, jobId, () =>
      this.guard(jobId, () => runPullRequest(deps, stageRunId, jobId, from), {
        pullRequestId: stageRunId,
      }),
    );
  }

  /** Runs `body` in a new slot, without waiting for it; the slot goes once it ends. */
  private launch(key: string, jobId: string, body: (slot: Slot) => Promise<void>): void {
    const slot: Slot = { jobId, done: Promise.resolve(), run: undefined, proc: undefined };
    this.slots.set(key, slot);
    slot.done = body(slot).finally(() => {
      // A swept slot can end after a Retry of its Task took the key ("retry now", ADR-0026).
      if (this.slots.get(key) === slot) this.slots.delete(key);
      this.wake();
    });
  }

  /** Runs `body` while holding the clone's setup lock (one Worktree setup at a time per clone). */
  private withClone<T>(clone: string, body: () => Promise<T>): Promise<T> {
    return withCloneLock(clone, body);
  }

  /** Runs `body`; an unexpected error fails the work where it can be seen, never silently. */
  private async guard(
    jobId: string,
    body: () => Promise<void>,
    subject: { taskId?: string; closureId?: string; pullRequestId?: string },
  ): Promise<void> {
    try {
      await body();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.opts.log(`task scheduler: ${err instanceof Error ? (err.stack ?? message) : message}`);
      if (this.closed) return;
      try {
        if (subject.taskId !== undefined) this.failTask(jobId, subject.taskId, message);
        if (subject.closureId !== undefined)
          failClosure(this.opts, jobId, subject.closureId, message);
        if (subject.pullRequestId !== undefined) {
          failPullRequest(
            this.opts,
            jobId,
            subject.pullRequestId,
            `pull_request failed: ${message}`,
            'factory_error',
          );
        }
      } catch (failErr) {
        this.opts.log(`task scheduler: could not record the failure: ${String(failErr)}`);
      }
    }
  }

  /**
   * Why the Attempt's work must stop now: the runtime is shutting down (the
   * Attempt is left for recovery), or its Job was cancelled.
   */
  private stopReason(jobId: string, taskId: string): 'closed' | 'cancelled' | undefined {
    if (this.closed) return 'closed';
    // The Stage the Task runs in: `execution`, or `integration` for the Integration Task.
    const stage = latestStageRunOfTask(this.opts.db, jobId, taskId);
    return stage?.state === 'cancelled' ? 'cancelled' : undefined;
  }

  /**
   * `true` when the Attempt must stop here. A cancelled Job's Attempt is
   * recorded `cancelled` first; on shutdown it is left as it is.
   */
  private async stopped(ctx: AttemptContext): Promise<boolean> {
    if (ctx.waiting === true) return true; // it holds nothing now: the next claim goes on with it
    if (sweptAttempt(ctx.attemptId)) return true; // its lease expired: the sweeper ends it (ADR-0024)
    const reason = this.stopReason(ctx.job.id, ctx.task.id);
    if (reason === undefined) return false;
    if (reason === 'cancelled') await this.recordCancelled(ctx.attemptId);
    return true;
  }

  // ---- an Attempt ----------------------------------------------------------------

  private async runAttempt(harness: AgentHarness, taskId: string, slot: Slot): Promise<void> {
    const { db } = this.opts;
    const task = requireTask(db, taskId, 'claimed');
    const definition = TaskDefinitionSchema.parse(JSON.parse(task.definitionJson));
    const job = db.select().from(schema.jobs).where(eq(schema.jobs.id, task.jobId)).get();
    const repo = db
      .select()
      .from(schema.repositories)
      .where(eq(schema.repositories.id, task.repositoryId))
      .get();
    if (job === undefined || repo === undefined)
      throw new Error(`Task ${taskId} has no Job or Repository`);

    // The Task's earlier Attempt, if any: this one is then Rework, in the same Worktree.
    const latest = latestAttempt(db, taskId);
    // An approved rebuild starts over (ADR-0089): nothing of the earlier Attempts reaches this one.
    const replaced =
      latest === undefined || task.rebuildApprovalId === null
        ? undefined
        : { ...latest, approvalId: task.rebuildApprovalId };
    const previous = replaced === undefined ? latest : undefined;
    // Before the first Attempt, the factory checks it can deliver to the Repository (#108).
    if (latest === undefined) {
      const writable = await checkWritable(repo, this.opts.github);
      if (writable.kind === 'not_writable') {
        // The exact reason, never an Attempt (ADR-0068): a human fixes it and checks again.
        blockNotWritable(db, { jobId: job.id, actor: ACTOR }, taskId, writable.detail);
        this.opts.onCommit();
        return;
      }
      if (writable.kind === 'unchecked') {
        recordUnchecked(db, { jobId: job.id, actor: ACTOR }, taskId, writable.detail);
      }
    }
    // The Integration Task's first Attempt merges and verifies; no Harness runs (ADR-0034).
    if (task.kind === 'integration' && (previous === undefined || mergesAgain(db, previous))) {
      const n = (latest?.n ?? 0) + 1;
      await this.runMerge(harness, { task, definition, job, repo, n, replaced }, slot);
      return;
    }
    // The default branch moved under the approved Integration Branch: merge it in (ADR-0041).
    if (task.kind === 'integration' && task.baseMergeRequested && previous !== undefined) {
      await this.runBaseMerge(harness, { task, definition, job, repo, n: previous.n + 1 }, slot);
      return;
    }
    // Someone else pushed to the Integration Branch: fetch and verify that head (ADR-0042).
    if (task.kind === 'integration' && task.foreignHeadSha !== null && previous !== undefined) {
      await this.runForeignPush(harness, { task, definition, job, repo, n: previous.n + 1 }, slot);
      return;
    }
    const clone = repo.clonePath;
    const attemptId = newId('att');
    const n = (latest?.n ?? 0) + 1;
    // A Retry redoes an interrupted Attempt, and an answer Attempt goes on from one that
    // asked: both carry its packet's Findings, none of its own (it raised none).
    const repeat = repeats(previous);
    const { setupFailed, remerge } = repeat;
    const rescan = repeat.rescan ? previous : undefined;
    const cause: AttemptCause =
      previous === undefined
        ? replaced === undefined
          ? 'initial'
          : 'rebuild'
        : remerge
          ? AttemptCauseSchema.parse(previous.cause)
          : rescan !== undefined
            ? 'rescan'
            : repeat.continued
              ? 'continue'
              : previous.state === 'interrupted' || setupFailed
                ? 'retry'
                : previous.state === 'needs_decision'
                  ? 'answer'
                  : 'rework';
    const priorFindings =
      previous === undefined
        ? replaced === undefined
          ? []
          : [secretFinding(replaced, rebuildFinding(db, replaced.approvalId))]
        : cause === 'retry' || cause === 'answer' || cause === 'rescan' || cause === 'continue'
          ? TaskPacketSchema.parse(JSON.parse(previous.packetJson)).context.priorFindings
          : attemptFindings(db, previous);
    // Every question asked so far on this Task, with the human's answers (ADR-0023).
    const answers =
      previous === undefined ? [] : db.transaction((tx) => answersAfter(tx, previous));
    // Every scope request so far on this Task, as it was decided (ADR-0081).
    const scopeDecisions = previous === undefined ? [] : scopeDecisionsAfter(db, previous);
    // Every grant's guidance so far on this Task (ADR-0026).
    const guidance =
      previous === undefined ? [] : db.transaction((tx) => guidanceAfter(tx, previous));
    // Feedback on the open PR this Rework of the Integration Task answers (ADR-0039).
    const feedback = feedbackForAttempt(db, task, previous);
    const { wallClockMs } = this;
    let worktree: {
      id: string;
      path: string;
      branch: string;
      baseSha: string;
      reused: boolean;
      /** The Tasks whose approved heads the base holds (the Dependency Base). */
      dependencies?: string[];
    };
    if (previous === undefined) {
      // A new Worktree in the Factory Clone only: from its Dependency Base, or else
      // from the freshly fetched default branch. One setup per clone at a time.
      const base = await this.withClone(clone, async () => {
        const sha = await fetchBase(db, repo);
        if (sha === undefined)
          throw new Error(`the Factory Clone has no ${repo.defaultBranch} to start from`);
        const dependencyBase = await makeDependencyBase(db, clone, task);
        if (dependencyBase.kind !== 'none') return { ...dependencyBase, fetchedSha: sha };
        return { sha, dependencies: [], fetchedSha: sha };
      });
      if ('paths' in base) {
        // A human Blocker, never a replan (ADR-0028): no Attempt or Worktree is made.
        blockOnBaseConflict(db, { jobId: job.id, actor: ACTOR }, taskId, base);
        this.opts.onCommit();
        return;
      }
      // Approved work can turn out to hold a secret, so nothing starts on top of it (ADR-0088).
      if (
        base.dependencies.length > 0 &&
        !(await this.scanBase({ job, task, repo, headSha: base.sha, baseSha: base.fetchedSha }))
      ) {
        return;
      }
      const at = taskWorktree({
        workspaceRoot: this.opts.workspaceRoot,
        repositoryId: repo.id,
        jobId: job.id,
        taskId: task.id,
        taskKey: task.key,
      });
      worktree = {
        id: newId('wt'),
        ...at,
        // A new directory for each try: one a crash left is never reused, nor deleted.
        path: replaced === undefined ? at.path : `${at.path}-rebuild-${attemptId}`,
        baseSha: base.sha,
        reused: false,
        dependencies: base.dependencies,
      };
    } else {
      // Rework continues on the Task Branch, from the same base: the earlier work is kept.
      const row = requireWorktree(db, previous.worktreeId);
      if (row.state !== 'preserved')
        throw new Error(`the Worktree of Task ${task.key} is ${row.state}, not preserved`);
      worktree = {
        id: row.id,
        path: row.path,
        branch: row.branch,
        baseSha: row.baseSha,
        reused: true,
      };
    }
    const { path, branch, baseSha } = worktree;
    const worktreeId = worktree.id;
    // The approved Tasks of other Repositories it depends on, as read-only context (ADR-0065).
    const upstream = await upstreamContext(db, this.opts.artifacts, task);
    // Built before the Worktree is touched, so nothing between that and its row can fail.
    const packet = this.packet({
      job,
      task,
      definition,
      repo,
      path,
      branch,
      baseSha,
      wallClockMs,
      priorFindings,
      answers,
      scopeDecisions,
      guidance,
      prFeedback: feedback.entries,
      upstream,
    });
    await this.withClone(clone, async () => {
      await excludeResultFile(clone);
      if (rescan !== undefined) {
        // The same work is checked again, so its Task Result still counts.
        this.restoreResult(path, rescan.id);
      } else if (worktree.reused) {
        // A Task Result left by the Attempt before must never be read as this one's.
        rmSync(join(path, dirname(RESULT_FILE)), { recursive: true, force: true });
      } else {
        mkdirSync(dirname(path), { recursive: true });
        if (replaced !== undefined) await quarantineBranch(clone, branch, replaced.id);
        const resetBranch = replaced !== undefined;
        await addWorktree({ repo: clone, path, branch, startSha: baseSha, resetBranch });
      }
    });

    if (replaced !== undefined && this.opts.crashAt === 'rebuild.after_worktree') {
      process.kill(process.pid, 'SIGKILL');
    }

    const portBase = changeJob(
      db,
      { jobId: job.id, expectedVersion: 'current', actor: ACTOR },
      (tx) => {
        const base = allocatePortBlock(tx, {
          holder: `${this.holder}/${attemptId}`,
          expiresAt: leaseExpiry(),
        });
        const now = new Date().toISOString();
        clearRebuild(tx, taskId);
        if (worktree.reused) {
          tx.update(schema.worktrees)
            .set({ portBase: base })
            .where(eq(schema.worktrees.id, worktreeId))
            .run();
          stepWorktree(
            tx,
            { jobId: job.id, actor: ACTOR },
            requireWorktree(tx, worktreeId),
            'preserved',
            'active',
            { attemptId, portBase: base },
          );
        } else {
          tx.insert(schema.worktrees)
            .values({
              id: worktreeId,
              jobId: job.id,
              taskId,
              repositoryId: repo.id,
              path,
              branch,
              baseSha,
              state: 'active',
              portBase: base,
              createdAt: now,
            })
            .run();
          appendEvent(tx, {
            entityKind: 'worktree',
            entityId: worktreeId,
            jobId: job.id,
            type: 'worktree.created',
            actor: ACTOR,
            payload: {
              taskId,
              to: 'active',
              path,
              branch,
              baseSha,
              portBase: base,
              // The Dependency Base: the Tasks whose approved heads `baseSha` holds (ADR-0021).
              dependencyBase: worktree.dependencies ?? [],
            },
          });
        }
        tx.insert(schema.attempts)
          .values({
            id: attemptId,
            taskId,
            n,
            cause,
            state: 'running',
            harnessId: rescan?.harnessId ?? (remerge ? MERGE_HARNESS_ID : harness.id),
            harnessVersion:
              rescan === undefined
                ? remerge
                  ? null
                  : this.opts.harnessVersion
                : rescan.harnessVersion,
            developerExitJson: rescan?.developerExitJson ?? null,
            tier: TIER,
            promptTemplateId: remerge ? MERGE_TEMPLATE.id : TASK_TEMPLATE_ID,
            promptTemplateHash: remerge ? MERGE_TEMPLATE.hash : TASK_TEMPLATE_HASH,
            packetJson: JSON.stringify(packet),
            worktreeId,
            baseSha,
            commitsJson: '[]',
            protocolViolationsJson: '[]',
            // A foreign push verified again in place keeps the foreign commits it fetched (ADR-0042).
            foreignCommitsJson: remerge ? (previous?.foreignCommitsJson ?? null) : null,
            droppedCommitsJson: remerge ? (previous?.droppedCommitsJson ?? null) : null,
            startedAt: now,
            version: 0,
          })
          .run();
        appendEvent(tx, {
          entityKind: 'attempt',
          entityId: attemptId,
          jobId: job.id,
          type: 'attempt.started',
          actor: ACTOR,
          payload: {
            taskId,
            n,
            cause,
            harnessId: harness.id,
            harnessVersion: this.opts.harnessVersion,
            tier: TIER,
            template: { id: TASK_TEMPLATE_ID, hash: TASK_TEMPLATE_HASH },
            worktreeId,
            baseSha,
            priorFindings: priorFindings.length,
            answers: answers.length,
            guidance: guidance.length,
            prFeedback: feedback.entries.length,
          },
        });
        markFeedbackCarried(tx, feedback.rowIds, attemptId);
        stepTask(
          tx,
          { jobId: job.id, actor: ACTOR },
          requireTask(tx, taskId, 'claimed'),
          'running',
          {
            payload: { attemptId },
          },
        );
        return base;
      },
    );
    this.opts.onCommit();

    const env = guardrailEnv(this.opts.runtimeEnv, {
      FACTORY_JOB_ID: job.id,
      FACTORY_TASK_ID: taskId,
      FACTORY_ATTEMPT_ID: attemptId,
      FACTORY_PORT_BASE: String(portBase),
      PORT: String(portBase),
      CI: 'true',
    });
    const ctx: AttemptContext = {
      harness,
      slot,
      job,
      task,
      definition,
      repo,
      attemptId,
      n,
      path,
      baseSha,
      worktreeId,
      env,
      packet,
    };
    if (await this.stopped(ctx)) return;
    if (remerge) {
      this.toVerifying(ctx, null);
      await this.verifyStep(ctx);
      return;
    }
    if (rescan !== undefined) {
      this.toVerifying(ctx, rescan.developerExitJson);
      await this.verifyStep(ctx);
      return;
    }
    await this.develop(ctx);
  }

  /**
   * The Integration Task's merge Attempt (ADR-0034). Under the clone's setup
   * lock: the default branch is fetched, the approved Task Branches merged
   * onto it `--no-ff` in topological order (ties by key), and the result
   * checked out in a new Worktree on `factory/<job-id>/integration`. A
   * conflict blocks the Task with `base_merge_conflict` (no Attempt or
   * Worktree is made). Otherwise the Attempt starts at `verifying` and the
   * factory verifies the integration head like any Attempt.
   */
  private async runMerge(
    harness: AgentHarness,
    input: {
      task: TaskRow;
      definition: TaskDefinition;
      job: typeof schema.jobs.$inferSelect;
      repo: typeof schema.repositories.$inferSelect;
      n: number;
      /** The newest Attempt an approved rebuild replaces (ADR-0089). */
      replaced: { id: string } | undefined;
    },
    slot: Slot,
  ): Promise<void> {
    const { db } = this.opts;
    const { task, definition, job, repo, n, replaced } = input;
    const cause: AttemptCause = replaced === undefined ? 'merge' : 'rebuild_merge';
    const clone = repo.clonePath;
    const attemptId = newId('att');
    // Named by the Attempt too: a directory a crash left before its row was written never
    // blocks this one (it stays where it is, never deleted).
    const at = integrationWorktree({
      workspaceRoot: this.opts.workspaceRoot,
      repositoryId: repo.id,
      jobId: job.id,
      taskId: task.id,
      attemptId,
    });
    const sources = integrationSources(db, task);
    const built = await this.withClone(clone, async () => {
      const baseSha = await fetchBase(db, repo);
      if (baseSha === undefined)
        throw new Error(`the Factory Clone has no ${repo.defaultBranch} to integrate onto`);
      const merge = await mergeTaskBranches(clone, {
        baseSha,
        integrationBranch: at.branch,
        sources,
      });
      if (merge.kind === 'conflict') return { ...merge, baseSha };
      await excludeResultFile(clone);
      mkdirSync(dirname(at.path), { recursive: true });
      // A rebuild after a Replan: the cancelled Integration Task's Worktree lets go of the
      // branch (detached at the same commit; every Attempt head stays at its pinned ref).
      const detached =
        replaced === undefined
          ? await releaseBranch(clone, at.branch)
          : await quarantineBranch(clone, at.branch, replaced.id);
      await addWorktree({
        repo: clone,
        path: at.path,
        branch: at.branch,
        startSha: merge.headSha,
        resetBranch: true,
      });
      return { ...merge, baseSha, detached };
    });
    if (built.kind === 'conflict') {
      blockOnIntegrationConflict(
        db,
        { jobId: job.id, actor: ACTOR },
        task.id,
        { ...built, integrationBranch: at.branch },
        settleExecution,
      );
      this.opts.onCommit();
      return;
    }
    if (replaced !== undefined && this.opts.crashAt === 'rebuild.after_merge') {
      process.kill(process.pid, 'SIGKILL');
    }
    const { baseSha, headSha } = built;
    const worktreeId = newId('wt');
    const packet = this.packet({
      job,
      task,
      definition,
      repo,
      path: at.path,
      branch: at.branch,
      baseSha,
      wallClockMs: this.wallClockMs,
      priorFindings: [],
      answers: [],
      scopeDecisions: [],
      guidance: [],
      prFeedback: [],
      upstream: [],
    });
    const portBase = changeJob(
      db,
      { jobId: job.id, expectedVersion: 'current', actor: ACTOR },
      (tx) => {
        const op = { jobId: job.id, actor: ACTOR };
        const base = allocatePortBlock(tx, {
          holder: `${this.holder}/${attemptId}`,
          expiresAt: leaseExpiry(),
        });
        const now = new Date().toISOString();
        clearRebuild(tx, task.id);
        tx.insert(schema.worktrees)
          .values({
            id: worktreeId,
            jobId: job.id,
            taskId: task.id,
            repositoryId: repo.id,
            path: at.path,
            branch: at.branch,
            baseSha,
            state: 'active',
            portBase: base,
            createdAt: now,
          })
          .run();
        appendEvent(tx, {
          entityKind: 'worktree',
          entityId: worktreeId,
          jobId: job.id,
          type: 'worktree.created',
          actor: ACTOR,
          payload: {
            taskId: task.id,
            to: 'active',
            path: at.path,
            branch: at.branch,
            baseSha,
            portBase: base,
            // What the Integration Branch holds: each Task Branch merged --no-ff, in this order.
            integrated: sources
              .filter((src) => built.merged.includes(src.key))
              .map((src) => ({ key: src.key, branch: src.branch, headSha: src.headSha })),
            headSha,
            ...(built.detached.length === 0 ? {} : { detached: built.detached }),
          },
        });
        tx.insert(schema.attempts)
          .values({
            id: attemptId,
            taskId: task.id,
            n,
            cause,
            // The factory merged; verification runs under the Tier 0 guardrail like any Attempt's.
            state: 'verifying',
            harnessId: MERGE_HARNESS_ID,
            harnessVersion: null,
            tier: TIER,
            promptTemplateId: MERGE_TEMPLATE.id,
            promptTemplateHash: MERGE_TEMPLATE.hash,
            packetJson: JSON.stringify(packet),
            worktreeId,
            baseSha,
            commitsJson: '[]',
            protocolViolationsJson: '[]',
            startedAt: now,
            version: 0,
          })
          .run();
        appendEvent(tx, {
          entityKind: 'attempt',
          entityId: attemptId,
          jobId: job.id,
          type: 'attempt.started',
          actor: ACTOR,
          payload: {
            taskId: task.id,
            n,
            cause,
            harnessId: MERGE_HARNESS_ID,
            tier: TIER,
            worktreeId,
            baseSha,
            headSha,
            merged: built.merged,
          },
        });
        const claimed = requireTask(tx, task.id, 'claimed');
        const running = stepTask(tx, op, claimed, 'running', { payload: { attemptId } });
        stepTask(tx, op, running, 'verifying', { payload: { attemptId, headSha } });
        return base;
      },
    );
    this.opts.onCommit();
    const ctx: AttemptContext = {
      harness,
      slot,
      job,
      task,
      definition,
      repo,
      attemptId,
      n,
      path: at.path,
      baseSha,
      worktreeId,
      env: guardrailEnv(this.opts.runtimeEnv, {
        FACTORY_JOB_ID: job.id,
        FACTORY_TASK_ID: task.id,
        FACTORY_ATTEMPT_ID: attemptId,
        FACTORY_PORT_BASE: String(portBase),
        PORT: String(portBase),
        CI: 'true',
      }),
      packet,
    };
    if (await this.stopped(ctx)) return;
    await this.verifyMerge(ctx);
  }

  /**
   * The approved Integration Task's base merge Attempt (ADR-0041; C2). Under
   * the clone's setup lock: the default branch is fetched and merged into the
   * approved Integration Branch head (one two-parent commit, never a rebase),
   * and the Worktree's branch moved to it. A conflict blocks the Task with
   * `base_merge_conflict` (no Attempt is made). Otherwise the Attempt starts at
   * `verifying` on the new `(head, base)`, the Worktree's base becomes the new
   * base, and the factory verifies it like the merge Attempt; its review step
   * re-anchors the Review or runs the Integration Review ({@link reviewStep}).
   */
  private async runBaseMerge(
    harness: AgentHarness,
    input: {
      task: TaskRow;
      definition: TaskDefinition;
      job: typeof schema.jobs.$inferSelect;
      repo: typeof schema.repositories.$inferSelect;
      n: number;
    },
    slot: Slot,
  ): Promise<void> {
    const { db } = this.opts;
    const { task, definition, job, repo, n } = input;
    const clone = repo.clonePath;
    const approved = passedAttemptOf(db, task.id);
    if (approved === undefined)
      throw new Error(`Task ${task.key} has no approved head to merge into`);
    const worktree = requireWorktree(db, approved.worktreeId);
    if (worktree.state !== 'preserved') {
      throw new Error(`the Worktree of Task ${task.key} is ${worktree.state}, not preserved`);
    }
    const built = await this.withClone(clone, async () => {
      const baseSha = await fetchBase(db, repo);
      if (baseSha === undefined)
        throw new Error(`the Factory Clone has no ${repo.defaultBranch} to merge in`);
      const merged = await mergeBaseIn(clone, {
        headSha: approved.headSha,
        baseSha,
        defaultBranch: repo.defaultBranch,
        integrationBranch: worktree.branch,
      });
      if (merged.kind === 'conflict') return merged;
      const dirty = await uncommittedPaths(worktree.path);
      if (dirty.length > 0) {
        throw new Error(
          `the Integration Branch Worktree has uncommitted changes (${dirty.join(', ')}): the base is not merged over them`,
        );
      }
      await resetWorktreeTo(worktree.path, merged.headSha);
      return merged;
    });
    if (built.kind === 'conflict') {
      blockOnBaseMergeConflict(db, { jobId: job.id, actor: ACTOR }, task.id, {
        headSha: approved.headSha,
        baseSha: built.baseSha,
        paths: built.paths,
        defaultBranch: repo.defaultBranch,
        integrationBranch: worktree.branch,
      });
      this.opts.onCommit();
      return;
    }
    const { baseSha, headSha } = built;
    await this.verifyFactoryHead(harness, { task, definition, job, repo, n }, slot, {
      cause: 'base_merge',
      worktree,
      baseSha,
      headSha,
      started: {
        fromHeadSha: approved.headSha,
        fromBaseSha: approved.baseSha,
        // False when the base was already in the head: no merge commit was needed.
        mergedIn: built.merged,
      },
      foreignCommits: null,
      droppedCommits: null,
    });
  }

  /**
   * The approved Integration Task's `foreign_push` Attempt (ADR-0042; #63).
   * Under the clone's setup lock: the Integration Branch is fetched from
   * GitHub and the Worktree's branch moved to its head (`reset --keep`), so
   * the foreign commits are never overwritten and every later factory push
   * fast-forwards from them. The commits it holds that the approved head does
   * not are recorded as foreign. Then the factory verifies that head like a
   * merge Attempt, on the approved base: the path-scope Gate over the union of
   * the Plan Tasks' writable globs, every command, and the Integration Review,
   * which runs again (nothing is re-anchored).
   */
  private async runForeignPush(
    harness: AgentHarness,
    input: {
      task: TaskRow;
      definition: TaskDefinition;
      job: typeof schema.jobs.$inferSelect;
      repo: typeof schema.repositories.$inferSelect;
      n: number;
    },
    slot: Slot,
  ): Promise<void> {
    const { db } = this.opts;
    const { task, repo } = input;
    const clone = repo.clonePath;
    const approved = passedAttemptOf(db, task.id);
    if (approved === undefined)
      throw new Error(`Task ${task.key} has no approved head to adopt a foreign push over`);
    if (repo.githubOwner === null || repo.githubName === null)
      throw new Error(`Task ${task.key}'s Repository has no GitHub coordinates to fetch from`);
    const coordinates = { owner: repo.githubOwner, name: repo.githubName };
    const worktree = requireWorktree(db, approved.worktreeId);
    if (worktree.state !== 'preserved') {
      throw new Error(`the Worktree of Task ${task.key} is ${worktree.state}, not preserved`);
    }
    const fetched = await this.withClone(clone, async () => {
      // It may have merged in a newer base, whose history the secret scan leaves out.
      const fetchedBase = await fetchBase(db, repo);
      if (fetchedBase === undefined)
        throw new Error(`the Factory Clone has no ${repo.defaultBranch} to compare with`);
      // Whatever the branch holds now: a later push than the one the poller saw is adopted too.
      const headSha = await fetchBranchHead(clone, githubRemoteUrl(coordinates), worktree.branch);
      if (headSha === undefined) {
        throw new Error(
          `${coordinates.owner}/${coordinates.name} has no ${worktree.branch} to fetch the foreign push from`,
        );
      }
      const dirty = await uncommittedPaths(worktree.path);
      if (dirty.length > 0) {
        throw new Error(
          `the Integration Branch Worktree has uncommitted changes (${dirty.join(', ')}): the foreign push is not checked out over them`,
        );
      }
      const fastForward = await isAncestor(clone, approved.headSha, headSha);
      const approvedRewrite = task.foreignRewriteApprovedSha;
      // The approved commits a rewrite drops from the branch (none for a fast-forward).
      const dropped = fastForward
        ? []
        : await authoredCommitsBetween(clone, headSha, approved.headSha);
      const decision = foreignPushAdoption({
        fastForward,
        holdsApprovedRewrite:
          approvedRewrite !== null && (await isAncestor(clone, approvedRewrite, headSha)),
      });
      // A rewrite waits for a human's Approval: nothing is checked out, nothing pushed back.
      if (decision === 'needs_approval') return { kind: 'rewrite' as const, headSha, dropped };
      const commits = await authoredCommitsBetween(clone, approved.headSha, headSha);
      await resetWorktreeTo(worktree.path, headSha);
      return { kind: 'adopt' as const, headSha, commits, dropped, fastForward };
    });
    if (fetched.kind === 'rewrite') {
      blockOnForeignRewrite(db, { jobId: input.job.id, actor: ACTOR }, task.id, {
        approvedHeadSha: approved.headSha,
        rewriteSha: fetched.headSha,
        dropped: fetched.dropped.length,
        branch: worktree.branch,
      });
      this.opts.onCommit();
      return;
    }
    await this.verifyFactoryHead(harness, input, slot, {
      cause: 'foreign_push',
      worktree,
      baseSha: approved.baseSha,
      headSha: fetched.headSha,
      started: {
        fromHeadSha: approved.headSha,
        seenHeadSha: task.foreignHeadSha,
        // False when the foreign push rewrote the branch rather than adding to it.
        fastForward: fetched.fastForward,
        foreignCommits: fetched.commits.map((c) => c.sha),
        droppedCommits: fetched.dropped.map((c) => c.sha),
        // The rewrite a human approved through adopt_rewrite, when it was one.
        approvedRewriteSha: fetched.fastForward ? null : task.foreignRewriteApprovedSha,
      },
      foreignCommits: fetched.commits,
      droppedCommits: fetched.dropped,
    });
  }

  /**
   * Records a factory-made Attempt (`base_merge`, `foreign_push`; no Harness)
   * at `verifying` on `(headSha, baseSha)` in the preserved Worktree the
   * caller already moved to `headSha`, clears the Task's request, and runs
   * the factory's Gates on it ({@link verifyMerge}).
   */
  private async verifyFactoryHead(
    harness: AgentHarness,
    input: {
      task: TaskRow;
      definition: TaskDefinition;
      job: typeof schema.jobs.$inferSelect;
      repo: typeof schema.repositories.$inferSelect;
      n: number;
    },
    slot: Slot,
    made: {
      cause: 'base_merge' | 'foreign_push';
      worktree: { id: string; path: string; branch: string };
      baseSha: string;
      headSha: string;
      started: Record<string, unknown>;
      foreignCommits: ForeignCommit[] | null;
      droppedCommits: ForeignCommit[] | null;
    },
  ): Promise<void> {
    const { db } = this.opts;
    const { task, definition, job, repo, n } = input;
    const { worktree, baseSha, headSha, cause } = made;
    const attemptId = newId('att');
    const packet = this.packet({
      job,
      task,
      definition,
      repo,
      path: worktree.path,
      branch: worktree.branch,
      baseSha,
      wallClockMs: this.wallClockMs,
      priorFindings: [],
      answers: [],
      scopeDecisions: [],
      guidance: [],
      prFeedback: [],
      upstream: [],
    });
    const portBase = changeJob(
      db,
      { jobId: job.id, expectedVersion: 'current', actor: ACTOR },
      (tx) => {
        const op = { jobId: job.id, actor: ACTOR };
        const base = allocatePortBlock(tx, {
          holder: `${this.holder}/${attemptId}`,
          expiresAt: leaseExpiry(),
        });
        const now = new Date().toISOString();
        // Later Attempts (a Rework) diff against this base (a merged-in one, ADR-0041).
        tx.update(schema.worktrees)
          .set({ portBase: base, baseSha })
          .where(eq(schema.worktrees.id, worktree.id))
          .run();
        stepWorktree(tx, op, requireWorktree(tx, worktree.id), 'preserved', 'active', {
          attemptId,
          portBase: base,
          baseSha,
          headSha,
        });
        tx.insert(schema.attempts)
          .values({
            id: attemptId,
            taskId: task.id,
            n,
            cause,
            state: 'verifying',
            harnessId: MERGE_HARNESS_ID,
            harnessVersion: null,
            tier: TIER,
            promptTemplateId: MERGE_TEMPLATE.id,
            promptTemplateHash: MERGE_TEMPLATE.hash,
            packetJson: JSON.stringify(packet),
            worktreeId: worktree.id,
            baseSha,
            commitsJson: '[]',
            protocolViolationsJson: '[]',
            foreignCommitsJson:
              made.foreignCommits === null ? null : JSON.stringify(made.foreignCommits),
            droppedCommitsJson:
              made.droppedCommits === null || made.droppedCommits.length === 0
                ? null
                : JSON.stringify(made.droppedCommits),
            startedAt: now,
            version: 0,
          })
          .run();
        appendEvent(tx, {
          entityKind: 'attempt',
          entityId: attemptId,
          jobId: job.id,
          type: 'attempt.started',
          actor: ACTOR,
          payload: {
            taskId: task.id,
            n,
            cause,
            harnessId: MERGE_HARNESS_ID,
            tier: TIER,
            worktreeId: worktree.id,
            headSha,
            baseSha,
            ...made.started,
          },
        });
        // The request is answered by this Attempt: a crash before here redoes it from the approved head.
        tx.update(schema.tasks)
          .set(
            cause === 'base_merge'
              ? { baseMergeRequested: false }
              : { foreignHeadSha: null, foreignRewriteApprovedSha: null },
          )
          .where(eq(schema.tasks.id, task.id))
          .run();
        const claimed = requireTask(tx, task.id, 'claimed');
        const running = stepTask(tx, op, claimed, 'running', { payload: { attemptId } });
        stepTask(tx, op, running, 'verifying', { payload: { attemptId, headSha } });
        return base;
      },
    );
    this.opts.onCommit();
    const ctx: AttemptContext = {
      harness,
      slot,
      job,
      task,
      definition,
      repo,
      attemptId,
      n,
      path: worktree.path,
      baseSha,
      worktreeId: worktree.id,
      env: guardrailEnv(this.opts.runtimeEnv, {
        FACTORY_JOB_ID: job.id,
        FACTORY_TASK_ID: task.id,
        FACTORY_ATTEMPT_ID: attemptId,
        FACTORY_PORT_BASE: String(portBase),
        PORT: String(portBase),
        CI: 'true',
      }),
      packet,
    };
    if (await this.stopped(ctx)) return;
    await this.verifyMerge(ctx);
  }

  /**
   * The factory's Gates on the integration head (ADR-0034): the path-scope
   * Gate over the union of the Plan Tasks' writable globs, every de-duplicated
   * verification command, and their criteria, with Evidence tied to the
   * integration `(head_sha, base_sha)`. No review runs here (the Integration
   * Review is its own Stage). A failed Gate ends the Attempt `gates_failed`,
   * routed like any other. Reads what it needs from git and the row, so a
   * resumed verification starts here too.
   */
  private async verifyMerge(ctx: AttemptContext): Promise<void> {
    const { path, baseSha, attemptId, definition } = ctx;
    const headSha = await resolveCommit(path, 'HEAD');
    if (headSha === undefined) throw new Error(`the Worktree ${path} has no HEAD`);
    await updateRef(ctx.repo.clonePath, attemptRef(attemptId), headSha);
    const facts: Inspection = {
      headSha,
      commits: (await commitsBetween(path, baseSha, headSha)).map((c) => c.sha),
      wipCommit: null,
      violations: [],
      // No Harness ran, so no Task Result was asked for.
      result: { kind: 'missing' },
    };
    const self = { id: attemptId, n: ctx.n };
    const scopeViolations = await this.pathGate(ctx, headSha);
    const stopped = await this.secretGate(ctx, headSha);
    let outcome: Outcome;
    let verificationRuns: VerificationRunRecord[] = [];
    let decision: IntegrationReviewSkip | undefined;
    if (stopped !== undefined) {
      outcome = stopped;
    } else if (scopeViolations.length > 0) {
      outcome = {
        state: 'failed',
        exitReason: 'gates_failed',
        detail: scopeViolations.map((v) => `[${v.rule}] ${v.message}`).join('; '),
        findings: scopeViolations.map((v) => scopeFinding(self, v)),
      };
    } else {
      // The Integration Branch is verified on installed dependencies too (ADR-0047).
      const setup = await this.setup(ctx);
      if (setup.kind === 'stopped') return;
      if (setup.kind === 'failed') {
        outcome = setupFailedOutcome(setup.detail);
      } else {
        const verified = await this.verify(ctx);
        if (verified === undefined) return; // stopped during verification
        verificationRuns = verified;
        const at = { headSha, baseSha };
        const problems: [rule: string, problem: string][] = [
          ...verificationProblems(
            at,
            verificationRuns.map((r) => ({ ...r, ...at })),
          ).map((p) => ['verification', p] as [string, string]),
          ...(await worktreeProblems(path, headSha, 'verification')).map(
            (p) => ['worktree.clean', p] as [string, string],
          ),
          ...commandCriteriaFailures(
            verificationRuns,
            criteriaCoveredBy(this.opts.db, ctx.job.id, definition.acceptance),
          ).map((p) => ['criteria', p] as [string, string]),
        ];
        decision =
          problems.length === 0 ? await this.integrationReviewDecision(ctx, headSha) : undefined;
        // A merge Attempt redone after one interrupted in its Integration Review is reviewed
        // again: an Integration Review once started is never skipped (ADR-0035).
        const reviewing = stageIdOfTask(this.opts.db, ctx.task.id) === 'integration_review';
        if (problems.length === 0 && (reviewing || (decision !== undefined && !decision.skip))) {
          // Every Gate passed: the Integration Review judges the combined change (ADR-0035).
          this.toReview({
            jobId: ctx.job.id,
            taskId: ctx.task.id,
            attemptId,
            baseSha,
            inspection: facts,
            resultContent: undefined,
            verificationRuns,
            usage: null,
            ...(decision === undefined ? {} : { enterReview: decision }),
          });
          await this.reviewStep(ctx);
          return;
        }
        outcome =
          problems.length === 0
            ? {
                state: 'passed',
                exitReason: 'completed',
                detail: `the Integration Branch's verification passed on ${headSha}${decision?.skip === true ? `; the Integration Review is skipped: ${decision.reason}` : ''}`,
              }
            : {
                state: 'failed',
                exitReason: 'gates_failed',
                detail: problems.map(([, p]) => p).join('; '),
                findings: problems.map(([rule, p]) => gateFinding(self, rule, p)),
              };
      }
    }
    this.finish({
      jobId: ctx.job.id,
      taskId: ctx.task.id,
      attemptId,
      worktreeId: ctx.worktreeId,
      baseSha,
      inspection: facts,
      resultContent: undefined,
      verificationRuns,
      outcome,
      usage: null,
      ...(decision === undefined ? {} : { enterReview: decision }),
    });
  }

  /**
   * The Integration Task's Gates passed on `headSha` while it runs in
   * `integration` (ADR-0035): whether its Integration Review runs, or is
   * skipped by the pure rule (one Plan Task, and the Integration Branch's tree
   * is that Task's reviewed head tree). `undefined` when there is none to
   * enter: a Plan Task, a Job created at `feature` v3, or an Integration Review
   * already started (its Rework is reviewed again, never skipped).
   */
  private async integrationReviewDecision(
    ctx: AttemptContext,
    headSha: string,
  ): Promise<IntegrationReviewSkip | undefined> {
    const { db } = this.opts;
    if (ctx.task.kind !== 'integration') return undefined;
    const state = readJobState(db, ctx.job.id);
    if (latestStageRun(state, 'integration_review')?.state !== 'pending') return undefined;
    const plan = latestArtifact(db, ctx.job.id, 'plan');
    const planTasks = db
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(
        and(
          eq(schema.tasks.jobId, ctx.job.id),
          eq(schema.tasks.kind, 'plan'),
          eq(schema.tasks.planArtifactId, plan?.id ?? ''),
        ),
      )
      .all();
    // The one Plan Task's head the Integration Branch merged, if a review approved that head.
    const [merged] = planTasks.length === 1 ? integrationSources(db, ctx.task) : [];
    const reviewed =
      merged === undefined
        ? undefined
        : db
            .select({ headSha: schema.reviews.headSha })
            .from(schema.reviews)
            .where(
              and(
                eq(schema.reviews.taskId, merged.taskId),
                eq(schema.reviews.headSha, merged.headSha),
                eq(schema.reviews.outcome, 'approved'),
              ),
            )
            .get();
    return integrationReviewSkip({
      planTasks: planTasks.length,
      integrationTree: await treeOf(ctx.path, headSha),
      reviewedTree:
        reviewed === undefined ? null : await treeOf(ctx.repo.clonePath, reviewed.headSha),
    });
  }

  /**
   * Carries on with an Attempt a previous runtime left in progress, as
   * recovery decided (ADR-0012): re-attached to its Harness process, or
   * resumed at the factory's own step. Nothing that was stored is redone.
   */
  private async resumeAttempt(
    harness: AgentHarness,
    r: Extract<Resumption, { kind: 'reattach' | 'resume' }>,
    slot: Slot,
  ): Promise<void> {
    const ctx = this.contextOf(harness, r.attemptId, slot);
    const attempt = requireAttempt(this.opts.db, r.attemptId);
    if (await this.stopped(ctx)) return;
    const recorded = attempt.processJson === null ? undefined : parseProcess(attempt.processJson);
    if (r.kind === 'reattach' && recorded?.kind === 'harness') {
      const reattached = await this.reattachRun(harness, ctx, recorded);
      const from = { kind: 'reattached' as const, run: recorded.run ?? 1, reattached };
      if (recorded.role === 'developer') await this.develop(ctx, from);
      else await this.reviewStep(ctx, from);
      return;
    }
    await this.goOn(ctx, attempt);
  }

  /** Goes on with an Attempt in progress from its step, at the Harness Run it waited for, if any. */
  private async goOn(
    ctx: AttemptContext,
    attempt: typeof schema.attempts.$inferSelect,
  ): Promise<void> {
    const wait = attempt.waitJson === null ? undefined : parseWait(attempt.waitJson);
    const from: GoOnFrom | undefined =
      wait === undefined ? undefined : { kind: 'waited', run: wait.run, rejected: wait.rejected };
    if (attempt.state === 'running' && attempt.developerExitJson !== null) {
      this.toVerifying(ctx, attempt.developerExitJson);
      await this.verifyStep(ctx);
    } else if (attempt.state === 'running') {
      await this.develop(ctx, from);
    } else if (attempt.state === 'verifying') {
      await this.verifyStep(ctx);
    } else {
      await this.reviewStep(ctx, from);
    }
  }

  /**
   * Goes on with an Attempt claimed again because its next Harness Run can now
   * start (ADR-0093): new ports for its Worktree, then that Harness Run.
   */
  private async goOnWaiting(harness: AgentHarness, attemptId: string, slot: Slot): Promise<void> {
    const { db } = this.opts;
    const attempt = requireAttempt(db, attemptId);
    db.transaction(
      (tx) => {
        const portBase = allocatePortBlock(tx, {
          holder: `${this.holder}/${attemptId}`,
          expiresAt: leaseExpiry(),
        });
        tx.update(schema.worktrees)
          .set({ portBase })
          .where(eq(schema.worktrees.id, attempt.worktreeId))
          .run();
      },
      { behavior: 'immediate' },
    );
    const ctx = this.contextOf(harness, attemptId, slot);
    if (await this.stopped(ctx)) return;
    await this.goOn(ctx, attempt);
  }

  /**
   * The Attempt's next Harness Run can't start yet: it saves which one that is
   * and gives back its Lease, capacity tokens and ports (ADR-0093). Its
   * Worktree stays as it is, and the claim that finds nothing in its way goes on.
   */
  private waitForHarness(
    ctx: AttemptContext,
    wait: HarnessWaitState,
    reasons: readonly HarnessWaitReason[],
  ): void {
    // Shutting down or cancelled: `stopped` ends it instead.
    if (sweptAttempt(ctx.attemptId) || this.stopReason(ctx.job.id, ctx.task.id) !== undefined) {
      return;
    }
    ctx.waiting = true;
    const jobId = ctx.job.id;
    changeJob(this.opts.db, { jobId, expectedVersion: 'current', actor: ACTOR }, (tx) => {
      tx.update(schema.attempts)
        .set({ waitJson: JSON.stringify(wait) })
        .where(eq(schema.attempts.id, ctx.attemptId))
        .run();
      appendEvent(tx, {
        entityKind: 'attempt',
        entityId: ctx.attemptId,
        jobId,
        type: 'attempt.waiting',
        actor: ACTOR,
        payload: { taskId: ctx.task.id, n: ctx.n, role: wait.role, run: wait.run, reasons },
      });
      releaseAttemptTokens(tx, ctx.task.id, requireWorktree(tx, ctx.worktreeId).portBase);
    });
    this.opts.onCommit();
  }

  /** The Attempt's context, rebuilt from its rows and its Task Packet. */
  private contextOf(harness: AgentHarness, attemptId: string, slot: Slot): AttemptContext {
    const { db } = this.opts;
    const attempt = requireAttempt(db, attemptId);
    const task = db.select().from(schema.tasks).where(eq(schema.tasks.id, attempt.taskId)).get();
    if (task === undefined) throw new Error(`Attempt ${attemptId} has no Task`);
    const job = db.select().from(schema.jobs).where(eq(schema.jobs.id, task.jobId)).get();
    const repo = db
      .select()
      .from(schema.repositories)
      .where(eq(schema.repositories.id, task.repositoryId))
      .get();
    if (job === undefined || repo === undefined)
      throw new Error(`Task ${task.id} has no Job or Repository`);
    const worktree = requireWorktree(db, attempt.worktreeId);
    const packet = TaskPacketSchema.parse(JSON.parse(attempt.packetJson));
    return {
      harness,
      slot,
      job,
      task,
      definition: TaskDefinitionSchema.parse(JSON.parse(task.definitionJson)),
      repo,
      attemptId,
      n: attempt.n,
      path: worktree.path,
      baseSha: attempt.baseSha,
      worktreeId: worktree.id,
      env: guardrailEnv(this.opts.runtimeEnv, {
        FACTORY_JOB_ID: job.id,
        FACTORY_TASK_ID: task.id,
        FACTORY_ATTEMPT_ID: attemptId,
        FACTORY_PORT_BASE: String(worktree.portBase),
        PORT: String(worktree.portBase),
        CI: 'true',
      }),
      packet,
    };
  }

  /**
   * The developer Harness Runs: one, plus one re-prompt (a new Session, same
   * Attempt) when it exits cleanly without a valid Task Result. The re-prompt
   * carries the violated rules. `from`: the Harness Run to go on at.
   */
  private async develop(ctx: AttemptContext, from?: GoOnFrom): Promise<void> {
    const { path } = ctx;
    if (from?.kind !== 'reattached') {
      // The developer works on installed dependencies, as verification does (ADR-0047).
      const setup = await this.setup(ctx);
      if (setup.kind === 'stopped') return;
      if (setup.kind === 'failed') {
        await this.failSetup(ctx, setup.detail);
        return;
      }
    }
    let result: HarnessRawResult | undefined;
    let rejected = from?.kind === 'waited' ? from.rejected : undefined;
    for (let run = from?.run ?? 1; run <= DEVELOPER_RUNS; run++) {
      /** What is wrong with this Harness Run's Task Result; `undefined` when it did not exit 0. */
      let issues: RuleIssue[] | undefined;
      const evaluate = (r: HarnessRawResult) => {
        if (!exitedCleanly(r)) return { outcome: 'harness_failed' };
        issues = taskResultIssues(readTaskResult(path));
        return issues.length === 0 ? { outcome: 'valid' } : { outcome: 'invalid', issues };
      };
      const input = {
        role: 'developer' as const,
        template: { id: TASK_TEMPLATE_ID, hash: TASK_TEMPLATE_HASH },
        run,
        prompt: renderTaskPrompt(ctx.packet, rejected),
        wallClockMs: this.wallClockMs,
        ...(rejected === undefined ? {} : { reprompt: rejected }),
      };
      ({ result } =
        from?.kind === 'reattached' && run === from.run
          ? await this.finishRun(ctx, input, from.reattached, evaluate)
          : await this.harnessRun(ctx, input, evaluate));
      if (await this.stopped(ctx)) return;
      if (issues === undefined || issues.length === 0) break;
      rejected = issues;
      // The re-prompted Harness Run writes its own Task Result; the rejected one is never read again.
      if (run < DEVELOPER_RUNS)
        rmSync(join(path, dirname(RESULT_FILE)), { recursive: true, force: true });
    }
    this.toVerifying(ctx, result === undefined ? null : JSON.stringify(result.exit));
    await this.verifyStep(ctx);
  }

  /**
   * The factory's own Gates on what the developer left: the WIP commit, the
   * path-scope Gate, every verification command. Then the Attempt ends, or
   * goes to review. Reads what it needs from the Attempt's row, so a resumed
   * verification starts here too.
   */
  private async verifyStep(ctx: AttemptContext): Promise<void> {
    const { path, baseSha, attemptId, definition, harness } = ctx;
    const attempt = requireAttempt(this.opts.db, attemptId);
    if (FACTORY_MADE.has(AttemptCauseSchema.parse(attempt.cause))) {
      await this.verifyMerge(ctx);
      return;
    }
    const developerExit: HarnessExit | null =
      attempt.developerExitJson === null
        ? null
        : HarnessExitSchema.parse(JSON.parse(attempt.developerExitJson));
    const usage =
      attempt.usageJson === null ? null : UsageSchema.parse(JSON.parse(attempt.usageJson));
    const cleanExit = developerExit?.kind === 'exited' && developerExit.code === 0;
    const outside = outsideExitReason(developerExit);
    const unconfirmed = developerExit?.kind === 'hook_unconfirmed' ? developerExit : undefined;

    // Trust nothing the Harness said: read the Worktree and git.
    const inspected = await inspect(path, baseSha, attemptId);
    // Nothing a Harness Run without a confirmed hook says is accepted, its result included.
    const inspection: Inspection =
      unconfirmed === undefined ? inspected : { ...inspected, result: { kind: 'missing' } };
    if (this.opts.crashAt === 'attempt.after_inspect') process.kill(process.pid, 'SIGKILL');
    if (inspection.reworded !== undefined)
      this.recordReworded(ctx.job.id, attemptId, inspection.reworded);
    // Every Attempt's head stays reachable, whatever a later Attempt does to the branch.
    await updateRef(ctx.repo.clonePath, attemptRef(attemptId), inspection.headSha);
    const scopeViolations = await this.pathGate(ctx, inspection.headSha);
    const self = { id: attemptId, n: ctx.n };
    const resultContent =
      inspection.result.kind === 'missing'
        ? undefined
        : this.opts.artifacts.writeContent(
            inspection.result.kind === 'valid'
              ? inspection.result.value
              : inspection.result.content,
          );

    let outcome: Outcome;
    let verificationRuns: VerificationRunRecord[] = [];
    let skip: IntegrationReviewSkip | undefined;
    // First, whatever else is wrong: no later Attempt can take a secret out of these commits.
    // Except while its process may still run: a decision about a secret would hide that, and the
    // next Attempt scans these commits too.
    const stopped =
      unconfirmed?.stopped === false ? undefined : await this.secretGate(ctx, inspection.headSha);
    if (stopped !== undefined) {
      outcome = stopped;
    } else if (unconfirmed !== undefined) {
      outcome = {
        state: 'interrupted',
        exitReason: 'hook_unconfirmed',
        detail: `the ${harness.id} Harness Run ${describeHarnessExit(unconfirmed)}; its work is kept, and a human decides`,
        blocker: hookBlocker(unconfirmed),
      };
    } else if (outside !== undefined) {
      outcome = {
        state: 'interrupted',
        exitReason: outside,
        detail: `the ${harness.id} Harness Run ${outside === 'budget_stopped' ? "was stopped by a Budget's hard limit" : 'met a limit on its account'}; its work is kept, and the next Attempt continues it`,
      };
    } else if (!cleanExit) {
      outcome = {
        state: 'failed',
        exitReason: 'harness_failed',
        detail: `the ${harness.id} Harness Run ${developerExit === null ? 'did not start' : describeHarnessExit(developerExit)}`,
      };
    } else if (inspection.result.kind !== 'valid') {
      outcome = {
        state: 'failed',
        exitReason: 'invalid_output',
        detail: `the Task Result was invalid after ${String(DEVELOPER_RUNS - 1)} re-prompt: ${taskResultIssues(
          inspection.result,
        )
          .map((i) => `[${i.rule}] ${i.message}`)
          .join('; ')}`,
      };
    } else if (resultAsks(inspection.result.value)) {
      // A Question (ARCHITECTURE §8): no Gate runs on work that waits for an answer.
      this.askHuman(ctx, { inspection, resultContent, usage, result: inspection.result.value });
      return;
    } else if (inspection.result.value.status !== 'done') {
      outcome = {
        state: 'failed',
        exitReason: 'not_done',
        detail: `the Task Result's status is ${inspection.result.value.status}, not done or needs_decision`,
      };
    } else if (scopeViolations.length > 0) {
      // The path-scope Gate (ARCHITECTURE §7 step 3): nothing runs on out-of-scope work.
      outcome = {
        state: 'failed',
        exitReason: 'gates_failed',
        detail: scopeViolations.map((v) => `[${v.rule}] ${v.message}`).join('; '),
        findings: scopeViolations.map((v) => scopeFinding(self, v)),
      };
    } else {
      // Verification runs on installed dependencies: set up first when they changed (ADR-0047).
      const setup = await this.setup(ctx);
      if (setup.kind === 'stopped') return;
      if (setup.kind === 'failed') {
        outcome = setupFailedOutcome(setup.detail);
      } else {
        const verified = await this.verify(ctx);
        if (verified === undefined) return; // stopped during verification
        verificationRuns = verified;
        const at = { headSha: inspection.headSha, baseSha };
        const problems: [rule: string, problem: string][] = [
          ...verificationProblems(
            at,
            verificationRuns.map((r) => ({ ...r, ...at })),
          ).map((p) => ['verification', p] as [string, string]),
          ...(await worktreeProblems(path, inspection.headSha, 'verification')).map(
            (p) => ['worktree.clean', p] as [string, string],
          ),
          ...commandCriteriaFailures(
            verificationRuns,
            criteriaCoveredBy(this.opts.db, ctx.job.id, definition.acceptance),
          ).map((p) => ['criteria', p] as [string, string]),
        ];
        // The Integration Task's Rework in `integration` enters its Integration Review (ADR-0035).
        const decision =
          problems.length === 0
            ? await this.integrationReviewDecision(ctx, inspection.headSha)
            : undefined;
        if (problems.length === 0 && decision?.skip !== true) {
          // Every factory Gate passed: the independent review decides the rest.
          this.toReview({
            jobId: ctx.job.id,
            taskId: ctx.task.id,
            attemptId,
            baseSha,
            inspection,
            resultContent,
            verificationRuns,
            usage,
            ...(decision === undefined ? {} : { enterReview: decision }),
          });
          // The reviewer never sees the implementer's claims (they are stored as an Artifact).
          rmSync(join(path, dirname(RESULT_FILE)), { recursive: true, force: true });
          await this.reviewStep(ctx);
          return;
        }
        outcome =
          decision?.skip === true
            ? {
                state: 'passed',
                exitReason: 'completed',
                detail: `every Gate passed on the Integration Branch; the Integration Review is skipped: ${decision.reason}`,
              }
            : {
                state: 'failed',
                exitReason: 'gates_failed',
                detail: problems.map(([, p]) => p).join('; '),
                findings: problems.map(([rule, p]) => gateFinding(self, rule, p)),
              };
        if (decision?.skip === true) skip = decision;
      }
    }

    this.finish({
      jobId: ctx.job.id,
      taskId: ctx.task.id,
      attemptId,
      worktreeId: ctx.worktreeId,
      baseSha,
      inspection,
      resultContent,
      verificationRuns,
      outcome,
      usage,
      ...(skip === undefined ? {} : { enterReview: skip }),
    });
  }

  /**
   * The independent review of an Attempt in `in_review`, then its end. Reads
   * the reviewed head and the factory's verification from the database, so a
   * resumed review (the same head) starts here too, with no reviewer if the
   * Worktree no longer matches it. `from`: the Harness Run to go on at.
   */
  private async reviewStep(ctx: AttemptContext, from?: GoOnFrom): Promise<void> {
    const attempt = requireAttempt(this.opts.db, ctx.attemptId);
    if (attempt.headSha === null) throw new Error(`Attempt ${ctx.attemptId} has no reviewed head`);
    const facts: GitFacts = {
      headSha: attempt.headSha,
      commits: z.array(z.string()).parse(JSON.parse(attempt.commitsJson)),
      wipCommit: attempt.wipCommit,
      violations: z.array(RuleIssueSchema).parse(JSON.parse(attempt.protocolViolationsJson)),
    };
    const usage =
      attempt.usageJson === null ? null : UsageSchema.parse(JSON.parse(attempt.usageJson));
    // The Integration Task's review in `integration_review` is the Integration Review (ADR-0035).
    const scope =
      stageIdOfTask(this.opts.db, ctx.task.id) === 'integration_review' ? 'integration' : 'task';
    // A base merge-in that left the diff unchanged re-anchors the Review: no reviewer runs (ADR-0041).
    const anchored =
      attempt.cause === 'base_merge'
        ? await baseMergeReview(this.opts.db, ctx.repo.clonePath, {
            ...attempt,
            headSha: facts.headSha,
          })
        : undefined;
    const reviewed: Reviewed | undefined =
      anchored?.kind === 'reanchor' && anchored.original !== undefined
        ? {
            kind: 'reanchored',
            original: anchored.original,
            reason: anchored.reason,
            patchId: anchored.patchIdAfter,
          }
        : from?.kind === 'waited' && (await this.reviewIsStale(ctx, facts.headSha))
          ? { kind: 'stale' }
          : await this.runReviewer(ctx, facts.headSha, scope, from);
    if (reviewed === undefined) return; // stopped during the review
    // The rules may have changed while the reviewer ran.
    const at = { headSha: facts.headSha, baseSha: ctx.baseSha };
    const stopped = hasPassedScan(this.opts.db, ctx.attemptId, at, this.opts.knownSecrets())
      ? undefined
      : await this.secretGate(ctx, facts.headSha);
    finishReview(
      this.opts,
      {
        jobId: ctx.job.id,
        taskId: ctx.task.id,
        attemptId: ctx.attemptId,
        reviewedHead: facts.headSha,
        reviewed,
        current: {
          headSha: (await resolveCommit(ctx.path, 'HEAD')) ?? '(none)',
          baseSha: ctx.baseSha,
        },
        reviewerChanges:
          reviewed.kind === 'reanchored'
            ? []
            : await worktreeProblems(ctx.path, facts.headSha, 'reviewer'),
        scope,
      },
      (tx, state, step, outcome) => {
        endAttempt(tx, state, step, {
          jobId: ctx.job.id,
          taskId: ctx.task.id,
          attemptId: ctx.attemptId,
          worktreeId: ctx.worktreeId,
          baseSha: ctx.baseSha,
          inspection: facts,
          outcome: this.requireScan(tx, ctx.attemptId, at, stopped ?? outcome),
          usage,
          from: 'in_review',
          artifacts: this.opts.artifacts,
        });
      },
    );
    this.dropSpools(ctx.attemptId);
  }

  /**
   * The path-scope Gate (ARCHITECTURE §7 step 3) with the Task's Scope Grants
   * (ADR-0081). Each Sensitive Path a grant let through is recorded on the
   * Attempt. The Integration Branch may hold its Plan Tasks' granted paths, but
   * its agent may not change them: what it changed since the factory last made
   * the branch is checked against its own grants.
   */
  private async pathGate(ctx: AttemptContext, headSha: string): Promise<PathScopeViolation[]> {
    const { db, artifacts } = this.opts;
    const { path, baseSha, attemptId, definition, task } = ctx;
    const rules = gateRules(db, artifacts, task);
    const gate = evaluatePathScope(
      await changedPathKinds(path, baseSha, headSha),
      definition.scope,
      rules.all,
    );
    this.recordExceptions(ctx.job.id, attemptId, gate.exceptions);
    if (rules.all.grants.length === rules.own.grants.length) return gate.violations;
    const { cause } = requireAttempt(db, attemptId);
    if (FACTORY_MADE.has(AttemptCauseSchema.parse(cause))) return gate.violations;

    const made = db
      .select({ headSha: schema.attempts.headSha })
      .from(schema.attempts)
      .where(
        and(
          eq(schema.attempts.taskId, task.id),
          inArray(schema.attempts.cause, [...FACTORY_MADE]),
          isNotNull(schema.attempts.headSha),
        ),
      )
      .orderBy(desc(schema.attempts.n))
      .get();
    if (made?.headSha == null) throw new Error(`Integration Task ${task.id} has no merged head`);
    const changes = await changedPathKinds(path, made.headSha, headSha);
    const pathsOf = (violations: PathScopeViolation[]) => violations.flatMap((v) => v.paths);
    // Other paths outside its scope are the whole diff's business: it may put them back.
    const anyway = pathsOf(evaluatePathScope(changes, definition.scope, rules.all).violations);
    const own = pathsOf(evaluatePathScope(changes, definition.scope, rules.own).violations);
    const inherited = new Set(own.filter((p) => !anyway.includes(p)));
    // Its writable globs may cover a Sensitive Path granted only to a Plan Task.
    const sensitive = (grants: ScopeGrantRules) => grants.grants.flatMap((g) => g.sensitivePaths);
    const mine = sensitive(rules.own);
    for (const granted of sensitive(rules.all)) {
      if (changes.some((c) => c.path === granted) && !mine.includes(granted)) {
        inherited.add(granted);
      }
    }
    if (inherited.size === 0) return gate.violations;
    const paths = [...inherited].sort();
    return [
      ...gate.violations,
      {
        rule: 'scope.outside_writable',
        paths,
        message: `the Integration Task's agent changed paths only another Task's Scope Grant allows: ${paths.join(', ')}`,
      },
    ];
  }

  /** Records the Sensitive Paths the path Gate let through, once for the same ones. */
  private recordExceptions(
    jobId: string,
    attemptId: string,
    exceptions: readonly ScopeException[],
  ): void {
    const json = JSON.stringify(exceptions);
    if (requireAttempt(this.opts.db, attemptId).scopeExceptionsJson === json) return;
    this.opts.db.transaction((tx) => {
      tx.update(schema.attempts)
        .set({ scopeExceptionsJson: json })
        .where(eq(schema.attempts.id, attemptId))
        .run();
      appendEvent(tx, {
        entityKind: 'attempt',
        entityId: attemptId,
        jobId,
        type: 'attempt.scope_exceptions',
        actor: ACTOR,
        payload: { exceptions: [...exceptions] },
      });
    });
    this.opts.onCommit();
  }

  /** Whether the Worktree changed while its review waited: a review of the old head would be stale. */
  private async reviewIsStale(ctx: AttemptContext, headSha: string): Promise<boolean> {
    return (
      (await resolveCommit(ctx.path, 'HEAD')) !== headSha ||
      (await worktreeProblems(ctx.path, headSha, 'reviewer')).length > 0
    );
  }

  private get scanDeps(): SecretScanDeps {
    const { db, knownSecrets, onCommit, log } = this.opts;
    return { db, knownSecrets, onCommit, log };
  }

  /**
   * The secret-scan Gate on an Attempt's head (ADR-0088): `undefined` when it
   * passed, else how the Attempt ends. It is never Rework: a match stays in
   * git history, and a scan that couldn't finish says nothing about the work.
   */
  private async secretGate(ctx: AttemptContext, headSha: string): Promise<Outcome | undefined> {
    const { db } = this.opts;
    const { attemptId, n } = ctx;
    const scan = await scanForSecrets(this.scanDeps, {
      ...{ jobId: ctx.job.id, taskId: ctx.task.id, attemptId },
      purpose: 'approval',
      repositoryId: ctx.repo.id,
      ...{ headSha, baseSha: ctx.baseSha },
    });
    if (scan.status === 'passed') return undefined;
    if (scan.status === 'failed') return scanFailedOutcome(scan);
    // A foreign push was fetched from the remote, so its head is there.
    const foreign = requireAttempt(db, attemptId).cause === 'foreign_push';
    const stage = await secretReachOf(db, scan, ctx.repo.id, foreign ? [headSha] : []);
    const blocker = secretBlocker(scan, stage);
    return {
      state: 'failed',
      exitReason: 'secret_found',
      detail: blocker.detail,
      findings: [secretFinding({ id: attemptId, n }, blocker.detail)],
      blocker,
      secret: await secretHold(this.scanDeps, scan, stage),
    };
  }

  /**
   * Scans the Dependency Base a Task would start from. `false`: it did not
   * pass, so the claimed Task is blocked with no Attempt or Worktree.
   */
  private async scanBase(input: {
    job: typeof schema.jobs.$inferSelect;
    task: TaskRow;
    repo: typeof schema.repositories.$inferSelect;
    /** The Dependency Base, and the fetched base it adds to. */
    headSha: string;
    baseSha: string;
  }): Promise<boolean> {
    const { db } = this.opts;
    const { job, task, repo, headSha, baseSha } = input;
    const scan = await scanForSecrets(this.scanDeps, {
      ...{ jobId: job.id, taskId: task.id, attemptId: null },
      purpose: 'approval',
      repositoryId: repo.id,
      ...{ headSha, baseSha },
    });
    if (scan.status === 'passed') return true;
    const found = scan.status === 'found';
    const stage = found ? await secretReachOf(db, scan, repo.id) : 'approved';
    const hold = found ? await secretHold(this.scanDeps, scan, stage) : undefined;
    changeJob(
      db,
      { jobId: job.id, expectedVersion: 'current', actor: ACTOR },
      (tx, state, step) => {
        const joined = hold === undefined ? undefined : joinSecretItem(tx, job.id, hold);
        const found = secretBlocker(scan, stage);
        const blocker: Blocker = {
          ...(joined === undefined ? found : joinedBlocker(found, joined)),
          taskId: task.id,
          attemptId: task.id,
          createdAt: new Date().toISOString(),
        };
        stepTask(
          tx,
          { jobId: job.id, actor: ACTOR },
          requireTask(tx, task.id, 'claimed'),
          'blocked',
          {
            reason: blocker.reason,
            payload: { scanId: scan.id, headSha, baseSha },
            blocker,
            openItem: joined === undefined,
          },
        );
        if (hold !== undefined && joined === undefined) recordSecretItem(tx, task.id, hold);
        releaseAttemptTokens(tx, task.id, undefined);
        settleExecution(tx, state, step);
      },
    );
    this.opts.onCommit();
    return false;
  }

  /** A passed scan of exactly these SHAs, with the current rules, is a condition of every approval. */
  private requireScan(
    tx: Tx,
    attemptId: string,
    at: { headSha: string; baseSha: string },
    outcome: Outcome,
  ): Outcome {
    if (outcome.state !== 'passed') return outcome;
    if (hasPassedScan(tx, attemptId, at, this.opts.knownSecrets())) return outcome;
    const error = 'the rules changed after the last scan, or these commits were not scanned';
    return scanFailedOutcome({ status: 'failed', matches: [], matchCount: 0, error });
  }

  /** Puts back the Task Result of Attempt `attemptId` if the review already removed the file. */
  private restoreResult(worktree: string, attemptId: string): void {
    const file = join(worktree, RESULT_FILE);
    if (lstatOrUndefined(file) !== undefined) return;
    const stored = this.opts.db
      .select({ id: schema.artifacts.id })
      .from(schema.artifacts)
      .where(
        and(eq(schema.artifacts.attemptId, attemptId), eq(schema.artifacts.kind, 'task_result')),
      )
      .get();
    if (stored === undefined) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(this.opts.artifacts.readJson(stored.id)), { flag: 'wx' });
  }

  /** The reviewer Harness Runs of {@link reviewStep}; `undefined` when the work stopped. */
  private runReviewer(
    ctx: AttemptContext,
    headSha: string,
    scope: 'integration' | 'task',
    from: GoOnFrom | undefined,
  ): Promise<Reviewed | undefined> {
    return runReview(
      this.opts,
      {
        subject: {
          jobId: ctx.job.id,
          taskId: ctx.task.id,
          taskKey: ctx.task.key,
          attemptId: ctx.attemptId,
        },
        worktree: ctx.path,
        definition: ctx.definition,
        at: { headSha, baseSha: ctx.baseSha },
        runs: recordedRuns(this.opts, ctx.attemptId, ctx.definition),
        harnessId: ctx.harness.id,
        wallClockMs: this.reviewWallClockMs,
        firstRun: from?.run ?? 1,
        rejected: from?.kind === 'waited' ? from.rejected : undefined,
        scope,
      },
      {
        run: (input, evaluate) =>
          from?.kind === 'reattached' && input.run === from.run
            ? this.finishRun(ctx, input, from.reattached, evaluate)
            : this.harnessRun(ctx, input, evaluate),
        stopped: () => this.stopped(ctx),
      },
    );
  }

  private packet(input: {
    job: typeof schema.jobs.$inferSelect;
    task: TaskRow;
    definition: TaskDefinition;
    repo: typeof schema.repositories.$inferSelect;
    path: string;
    branch: string;
    baseSha: string;
    wallClockMs: number;
    priorFindings: AttemptFinding[];
    answers: AnsweredQuestion[];
    scopeDecisions: ScopeDecision[];
    guidance: GrantGuidance[];
    prFeedback: PrFeedbackEntry[];
    upstream: UpstreamContextItem[];
  }): TaskPacket {
    const { job, task, definition, repo } = input;
    const artifacts = this.opts.artifacts.listForJob(job.id).filter((a) => a.stageRunId !== null);
    const spec = currentSpec(this.opts.db, job.id);
    const discovery = artifacts.find((a) => a.kind === 'discovery');
    const objective =
      spec === undefined
        ? job.description || job.title
        : SpecificationProposalSchema.parse(this.opts.artifacts.readJson(spec.id)).objective;
    const files =
      discovery === undefined
        ? []
        : DiscoveryProposalSchema.parse(this.opts.artifacts.readJson(discovery.id)).files.map(
            (f) => f.path,
          );
    const criteria = criteriaCoveredBy(this.opts.db, job.id, definition.acceptance);
    const section = frozenRepositoryConfig(job.configSnapshotJson, repo);
    return TaskPacketSchema.parse({
      packetVersion: 5,
      job: { id: job.id, title: job.title, objective },
      task: {
        id: task.id,
        key: task.key,
        title: task.title,
        objective: definition.objective,
        role: definition.role,
        risk: definition.risk,
      },
      repository: {
        id: repo.id,
        name: repo.name,
        worktreePath: input.path,
        baseBranch: repo.defaultBranch,
        baseSha: input.baseSha,
        taskBranch: input.branch,
      },
      scope: {
        writable: definition.scope.writable,
        forbidden: definition.scope.forbidden,
        readHints: definition.scope.readHints,
        granted: grantedTo(this.opts.db, task.id),
      },
      acceptance: criteria.map((c) => ({ code: c.code, text: c.text, mandatory: c.mandatory })),
      verification: definition.verification.map((v) => ({
        key: v.key,
        command: v.command,
        ...(v.args === undefined ? {} : { args: v.args }),
        run: resolveVerification(v, section.commands.value).run,
        required: v.required,
      })),
      context: {
        artifacts: artifacts.map((a) => ({ id: a.id, kind: a.kind, contentHash: a.contentHash })),
        files,
        instructionFiles: section.instructionFiles.value,
        priorFindings: input.priorFindings,
        answers: input.answers,
        scopeDecisions: input.scopeDecisions,
        guidance: input.guidance,
        prFeedback: input.prFeedback,
        upstream: input.upstream,
      },
      limits: { maxTurns: MAX_TURNS, wallClockS: input.wallClockMs / 1000 },
      // The developer may ask (ARCHITECTURE §7 Question rules); the reviewer never can.
      protocol: { resultFile: RESULT_FILE, mayAskQuestions: true },
    } satisfies TaskPacket);
  }

  /** The spool directory of one process of an Attempt (ADR-0012). */
  private spoolOf(attemptId: string, label: string): string {
    return join(this.opts.spoolRoot, attemptId, label);
  }

  /** Records the process the Attempt waits on (or, with `undefined`, that it waits on none). */
  private recordProcess(
    tx: Tx | FactoryDb,
    attemptId: string,
    p: AttemptProcess | undefined,
  ): void {
    tx.update(schema.attempts)
      .set({ processJson: p === undefined ? null : JSON.stringify(p) })
      .where(eq(schema.attempts.id, attemptId))
      .run();
  }

  /**
   * One Harness Run of an Attempt, the developer's or a reviewer's, recorded
   * as `harness_run.started` / `.finished` events. Always `start`: a new
   * Session, never a resumed one. The process is recorded on the Attempt
   * before it starts, so a later runtime can find it. `evaluate` judges the
   * output for the record.
   */
  private async harnessRun(
    ctx: AttemptContext,
    input: RunInput,
    evaluate?: (result: HarnessRawResult) => { outcome: string; issues?: RuleIssue[] },
  ): Promise<{ result: HarnessRawResult | undefined; sessionRef: string | undefined }> {
    const { harness } = ctx;
    const spool = this.spoolOf(ctx.attemptId, `${input.role}-${String(input.run)}`);
    const record: AttemptProcess = {
      kind: 'harness',
      role: input.role,
      run: input.run,
      spool,
      startedAt: Date.now(),
      wallClockMs: input.wallClockMs,
      ...(input.reprompt === undefined ? {} : { rejected: [...input.reprompt] }),
    };
    const started = await this.opts.harnessRuns.start(harness, {
      owner: { taskId: ctx.task.id, attemptId: ctx.attemptId },
      n: input.run,
      place: taskLeaseId(this.opts.db, ctx.task.id),
      start: {
        role: input.role,
        prompt: input.prompt,
        cwd: ctx.path,
        env: ctx.env,
        subject: {
          jobId: ctx.job.id,
          stageId: stageIdOfTask(this.opts.db, ctx.task.id),
          taskKey: ctx.task.key,
        },
        limits: { wallClockMs: input.wallClockMs, maxTurns: MAX_TURNS },
        policy: toolPolicyOf(ctx.job.configSnapshotJson, input.role),
        spool,
      },
      payload: {
        attemptId: ctx.attemptId,
        taskId: ctx.task.id,
        template: input.template,
        ...(input.reprompt === undefined ? {} : { reprompt: { issues: input.reprompt } }),
      },
      starting: (tx, harnessRunId) => {
        this.recordProcess(tx, ctx.attemptId, { ...record, harnessRunId });
        tx.update(schema.attempts)
          .set({ waitJson: null })
          .where(eq(schema.attempts.id, ctx.attemptId))
          .run();
      },
      started: (tx, harnessRunId, run) => {
        if (input.role === 'developer' && run.sessionRef !== undefined) {
          tx.update(schema.attempts)
            .set({ sessionRef: run.sessionRef })
            .where(eq(schema.attempts.id, ctx.attemptId))
            .run();
        }
        this.recordProcess(tx, ctx.attemptId, {
          ...record,
          harnessRunId,
          executionId: run.executionId,
          ...(run.process === undefined ? {} : { pid: run.process.pid, token: run.process.token }),
        });
        return run.pid === undefined ? {} : { pid: run.pid };
      },
    });
    if (started.kind === 'waiting') {
      const { role, run, reprompt } = input;
      this.waitForHarness(
        ctx,
        { role, run, ...(reprompt === undefined ? {} : { rejected: [...reprompt] }) },
        started.reasons,
      );
      return { result: undefined, sessionRef: undefined };
    }
    if (started.kind === 'not_started') {
      this.opts.log(`task scheduler: the ${harness.id} Harness did not start: ${started.message}`);
      this.recordProcess(this.opts.db, ctx.attemptId, undefined);
      return { result: undefined, sessionRef: undefined };
    }
    return this.finishRun(ctx, input, started.run, evaluate);
  }

  /**
   * A Harness process a previous runtime started, re-attached: watched to its
   * end, never started again (ADR-0012). `undefined` when it can't be.
   */
  private async reattachRun(
    harness: AgentHarness,
    ctx: AttemptContext,
    recorded: AttemptProcess,
  ): Promise<HarnessRun | undefined> {
    if (harness.reattach === undefined || recorded.token === undefined) return undefined;
    const run = await harness.reattach({
      spool: recorded.spool,
      token: recorded.token,
      startedAt: recorded.startedAt,
      limits: { wallClockMs: recorded.wallClockMs },
    });
    this.event(
      ctx.job.id,
      'harness_run',
      recorded.executionId ?? ctx.attemptId,
      'harness_run.reattached',
      {
        attemptId: ctx.attemptId,
        taskId: ctx.task.id,
        role: recorded.role,
        n: recorded.run,
        ...(recorded.pid === undefined ? {} : { pid: recorded.pid }),
        attached: run !== undefined,
      },
    );
    return run;
  }

  /**
   * Waits for a started (or re-attached) Harness Run to end, then stores its
   * output as a `log` Artifact and records `harness_run.finished` with it. A
   * developer Run's usage is added to the Attempt's. The spool goes once that
   * is recorded.
   */
  private async finishRun(
    ctx: AttemptContext,
    input: RunInput,
    started: HarnessRun | undefined,
    evaluate?: (result: HarnessRawResult) => { outcome: string; issues?: RuleIssue[] },
  ): Promise<{ result: HarnessRawResult | undefined; sessionRef: string | undefined }> {
    const { harness } = ctx;
    const recorded = requireAttempt(this.opts.db, ctx.attemptId).processJson;
    const process = recorded === null ? undefined : parseProcess(recorded);
    const spool = process?.spool;
    if (started === undefined) {
      this.recordProcess(this.opts.db, ctx.attemptId, undefined);
      this.opts.harnessRuns.check();
      if (spool !== undefined) rmSync(spool, { recursive: true, force: true });
      return { result: undefined, sessionRef: undefined };
    }
    if (process?.harnessRunId === undefined) {
      throw new Error(`Attempt ${ctx.attemptId} has no record of its Harness Run`);
    }
    /** The same Harness Run again, if it is a review that something outside it ends. */
    const wait: HarnessWaitState = {
      role: input.role,
      run: input.run,
      rejected: process.rejected,
    };
    const { result } = await this.opts.harnessRuns.finish(harness, {
      id: process.harnessRunId,
      jobId: ctx.job.id,
      run: started,
      spool,
      payload: {
        attemptId: ctx.attemptId,
        taskId: ctx.task.id,
        role: input.role,
        n: input.run,
      },
      inFlight: (run) => {
        ctx.slot.run = run;
      },
      judge: (result) => ({
        outcome: evaluate?.(result),
        // The Run's output, redacted on write like every Artifact (ADR-0011), for `factory logs`.
        content: this.opts.artifacts.writeContent({
          source: 'harness',
          role: input.role,
          n: input.run,
          harnessId: harness.id,
          executionId: started.executionId,
          exit: result.exit,
          durationMs: result.durationMs,
          output: result.output,
        } satisfies HarnessLogContent),
      }),
      record: (tx, result, { outcome, content }) => {
        const log = this.opts.artifacts.record(
          tx,
          {
            jobId: ctx.job.id,
            taskId: ctx.task.id,
            attemptId: ctx.attemptId,
            kind: 'log',
            content,
          },
          ACTOR,
        );
        const attempt = requireAttempt(tx, ctx.attemptId);
        tx.update(schema.attempts)
          .set({
            processJson: null,
            // Saved with its end, so after a crash now a review repeats only this Harness Run,
            // and the developer's work is kept (ADR-0094).
            ...(outsideExitReason(result.exit) === undefined &&
            result.exit.kind !== 'hook_unconfirmed'
              ? {}
              : input.role === 'reviewer'
                ? { waitJson: JSON.stringify(wait) }
                : { developerExitJson: JSON.stringify(result.exit) }),
            ...(input.role === 'developer'
              ? {
                  usageJson: JSON.stringify(
                    attempt.usageJson === null
                      ? usageOf(result)
                      : addUsage(UsageSchema.parse(JSON.parse(attempt.usageJson)), usageOf(result)),
                  ),
                }
              : {}),
          })
          .where(eq(schema.attempts.id, ctx.attemptId))
          .run();
        const { exit } = result;
        if (exit.kind === 'hook_unconfirmed') {
          this.holdUnconfirmed(tx, ctx, { role: input.role, exit, wait, process });
          return { outputArtifactId: log.id, outcome: 'hook_unconfirmed' };
        }
        return {
          outputArtifactId: log.id,
          ...(outsideExitReason(exit) === undefined ? outcome : { outcome: 'interrupted' }),
        };
      },
    });
    if (input.role === 'reviewer' && outsideExitReason(result.exit) !== undefined) {
      const subject = { jobId: ctx.job.id, taskId: ctx.task.id };
      this.waitForHarness(ctx, wait, this.opts.harnessRuns.waitReasons(subject));
    }
    return { result, sessionRef: started.sessionRef };
  }

  /**
   * In the transaction that records a Harness Run whose hook couldn't be
   * confirmed, so no crash can come before it (ADR-0104): a review waits for a
   * human at once. A developer's run ends its Attempt later, which its saved
   * exit makes sure of. A process that isn't proven stopped stays on record.
   */
  private holdUnconfirmed(
    tx: Tx,
    ctx: AttemptContext,
    run: {
      role: 'developer' | 'reviewer';
      exit: HookExit;
      wait: HarnessWaitState;
      process: AttemptProcess;
    },
  ): void {
    const { attemptId } = ctx;
    const jobId = ctx.job.id;
    if (!run.exit.stopped) this.recordProcess(tx, attemptId, run.process);
    // The sweeper ends or holds an Attempt whose lease expired (ADR-0024).
    if (run.role !== 'reviewer' || sweptAttempt(attemptId)) return;
    // A cancelled Job's Attempt is ended by `stopped` instead.
    if (this.stopReason(jobId, ctx.task.id) === 'cancelled') return;
    ctx.waiting = true;
    const op = { jobId, expectedVersion: 'current' as const, actor: ACTOR };
    changeJobIn(tx, op, (inner, state, step) => {
      const { exit, wait } = run;
      holdReview(inner, state, step, { attemptId, exit, wait, actor: ACTOR });
    });
  }

  /** The developer is done: records how its last Run ended, and moves the Attempt and the Task to `verifying`. */
  private toVerifying(ctx: AttemptContext, developerExitJson: string | null): void {
    const jobId = ctx.job.id;
    changeJob(this.opts.db, { jobId, expectedVersion: 'current', actor: ACTOR }, (tx) => {
      stepAttempt(tx, { jobId, actor: ACTOR }, ctx.attemptId, 'running', {
        state: 'verifying',
        developerExitJson,
      });
      stepTask(tx, { jobId, actor: ACTOR }, requireTask(tx, ctx.task.id, 'running'), 'verifying', {
        payload: { attemptId: ctx.attemptId },
      });
    });
    this.opts.onCommit();
  }

  /**
   * The Repository's setup command in the Worktree (ADR-0047), when the Job
   * has one and the Worktree needs it (`setupNeeded`: none passed yet, or the
   * dependency files changed since). Run by the factory under the guardrail,
   * with the shared cache and lifecycle scripts off, then recorded with its
   * redacted log, the head and base it ran on and the Worktree's disk usage.
   * It fails when the command does not exit 0 or leaves the Worktree changed.
   */
  private async setup(ctx: AttemptContext): Promise<SetupStep> {
    const command = frozenRepositoryConfig(ctx.job.configSnapshotJson, ctx.repo).setup.value;
    if (command === null) return { kind: 'ready' };
    const dependencyHash = dependencyHashOf(ctx.path);
    const runs = setupRunsOf(this.opts.db, ctx.worktreeId);
    if (!setupNeeded(runs, dependencyHash)) return { kind: 'ready' };
    if (await this.stopped(ctx)) return { kind: 'stopped' };
    const headSha = await resolveCommit(ctx.path, 'HEAD');
    if (headSha === undefined) throw new Error(`the Worktree ${ctx.path} has no HEAD`);
    mkdirSync(this.opts.cacheDir, { recursive: true, mode: 0o700 });
    const startedAt = new Date().toISOString();
    const spool = this.spoolOf(ctx.attemptId, `setup-${String(runs.length + 1)}`);
    rmSync(spool, { recursive: true, force: true });
    this.recordProcess(this.opts.db, ctx.attemptId, {
      kind: 'setup',
      spool,
      startedAt: Date.now(),
      wallClockMs: this.verifyTimeoutMs,
    });
    const proc = spawnGuarded({
      command: 'sh',
      args: ['-c', command],
      cwd: ctx.path,
      env: setupEnvironment(ctx.env, this.opts.cacheDir),
      timeoutMs: this.verifyTimeoutMs,
      spool,
    });
    ctx.slot.proc = proc;
    const exit = await proc.exit;
    ctx.slot.proc = undefined;
    this.recordProcess(this.opts.db, ctx.attemptId, undefined);
    rmSync(spool, { recursive: true, force: true });
    if (await this.stopped(ctx)) return { kind: 'stopped' };
    const exitCode = exit.timedOut ? null : exit.code;
    const changed = await uncommittedPaths(ctx.path);
    const moved = (await resolveCommit(ctx.path, 'HEAD')) !== headSha;
    const diskBytes = await diskUsageBytes(ctx.path);
    const content = this.opts.artifacts.writeContent({
      source: 'setup',
      command,
      exitCode,
      timedOut: exit.timedOut,
      truncated: exit.truncated,
      output: exit.output,
    } satisfies SetupLogContent);
    // A setup that left changes is recorded as failed: the Worktree no longer matches its head.
    const failed =
      exitCode !== 0
        ? `the setup command \`${command}\` ${exit.timedOut ? `timed out after ${String(this.verifyTimeoutMs)} ms` : exitCode === null ? 'was killed by a signal' : `exited ${String(exitCode)}`}`
        : moved
          ? `the setup command \`${command}\` moved HEAD`
          : changed.length > 0
            ? `the setup command \`${command}\` changed the Worktree (${changed.slice(0, 10).join(', ')}); it must leave git status clean (install into ignored paths, for example node_modules, and write no lockfile)`
            : undefined;
    changeJob(
      this.opts.db,
      { jobId: ctx.job.id, expectedVersion: 'current', actor: ACTOR },
      (tx) => {
        recordSetupRun(
          tx,
          this.opts.artifacts,
          {
            jobId: ctx.job.id,
            taskId: ctx.task.id,
            attemptId: ctx.attemptId,
            worktreeId: ctx.worktreeId,
            command,
            exitCode,
            timedOut: exit.timedOut,
            failure: failed,
            dependencyHash,
            headSha,
            baseSha: ctx.baseSha,
            startedAt,
            durationMs: exit.durationMs,
            diskBytes,
            content,
          },
          ACTOR,
        );
      },
    );
    this.opts.onCommit();
    return failed === undefined ? { kind: 'ready' } : { kind: 'failed', detail: failed };
  }

  /**
   * Ends an Attempt whose setup failed before its Harness Run (ADR-0047), in
   * one transaction from `running`: no Harness ran and no Gate runs, and the
   * Task waits on the human Blocker `setup_failed`. The Worktree is read from
   * git as it is: nothing the setup left is committed (no WIP commit).
   */
  private async failSetup(ctx: AttemptContext, detail: string): Promise<void> {
    const headSha = await resolveCommit(ctx.path, 'HEAD');
    if (headSha === undefined) throw new Error(`the Worktree ${ctx.path} has no HEAD`);
    const inspection: Inspection = {
      headSha,
      commits: (await commitsBetween(ctx.path, ctx.baseSha, headSha)).map((c) => c.sha),
      wipCommit: null,
      violations: [],
      result: { kind: 'missing' },
    };
    this.finish({
      fromRunning: true,
      jobId: ctx.job.id,
      taskId: ctx.task.id,
      attemptId: ctx.attemptId,
      worktreeId: ctx.worktreeId,
      baseSha: ctx.baseSha,
      inspection,
      resultContent: undefined,
      verificationRuns: [],
      outcome: setupFailedOutcome(detail),
      usage: null,
    });
  }

  /**
   * Runs every verification command in the Worktree, in order, under the
   * guardrail, each recorded on the Attempt while it runs. `undefined` when
   * the work stopped (shutdown or cancellation).
   */
  private async verify(ctx: AttemptContext): Promise<VerificationRunRecord[] | undefined> {
    const records: VerificationRunRecord[] = [];
    // Named commands resolve from the Job's frozen section, never the profile as it is now.
    const { commands } = frozenRepositoryConfig(ctx.job.configSnapshotJson, ctx.repo);
    for (const v of ctx.definition.verification) {
      if (await this.stopped(ctx)) return undefined;
      const { run: command, profileCommand } = resolveVerification(v, commands.value);
      const startedAt = new Date().toISOString();
      const spool = this.spoolOf(ctx.attemptId, `verify-${v.key}`);
      rmSync(spool, { recursive: true, force: true });
      this.recordProcess(this.opts.db, ctx.attemptId, {
        kind: 'verification',
        spool,
        startedAt: Date.now(),
        wallClockMs: this.verifyTimeoutMs,
      });
      const proc = spawnGuarded({
        command: 'sh',
        args: ['-c', command],
        cwd: ctx.path,
        env: ctx.env,
        timeoutMs: this.verifyTimeoutMs,
        spool,
      });
      ctx.slot.proc = proc;
      const exit = await proc.exit;
      ctx.slot.proc = undefined;
      this.recordProcess(this.opts.db, ctx.attemptId, undefined);
      rmSync(spool, { recursive: true, force: true });
      if (await this.stopped(ctx)) return undefined;
      const exitCode = exit.timedOut ? null : exit.code;
      records.push({
        key: v.key,
        command,
        profileCommand,
        required: v.required,
        criteria: v.criteria,
        exitCode,
        timedOut: exit.timedOut,
        startedAt,
        durationMs: exit.durationMs,
        output: exit.output,
        content: this.opts.artifacts.writeContent({
          source: 'verification',
          key: v.key,
          command,
          ...(profileCommand === null ? {} : { profileCommand }),
          exitCode,
          timedOut: exit.timedOut,
          truncated: exit.truncated,
          output: exit.output,
        } satisfies VerificationLogContent),
      });
    }
    return records;
  }

  /**
   * Ends an Attempt that never reached review: records everything the factory
   * found, ends the Attempt, moves the Task, releases its leases, preserves
   * the Worktree and settles `execution`. One transaction.
   */
  private finish(input: {
    jobId: string;
    taskId: string;
    attemptId: string;
    worktreeId: string;
    baseSha: string;
    inspection: Inspection;
    resultContent: StoredContent | undefined;
    verificationRuns: VerificationRunRecord[];
    outcome: Outcome;
    usage: Usage | null;
    /** The Integration Task passed its Gates in `integration`: the skip-or-review decision to enter its Integration Review with (ADR-0035). */
    enterReview?: IntegrationReviewSkip;
    /** The Attempt is still `running` (its setup failed before the Harness Run): it passes `verifying` in the same transaction. */
    fromRunning?: boolean;
  }): void {
    changeJob(
      this.opts.db,
      { jobId: input.jobId, expectedVersion: 'current', actor: ACTOR },
      (tx, state, step) => {
        if (input.fromRunning === true) {
          const op = { jobId: input.jobId, actor: ACTOR };
          stepAttempt(tx, op, input.attemptId, 'running', {
            state: 'verifying',
            developerExitJson: null,
          });
          stepTask(tx, op, requireTask(tx, input.taskId, 'running'), 'verifying', {
            payload: { attemptId: input.attemptId },
          });
        }
        this.recordVerification(tx, input);
        const at = { headSha: input.inspection.headSha, baseSha: input.baseSha };
        const outcome = this.requireScan(tx, input.attemptId, at, input.outcome);
        if (input.enterReview !== undefined && outcome.state === 'passed') {
          enterIntegrationReview(tx, input.jobId, step, input.enterReview);
        }
        endAttempt(tx, state, step, {
          ...input,
          outcome,
          from: 'verifying',
          artifacts: this.opts.artifacts,
        });
      },
    );
    this.opts.onCommit();
    // With no spool, its process would count as stopped (`processStopped`).
    if (input.outcome.blocker?.reason !== 'recovery_uncertain') this.dropSpools(input.attemptId);
  }

  /**
   * The developer asked a human (ARCHITECTURE §8 step 2), in one transaction:
   * the Task Result is recorded, the Attempt ends `needs_decision`, one
   * `question` Inbox Item batches its questions and one `scope_change`
   * Approval holds its scope request (or, at `max_questions`, a
   * `question_cap_reached` Blocker opens neither; both stay on the Attempt), the Task is `blocked`, its
   * lease and capacity tokens are released and the Worktree is preserved. No
   * process stays alive while it waits.
   */
  private askHuman(
    ctx: AttemptContext,
    input: {
      inspection: Inspection;
      resultContent: StoredContent | undefined;
      usage: Usage | null;
      result: TaskResult;
    },
  ): void {
    const jobId = ctx.job.id;
    const taskId = ctx.task.id;
    const { attemptId } = ctx;
    const questions = inboxQuestionsOf(input.result);
    const asked = describeAsked(questions.length, input.result.scopeChangeRequest !== undefined);
    changeJob(
      this.opts.db,
      { jobId, expectedVersion: 'current', actor: ACTOR },
      (tx, state, step) => {
        const op = { jobId, actor: ACTOR };
        const evidence = this.recordVerification(tx, {
          jobId,
          taskId,
          attemptId,
          baseSha: ctx.baseSha,
          inspection: input.inspection,
          resultContent: input.resultContent,
          verificationRuns: [],
        });
        const task = requireTask(tx, taskId, 'verifying');
        const answerAttemptsUsed = tx
          .select({ id: schema.attempts.id })
          .from(schema.attempts)
          .where(and(eq(schema.attempts.taskId, taskId), eq(schema.attempts.cause, 'answer')))
          .all().length;
        const route = questionRoute({ answerAttemptsUsed, maxQuestions: task.maxQuestions });
        const scope = input.result.scopeChangeRequest;
        const items =
          route.kind === 'ask'
            ? openAskedItems(tx, this.opts.artifacts, {
                task,
                attemptId,
                questions,
                request:
                  scope === undefined ? null : { ...scope, planArtifactId: task.planArtifactId },
                evidence,
                requestedBy: `agent:${ctx.harness.id}/${attemptId}`,
                actor: ACTOR,
              })
            : [];
        const approvalIds = items.map((i) => i.id);
        stepAttempt(
          tx,
          op,
          attemptId,
          'verifying',
          {
            state: 'needs_decision',
            exitReason: 'needs_decision',
            exitDetail:
              items.length === 0
                ? `the developer ${asked} with no answer Attempt left (maxQuestions ${String(task.maxQuestions)})`
                : `the developer ${asked}; Inbox Item${items.length === 1 ? '' : 's'} ${approvalIds.join(' and ')} wait${items.length === 1 ? 's' : ''} for a human`,
            ...inspectionColumns(input.inspection, input.usage),
            processJson: null,
            finishedAt: new Date().toISOString(),
          },
          {
            exitReason: 'needs_decision',
            headSha: input.inspection.headSha,
            baseSha: ctx.baseSha,
            questions: questions.length,
            ...(approvalIds[0] === undefined ? {} : { approvalId: approvalIds[0], approvalIds }),
          },
        );
        const blocker: Blocker = {
          ...(route.kind === 'ask'
            ? {
                kind: 'human' as const,
                reason: 'awaiting_human' as const,
                detail: `the developer ${asked} and waits for a human`,
                requiredAction: decideAction(items),
              }
            : route.blocker),
          taskId,
          attemptId,
          createdAt: new Date().toISOString(),
        };
        stepTask(tx, op, task, 'blocked', {
          reason: blocker.reason,
          payload: {
            attemptId,
            headSha: input.inspection.headSha,
            ...(approvalIds[0] === undefined ? {} : { approvalId: approvalIds[0], approvalIds }),
          },
          blocker,
        });
        const worktree = requireWorktree(tx, ctx.worktreeId);
        releaseAttemptTokens(tx, taskId, worktree.portBase);
        stepWorktree(tx, op, worktree, 'active', 'preserved');
        settleExecution(tx, state, step);
      },
    );
    this.opts.onCommit();
    this.dropSpools(attemptId);
  }

  /** Removes an ended Attempt's spool directories (they hold raw process output). */
  private dropSpools(attemptId: string): void {
    rmSync(join(this.opts.spoolRoot, attemptId), { recursive: true, force: true });
  }

  /**
   * Every factory Gate passed: records the claim, the verification runs and
   * their Evidence, and moves the Attempt and the Task to `in_review`. One
   * transaction, before the reviewer starts, so the Evidence it is sent is stored.
   */
  private toReview(input: {
    jobId: string;
    taskId: string;
    attemptId: string;
    baseSha: string;
    inspection: Inspection;
    resultContent: StoredContent | undefined;
    verificationRuns: VerificationRunRecord[];
    usage: Usage | null;
    /** The Integration Task passed its Gates in `integration`: the skip-or-review decision to enter its Integration Review with (ADR-0035). */
    enterReview?: IntegrationReviewSkip;
  }): void {
    const { jobId, taskId, attemptId, inspection } = input;
    changeJob(
      this.opts.db,
      { jobId, expectedVersion: 'current', actor: ACTOR },
      (tx, _state, step) => {
        this.recordVerification(tx, input);
        if (input.enterReview !== undefined)
          enterIntegrationReview(tx, jobId, step, input.enterReview);
        stepAttempt(
          tx,
          { jobId, actor: ACTOR },
          attemptId,
          'verifying',
          { state: 'in_review', ...inspectionColumns(inspection, input.usage) },
          { headSha: inspection.headSha, baseSha: input.baseSha },
        );
        stepTask(tx, { jobId, actor: ACTOR }, requireTask(tx, taskId, 'verifying'), 'in_review', {
          payload: { attemptId, headSha: inspection.headSha },
        });
      },
    );
    this.opts.onCommit();
  }

  /**
   * Records a cancelled Job's Attempt as `cancelled` (#12), in one
   * transaction: the Attempt, its Task, the Worktree (`preserved`, never
   * removed) and the leases. Its process is already gone.
   */
  private async recordCancelled(attemptId: string): Promise<void> {
    const { db } = this.opts;
    const attempt = requireAttempt(db, attemptId);
    const worktree = requireWorktree(db, attempt.worktreeId);
    const head = existsSync(worktree.path) ? await resolveCommit(worktree.path, 'HEAD') : undefined;
    await pinInterruptedHead(worktree.path, attemptId, head, this.opts.log);
    const task = db.select().from(schema.tasks).where(eq(schema.tasks.id, attempt.taskId)).get();
    if (task === undefined) return;
    changeJob(
      db,
      { jobId: task.jobId, expectedVersion: 'current', actor: ACTOR },
      (tx, state, step) => {
        const row = requireAttempt(tx, attemptId);
        const from = AttemptStateSchema.parse(row.state);
        if (!['running', 'verifying', 'in_review'].includes(from)) return;
        const op = { jobId: task.jobId, actor: ACTOR };
        stepAttempt(
          tx,
          op,
          attemptId,
          from,
          {
            state: 'cancelled',
            exitReason: 'cancelled',
            exitDetail: 'the Job was cancelled; its processes were stopped',
            processJson: null,
            ...(head === undefined ? {} : { headSha: head }),
            finishedAt: new Date().toISOString(),
          },
          { exitReason: 'cancelled', ...(head === undefined ? {} : { headSha: head }) },
        );
        const current = tx.select().from(schema.tasks).where(eq(schema.tasks.id, task.id)).get();
        if (
          current !== undefined &&
          ['claimed', 'running', 'verifying', 'in_review'].includes(current.state)
        ) {
          stepTask(tx, op, current, 'cancelled', {
            reason: 'job_cancelled',
            payload: { attemptId },
          });
        }
        const wt = requireWorktree(tx, row.worktreeId);
        if (wt.state === 'active') stepWorktree(tx, op, wt, 'active', 'preserved');
        releaseAttemptTokens(tx, task.id, wt.portBase);
        settleExecution(tx, state, step);
      },
    );
    this.opts.onCommit();
    this.dropSpools(attemptId);
  }

  /**
   * A cancelled Job's Attempt that recovery left to carry on with: its
   * process (if alive) is stopped, then it is recorded `cancelled`.
   */
  private async cancelLeftAttempt(attemptId: string): Promise<void> {
    const attempt = requireAttempt(this.opts.db, attemptId);
    if (attempt.processJson !== null) {
      const recorded = parseProcess(attempt.processJson);
      if (inspectSpool(recorded.spool).state === 'alive') {
        await attachGuarded({
          spool: recorded.spool,
          startedAt: recorded.startedAt,
          timeoutMs: recorded.wallClockMs,
        })?.cancel();
      }
    }
    await this.recordCancelled(attemptId);
  }

  /** Records the Task Result claim, the verification runs, their logs and their Evidence. */
  private recordVerification(
    tx: Tx,
    input: {
      jobId: string;
      taskId: string;
      attemptId: string;
      baseSha: string;
      inspection: Inspection;
      resultContent: StoredContent | undefined;
      verificationRuns: VerificationRunRecord[];
    },
  ): string[] {
    const { jobId, taskId, attemptId } = input;
    const head = input.inspection.headSha;
    const base = input.baseSha;
    const recorded: string[] = [];
    if (input.resultContent !== undefined) {
      recorded.push(
        this.opts.artifacts.record(
          tx,
          { jobId, taskId, attemptId, kind: 'task_result', content: input.resultContent },
          ACTOR,
        ).id,
      );
    }
    // The questions the Task Result asked, kept on the Attempt (redacted on write, ADR-0011).
    if (input.inspection.result.kind === 'valid') {
      const scope = input.inspection.result.value.scopeChangeRequest;
      const { planArtifactId } = requireTask(tx, taskId, 'verifying');
      tx.update(schema.attempts)
        .set({
          questionsJson: JSON.stringify(inboxQuestionsOf(input.inspection.result.value)),
          scopeRequestJson:
            scope === undefined ? null : JSON.stringify({ ...scope, planArtifactId }),
        })
        .where(eq(schema.attempts.id, attemptId))
        .run();
    }
    const definition = TaskDefinitionSchema.parse(
      JSON.parse(requireTask(tx, taskId, 'verifying').definitionJson),
    );
    for (const run of input.verificationRuns) {
      const log = this.opts.artifacts.record(
        tx,
        { jobId, taskId, attemptId, kind: 'log', content: run.content },
        ACTOR,
      );
      const id = newId('vr');
      tx.insert(schema.verificationRuns)
        .values({
          id,
          attemptId,
          commandKey: run.key,
          command: run.command,
          commandName: run.profileCommand?.name ?? null,
          commandArgsJson:
            run.profileCommand === null ? null : JSON.stringify(run.profileCommand.args),
          required: run.required,
          headSha: head,
          baseSha: base,
          exitCode: run.exitCode,
          timedOut: run.timedOut,
          startedAt: run.startedAt,
          durationMs: run.durationMs,
          outputArtifactId: log.id,
        })
        .run();
      tx.insert(schema.evidence)
        .values({
          id: newId('evd'),
          attemptId,
          kind: 'verification',
          verificationRunId: id,
          verdict: run.exitCode === 0 ? 'pass' : 'fail',
          detail: run.timedOut
            ? 'timed out'
            : `exit ${String(run.exitCode)}${run.required ? '' : ' (not required)'}`,
          headSha: head,
          baseSha: base,
          artifactId: log.id,
        })
        .run();
    }
    if (input.verificationRuns.length > 0) {
      for (const criterion of criteriaCoveredBy(tx, jobId, definition.acceptance)) {
        const verdict = criterionVerdict(
          input.verificationRuns.filter((r) => r.criteria.includes(criterion.code)),
        );
        tx.insert(schema.evidence)
          .values({
            id: newId('evd'),
            attemptId,
            kind: 'criterion',
            criterionId: criterion.id,
            verdict: verdict.verdict,
            detail: verdict.detail,
            headSha: head,
            baseSha: base,
          })
          .run();
      }
    }
    return recorded;
  }

  /** Fails a Task the factory itself could not carry through (`factory_error`). */
  private failTask(jobId: string, taskId: string, message: string): void {
    const ended = changeJob(
      this.opts.db,
      { jobId, expectedVersion: 'current', actor: ACTOR },
      (tx, state, step) => {
        const task = tx.select().from(schema.tasks).where(eq(schema.tasks.id, taskId)).get();
        if (task === undefined) return undefined;
        const attempt = tx
          .select()
          .from(schema.attempts)
          .where(
            and(
              eq(schema.attempts.taskId, taskId),
              inArray(schema.attempts.state, ['running', 'verifying', 'in_review']),
            ),
          )
          .get();
        const detail = `the factory could not run this Task: ${message}`;
        let portBase: number | undefined;
        if (attempt !== undefined) {
          stepAttempt(
            tx,
            { jobId, actor: ACTOR },
            attempt.id,
            AttemptStateSchema.parse(attempt.state),
            {
              state: 'failed',
              exitReason: 'factory_error',
              exitDetail: detail,
              processJson: null,
              finishedAt: new Date().toISOString(),
            },
            { exitReason: 'factory_error' },
          );
          const worktree = requireWorktree(tx, attempt.worktreeId);
          portBase = worktree.portBase;
          if (worktree.state === 'active')
            stepWorktree(tx, { jobId, actor: ACTOR }, worktree, 'active', 'preserved');
        }
        if (['claimed', 'running', 'verifying', 'in_review'].includes(task.state)) {
          stepTask(tx, { jobId, actor: ACTOR }, task, 'failed', {
            reason: 'factory_error',
            payload: { detail },
          });
        }
        releaseAttemptTokens(tx, taskId, portBase);
        settleExecution(tx, state, step);
        return attempt?.id;
      },
    );
    this.opts.onCommit();
    if (ended !== undefined) this.dropSpools(ended);
  }

  /** Records the reworded commits once: a resumed verification finds them again (ADR-0076). */
  private recordReworded(jobId: string, attemptId: string, reworded: RewordedCommits): void {
    const type = 'attempt.commits_reworded';
    const { events } = schema;
    this.opts.db.transaction((tx) => {
      const recorded = tx
        .select({ seq: events.seq })
        .from(events)
        .where(and(eq(events.jobId, jobId), eq(events.entityId, attemptId), eq(events.type, type)))
        .get();
      if (recorded !== undefined) return;
      appendEvent(tx, {
        entityKind: 'attempt',
        entityId: attemptId,
        jobId,
        type,
        actor: ACTOR,
        payload: { reason: 'closing_keywords', ...reworded },
      });
    });
    this.opts.onCommit();
  }

  private event(
    jobId: string,
    entityKind: string,
    entityId: string,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    this.opts.db.transaction((tx) => {
      appendEvent(tx, { entityKind, entityId, jobId, type, actor: ACTOR, payload });
    });
    this.opts.onCommit();
  }
}

// ---- after the Harness Run ---------------------------------------------------------

/**
 * What is really in the Worktree: leftovers committed as a flagged WIP commit
 * (never discarded), closing keywords broken in the messages of its new
 * commits, the head and commits read from git, and the Task Result parsed and
 * checked against git. Nothing is in the database yet, so a resumed
 * verification inspects again: the pinned refs give it the same WIP commit and
 * reworded commits (ADR-0076).
 */
async function inspect(worktree: string, baseSha: string, attemptId: string): Promise<Inspection> {
  const wipPin = wipRef(attemptId);
  await commitLeftovers(worktree, wipPin);
  // The commits are pushed, so "fixes #12" in one would close an unrelated issue when merged
  // (ADR-0072). Broken before anything is tied to a SHA; a commit of an earlier Attempt, or one
  // someone else pushed, is never made again.
  const pin = rewordedRef(attemptId);
  const reworded = await rewordCommits(
    worktree,
    { base: baseSha, keep: `${ATTEMPT_REFS}*`, pin },
    neutraliseClosingKeywords,
  );
  // The WIP commit was the head; made again with the others, it is the new head.
  const wip = await resolveCommit(worktree, wipPin);
  const wipCommit = wip !== undefined && wip === reworded?.fromSha ? reworded.toSha : (wip ?? null);
  const headSha = await resolveCommit(worktree, 'HEAD');
  if (headSha === undefined) throw new Error(`the Worktree ${worktree} has no HEAD`);
  const commits = (await commitsBetween(worktree, baseSha, headSha)).map((c) => c.sha);
  // The Task Result names the commits as the developer made them.
  const before = await resolveCommit(worktree, pin);
  const named =
    before === undefined
      ? commits
      : [...commits, ...(await commitsBetween(worktree, baseSha, before)).map((c) => c.sha)];

  const result = readTaskResult(worktree);
  const violations: RuleIssue[] = [];
  const committed = (await changedPaths(worktree, baseSha, headSha)).filter(
    (p) => p === RESULT_FILE || p.startsWith(`${dirname(RESULT_FILE)}/`),
  );
  if (committed.length > 0) {
    violations.push({
      rule: 'result.not_committed',
      message: `the Task Branch commits the reserved ${dirname(RESULT_FILE)}/ path: ${committed.join(', ')}`,
    });
  }
  if (result.kind === 'valid') {
    for (const claimed of result.value.commits) {
      const lower = claimed.toLowerCase();
      if (lower.length < 7 || !named.some((c) => c.startsWith(lower))) {
        violations.push({
          rule: 'result.commits_exist',
          message: `the Task Result lists commit ${claimed}, which is not on the Task Branch (base..head)`,
        });
      }
    }
  }
  return { headSha, commits, wipCommit, result, violations, reworded };
}

/** The Task Result the Harness left in the Worktree, parsed and schema-checked. */
function readTaskResult(worktree: string): Inspection['result'] {
  const file = join(worktree, RESULT_FILE);
  let result: Inspection['result'] = { kind: 'missing' };
  // Untrusted: never follow a link out of the Worktree, never read without a bound.
  const stat = lstatOrUndefined(file);
  if (stat !== undefined && (!stat.isFile() || stat.size > MAX_RESULT_BYTES)) {
    result = {
      kind: 'invalid',
      content: null,
      issues: [
        {
          rule: 'result.regular_file',
          message: `${RESULT_FILE} must be a regular file of at most ${String(MAX_RESULT_BYTES)} bytes (found ${stat.isSymbolicLink() ? 'a symbolic link' : stat.isFile() ? `${String(stat.size)} bytes` : 'no regular file'}); it was not read`,
        },
      ],
    };
  } else if (stat !== undefined) {
    const raw = readFileSync(file, 'utf8');
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      result = {
        kind: 'invalid',
        content: raw,
        issues: [
          {
            rule: 'json',
            message: `the Task Result is not JSON (${err instanceof Error ? err.message : String(err)})`,
          },
        ],
      };
    }
    if (result.kind === 'missing') {
      const parsed = TaskResultSchema.safeParse(json);
      // A result that contradicts the question protocol is invalid too (one re-prompt, ADR-0023).
      const protocol = parsed.success ? questionProtocolIssues(parsed.data) : [];
      result = !parsed.success
        ? { kind: 'invalid', content: json, issues: schemaIssues(parsed.error) }
        : protocol.length > 0
          ? { kind: 'invalid', content: json, issues: protocol }
          : { kind: 'valid', value: parsed.data };
    }
  }
  return result;
}

/** Why a Task Result is not valid, each problem naming its rule; empty when it is valid. */
function taskResultIssues(result: Inspection['result']): RuleIssue[] {
  if (result.kind === 'missing')
    return [{ rule: 'result.missing', message: `no Task Result at ${RESULT_FILE}` }];
  return result.kind === 'invalid' ? result.issues : [];
}

/** What a developer asked a human, in words. */
function describeAsked(questions: number, scope: boolean): string {
  return [
    ...(questions === 0 ? [] : [`asked ${String(questions)} question(s)`]),
    ...(scope ? ['requested more paths'] : []),
  ].join(' and ');
}

/** The Harness Run exited by itself with code 0. That proves nothing about its work. */
function exitedCleanly(
  result: HarnessRawResult | undefined,
): result is HarnessRawResult & { exit: { kind: 'exited'; code: 0 } } {
  return result !== undefined && result.exit.kind === 'exited' && result.exit.code === 0;
}

function usageOf(result: HarnessRawResult | undefined): Usage {
  return result === undefined
    ? { tag: 'unknown', inputTokens: null, outputTokens: null, costUsd: null, durationMs: 0 }
    : { ...result.usage, durationMs: Math.round(result.durationMs) };
}

/** What the factory read from git about an Attempt, as Attempt columns. */
function inspectionColumns(inspection: GitFacts, usage: Usage | null) {
  return {
    headSha: inspection.headSha,
    commitsJson: JSON.stringify(inspection.commits),
    wipCommit: inspection.wipCommit,
    protocolViolationsJson: JSON.stringify(inspection.violations),
    usageJson: usage === null ? null : JSON.stringify(usage),
  };
}

/**
 * Whether the Worktree is still exactly `head`: `who` (verification, the
 * reviewer) must leave no modified or untracked files, and, for
 * verification, must not move HEAD (the review's staleness is the approval
 * rule's to judge).
 */
async function worktreeProblems(
  path: string,
  head: string,
  after: 'verification' | 'reviewer',
): Promise<string[]> {
  const problems: string[] = [];
  if (after === 'verification' && (await resolveCommit(path, 'HEAD')) !== head) {
    problems.push('HEAD moved during verification, so the Evidence is stale');
  }
  const changed = await uncommittedPaths(path);
  if (changed.length > 0) {
    // The Gates didn't see exactly head_sha, so their Evidence can't be tied to it.
    const who = after === 'verification' ? 'verification' : 'the reviewer';
    const fix =
      after === 'verification'
        ? 'make the commands leave no untracked or modified files (or ignore them)'
        : 'the reviewer must change nothing';
    problems.push(
      `${who} changed the Worktree (${changed.slice(0, 10).join(', ')}), so the Gates do not match head_sha; ${fix}`,
    );
  }
  return problems;
}

/** Mandatory criteria whose verifying commands failed: no review can make them pass. */
function commandCriteriaFailures(
  runs: readonly VerificationRunRecord[],
  criteria: readonly { code: string; mandatory: boolean }[],
): string[] {
  return criteria
    .filter((c) => c.mandatory)
    .filter(
      (c) => criterionVerdict(runs.filter((r) => r.criteria.includes(c.code))).verdict === 'fail',
    )
    .map((c) => `mandatory ${c.code} has Evidence fail from its verifying commands`);
}

/**
 * Ends the Attempt with `outcome`, releases its leases, preserves the Worktree,
 * and moves the Task: `approved`; or, after a failure, where Rework routing
 * sends it (ARCHITECTURE §4.6): back to `ready` for a Rework Attempt (through
 * `changes_requested`), `blocked` with a Blocker (the cap is reached, a
 * blocking Finding blames the infrastructure, or it blames the Specification,
 * which re-runs, ADR-0031),
 * `cancelled` with its dependents and a Replan asked for (a blocking Finding
 * blames the Plan, ADR-0030), or `failed`. Then settles `execution`.
 */
function endAttempt(
  tx: Tx,
  state: JobState,
  step: StageRunStepper,
  input: {
    jobId: string;
    taskId: string;
    attemptId: string;
    worktreeId: string;
    baseSha: string;
    inspection: GitFacts;
    outcome: Outcome;
    usage: Usage | null;
    from: 'verifying' | 'in_review';
    artifacts: ArtifactStore;
  },
): void {
  const { jobId, taskId, attemptId, outcome, inspection } = input;
  const op = { jobId, actor: ACTOR };
  stepAttempt(
    tx,
    op,
    attemptId,
    input.from,
    {
      state: outcome.state,
      exitReason: outcome.exitReason,
      exitDetail: outcome.detail,
      ...inspectionColumns(inspection, input.usage),
      gateFindingsJson: JSON.stringify(outcome.findings ?? []),
      // One that isn't proven stopped stays on record, for whoever checks it again.
      ...(outcome.blocker?.reason === 'recovery_uncertain' ? {} : { processJson: null }),
      finishedAt: new Date().toISOString(),
    },
    {
      exitReason: outcome.exitReason,
      headSha: inspection.headSha,
      baseSha: input.baseSha,
      wipCommit: inspection.wipCommit,
      findings: outcome.findings?.length ?? 0,
    },
  );
  let replanned = false;
  const task = requireTask(tx, taskId, input.from);
  const payload = { attemptId, headSha: inspection.headSha };
  const reason = outcome.exitReason;
  if (outcome.state === 'passed') {
    stepTask(tx, op, task, 'approved', { reason, payload });
    readyDependents(tx, op, taskId);
  } else if (outcome.state === 'interrupted' && outcome.blocker !== undefined) {
    // Its hook couldn't be confirmed: only a human starts another (ADR-0104).
    const blocker: Blocker = {
      ...outcome.blocker,
      ...{ taskId, attemptId, createdAt: new Date().toISOString() },
    };
    markHookHeld(tx, { attemptId });
    stepTask(tx, op, task, 'blocked', { reason: blocker.reason, payload, blocker });
  } else if (outcome.state === 'interrupted') {
    // Neither a Retry nor Rework: the next Attempt continues the work, once the account can.
    stepTask(tx, op, task, 'ready', { reason, payload });
  } else {
    const attempt = requireAttempt(tx, attemptId);
    const route: ReworkRoute =
      outcome.blocker !== undefined
        ? { kind: 'blocked', blocker: outcome.blocker }
        : routeFailedAttempt({
            exitReason: outcome.exitReason,
            findings: attemptFindings(tx, attempt),
            // A Retry redoes an interrupted Attempt: it never counts toward the Rework cap.
            n: attemptsCountedForRework(
              tx
                .select({ cause: schema.attempts.cause })
                .from(schema.attempts)
                .where(eq(schema.attempts.taskId, taskId))
                .all()
                .map((a) => ({ cause: AttemptCauseSchema.parse(a.cause) })),
            ),
            maxAttempts: task.maxAttempts,
            cause: AttemptCauseSchema.parse(attempt.cause),
          });
    if (route.kind === 'fail') {
      stepTask(tx, op, task, 'failed', { reason, payload });
    } else if (route.kind === 'replan' || route.kind === 'respecify') {
      const faulted: FaultRouteInput = {
        task,
        attemptId,
        attemptN: attempt.n,
        headSha: inspection.headSha,
        findings: attemptFindings(tx, attempt),
      };
      routeByFaultOrigin(tx, input.artifacts, op, route.kind, faulted, step);
      replanned = true;
    } else if (route.kind === 'rework') {
      const back = stepTask(tx, op, task, 'changes_requested', { reason, payload });
      stepTask(tx, op, back, 'ready', {
        reason: 'rework',
        payload: { ...payload, nextAttempt: attempt.n + 1, maxAttempts: task.maxAttempts },
      });
    } else {
      const { secret } = outcome;
      const joined = secret === undefined ? undefined : joinSecretItem(tx, jobId, secret);
      const blocker: Blocker = {
        ...(joined === undefined ? route.blocker : joinedBlocker(route.blocker, joined)),
        taskId,
        attemptId,
        createdAt: new Date().toISOString(),
      };
      // The cap is a Gate's or review's verdict that routes back here, with nowhere to go.
      const from =
        blocker.reason === 'rework_cap_reached'
          ? stepTask(tx, op, task, 'changes_requested', { reason, payload })
          : task;
      const openItem = joined === undefined;
      stepTask(tx, op, from, 'blocked', { reason: blocker.reason, payload, blocker, openItem });
      if (secret !== undefined && openItem) recordSecretItem(tx, taskId, secret);
    }
  }
  const worktree = requireWorktree(tx, input.worktreeId);
  releaseAttemptTokens(tx, taskId, worktree.portBase);
  stepWorktree(tx, op, worktree, 'active', 'preserved');
  // The Replan may have superseded `execution` already: settle on what is stored now.
  settleExecution(tx, replanned ? readJobState(tx, jobId) : state, step);
}

/**
 * Moves each `pending` Task that depends on the just-approved `taskId` to
 * `ready` once every Task it depends on is approved (ARCHITECTURE §4.4). In
 * the transaction that approves `taskId`, so a dependent is never claimed
 * before its last dependency's `approved` event.
 */
function readyDependents(tx: Tx, op: { jobId: string; actor: string }, taskId: string): void {
  const dependents = tx
    .select({ task: schema.tasks })
    .from(schema.taskDependencies)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskDependencies.taskId))
    .where(
      and(eq(schema.taskDependencies.dependsOnTaskId, taskId), eq(schema.tasks.state, 'pending')),
    )
    .orderBy(asc(sql`"tasks"."rowid"`))
    .all();
  for (const { task } of dependents) {
    const deps = tx
      .select({ key: schema.tasks.key, state: schema.tasks.state })
      .from(schema.taskDependencies)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskDependencies.dependsOnTaskId))
      .where(eq(schema.taskDependencies.taskId, task.id))
      .all();
    if (!deps.every((d) => d.state === 'approved' || d.state === 'integrated')) continue;
    stepTask(tx, op, task, 'ready', {
      reason: 'dependencies_approved',
      payload: { dependsOn: deps.map((d) => d.key) },
    });
  }
}

const MAX_RESULT_BYTES = 1024 * 1024;

function lstatOrUndefined(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

// ---- rows and transitions -------------------------------------------------------------

function requireTask(db: FactoryDb | Tx, id: string, expected: string): TaskRow {
  const task = db.select().from(schema.tasks).where(eq(schema.tasks.id, id)).get();
  if (task?.state !== expected) {
    throw new Error(`Task ${id} is ${String(task?.state)}, not ${expected}`);
  }
  return task;
}

function requireAttempt(db: FactoryDb | Tx, id: string) {
  const attempt = db.select().from(schema.attempts).where(eq(schema.attempts.id, id)).get();
  if (attempt === undefined) throw new Error(`no Attempt ${id}`);
  return attempt;
}

// Ending `execution` lives with the keep-going rules (ADR-0028).
export { settleExecution } from './keep-going.js';
