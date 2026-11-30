/**
 * Whether a Harness Run may start now, and why not (ADR-0093). The one rule
 * for both schedulers: each claim asks before it takes anything, and
 * `HarnessRuns.start` asks again in the transaction that records the run.
 *
 * A claim that will start a Harness Run reserves its place in the account: a
 * `capacity.account` token, which becomes the Harness Run's row when it starts.
 * The account's limit counts its open Harness Runs and its reserved places.
 */
import { schema, type FactoryDb, type Tx } from '@factory/db';
import {
  accountRoom,
  CAPACITY_RESOURCE,
  describeAccountPause,
  describePausedJob,
  RESTORE_HOLD_REASON,
  HarnessWaitStateSchema,
  pauseAdmission,
  type AccountPause,
  type HarnessWait,
  type HarnessWaitReason,
  type HarnessWaitState,
} from '@factory/domain';
import { and, asc, eq, inArray, isNotNull, like } from 'drizzle-orm';
import { changeWaitReasons } from './account-change.js';
import { pauseOf } from './account-pause.js';
import { nextAttemptUsesHarness } from './attempt-plan.js';
import { budgetStops } from './budgets.js';
import { activeAccount, openRuns } from './harness-accounts.js';
import { newId } from './ids.js';
import { PROPOSAL_STAGE_IDS } from './proposals.js';
import { pausedByRestore, unreleasedRestore } from './restore-hold.js';
import { stageIdOfTask } from './task-stage.js';

/** What a Harness Run would be for. */
export type HarnessSubject = { jobId: string } & ({ taskId: string } | { stageRunId: string });

const KIND = CAPACITY_RESOURCE.account;

/**
 * Why a Harness Run for `subject` can't start now; empty when it may. Call in
 * the transaction that then starts it or reserves its place. `reserved`: the
 * lease id its claim reserved a place under. `now`: the long-wait clock (ADR-0091).
 */
export function harnessWaitReasons(
  tx: Tx | FactoryDb,
  subject: HarnessSubject,
  opts: { now: number; reserved?: string | undefined },
): HarnessWaitReason[] {
  const { now, reserved } = opts;
  const account = activeAccount(tx);
  if (account === undefined) return [];
  const reasons = changeWaitReasons(tx, subject.jobId);
  if (unreleasedRestore(tx) !== undefined) {
    reasons.push({ reason: 'restore_hold', detail: RESTORE_HOLD_REASON });
  }
  const paused = pausedByRestore(tx, subject.jobId);
  if (paused !== null) {
    reasons.push({ reason: 'job_paused', detail: describePausedJob(subject.jobId, paused) });
  }
  const open = openRuns(tx);
  const beside = open.find((r) =>
    'taskId' in subject ? r.taskId === subject.taskId : r.stageRunId === subject.stageRunId,
  );
  if (beside !== undefined) {
    reasons.push({
      reason: 'process_unconfirmed',
      detail: `the process of its earlier Harness Run ${beside.id} is not proven stopped, and a second one never starts beside it`,
    });
  }
  const tokens = reservedPlaces(tx, account.id);
  const held = reserved !== undefined && tokens.includes(reserved);
  const pause = pauseOf(account);
  if (pause !== null && admission(pause, { now, held, tokens: tokens.length, open }) === 'paused') {
    reasons.push({
      reason: 'account_paused',
      detail: `${account.name} is ${describeAccountPause(pause)}`,
    });
  }
  for (const detail of budgetStops(tx, { jobId: subject.jobId, accountId: account.id }, now)) {
    reasons.push({ reason: 'budget', detail });
  }
  const room = accountRoom({
    limit: account.maxConcurrentRuns,
    inUse: open.filter((r) => r.accountId === account.id).length + tokens.length,
  });
  if (!held && room.kind === 'full') {
    reasons.push({
      reason: 'account_limit',
      detail: `${String(room.inUse)} of ${String(room.limit)} Harness Runs are in use on ${account.name}`,
    });
  }
  return reasons;
}

