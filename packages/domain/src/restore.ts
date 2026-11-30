/**
 * A restored factory (ADR-0083, ADR-0098): its Restore Hold, and what every
 * place that shows it says.
 */
import { z } from 'zod';

/** `held`: nothing runs, and nothing outside the factory changes. */
export const RestoreStateSchema = z.enum(['held', 'released']);

/** What the checks found about one Job. */
export const RestoredJobCheckSchema = z.object({
  jobId: z.string(),
  title: z.string(),
  status: z.string(),
  /** It waits for a human to resume or cancel it. */
  paused: z.boolean(),
  /** What changed on GitHub since the backup, in ways the Job can go on from. */
  changes: z.array(z.string()),
  /** What stops the Job from being resumed, including whatever can't be checked. */
  problems: z.array(z.string()),
  /** The paths its lost Worktrees would have. Uncommitted work in them is lost. */
  lostWorktrees: z.array(z.string()),
  /** Its Harness Runs whose usage is unknown. What was used after the backup is unknown too. */
  unknownUsageRuns: z.number().int(),
});
export type RestoredJobCheck = z.infer<typeof RestoredJobCheckSchema>;

export const RestoreReportSchema = z.object({
  id: z.string(),
  checkedAt: z.string(),
  /** False after a restart: the checks must run again before the hold is released. */
  current: z.boolean(),
  jobs: z.array(RestoredJobCheckSchema),
  repositories: z.array(
    z.object({
      repositoryId: z.string(),
      name: z.string(),
      changes: z.array(z.string()),
      problems: z.array(z.string()),
    }),
  ),
});
export type RestoreReport = z.infer<typeof RestoreReportSchema>;

export const RestoreSchema = z.object({
  /** The backup it was made from. */
  id: z.string(),
  state: RestoreStateSchema,
  /** When the backup's database was copied. */
  backedUpAt: z.string(),
  /** When the restored factory first started. */
  startedAt: z.string(),
  version: z.number().int(),
  /** Who confirmed that the original is stopped, and when; null until then. */
  stoppedConfirmedAt: z.string().nullable(),
  stoppedConfirmedBy: z.string().nullable(),
  releasedAt: z.string().nullable(),
  releasedBy: z.string().nullable(),
  /** The hold is released, but this runtime still holds everything until it restarts. */
  restartNeeded: z.boolean(),
  /** The newest checks; null before the first. */
  report: RestoreReportSchema.nullable(),
});
export type Restore = z.infer<typeof RestoreSchema>;

export const ConfirmOriginalStoppedInputSchema = z
  .object({ expectedVersion: z.number().int().nonnegative() })
  .strict();
export type ConfirmOriginalStoppedInput = z.infer<typeof ConfirmOriginalStoppedInputSchema>;

/** Releases the hold on exactly the report that was reviewed. */
export const ReleaseRestoreInputSchema = z
  .object({ expectedVersion: z.number().int().nonnegative(), report: z.string().min(1) })
  .strict();
export type ReleaseRestoreInput = z.infer<typeof ReleaseRestoreInputSchema>;

/** What a human confirms before anything outside the restored factory is read. */
export const ORIGINAL_STOPPED_NOTE =
  "The factory can't verify that the original is stopped. If it still runs, both could push, comment or merge.";

/** Why a restored Job couldn't be resumed: a recovery Blocker, until it is resumed or cancelled. */
export const RestoreBlockerSchema = z.object({
  kind: z.literal('recovery'),
  problems: z.array(z.string()),
  checkedAt: z.string(),
});
export type RestoreBlocker = z.infer<typeof RestoreBlockerSchema>;

/** A lost Worktree that was made again when its Job was resumed. */
export const ResumedWorktreeSchema = z.object({
  path: z.string(),
  /** The commit the factory recorded, which it starts from. */
  commit: z.string(),
  /** Where commits the factory never recorded are kept. They aren't used. Null when there were none. */
  kept: z.object({ ref: z.string(), commit: z.string() }).nullable(),
});
export type ResumedWorktree = z.infer<typeof ResumedWorktreeSchema>;

/** Why a Job does nothing after a restore, until a human decides. */
export const PausedByRestoreSchema = z.object({
  restoreId: z.string(),
  backedUpAt: z.string(),
  blocker: RestoreBlockerSchema.nullable(),
});
export type PausedByRestore = z.infer<typeof PausedByRestoreSchema>;

/** Pure. */
export function describePausedJob(jobId: string, paused: PausedByRestore): string {
  const why =
    paused.blocker === null
      ? ''
      : `. At ${paused.blocker.checkedAt} it couldn't be resumed: ${paused.blocker.problems.join('; ')}`;
  return `paused by the restore of a backup of ${paused.backedUpAt}: nothing is done for it until you resume it (factory job resume ${jobId}) or cancel it (factory job cancel ${jobId})${why}`;
}

/** Why something is refused in Restore Hold. */
export const RESTORE_HOLD_REASON =
  'this factory was restored from a backup and is in Restore Hold: its history can be read, but nothing runs, and nothing outside it changes';

/** Why something is refused once the hold is released, until the runtime restarts. */
export const RESTORE_RESTART_REASON =
  'Restore Hold is released, but it ends only when the runtime restarts (factory stop, then factory start). Until then nothing runs, and nothing outside it changes';

/** One line about a restored factory, the same in the CLI and the dashboard. Pure. */
export function describeRestore(restore: Restore): string {
  if (restore.restartNeeded) return RESTORE_RESTART_REASON;
  return restore.state === 'held'
    ? `RESTORE HOLD: ${RESTORE_HOLD_REASON} (backup of ${restore.backedUpAt})`
    : `restored from a backup of ${restore.backedUpAt}`;
}
