/** The Job API contracts. */
import { PausedByRestoreSchema } from './restore.js';
import { z } from 'zod';
import { BlockerSchema } from './rework.js';
import { DeliveryOrderSchema } from './delivery-order.js';
import { parseIssueRef, SourceIssueSchema } from './issue-intake.js';
import { ConcurrencyOverrideSchema } from './config-levels.js';
import { MergePolicySchema } from './merge-gate.js';
import { RepositorySetBySchema, RuleIssueSchema } from './proposals.js';
import {
  JobStatusSchema,
  JobTypeSchema,
  StageIdSchema,
  StageRunStateSchema,
  WorkflowSnapshotSchema,
} from './workflow.js';
import { EffectiveConfigSchema } from './effective-config.js';

/** Why a Stage Run failed. Recorded on the Stage Run itself, not only in its event. */
export const StageFailureSchema = z.object({
  /**
   * `invalid_output`: the proposal failed validation, also after the one re-prompt.
   * `harness_failed`: the Harness Run did not end with exit code 0.
   * `factory_error`: the factory itself could not run the Stage (a bug or a broken setup).
   * `task_failed`: a Task of the Stage failed for a reason with no Rework route.
   * `delivery_failed`: GitHub or git refused the push or the pull request (ADR-0036).
   */
  reason: z.enum([
    'invalid_output',
    'harness_failed',
    'factory_error',
    'task_failed',
    'delivery_failed',
  ]),
  message: z.string(),
  issues: z.array(RuleIssueSchema),
});
export type StageFailure = z.infer<typeof StageFailureSchema>;

export const StageRunSchema = z.object({
  id: z.string(),
  stageId: StageIdSchema,
  state: StageRunStateSchema,
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  failure: StageFailureSchema.nullable(),
  /** Why a `blocked` or `waiting_human` Stage Run can't go on, and what would clear it. */
  blocker: BlockerSchema.nullable(),
  version: z.number().int(),
});
export type StageRun = z.infer<typeof StageRunSchema>;

/** A Repository a Job touches, as the Job API shows it. */
export const JobRepositorySchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type JobRepository = z.infer<typeof JobRepositorySchema>;

export const JobSummarySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /**
   * The Repositories the Job touches (one or more of its Project's, ADR-0052),
   * by name. Empty only while triage has yet to choose them (ADR-0067).
   */
  repositories: z.array(JobRepositorySchema),
  /** Who chose `repositories`: the operator (named, or the Project's only one) or triage (ADR-0067). */
  repositorySetBy: RepositorySetBySchema,
  title: z.string(),
  type: JobTypeSchema,
  status: JobStatusSchema,
  currentStage: StageIdSchema,
  createdBy: z.string(),
  createdAt: z.string(),
  /** Bumped by every state change of the Job or its Stage Runs. Send it back on operations. */
  version: z.number().int(),
});
export type JobSummary = z.infer<typeof JobSummarySchema>;

export const JobSchema = JobSummarySchema.extend({
  description: z.string(),
  workflowSnapshot: WorkflowSnapshotSchema,
  effectiveConfig: EffectiveConfigSchema,
  stageRuns: z.array(StageRunSchema),
  /**
   * A Replan was requested during execution and waits for every Attempt in flight to settle
   * (ARCHITECTURE §4.7, ADR-0029). Persisted state; cleared when planning starts.
   */
  replanRequested: z.boolean(),
  /** Replans used, against `maxReplans`. */
  replans: z.object({ used: z.number().int(), max: z.number().int() }),
  /**
   * The Delivery Order of the newest persisted Plan (ADR-0052, ADR-0065): its
   * Repositories upstream first. `null` before a Plan's Tasks exist.
   */
  deliveryOrder: DeliveryOrderSchema.nullable(),
  /**
   * The GitHub issue the Job came from (#112, ADR-0072): an approved intake
   * item, or `job create --from-issue`. `null` for any other Job.
   */
  sourceIssue: SourceIssueSchema.nullable(),
  /** Set while a restored Job waits for a human to resume or cancel it (ADR-0099). */
  pausedByRestore: PausedByRestoreSchema.nullable(),
});
export type Job = z.infer<typeof JobSchema>;

/**
 * `POST /v1/jobs/from-issue` (`job create --from-issue owner/name#N`, #112):
 * a Job from a GitHub issue of a registered Repository, its title and
 * untrusted description from the issue. Its Repository set is the issue's
 * Repository and any others named, all of one Project.
 */
export const CreateJobFromIssueInputSchema = z.object({
  issue: z.string().refine((text) => parseIssueRef(text).ok, {
    message: 'must be a GitHub issue as owner/name#N (for example acme/widgets#12)',
  }),
  /** More Repositories (ids) of the issue's Repository's Project. */
  repositoryIds: z.array(z.string().min(1)).max(20).optional(),
  concurrency: ConcurrencyOverrideSchema.optional(),
  mergePolicy: MergePolicySchema.optional(),
});
export type CreateJobFromIssueInput = z.infer<typeof CreateJobFromIssueInputSchema>;

/** `POST /v1/jobs/:id/replan` (`requestReplan`, ADR-0029). */
export const RequestReplanInputSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  feedback: z.string().trim().min(1).max(5000),
});
export type RequestReplanInput = z.infer<typeof RequestReplanInputSchema>;

/** `POST /v1/jobs`. */
export const CreateJobInputSchema = z
  .object({
    /**
     * The Project, by id or name. Unset: the Repositories' Project, or else the only
     * Project; with several, the request is refused (PRODUCT_SPEC §5, ADR-0055).
     */
    project: z.string().min(1).optional(),
    /**
     * One Repository: the same as `repositoryIds` with one entry. Neither: the
     * Project's only Repository; with several, triage chooses the set (ADR-0067).
     */
    repositoryId: z.string().min(1).optional(),
    /**
     * The Repositories of a multi-repo Job (ADR-0052, ADR-0065), all of one
     * Project, each once. Triage can't change a named set.
     */
    repositoryIds: z.array(z.string().min(1)).min(1).max(20).optional(),
    title: z.string().trim().min(1).max(200),
    description: z.string().max(20_000).default(''),
    /** Overrides of the Effective Configuration's concurrency limits, up or down (ARCHITECTURE §12). */
    concurrency: ConcurrencyOverrideSchema.optional(),
    /** A Merge Policy at least as strict as each Repository's (PRODUCT_SPEC §9); a looser one is refused. */
    mergePolicy: MergePolicySchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.repositoryId !== undefined && input.repositoryIds !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['repositoryIds'],
        message: 'name the Repositories with repositoryId or repositoryIds, not both',
      });
    }
    const ids = input.repositoryIds ?? [];
    const repeated = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (repeated.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['repositoryIds'],
        message: `each Repository is named once (${[...new Set(repeated)].join(', ')} more than once)`,
      });
    }
  });
export type CreateJobInput = z.infer<typeof CreateJobInputSchema>;

/** `POST /v1/jobs/:id/cancel`. `expectedVersion` is the Job version the caller saw. */
export const CancelJobInputSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  reason: z.string().trim().max(1000).optional(),
});
export type CancelJobInput = z.infer<typeof CancelJobInputSchema>;
