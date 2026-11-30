/**
 * Backups of the factory (ADR-0083, ADR-0097): what the API and the CLI say
 * about them. The files are `@factory/backup`'s.
 */
import { z } from 'zod';

/** `running`, then `succeeded` once its manifest is written, or `failed`. */
export const BackupStateSchema = z.enum(['running', 'succeeded', 'failed']);

export const BackupSchema = z.object({
  id: z.string(),
  /** Where it was written. */
  directory: z.string(),
  state: BackupStateSchema,
  requestedBy: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  /** Why it failed; null unless it did. */
  error: z.string().nullable(),
  /** Once it succeeded. */
  files: z.number().int().nullable(),
  bytes: z.number().int().nullable(),
});
export type Backup = z.infer<typeof BackupSchema>;

/** What `status` and the dashboard show. Each is the newest of its kind, or null. */
export interface BackupsState {
  running: Backup | null;
  lastSucceeded: Backup | null;
  lastFailed: Backup | null;
}

export const CreateBackupInputSchema = z
  .object({ directory: z.string().min(1).max(4096) })
  .strict();
export type CreateBackupInput = z.infer<typeof CreateBackupInputSchema>;

/** What every backup leaves out or can hold (PRODUCT_SPEC, ADR-0083). */
export const BACKUP_WARNINGS: readonly string[] = [
  'It is not encrypted: store it as safely as the code itself.',
  "It may hold secrets in its git history (the git bundles), which redaction can't remove.",
  "It has no Worktrees, so uncommitted work isn't in it.",
];

/** What a passed `backup verify` does not mean. */
export const VERIFY_NOTE =
  "This checks the backup's files. It doesn't test a restore, and it can't show who made the backup.";

/** One line about the factory's backups. Never says a failed one succeeded. */
export function describeBackups(state: BackupsState): string {
  const { running, lastSucceeded, lastFailed } = state;
  const parts = [
    lastSucceeded === null
      ? 'never succeeded'
      : `last succeeded ${lastSucceeded.finishedAt ?? lastSucceeded.startedAt} (${lastSucceeded.directory})`,
  ];
  if (lastFailed !== null) {
    parts.push(
      `last failed ${lastFailed.finishedAt ?? lastFailed.startedAt}: ${lastFailed.error ?? ''}`,
    );
  }
  if (running !== null) parts.push(`one is running since ${running.startedAt}`);
  return parts.join('; ');
}
