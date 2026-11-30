/**
 * The logs of a Job's Attempts (#11): the output of each Harness Run and each
 * verification command, stored as `log` Artifacts (redacted on write,
 * ADR-0011) and served by `GET /v1/jobs/:id/logs` for `factory logs`.
 */
import { z } from 'zod';
import { HarnessLimitSchema } from './account-pause.js';

/** How a Harness Run ended. Exit code 0 is not evidence that the output is valid. */
export const HarnessExitSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('exited'),
    code: z.number().int(),
    /**
     * Why the Run failed, in the Harness's own words (e.g. Claude Code's
     * `error_max_turns: Reached maximum number of turns (50)`). Untrusted text,
     * kept only to explain the failure; it never decides anything.
     */
    reason: z.string().optional(),
    /** The limit that ended it, from the Harness's structured signals only (ADR-0094). */
    limit: HarnessLimitSchema.optional(),
  }),
  z.object({
    kind: z.literal('cancelled'),
    /** A Budget's hard limit stopped it (ADR-0095). Absent: a human or a shutdown did. */
    stoppedBy: z.literal('budget').optional(),
  }),
  z.object({ kind: z.literal('timed_out'), afterMs: z.number() }),
  z.object({
    /** Its hook couldn't be confirmed, so it was stopped or refused, even at exit 0 (ADR-0104). */
    kind: z.literal('hook_unconfirmed'),
    problem: z.string(),
    /** Whether its process is proven stopped. */
    stopped: z.boolean(),
  }),
]);
export type HarnessExit = z.infer<typeof HarnessExitSchema>;

/** How a Harness Run ended, in words: `exited with code 2`, `timed out after 600000 ms`, `was cancelled`. */
export function describeHarnessExit(exit: HarnessExit): string {
  if (exit.kind === 'exited') {
    const why = exit.reason === undefined ? '' : `: ${exit.reason}`;
    return `exited with code ${String(exit.code)}${why}`;
  }
  if (exit.kind === 'timed_out') return `timed out after ${String(exit.afterMs)} ms`;
  if (exit.kind === 'hook_unconfirmed') return `was not accepted: ${exit.problem}`;
  return exit.stoppedBy === undefined ? 'was cancelled' : "was stopped by a Budget's hard limit";
}

/** The content of a Harness Run's `log` Artifact. */
export const HarnessLogContentSchema = z.object({
  source: z.literal('harness'),
  role: z.enum(['developer', 'reviewer']),
  /** The Run's number within its Attempt and Role (2 is the re-prompt). */
  n: z.number().int().positive(),
  harnessId: z.string(),
  executionId: z.string(),
  exit: HarnessExitSchema,
  durationMs: z.number(),
  output: z.string(),
});
export type HarnessLogContent = z.infer<typeof HarnessLogContentSchema>;

/** The content of a verification command's `log` Artifact. */
export const VerificationLogContentSchema = z.object({
  source: z.literal('verification'),
  key: z.string(),
  /** The shell command that ran. */
  command: z.string(),
  /** The profile command and arguments the entry named (ADR-0051); absent: free shell. */
  profileCommand: z.object({ name: z.string(), args: z.array(z.string()) }).optional(),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  truncated: z.boolean(),
  output: z.string(),
});
export type VerificationLogContent = z.infer<typeof VerificationLogContentSchema>;

/**
 * A `log` Artifact's content. Verification logs written before #11 have no
 * `source`; they are read as verification logs.
 */
export const LogContentSchema = z.preprocess(
  (v) =>
    v !== null && typeof v === 'object' && !('source' in v) ? { ...v, source: 'verification' } : v,
  z.discriminatedUnion('source', [HarnessLogContentSchema, VerificationLogContentSchema]),
);

/** One entry of `GET /v1/jobs/:id/logs`, in the order the logs were stored. */
export const JobLogEntrySchema = z.object({
  artifactId: z.string(),
  createdAt: z.string(),
  taskId: z.string(),
  taskKey: z.string(),
  attemptId: z.string(),
  attemptN: z.number().int().positive(),
  /** Null once retention deleted it. */
  content: LogContentSchema.nullable(),
  contentHash: z.string(),
  removedAt: z.string().nullable(),
});
export type JobLogEntry = z.infer<typeof JobLogEntrySchema>;
