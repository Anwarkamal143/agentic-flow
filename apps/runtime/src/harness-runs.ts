/**
 * The one place a Harness Run starts and finishes (#131): the developer's, a
 * reviewer's, a re-prompt and a proposal Stage's. Both schedulers go through
 * it, so what must hold for every Harness Run is checked and recorded here.
 * What differs between them (an Attempt's process and log, a proposal's
 * validation) is passed in and written in the same transaction as the event.
 *
 * Each has one `harness_runs` row (ADR-0092), written before its process
 * starts. It ends once: `finished` with its usage, or `lost` (usage unknown)
 * when its process stopped with nothing watching. Until its process is proven
 * stopped it stays open, as `running` or `uncertain`.
 */
import { existsSync, rmSync, statSync } from 'node:fs';
import { uptime } from 'node:os';
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  costTagOf,
  OPEN_HARNESS_RUN_STATES,
  RuleIssueSchema,
  UNKNOWN_USAGE,
  type HarnessExit,
  type HarnessWaitState,
  type HarnessRunUsage,
  type HarnessWaitReason,
} from '@factory/domain';
import {
  groupAlive,
  inspectHooks,
  inspectSpool,
  type AgentHarness,
  type HarnessRawResult,
  type HarnessRun,
  type HarnessStartInput,
  type HarnessUsage,
  type HookReport,
} from '@factory/harness';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { limitOf, pauseAfterRun, startTry } from './account-pause.js';
import { parseProcess } from './attempt-process.js';
import { cancellingBudget, reconcileBudgets } from './budgets.js';
import type { CrashPoint } from './closure.js';
import type { Clock } from './clock.js';
import { openRuns, requireActiveAccount } from './harness-accounts.js';
import { harnessWaitReasons, releasePlace, type HarnessSubject } from './harness-admission.js';
import { newId } from './ids.js';

const ACTOR = 'system:scheduler';

export interface HarnessRunDeps {
  db: FactoryDb;
  /** Test-only fault injection (`budget.after_stop_requested`, `hook.after_problem_saved`). */
  crashAt?: CrashPoint | undefined;
  clock: Clock;
  onCommit: () => void;
  log: (message: string) => void;
}

/** What a Harness Run is for: an Attempt, or a proposal Stage Run. */
export type HarnessRunOwner = { taskId: string; attemptId: string } | { stageRunId: string };

export type StartedHarnessRun =
  | { kind: 'started'; id: string; run: HarnessRun }
  /** It can't start yet: nothing was started or recorded. */
  | { kind: 'waiting'; reasons: HarnessWaitReason[] }
  | { kind: 'not_started'; message: string };

/** The end of a Harness Run whose hook couldn't be confirmed (ADR-0104). */
export type HookExit = Extract<HarnessExit, { kind: 'hook_unconfirmed' }>;

type HarnessRunRow = typeof schema.harnessRuns.$inferSelect;

export class HarnessRuns {
  /** The rows of the Harness Runs this runtime is waiting on. */
  private readonly watched = new Set<string>();
  /** The Harness Runs this runtime can cancel, by row. */
  private readonly active = new Map<string, HarnessRun>();

  constructor(private readonly deps: HarnessRunDeps) {}

