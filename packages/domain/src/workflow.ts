/** Jobs, Stage Runs and Recipes (ARCHITECTURE §4.2, §4.3). */
import { z } from 'zod';
import type { StageRun } from './job-api.js';

/** The Stage IDs of the `feature` Recipe built so far (PRODUCT_SPEC §4). */
export const StageIdSchema = z.enum([
  'intake',
  'triage',
  'discovery',
  'specification',
  'planning',
  'plan_approval',
  'execution',
  'integration',
  'integration_review',
  'pull_request',
  'merge_approval',
  'merge',
  'closure',
]);
export type StageId = z.infer<typeof StageIdSchema>;

export const StageRunStateSchema = z.enum([
  'pending',
  'queued',
  'running',
  'succeeded',
  'failed',
  'blocked',
  'waiting_human',
  'skipped',
  'cancelled',
  'rejected',
  'superseded',
]);
export type StageRunState = z.infer<typeof StageRunStateSchema>;

/** Allowed Stage Run transitions. Everything else is refused by the engine. */
export const STAGE_RUN_TRANSITIONS: Readonly<Record<StageRunState, readonly StageRunState[]>> = {
  pending: ['queued', 'skipped', 'cancelled'],
  // `→ superseded` from queued, running or blocked: a requested Replan replaces `execution` once
  // no Attempt is in flight; a new Stage Run of it waits on the new Plan (ADR-0029).
  queued: ['running', 'cancelled', 'superseded'],
  // `→ queued`: a proposal Stage whose next Harness Run can't start yet waits for it (ADR-0093).
  running: ['queued', 'succeeded', 'failed', 'blocked', 'waiting_human', 'cancelled', 'superseded'],
  blocked: ['queued', 'cancelled', 'superseded'],
  // `→ succeeded | rejected`: a human decided a Stage that waits only on that decision (plan_approval).
  // `→ superseded`: a human requested changes to the Plan; a new Stage Run of it waits on the new Plan (ADR-0019).
  waiting_human: ['queued', 'succeeded', 'rejected', 'cancelled', 'superseded'],
  succeeded: [],
  failed: [],
  skipped: [],
  cancelled: [],
  // A correct "no", never `failed` (ARCHITECTURE §4.3).
  rejected: [],
  // Replaced by a later Stage Run of the same Stage; it no longer counts for the Job.
  superseded: [],
};

/** States a Stage Run never leaves. */
export const FINISHED_STAGE_RUN_STATES: readonly StageRunState[] = (
  Object.keys(STAGE_RUN_TRANSITIONS) as StageRunState[]
).filter((s) => STAGE_RUN_TRANSITIONS[s].length === 0);

/** Finished without a problem (or replaced by a later run): the Job can move past it. */
const PASSED: readonly StageRunState[] = ['succeeded', 'skipped', 'superseded'];

export function canTransitionStageRun(from: StageRunState, to: StageRunState): boolean {
  return STAGE_RUN_TRANSITIONS[from].includes(to);
}