function admission(
  pause: AccountPause,
  at: { now: number; held: boolean; tokens: number; open: readonly { id: string }[] },
): ReturnType<typeof pauseAdmission> {
  return pauseAdmission(pause, at.now, {
    reserved: at.held,
    otherPlaces: at.tokens - (at.held ? 1 : 0),
    trying: at.open.some((r) => r.id === pause.triedRunId),
  });
}

/** Reserves a place in the account under `leaseId`, in the claim's transaction. */
export function reservePlace(
  tx: Tx,
  lease: { leaseId: string; holder: string; expiresAt: string },
): void {
  const account = activeAccount(tx);
  if (account === undefined) return;
  const now = new Date().toISOString();
  tx.insert(schema.leases)
    .values({
      resourceKind: KIND,
      resourceId: `${account.id}:${newId('place')}`,
      ...lease,
      acquiredAt: now,
      heartbeatAt: now,
    })
    .run();
}

/** Gives back a reserved place: its Harness Run started, or won't. */
export function releasePlace(tx: Tx | FactoryDb, leaseId: string): void {
  tx.delete(schema.leases)
    .where(and(eq(schema.leases.resourceKind, KIND), eq(schema.leases.leaseId, leaseId)))
    .run();
}

/** At start: no claim of an earlier runtime will start the Harness Run it reserved a place for. */
export function releaseAllPlaces(db: FactoryDb): void {
  db.delete(schema.leases).where(eq(schema.leases.resourceKind, KIND)).run();
}

/** The lease id a proposal Stage Run reserves its place under. */
export function stagePlace(stageRunId: string): string {
  return `stage_run:${stageRunId}`;
}

/** The lease ids the account's reserved places are under. */
function reservedPlaces(tx: Tx | FactoryDb, accountId: string): string[] {
  return tx
    .select({ leaseId: schema.leases.leaseId })
    .from(schema.leases)
    .where(
      and(eq(schema.leases.resourceKind, KIND), like(schema.leases.resourceId, `${accountId}:%`)),
    )
    .all()
    .map((l) => l.leaseId);
}

/** How many of the account's Harness Runs are in use: open ones and reserved places. */
export function placesInUse(db: Tx | FactoryDb, accountId: string): number {
  return (
    openRuns(db).filter((r) => r.accountId === accountId).length +
    reservedPlaces(db, accountId).length
  );
}

/** The Harness Run a waiting Attempt or Stage Run starts next (its `wait_json`). */
export function parseWait(json: string): HarnessWaitState {
  return HarnessWaitStateSchema.parse(JSON.parse(json));
}

/** What in a Job waits for a Harness Run, and why, worked out now. */
export function jobHarnessWaits(db: FactoryDb, jobId: string, now: number): HarnessWait[] {
  const waits: HarnessWait[] = [];
  const add = (
    subject: HarnessSubject,
    what: { stageId: string; taskId: string | null; taskKey: string | null },
  ) => {
    const reasons = harnessWaitReasons(db, subject, { now });
    if (reasons.length > 0) waits.push({ ...what, reasons });
  };
  const stages = db
    .select()
    .from(schema.stageRuns)
    .where(
      and(
        eq(schema.stageRuns.jobId, jobId),
        eq(schema.stageRuns.state, 'queued'),
        inArray(schema.stageRuns.stageId, [...PROPOSAL_STAGE_IDS]),
      ),
    )
    .all();
  for (const run of stages) {
    add({ jobId, stageRunId: run.id }, { stageId: run.stageId, taskId: null, taskKey: null });
  }
  const parked = new Set(
    db
      .select({ taskId: schema.attempts.taskId })
      .from(schema.attempts)
      .where(isNotNull(schema.attempts.waitJson))
      .all()
      .map((a) => a.taskId),
  );
  const tasks = db
    .select()
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.jobId, jobId),
        inArray(schema.tasks.state, ['ready', 'running', 'verifying', 'in_review']),
      ),
    )
    .orderBy(asc(schema.tasks.id))
    .all();
  for (const task of tasks) {
    const waiting = task.state === 'ready' ? nextAttemptUsesHarness(db, task) : parked.has(task.id);
    if (!waiting) continue;
    add(
      { jobId, taskId: task.id },
      { stageId: stageIdOfTask(db, task.id), taskId: task.id, taskKey: task.key },
    );
  }
  return waits;
}