  /**
   * Starts a Harness Run, always in a new Session and an empty spool, and
   * records `harness_run.started`.
   */
  async start(
    harness: AgentHarness,
    input: {
      owner: HarnessRunOwner;
      /** Its number in its Attempt or Stage Run. */
      n: number;
      start: HarnessStartInput;
      /** The lease id its claim reserved a place in the account under, if it did. */
      place: string | undefined;
      /** What the event says besides the Harness and its Session. */
      payload: Record<string, unknown>;
      /** With the row, before the process starts, so a later runtime can find it. */
      starting?: (tx: Tx, id: string) => void;
      /** With the event, once it started: the caller's own records. Returns what they add to the event. */
      started?: (tx: Tx, id: string, run: HarnessRun) => Record<string, unknown>;
    },
  ): Promise<StartedHarnessRun> {
    const { db } = this.deps;
    const { start } = input;
    const { jobId, stageId } = start.subject;
    const id = newId('hr');
    this.settleStopped(input.owner);
    this.watched.add(id);
    const reasons = db.transaction(
      (tx) => {
        const now = this.deps.clock.now();
        const waiting = harnessWaitReasons(
          tx,
          { jobId, ...input.owner },
          { now, reserved: input.place },
        );
        // Its place becomes its row, or goes back: waiting holds nothing.
        if (input.place !== undefined) releasePlace(tx, input.place);
        if (waiting.length > 0) return waiting;
        const account = requireActiveAccount(tx);
        // Admitted while paused: it is the one tried after the estimated wait, or the reset has come.
        startTry(tx, account, id);
        tx.insert(schema.harnessRuns)
          .values({
            id,
            accountId: account.id,
            jobId,
            ...input.owner,
            stageId,
            role: start.role,
            n: input.n,
            state: 'running',
            spool: start.spool,
            startedAt: this.now(),
          })
          .run();
        input.starting?.(tx, id);
        this.event(tx, { id, jobId }, 'created', {
          ...{ to: 'running', role: start.role, stageId, n: input.n, accountId: account.id },
          ...input.owner,
        });
        return waiting;
      },
      { behavior: 'immediate' },
    );
    if (reasons.length > 0) {
      this.watched.delete(id);
      return { kind: 'waiting', reasons };
    }
    rmSync(start.spool, { recursive: true, force: true });
    let run: HarnessRun;
    try {
      run = await harness.start(start);
    } catch (err) {
      // There was no Harness Run, so there is nothing to record.
      const message = err instanceof Error ? err.message : String(err);
      db.transaction((tx) => {
        tx.delete(schema.harnessRuns).where(eq(schema.harnessRuns.id, id)).run();
        this.event(tx, { id, jobId }, 'removed', { message });
      });
      this.watched.delete(id);
      return { kind: 'not_started', message };
    }
    db.transaction((tx) => {
      tx.update(schema.harnessRuns)
        .set({ pid: run.pid ?? null })
        .where(eq(schema.harnessRuns.id, id))
        .run();
      const recorded = input.started?.(tx, id, run);
      appendEvent(tx, {
        entityKind: 'harness_run',
        entityId: run.executionId,
        jobId,
        type: 'harness_run.started',
        actor: ACTOR,
        payload: {
          ...input.payload,
          harnessRunId: id,
          n: input.n,
          role: start.role,
          stageId,
          harnessId: harness.id,
          ...(run.sessionRef === undefined ? {} : { sessionRef: run.sessionRef }),
          ...recorded,
        },
      });
    });
    this.deps.onCommit();
    return { kind: 'started', id, run };
  }