export const JobStatusSchema = z.enum([
  'draft',
  'active',
  'waiting_human',
  'blocked',
  'completed',
  'failed',
  'cancelled',
  'rejected',
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = [
  'completed',
  'failed',
  'cancelled',
  'rejected',
];

export const JobTypeSchema = z.enum(['feature']);
export type JobType = z.infer<typeof JobTypeSchema>;

/** The frozen copy of a Recipe attached to a Job at creation. */
export const WorkflowSnapshotSchema = z.object({
  recipeId: z.string(),
  recipeVersion: z.number().int().positive(),
  stages: z.array(z.object({ id: StageIdSchema })).min(1),
});
export type WorkflowSnapshot = z.infer<typeof WorkflowSnapshotSchema>;

/** The Stage IDs of each version of the built-in `feature` Recipe. */
const FEATURE_RECIPE_STAGES: Readonly<Record<2 | 3 | 4 | 5 | 6, readonly StageId[]>> = {
  // Version 2 added `plan_approval` (ADR-0016).
  2: [
    'intake',
    'triage',
    'discovery',
    'specification',
    'planning',
    'plan_approval',
    'execution',
    'closure',
  ],
  // Version 3 adds `integration` (ADR-0034).
  3: [
    'intake',
    'triage',
    'discovery',
    'specification',
    'planning',
    'plan_approval',
    'execution',
    'integration',
    'closure',
  ],
  // Version 4 adds `integration_review` (ADR-0035).
  4: [
    'intake',
    'triage',
    'discovery',
    'specification',
    'planning',
    'plan_approval',
    'execution',
    'integration',
    'integration_review',
    'closure',
  ],
  // Version 5 adds `pull_request`: the first push and the PR (ADR-0036).
  5: [
    'intake',
    'triage',
    'discovery',
    'specification',
    'planning',
    'plan_approval',
    'execution',
    'integration',
    'integration_review',
    'pull_request',
    'closure',
  ],
  // Version 6 adds `merge_approval` (the Merge Gate and the `merge` item) and `merge` (ADR-0037).
  6: [
    'intake',
    'triage',
    'discovery',
    'specification',
    'planning',
    'plan_approval',
    'execution',
    'integration',
    'integration_review',
    'pull_request',
    'merge_approval',
    'merge',
    'closure',
  ],
};

/** The `feature` Recipe versions a Job can be created at. */
export const FEATURE_RECIPE_VERSIONS = [2, 3, 4, 5, 6] as const;
export type FeatureRecipeVersion = (typeof FEATURE_RECIPE_VERSIONS)[number];

/**
 * The built-in `feature` Recipe at `version`. A Job freezes it at creation and
 * keeps its snapshot: a Job created at an earlier version runs its own Stages.
 */
export function featureRecipe(version: FeatureRecipeVersion): WorkflowSnapshot {
  return {
    recipeId: 'feature',
    recipeVersion: version,
    stages: FEATURE_RECIPE_STAGES[version].map((id) => ({ id })),
  };
}

/**
 * The built-in `feature` Recipe, Phase C cut so far: version 6, with
 * `integration` (ADR-0034), `integration_review` (ADR-0035), `pull_request`
 * (ADR-0036), and `merge_approval` and `merge` (ADR-0037).
 */
export const FEATURE_RECIPE: WorkflowSnapshot = featureRecipe(6);

/**
 * A Job's status, derived from its Stage Runs (ARCHITECTURE §4.2; precedence
 * from PROGRESS.md spec issue 9). Pure: the engine stores the result
 * denormalized on the Job in the same transaction.
 */
type StageRunPosition = Pick<StageRun, 'stageId' | 'state'>;

export function deriveJobStatus(stageRuns: readonly StageRunPosition[]): JobStatus {
  const states = new Set(stageRuns.map((s) => s.state));
  if (states.has('running') || states.has('queued')) return 'active';
  if (states.has('rejected')) return 'rejected';
  if (states.has('blocked')) return 'blocked';
  if (states.has('waiting_human')) return 'waiting_human';
  if (states.has('failed')) return 'failed';
  if (states.has('cancelled')) return 'cancelled';
  if (stageRuns.length > 0 && stageRuns.every((s) => s.state === 'pending')) return 'draft';
  if (stageRuns.length > 0 && stageRuns.every((s) => PASSED.includes(s.state))) return 'completed';
  // Work remains but nothing is queued: only seen between two steps of the engine.
  return 'active';
}

/** The first Stage that has not finished, or the last Stage when all have. */
export function currentStageOf(stageRuns: readonly StageRunPosition[]): StageId {
  const open = stageRuns.find((s) => !PASSED.includes(s.state));
  const stage = open ?? stageRuns.at(-1);
  if (stage === undefined) throw new Error('a Job has at least one Stage Run');
  return stage.stageId;
}
