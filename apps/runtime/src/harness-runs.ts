/**
 * The one place a Harness Run starts and finishes (#131): the developer's, a
 * reviewer's, a re-prompt and a proposal Stage's. Both schedulers go through
 * it, so what must hold for every Harness Run is checked and recorded here.
 * What differs between them (an Attempt's process and log, a proposal's
 * validation) is passed in and written in the same transaction as the event.
 */
import { rmSync } from 'node:fs';
import { appendEvent, type FactoryDb, type Tx } from '@factory/db';
import type {
  AgentHarness,
  HarnessRawResult,
  HarnessRun,
  HarnessStartInput,
} from '@factory/harness';

const ACTOR = 'system:scheduler';

export interface HarnessRunDeps {
  db: FactoryDb;
  onCommit: () => void;
}

export type StartedHarnessRun =
  { kind: 'started'; run: HarnessRun } | { kind: 'not_started'; message: string };

/**
 * Starts a Harness Run, always in a new Session and an empty spool, and
 * records `harness_run.started`.
 */
export async function startHarnessRun(
  deps: HarnessRunDeps,
  harness: AgentHarness,
  input: {
    start: HarnessStartInput;
    /** What the event says besides the Harness and its Session. */
    payload: Record<string, unknown>;
    /** Before the process starts, so a later runtime can find it. */
    starting?: () => void;
    /** With the event, once it started: the caller's own records. Returns what they add to the event. */
    started?: (tx: Tx, run: HarnessRun) => Record<string, unknown>;
  },
): Promise<StartedHarnessRun> {
  rmSync(input.start.spool, { recursive: true, force: true });
  input.starting?.();
  let run: HarnessRun;
  try {
    run = await harness.start(input.start);
  } catch (err) {
    return { kind: 'not_started', message: err instanceof Error ? err.message : String(err) };
  }
  deps.db.transaction((tx) => {
    const recorded = input.started?.(tx, run);
    appendEvent(tx, {
      entityKind: 'harness_run',
      entityId: run.executionId,
      jobId: input.start.subject.jobId,
      type: 'harness_run.started',
      actor: ACTOR,
      payload: {
        ...input.payload,
        role: input.start.role,
        stageId: input.start.subject.stageId,
        harnessId: harness.id,
        ...(run.sessionRef === undefined ? {} : { sessionRef: run.sessionRef }),
        ...recorded,
      },
    });
  });
  deps.onCommit();
  return { kind: 'started', run };
}

/**
 * Waits for a started (or re-attached) Harness Run to end, judges what it
 * left, and records `harness_run.finished`. Its spool goes once that is recorded.
 */
export async function finishHarnessRun<T>(
  deps: HarnessRunDeps,
  harness: AgentHarness,
  input: {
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
  const { run } = input;
  input.inFlight(run);
  // Progress events are only counted; draining them keeps the stream from backing up.
  const drained = (async () => {
    let count = 0;
    for await (const event of run.events) if (event.kind !== 'usage') count++;
    return count;
  })();
  const result = await run.result;
  const events = await drained;
  input.inFlight(undefined);
  const judged = await input.judge(result);
  deps.db.transaction((tx) => {
    const recorded = input.record(tx, result, judged);
    appendEvent(tx, {
      entityKind: 'harness_run',
      entityId: run.executionId,
      jobId: input.jobId,
      type: 'harness_run.finished',
      actor: ACTOR,
      payload: {
        ...input.payload,
        harnessId: harness.id,
        exit: result.exit,
        durationMs: result.durationMs,
        events,
        usage: result.usage,
        ...recorded,
      },
    });
  });
  deps.onCommit();
  if (input.spool !== undefined) rmSync(input.spool, { recursive: true, force: true });
  return { result, judged };
}