  /**
   * Waits for a started (or re-attached) Harness Run to end, judges what it
   * left, and records `harness_run.finished` with its usage. Its spool goes
   * once that is recorded.
   */
  async finish<T>(
    harness: AgentHarness,
    input: {
      id: string;
      jobId: string;
      run: HarnessRun;
      spool: string | undefined;
      payload: Record<string, unknown>;
      /** Called with the Run while it can be cancelled, then with `undefined`. */
      inFlight: (run: HarnessRun | undefined) => void;
      /** Judges the result, before anything is recorded. */
      judge: (result: HarnessRawResult) => T | Promise<T>;
      /** With the event: the caller's own records. Returns what they add to the event. */
      record: (tx: Tx, result: HarnessRawResult, judged: T) => Record<string, unknown>;
    },
  ): Promise<{ result: HarnessRawResult; judged: T }> {
    const { id, run } = input;
    this.watched.add(id);
    this.active.set(id, run);
    input.inFlight(run);
    // A Budget asked to stop it before a crash: the stop is finished now, unless it already
    // ended by itself. A limit reached while it was starting stops it now too.
    const row = this.row(id);
    if (row?.hookProblem != null) {
      void run.cancel();
    } else if (row?.stopRequestedBy != null) {
      if (!processStopped(row)) void run.cancel();
    } else {
      this.enforceBudgets();
    }
    // Progress events are only counted; draining them keeps the stream from backing up.
    const drained = (async () => {
      let count = 0;
      for await (const event of run.events) {
        if (event.kind === 'hook_unconfirmed') this.stopForHook(id, run, event.problem);
        if (event.kind !== 'usage') count++;
      }
      return count;
    })();
    const ended = await run.result;
    const events = await drained;
    this.active.delete(id);
    // Stopped by its Budget, however its process ended. One that had already finished, or met a
    // limit on its account, ended by that.
    const byItself =
      limitOf(ended.exit) !== undefined || (ended.exit.kind === 'exited' && ended.exit.code === 0);
    const last = this.row(id);
    const stoppedByBudget = !byItself && last?.stopRequestedBy != null;
    // Whatever it exited with. After a shutdown, it would otherwise start again by itself.
    const problem =
      last?.hookProblem ??
      (ended.exit.kind === 'cancelled' && !stoppedByBudget
        ? ended.hooks?.problemIfKilled
        : ended.hooks?.problem);
    const stopped = problem === undefined || last === undefined || (await confirmedStopped(last));
    const result: HarnessRawResult =
      problem !== undefined
        ? { ...ended, exit: { kind: 'hook_unconfirmed', problem, stopped } }
        : stoppedByBudget
          ? { ...ended, exit: { kind: 'cancelled', stoppedBy: 'budget' } }
          : ended;
    input.inFlight(undefined);
    const judged = await input.judge(result);
    this.deps.db.transaction((tx) => {
      if (stopped) {
        this.end(tx, id, {
          state: 'finished',
          exitJson: JSON.stringify(result.exit),
          usage: recordedUsage(result.usage),
        });
      } else {
        this.endUnstopped(tx, { id, jobId: input.jobId }, result);
      }
      if (problem !== undefined) this.saveHookProblem(tx, id, problem);
      this.recordDenials(tx, { id, jobId: input.jobId }, ended.hooks);
      const row = tx
        .select({ accountId: schema.harnessRuns.accountId })
        .from(schema.harnessRuns)
        .where(eq(schema.harnessRuns.id, id))
        .get();
      if (row !== undefined) {
        const now = this.deps.clock.now();
        pauseAfterRun(tx, {
          ...{ id, accountId: row.accountId, now },
          // A limit on the account still counts when its output doesn't.
          exit: problem === undefined ? result.exit : ended.exit,
        });
        reconcileBudgets(tx, now);
      }
      const recorded = input.record(tx, result, judged);
      appendEvent(tx, {
        entityKind: 'harness_run',
        entityId: run.executionId,
        jobId: input.jobId,
        type: 'harness_run.finished',
        actor: ACTOR,
        payload: {
          ...input.payload,
          harnessRunId: id,
          harnessId: harness.id,
          exit: result.exit,
          durationMs: result.durationMs,
          events,
          usage: result.usage,
          ...recorded,
        },
      });
    });
    this.watched.delete(id);
    this.deps.onCommit();
    if (input.spool !== undefined && stopped) {
      rmSync(input.spool, { recursive: true, force: true });
    }
    return { result, judged };
  }

  /**
   * Settles the open Harness Runs nothing is waiting on, from what their spool
   * proves: `lost` once the process has stopped, else `uncertain`. Called
   * after recovery, before any spool is removed, and on each heartbeat.
   */
  check(): void {
    this.settle(
      openRuns(this.deps.db).filter(
        (row) => !this.watched.has(row.id) && !awaited(this.deps.db, row),
      ),
    );
  }

  /** The owner's earlier Harness Runs: what one left by a crash proves is read before the next starts. */
  private settleStopped(owner: HarnessRunOwner): void {
    this.settle(
      openRuns(this.deps.db).filter(
        (row) =>
          !this.watched.has(row.id) &&
          ('taskId' in owner ? row.taskId === owner.taskId : row.stageRunId === owner.stageRunId),
      ),
    );
  }

