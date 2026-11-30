/**
 * Restore Hold (ADR-0083, ADR-0098). A restored factory's database says it is
 * held, so the hold survives a restart. At start, before anything else is
 * made, {@link enterRestoreHold} turns off the few places that everything
 * goes through, so one missed caller can't bypass it:
 *
 * - every worker's loop, so nothing is scheduled, merged, cleaned up or deleted;
 * - every git command that isn't a known read, so nothing is fetched or pushed;
 * - every process of a Harness, a setup or a verification;
 * - every GitHub request ({@link refuseGitHub}) and every change through the
 *   API ({@link refusedInHold}).
 *
 * Claims and Harness Runs also ask the database. These switches stay off until
 * the runtime restarts, also once the hold is released.
 */
import { schema, type FactoryDb, type Tx } from '@factory/db';
import { RESTORE_HOLD_REASON } from '@factory/domain';
import { limitGit } from '@factory/git';
import { forbidProcesses } from '@factory/harness';
import { ne } from 'drizzle-orm';
import { stopAllLoops } from './pass-loop.js';

export type RestoreRow = typeof schema.restores.$inferSelect;

/** The restore that isn't released yet, if any: work may not start while there is one. */
export function unreleasedRestore(db: FactoryDb | Tx): RestoreRow | undefined {
  return db.select().from(schema.restores).where(ne(schema.restores.state, 'released')).get();
}

let held = false;

/** Turns everything off until the runtime restarts. */
export function enterRestoreHold(): void {
  held = true;
  stopAllLoops();
  limitGit('local_reads');
  forbidProcesses(RESTORE_HOLD_REASON);
}

/** The GitHub port's `refuse`: no request is sent in Restore Hold. */
export function refuseGitHub(): string | undefined {
  return held ? RESTORE_HOLD_REASON : undefined;
}

/** Reads that run other programs, which can reach GitHub. */
const OUTSIDE_READS = new Set(['/v1/doctor', '/v1/onboarding/checks']);
/** The only changes allowed in Restore Hold. */
const ALLOWED = new Set(['/v1/shutdown']);

/** Whether Restore Hold refuses an API request: every change, and reads that reach outside. */
export function refusedInHold(method: string, path: string): boolean {
  if (!held) return false;
  return method === 'GET' ? OUTSIDE_READS.has(path) : !ALLOWED.has(path);
}
