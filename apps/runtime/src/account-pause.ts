/**
 * A Harness Account's pause as it is stored (ADR-0094): set when a Harness Run
 * meets a limit, and ended at a known reset, by a Harness Run tried after an
 * estimated wait, or by a human. It belongs to its account and survives
 * restarts. No Stage Run fails and no Blocker is raised.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  AccountPauseSchema,
  pauseAfterLimit,
  type AccountPause,
  type HarnessExit,
  type HarnessLimit,
} from '@factory/domain';
import { eq, isNotNull, sql } from 'drizzle-orm';
import type { Clock } from './clock.js';

const ACTOR = 'system:scheduler';

/** The account's pause, from its row. */
export function pauseOf(account: { pauseJson: string | null }): AccountPause | null {
  return account.pauseJson === null
    ? null
    : AccountPauseSchema.parse(JSON.parse(account.pauseJson));
}

/** The limit that ended a Harness Run, if one did. */
export function limitOf(exit: HarnessExit | null): HarnessLimit | undefined {
  return exit?.kind === 'exited' ? exit.limit : undefined;
}

function writePause(tx: Tx, accountId: string, pause: AccountPause | null): void {
  tx.update(schema.harnessAccounts)
    .set({
      pauseJson: pause === null ? null : JSON.stringify(pause),
      // So a human's `account resume` can't end a pause they haven't seen.
      version: sql`${schema.harnessAccounts.version} + 1`,
    })
    .where(eq(schema.harnessAccounts.id, accountId))
    .run();
}

/** This Harness Run is the one tried after the estimated wait. */
export function startTry(tx: Tx, account: { id: string; pauseJson: string | null }, id: string) {
  const pause = pauseOf(account);
  if (pause !== null) writePause(tx, account.id, { ...pause, triedRunId: id });
}

/**
 * What the end of a Harness Run says about its account, in the transaction
 * that records it: a limit pauses it, and a clean exit of the one tried ends
 * the pause. Anything else proves nothing, so the next one is tried alone.
 */
export function pauseAfterRun(
  tx: Tx,
  run: { id: string; accountId: string; exit: HarnessExit; now: number },
): void {
  const account = tx
    .select()
    .from(schema.harnessAccounts)
    .where(eq(schema.harnessAccounts.id, run.accountId))
    .get();
  if (account === undefined) throw new Error(`no Harness Account ${run.accountId}`);
  const before = pauseOf(account);
  const tried = before?.triedRunId === run.id;
  const limit = limitOf(run.exit);
  if (limit !== undefined) {
    const pause = pauseAfterLimit(before, limit, { now: run.now, tried });
    if (JSON.stringify(pause) === JSON.stringify(before)) return;
    writePause(tx, account.id, pause);
    appendEvent(tx, {
      entityKind: 'harness_account',
      entityId: account.id,
      type: 'harness_account.paused',
      actor: ACTOR,
      payload: { harnessRunId: run.id, limit, before, pause },
    });
    return;
  }
  if (tried && run.exit.kind === 'exited' && run.exit.code === 0) {
    endPause(tx, account, { harnessRunId: run.id });
  }
}

function endPause(
  tx: Tx,
  account: { id: string; pauseJson: string | null },
  detail: Record<string, unknown>,
): void {
  writePause(tx, account.id, null);
  appendEvent(tx, {
    entityKind: 'harness_account',
    entityId: account.id,
    type: 'harness_account.unpaused',
    actor: ACTOR,
    payload: { ...detail, before: pauseOf(account) },
  });
}

/** Wakes the schedulers when a pause's time comes, and ends those whose reset is known. */
export class AccountPauseTimer {
  private alarm: { at: number; cancel: () => void } | undefined;
  private closed = false;

  constructor(private readonly deps: { db: FactoryDb; clock: Clock; onChange: () => void }) {}

  /** Ends what has passed, and waits for the next. Call at start and after every change. */
  schedule(): void {
    if (this.closed) return;
    const { db, clock, onChange } = this.deps;
    const now = clock.now();
    const paused = db
      .select()
      .from(schema.harnessAccounts)
      .where(isNotNull(schema.harnessAccounts.pauseJson))
      .all()
      .map((account) => ({ account, pause: pauseOf(account) }))
      .flatMap(({ account, pause }) =>
        pause?.until == null ? [] : [{ account, pause, at: Date.parse(pause.until) }],
      );
    const passed = paused.filter((p) => !p.pause.estimated && p.at <= now);
    if (passed.length > 0) {
      db.transaction((tx) => {
        for (const { account, at } of passed) {
          const current = tx
            .select()
            .from(schema.harnessAccounts)
            .where(eq(schema.harnessAccounts.id, account.id))
            .get();
          if (current?.pauseJson !== account.pauseJson) continue;
          endPause(tx, account, { resetAt: new Date(at).toISOString() });
        }
      });
    }
    const next = Math.min(...paused.filter((p) => p.at > now).map((p) => p.at));
    if (this.alarm?.at !== next) {
      this.alarm?.cancel();
      this.alarm = !Number.isFinite(next)
        ? undefined
        : {
            at: next,
            cancel: clock.alarm(next, () => {
              this.alarm = undefined;
              this.schedule();
              onChange();
            }),
          };
    }
    if (passed.length > 0) onChange();
  }

  close(): void {
    this.closed = true;
    this.alarm?.cancel();
  }
}