  private settle(rows: readonly HarnessRunRow[]): void {
    let changed = false;
    for (const row of rows) {
      const state = processStopped(row) ? 'lost' : 'uncertain';
      if (state === row.state) continue;
      this.deps.db.transaction((tx) => {
        if (state === 'lost' && row.exitJson !== null) {
          // Only its process was left to prove stopped: its end is already recorded.
          const ended = this.close(tx, row.id);
          if (ended) this.event(tx, row, 'finished', { from: row.state, to: 'finished' });
          return;
        }
        if (state === 'lost') {
          this.end(tx, row.id, { state, exitJson: null, usage: UNKNOWN_USAGE });
          // Read before its spool goes: its owner may not go on by itself.
          const hooks = inspectHooks(row.spool, undefined);
          if (hooks?.problem !== undefined) this.saveHookProblem(tx, row.id, hooks.problem);
          this.recordDenials(tx, row, hooks);
        } else {
          tx.update(schema.harnessRuns)
            .set({ state })
            .where(eq(schema.harnessRuns.id, row.id))
            .run();
        }
        // Either way, its usage is now known to be unknown.
        reconcileBudgets(tx, this.deps.clock.now());
        this.event(tx, row, state, {
          ...{ from: row.state, to: state, role: row.role },
          ...{ stageRunId: row.stageRunId, attemptId: row.attemptId },
        });
      });
      this.deps.log(`Harness Run ${row.id}: its process is ${state}`);
      changed = true;
    }
    if (changed) this.deps.onCommit();
  }

  /**
   * Cancels the running Harness Runs of every Budget whose hard limit says so
   * (ADR-0095). The request is saved first, so a crash can't turn the stop
   * into a failure or a Retry. Call after every change.
   */
  enforceBudgets(): void {
    const { db, clock, crashAt, log } = this.deps;
    for (const [id, run] of this.active) {
      const row = db.select().from(schema.harnessRuns).where(eq(schema.harnessRuns.id, id)).get();
      if (row?.state !== 'running' || row.stopRequestedBy !== null) continue;
      const budgetId = cancellingBudget(db, row, clock.now());
      if (budgetId === undefined) continue;
      const requested = db.transaction((tx) => {
        const { changes } = tx
          .update(schema.harnessRuns)
          .set({ stopRequestedBy: budgetId })
          .where(
            and(
              eq(schema.harnessRuns.id, id),
              eq(schema.harnessRuns.state, 'running'),
              isNull(schema.harnessRuns.stopRequestedBy),
            ),
          )
          .run();
        if (changes !== 1) return false;
        appendEvent(tx, {
          entityKind: 'harness_run',
          entityId: run.executionId,
          jobId: row.jobId,
          type: 'harness_run.stop_requested',
          actor: ACTOR,
          payload: { harnessRunId: id, budgetId, role: row.role, attemptId: row.attemptId },
        });
        return true;
      });
      if (!requested) continue;
      if (crashAt === 'budget.after_stop_requested') process.kill(process.pid, 'SIGKILL');
      log(`Harness Run ${id}: stopped by the hard limit of Budget ${budgetId}`);
      void run.cancel();
    }
  }

  /**
   * Records the end of a Harness Run whose process isn't proven stopped, with
   * its usage. Its row stays open, so it keeps its place in the account.
   */
  private endUnstopped(tx: Tx, run: { id: string; jobId: string }, result: HarnessRawResult): void {
    const from = this.rowIn(tx, run.id)?.state;
    const { tag, ...usage } = recordedUsage(result.usage);
    const { changes } = tx
      .update(schema.harnessRuns)
      .set({
        ...{ state: 'uncertain', exitJson: JSON.stringify(result.exit), usageTag: tag },
        ...usage,
      })
      .where(
        and(
          eq(schema.harnessRuns.id, run.id),
          inArray(schema.harnessRuns.state, [...OPEN_HARNESS_RUN_STATES]),
        ),
      )
      .run();
    if (changes === 1) this.event(tx, run, 'uncertain', { from, to: 'uncertain' });
  }

  /** Ends a row that {@link endUnstopped} left open, once its process is proven stopped. */
  private close(tx: Tx, id: string): boolean {
    const { changes } = tx
      .update(schema.harnessRuns)
      .set({ state: 'finished', finishedAt: this.now() })
      .where(
        and(
          eq(schema.harnessRuns.id, id),
          inArray(schema.harnessRuns.state, [...OPEN_HARNESS_RUN_STATES]),
        ),
      )
      .run();
    return changes === 1;
  }

