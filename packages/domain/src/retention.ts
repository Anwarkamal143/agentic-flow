/**
 * Retention (ADR-0083, ADR-0101): which stored files a human may let the
 * factory delete. Off until a human previews a period and turns exactly that
 * one on. Pure rules and the API's shapes.
 */
import { z } from 'zod';
import type { ArtifactKind } from './artifacts.js';
import { TERMINAL_JOB_STATUSES, type JobStatus } from './workflow.js';

/** The period a preview uses when none is named. It never turns deletion on. */
export const RETENTION_DAYS_DEFAULT = 30;
const DAY_MS = 86_400_000;

/**
 * The only kinds that can be deleted: no decision, Gate or report is read from
 * them. Every other kind is always kept, and so is any kind added later.
 */
const DELETABLE: ReadonlySet<ArtifactKind> = new Set<ArtifactKind>([
  'log',
  'discovery',
  'task_result',
]);

/** What decides whether one Artifact may go. */
export interface RetentionCandidate {
  kind: ArtifactKind;
  jobStatus: JobStatus;
  /** When its Job finished (ms since the epoch); null when that isn't known. */
  jobFinishedAt: number | null;
  /** Something about its Job still waits, such as an open Inbox Item. */
  jobInUse: boolean;
  /** Evidence, a verification run, a Review, a criterion, a Task or an Inbox Item points at it. */
  referenced: boolean;
}

export type RetentionKeepReason =
  'essential' | 'job_unfinished' | 'in_use' | 'referenced' | 'too_recent';

/** Why an Artifact is kept; undefined when it may be deleted. Pure. */
export function retentionKeeps(
  candidate: RetentionCandidate,
  at: { now: number; days: number },
): RetentionKeepReason | undefined {
  if (!DELETABLE.has(candidate.kind)) return 'essential';
  if (!TERMINAL_JOB_STATUSES.includes(candidate.jobStatus)) return 'job_unfinished';
  if (candidate.jobInUse) return 'in_use';
  if (candidate.referenced) return 'referenced';
  const { jobFinishedAt } = candidate;
  return jobFinishedAt === null || at.now - jobFinishedAt < at.days * DAY_MS
    ? 'too_recent'
    : undefined;
}

const days = z.number().int().min(1).max(3650);

/** What retention would delete now, with one period. */
export const RetentionPreviewSchema = z.object({
  /** Turning the period on names it. A newer preview replaces it. */
  id: z.string(),
  days,
  files: z.number().int(),
  bytes: z.number().int(),
  jobs: z.array(
    z.object({
      jobId: z.string(),
      title: z.string(),
      files: z.number().int(),
      bytes: z.number().int(),
    }),
  ),
});
export type RetentionPreview = z.infer<typeof RetentionPreviewSchema>;

export const RetentionSchema = z.object({
  /** The period in force; null: nothing is deleted. */
  enabledDays: days.nullable(),
  enabledAt: z.string().nullable(),
  enabledBy: z.string().nullable(),
  version: z.number().int(),
  /** The newest preview, if it can still be turned on. */
  preview: z.object({ id: z.string(), days }).nullable(),
  lastRun: z
    .object({
      /** `running | finished`. */
      state: z.string(),
      days,
      startedAt: z.string(),
      finishedAt: z.string().nullable(),
      files: z.number().int(),
      bytes: z.number().int(),
    })
    .nullable(),
});
export type Retention = z.infer<typeof RetentionSchema>;

export const PreviewRetentionInputSchema = z.object({ days }).strict();
export const EnableRetentionInputSchema = z.object({ preview: z.string().min(1), days }).strict();
export type EnableRetentionInput = z.infer<typeof EnableRetentionInputSchema>;

/** What every place that shows retention says it never deletes. */
export const RETENTION_KEEPS_NOTE =
  'It deletes only logs, discovery notes and Task Results of finished Jobs that nothing points at. It never deletes other records, events or audit entries, and never touches Worktrees, branches, refs or backups.';

/** Pure. */
export function describeRetention(retention: Retention): string {
  if (retention.enabledDays === null) return 'off: nothing is deleted';
  const { lastRun } = retention;
  const last =
    lastRun === null
      ? 'has not run yet'
      : lastRun.state === 'running'
        ? 'is running'
        : `last deleted ${String(lastRun.files)} files at ${lastRun.finishedAt ?? lastRun.startedAt}`;
  return `on, ${String(retention.enabledDays)} days after a Job finishes; ${last}`;
}
