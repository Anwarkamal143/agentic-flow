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
 * the runtime restarts, also once the hold is released. The one exception is
 * {@link withRemoteReads}, for the checks a human asked for.
 *
 * After the release, each unfinished Job is still paused (ADR-0099): whatever
 * picks work leaves it out ({@link notPaused}), the engine refuses every change
 * to it, and so does the Inbox before it calls anything ({@link refusePaused}).
 */
import { schema, type FactoryDb, type Tx } from '@factory/db';
import {
  describePausedJob,
  RESTORE_HOLD_REASON,
  RESTORE_RESTART_REASON,
  RestoreBlockerSchema,
  type PausedByRestore,
} from '@factory/domain';
import { limitGit } from '@factory/git';
import { forbidProcesses } from '@factory/harness';
import { and, eq, ne, notExists, type SQLWrapper } from 'drizzle-orm';
import { ApiFailure } from './errors.js';
import { stopAllLoops } from './pass-loop.js';

export type RestoreRow = typeof schema.restores.$inferSelect;

/** The restore that isn't released yet, if any: work may not start while there is one. */
export function unreleasedRestore(db: FactoryDb | Tx): RestoreRow | undefined {
  return db.select().from(schema.restores).where(ne(schema.restores.state, 'released')).get();
}

let held = false;
let reading = false;

/** Turns everything off until the runtime restarts. */
export function enterRestoreHold(): void {
  held = true;
  stopAllLoops();
  limitGit('local_reads');
  forbidProcesses(RESTORE_HOLD_REASON);
}

/** Whether this runtime started in Restore Hold; released or not, nothing runs until it restarts. */
export function startedHeld(): boolean {
  return held;
}

/** Why this runtime refuses something, once {@link startedHeld}. */
export function holdReason(db: FactoryDb): string {
  return unreleasedRestore(db) === undefined ? RESTORE_RESTART_REASON : RESTORE_HOLD_REASON;
}

/** Lets `body` read GitHub and remote branches. Only a human's confirmed checks may call it. */
export async function withRemoteReads<T>(body: () => Promise<T>): Promise<T> {
  reading = true;
  limitGit('remote_reads');
  try {
    return await body();
  } finally {
    reading = false;
    limitGit('local_reads');
  }
}

/** The GitHub port's `refuse`: in Restore Hold no request is sent, except a read of the checks. */
export function refuseGitHub(method: string): string | undefined {
  return !held || (reading && method === 'GET') ? undefined : RESTORE_HOLD_REASON;
}

/** Reads that run other programs, which can reach GitHub. */
const OUTSIDE_READS = new Set(['/v1/doctor', '/v1/onboarding/checks']);
/** The only changes allowed in Restore Hold. */
const ALLOWED = new Set([
  '/v1/shutdown',
  '/v1/restore/confirm-original-stopped',
  '/v1/restore/check',
  '/v1/restore/release',
]);

/** Whether Restore Hold refuses an API request: every change, and reads that reach outside. */
export function refusedInHold(method: string, path: string): boolean {
  if (!held) return false;
  return method === 'GET' ? OUTSIDE_READS.has(path) : !ALLOWED.has(path);
}

// ---- paused Jobs -------------------------------------------------------------------------

/** The restore that paused the Job, until a human resumes or cancels it; null when none does. */
export function pausedByRestore(db: FactoryDb | Tx, jobId: string): PausedByRestore | null {
  const { restores, restoredJobs } = schema;
  const row = db
    .select({
      ...{ restoreId: restores.id, backedUpAt: restores.backedUpAt },
      blockerJson: restoredJobs.blockerJson,
    })
    .from(restoredJobs)
    .innerJoin(restores, eq(restores.id, restoredJobs.restoreId))
    .where(and(eq(restoredJobs.jobId, jobId), eq(restoredJobs.state, 'paused')))
    .get();
  if (row === undefined) return null;
  const { blockerJson, ...paused } = row;
  const blocker = blockerJson === null ? null : RestoreBlockerSchema.parse(JSON.parse(blockerJson));
  return { ...paused, blocker };
}

/** In a query that picks work: leaves out the Jobs a restore paused. */
export function notPaused(db: FactoryDb | Tx, jobId: SQLWrapper) {
  const { restoredJobs } = schema;
  return notExists(
    db
      .select({ id: restoredJobs.jobId })
      .from(restoredJobs)
      .where(and(eq(restoredJobs.jobId, jobId), eq(restoredJobs.state, 'paused'))),
  );
}

/** Refuses with 409 `job_paused` when a restore paused the Job. */
export function refusePaused(db: FactoryDb | Tx, jobId: string | null): void {
  const paused = jobId === null ? null : pausedByRestore(db, jobId);
  if (jobId === null || paused === null) return;
  throw new ApiFailure(409, 'job_paused', `Job ${jobId} is ${describePausedJob(jobId, paused)}`);
}

/** A human resumed (`resumed`) or cancelled (`ended`) the Job: it is paused no more. */
export function endPause(tx: Tx, jobId: string, state: 'resumed' | 'ended'): void {
  tx.update(schema.restoredJobs)
    .set({ state })
    .where(and(eq(schema.restoredJobs.jobId, jobId), eq(schema.restoredJobs.state, 'paused')))
    .run();
}