  /**
   * Its hook can't be confirmed (ADR-0104). That is saved first, so a crash
   * can't turn the stop into a failure or a Retry.
   */
  private stopForHook(id: string, run: HarnessRun, problem: string): void {
    const { db, crashAt, log } = this.deps;
    db.transaction((tx) => {
      this.saveHookProblem(tx, id, problem);
    });
    if (crashAt === 'hook.after_problem_saved') process.kill(process.pid, 'SIGKILL');
    log(`Harness Run ${id}: stopped, because ${problem}`);
    void run.cancel();
  }

  /** Saves why its hook can't be confirmed, once, with its event. */
  private saveHookProblem(tx: Tx, id: string, problem: string): void {
    const { changes } = tx
      .update(schema.harnessRuns)
      .set({ hookProblem: problem })
      .where(and(eq(schema.harnessRuns.id, id), isNull(schema.harnessRuns.hookProblem)))
      .run();
    const row = this.rowIn(tx, id);
    if (changes !== 1 || row === undefined) return;
    this.event(tx, row, 'hook_unconfirmed', {
      ...{ problem, role: row.role, stageRunId: row.stageRunId, attemptId: row.attemptId },
    });
  }

  /** One event for each tool call the hook denied. The agent was already told. */
  private recordDenials(
    tx: Tx,
    run: { id: string; jobId: string },
    hooks: HookReport | undefined,
  ): void {
    const row = this.rowIn(tx, run.id);
    for (const denial of hooks?.denials ?? []) {
      appendEvent(tx, {
        entityKind: 'harness_run_record',
        entityId: run.id,
        jobId: run.jobId,
        type: 'harness_run.tool_denied',
        actor: ACTOR,
        payload: {
          ...{ harnessRunId: run.id, role: row?.role, stageId: row?.stageId },
          ...{ attemptId: row?.attemptId, ...denial },
        },
      });
    }
  }

  private row(id: string): HarnessRunRow | undefined {
    return this.rowIn(this.deps.db, id);
  }

  private rowIn(db: FactoryDb | Tx, id: string): HarnessRunRow | undefined {
    return db.select().from(schema.harnessRuns).where(eq(schema.harnessRuns.id, id)).get();
  }

  /** Why a Harness Run for this can't start now. */
  waitReasons(subject: HarnessSubject): HarnessWaitReason[] {
    return harnessWaitReasons(this.deps.db, subject, { now: this.deps.clock.now() });
  }

  /** The long-wait clock's time, for the claims. */
  clockNow(): number {
    return this.deps.clock.now();
  }

  /** Ends an open row. One that ended already is never changed, so its usage counts once. */
  private end(
    tx: Tx,
    id: string,
    to: { state: 'finished' | 'lost'; exitJson: string | null; usage: HarnessRunUsage },
  ): void {
    const { tag, ...usage } = to.usage;
    tx.update(schema.harnessRuns)
      .set({
        state: to.state,
        exitJson: to.exitJson,
        finishedAt: this.now(),
        usageTag: tag,
        ...usage,
      })
      .where(
        and(
          eq(schema.harnessRuns.id, id),
          inArray(schema.harnessRuns.state, [...OPEN_HARNESS_RUN_STATES]),
        ),
      )
      .run();
  }

  /**
   * An event about the factory's record of a Harness Run, under the row's id.
   * `harness_run.*` events are about the Harness Run itself, under its
   * execution id.
   */
  private event(
    tx: Tx,
    row: { id: string; jobId: string },
    change: 'created' | 'removed' | 'uncertain' | 'finished' | 'lost' | 'hook_unconfirmed',
    payload: Record<string, unknown>,
  ): void {
    appendEvent(tx, {
      ...{ entityKind: 'harness_run_record', entityId: row.id, jobId: row.jobId },
      ...{ type: `harness_run_record.${change}`, actor: ACTOR },
      payload: { harnessRunId: row.id, ...payload },
    });
  }

  private now(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }
}

/** Whether its Attempt, still in progress, waits on it: it is (or will be) re-attached. */
function awaited(db: FactoryDb, row: HarnessRunRow): boolean {
  if (row.attemptId === null) return false;
  const attempt = db
    .select({ state: schema.attempts.state, processJson: schema.attempts.processJson })
    .from(schema.attempts)
    .where(eq(schema.attempts.id, row.attemptId))
    .get();
  return (
    attempt?.processJson != null &&
    ['running', 'verifying', 'in_review'].includes(attempt.state) &&
    parseProcess(attempt.processJson).harnessRunId === row.id
  );
}

