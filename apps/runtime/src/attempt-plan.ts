/**
 * What a ready Task's next Attempt does, read from its latest one. The claim
 * needs it before the Attempt exists: one the factory makes itself (a merge, a
 * rescan) starts no Harness Run, so it never waits for one (ADR-0093).
 */
import { schema, type FactoryDb, type Tx } from '@factory/db';
import { AttemptCauseSchema, CONTINUED_EXIT_REASONS, type AttemptCause } from '@factory/domain';
import { desc, eq } from 'drizzle-orm';

type AttemptRow = typeof schema.attempts.$inferSelect;
type TaskRow = typeof schema.tasks.$inferSelect;

/** The Attempts the factory makes itself, with no Harness: verified again in place when interrupted. */
export const FACTORY_MADE: ReadonlySet<AttemptCause> = new Set<AttemptCause>([
  'merge',
  'base_merge',
  'foreign_push',
  'rebuild_merge',
]);

/** The Task's newest Attempt. */
export function latestAttempt(db: FactoryDb | Tx, taskId: string): AttemptRow | undefined {
  return db
    .select()
    .from(schema.attempts)
    .where(eq(schema.attempts.taskId, taskId))
    .orderBy(desc(schema.attempts.n))
    .get();
}

/**
 * How the Attempt after `previous` repeats it. A failed setup is not a verdict
 * on the work, so its Retry is redone the same way (ADR-0047); nor is a secret
 * scan that couldn't finish, so only the factory's checks run again (`rescan`,
 * ADR-0088). An Attempt the factory made is made again, or verified again in
 * its own Worktree (`remerge`): never handed to a Harness (ADR-0034, ADR-0041,
 * ADR-0042).
 */
export function repeats(previous: AttemptRow | undefined): {
  setupFailed: boolean;
  remerge: boolean;
  rescan: boolean;
  /** A limit on the account ended it: the next Attempt continues its work (ADR-0094). */
  continued: boolean;
} {
  if (previous === undefined) {
    return { setupFailed: false, remerge: false, rescan: false, continued: false };
  }
  const setupFailed = previous.exitReason === 'setup_failed';
  const scanFailed =
    previous.exitReason === 'secret_scan_failed' ||
    // Not a rescan that ended on its developer's limit: that work goes on instead.
    (previous.exitReason === 'interrupted' && previous.cause === 'rescan');
  const remerge =
    FACTORY_MADE.has(AttemptCauseSchema.parse(previous.cause)) &&
    (previous.state === 'interrupted' || setupFailed || scanFailed);
  const continued = CONTINUED_EXIT_REASONS.includes(previous.exitReason ?? '');
  return { setupFailed, remerge, rescan: scanFailed && !remerge, continued };
}

/** Whether a ready Task's next Attempt starts with a Harness Run. */
export function nextAttemptUsesHarness(db: FactoryDb | Tx, task: TaskRow): boolean {
  const previous = task.rebuildApprovalId === null ? latestAttempt(db, task.id) : undefined;
  if (task.kind === 'integration') {
    if (previous === undefined || task.baseMergeRequested || task.foreignHeadSha !== null) {
      return false;
    }
  }
  const { remerge, rescan } = repeats(previous);
  return !remerge && !rescan;
}
