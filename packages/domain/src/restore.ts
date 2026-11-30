/**
 * A restored factory (ADR-0083, ADR-0098): its Restore Hold, and what every
 * place that shows it says.
 */
import { z } from 'zod';

/** `held`: nothing runs, and nothing outside the factory changes. */
export const RestoreStateSchema = z.enum(['held', 'released']);

export const RestoreSchema = z.object({
  /** The backup it was made from. */
  id: z.string(),
  state: RestoreStateSchema,
  /** When the backup's database was copied. */
  backedUpAt: z.string(),
  /** When the restored factory first started. */
  startedAt: z.string(),
  version: z.number().int(),
});
export type Restore = z.infer<typeof RestoreSchema>;

/** Why something is refused in Restore Hold. */
export const RESTORE_HOLD_REASON =
  'this factory was restored from a backup and is in Restore Hold: its history can be read, but nothing runs, and nothing outside it changes';

/** One line about a restored factory, the same in the CLI and the dashboard. Pure. */
export function describeRestore(restore: Restore): string {
  return restore.state === 'held'
    ? `RESTORE HOLD: ${RESTORE_HOLD_REASON} (backup of ${restore.backedUpAt})`
    : `restored from a backup of ${restore.backedUpAt}`;
}