/**
 * Whether the Harness Run's process is proven stopped. With no spool it never
 * started, or it ran inside a runtime that is gone. A spool with no readable
 * pid proves nothing by itself: the process may have been killed before it
 * wrote one. Then its process group must be gone, or the computer must have
 * restarted since. A group that exists proves nothing: its id may be reused.
 */
export function processStopped({ spool, pid }: Pick<HarnessRunRow, 'spool' | 'pid'>): boolean {
  if (!existsSync(spool)) return true;
  const { state } = inspectSpool(spool);
  if (state === 'dead' || state === 'finished') return true;
  if (pid !== null && !groupAlive(pid)) return true;
  return statSync(spool).mtimeMs < Date.now() - uptime() * 1000;
}

const STOP_CHECKS = 50;

/** Waits up to 5 s for the process to be proven stopped. */
async function confirmedStopped(row: HarnessRunRow): Promise<boolean> {
  for (let i = 0; i < STOP_CHECKS; i++) {
    if (processStopped(row)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/** An Attempt, or a proposal Stage Run. */
export type HookOwner = { attemptId: string } | { stageRunId: string };

const ownedBy = (owner: HookOwner) =>
  'attemptId' in owner
    ? eq(schema.harnessRuns.attemptId, owner.attemptId)
    : eq(schema.harnessRuns.stageRunId, owner.stageRunId);

/**
 * The owner's last Harness Run, when its hook couldn't be confirmed and nothing
 * was held for a human yet: a crash, or a lease that expired, came first. A
 * re-prompt's `rejected` is read from its start event.
 */
export function unheldHook(
  db: FactoryDb | Tx,
  owner: HookOwner,
): { role: string; exit: HookExit; wait: HarnessWaitState } | undefined {
  const row = db
    .select()
    .from(schema.harnessRuns)
    .where(ownedBy(owner))
    .orderBy(desc(sql`"harness_runs"."rowid"`))
    .get();
  if (row === undefined || row.hookHeld) return undefined;
  // With nothing watching it, only its spool shows what happened.
  const unwatched =
    OPEN_HARNESS_RUN_STATES.some((s) => s === row.state) && processStopped(row)
      ? inspectHooks(row.spool, undefined)?.problem
      : undefined;
  const problem = row.hookProblem ?? unwatched;
  if (problem === undefined) return undefined;
  const started = db
    .select({ payloadJson: schema.events.payloadJson })
    .from(schema.events)
    .where(and(eq(schema.events.jobId, row.jobId), eq(schema.events.type, 'harness_run.started')))
    .all()
    .map((e) => StartedSchema.parse(JSON.parse(e.payloadJson)))
    .find((e) => e.harnessRunId === row.id);
  return {
    role: row.role,
    exit: {
      ...{ kind: 'hook_unconfirmed', problem },
      stopped: processStopped(row),
    },
    wait: { role: row.role, run: row.n, rejected: started?.reprompt?.issues },
  };
}

/** A human decides now: the owner's earlier problems never hold it again. */
export function markHookHeld(tx: Tx, owner: HookOwner): void {
  tx.update(schema.harnessRuns)
    .set({ hookHeld: true })
    .where(and(ownedBy(owner), isNotNull(schema.harnessRuns.hookProblem)))
    .run();
}

const StartedSchema = z.object({
  harnessRunId: z.string().optional(),
  reprompt: z.object({ issues: z.array(RuleIssueSchema) }).optional(),
});

/** Whether every Harness Run of the owner is proven stopped. */
export function allStopped(db: FactoryDb, owner: HookOwner): boolean {
  return db
    .select()
    .from(schema.harnessRuns)
    .where(and(ownedBy(owner), inArray(schema.harnessRuns.state, [...OPEN_HARNESS_RUN_STATES])))
    .all()
    .every((r) => processStopped(r));
}

function recordedUsage(usage: HarnessUsage): HarnessRunUsage {
  return {
    tag: usage.tag,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    cacheWriteTokens: usage.cacheWriteTokens ?? null,
    costUsd: usage.costUsd,
    costTag: costTagOf(usage),
  };
}
