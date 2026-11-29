/**
 * The process an Attempt is waiting on, recorded on the Attempt
 * (`process_json`) before it starts and cleared once its end is recorded.
 * Recovery and the sweeper read it.
 */
import { RuleIssueSchema } from '@factory/domain';
import { z } from 'zod';

const AttemptProcessSchema = z.object({
  kind: z.enum(['harness', 'verification', 'setup']),
  role: z.enum(['developer', 'reviewer']).optional(),
  /** The Harness Run's number in its loop (2 for the re-prompt). */
  run: z.number().int().optional(),
  /** Its `harness_runs` row. Absent for one started before ADR-0092. */
  harnessRunId: z.string().optional(),
  /** A re-prompt: what was wrong with the output before it. */
  rejected: z.array(RuleIssueSchema).optional(),
  spool: z.string(),
  /** ms since the epoch, in real time. */
  startedAt: z.number(),
  wallClockMs: z.number(),
  executionId: z.string().optional(),
  /** The Harness's re-attach token. */
  token: z.string().optional(),
  pid: z.number().int().optional(),
});
export type AttemptProcess = z.infer<typeof AttemptProcessSchema>;

/** An Attempt's `process_json`. */
export function parseProcess(json: string): AttemptProcess {
  return AttemptProcessSchema.parse(JSON.parse(json));
}
