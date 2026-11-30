/** Artifacts, Acceptance Criteria and Tasks (ARCHITECTURE §5). */
import { z } from 'zod';
import { TaskCancelReasonSchema, TaskStateSchema } from './execution.js';
import { BlockerSchema } from './rework.js';
import { TaskKindSchema } from './integration.js';
import { ScopeGrantSchema } from './scope-grants.js';
import {
  RiskSchema,
  TaskRoleSchema,
  TaskScopeSchema,
  VerificationCommandSchema,
} from './proposals.js';

/**
 * `triage`, `discovery`, `spec`, `plan`: the proposal Stages' outputs.
 * `task_result`: what a Harness Run claimed. `log`: a verification command's
 * output. `report`: the Delivery Report.
 */
export const ArtifactKindSchema = z.enum([
  'triage',
  'discovery',
  'spec',
  'plan',
  'task_result',
  'log',
  'report',
  'review',
  /** A Replan asked for during execution (ADR-0029): the feedback and who asked, never regenerated. */
  'replan_request',
  /** A re-specification asked for by a `spec` Finding or a human (ADR-0031), never regenerated. */
  'respec_request',
  /**
   * A proposal Stage Run's output that stopped on its questions (ADR-0071):
   * kept, never applied and never regenerated; the next Stage Run reads it.
   */
  'clarification',
  /** The Technical decisions an agent made in a proposal Stage Run, ADR-style (ADR-0071). */
  'decision_record',
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

/** An immutable stored output, addressed by the SHA-256 of its bytes. */
export const ArtifactSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  stageRunId: z.string().nullable(),
  taskId: z.string().nullable(),
  attemptId: z.string().nullable(),
  kind: ArtifactKindSchema,
  /** `sha256:<hex>` of the content bytes served by `GET /v1/artifacts/:id/content`. */
  contentHash: z.string(),
  schemaVersion: z.number().int().positive(),
  createdAt: z.string(),
  /** When retention deleted its content (ADR-0101); null while it is stored. */
  removedAt: z.string().nullable(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const AcceptanceCriterionSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  code: z.string(),
  text: z.string(),
  mandatory: z.boolean(),
  verification: z.string(),
  /** The Specification Artifact it was taken from. */
  artifactId: z.string(),
});
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterionSchema>;

/** What the Plan says about a Task, stored with it (`tasks.definition_json`). */
export const TaskDefinitionSchema = z.object({
  objective: z.string(),
  role: TaskRoleSchema,
  risk: RiskSchema,
  scope: TaskScopeSchema,
  /** Keys of the Tasks this one depends on. */
  dependsOn: z.array(z.string()),
  /** Codes of the Acceptance Criteria it covers. */
  acceptance: z.array(z.string()),
  verification: z.array(VerificationCommandSchema),
});
export type TaskDefinition = z.infer<typeof TaskDefinitionSchema>;

export const TaskSchema = TaskDefinitionSchema.extend({
  id: z.string(),
  jobId: z.string(),
  /** `plan`: from the Plan. `integration`: the factory's Integration Task, not part of the Plan (ADR-0034). */
  kind: TaskKindSchema,
  key: z.string(),
  title: z.string(),
  repositoryId: z.string(),
  state: TaskStateSchema,
  /** Why a `cancelled` Task was cancelled; `null` otherwise. */
  cancelReason: TaskCancelReasonSchema.nullable(),
  maxAttempts: z.number().int().positive(),
  /** Retries allowed after interrupted Attempts (not counted toward `maxAttempts`). */
  maxRetries: z.number().int().nonnegative(),
  /** Answer Attempts allowed after Questions (not counted toward `maxAttempts` or `maxRetries`). */
  maxQuestions: z.number().int().nonnegative(),
  /** Why a `blocked` Task can't go on, and what would clear it. */
  blocker: BlockerSchema.nullable(),
  /** What humans granted it beyond `scope`, oldest first (ADR-0081). `scope` stays the Plan's. */
  scopeGrants: z.array(ScopeGrantSchema),
  /** The Plan Artifact it was taken from; for the Integration Task, the Plan whose Tasks it integrates. */
  planArtifactId: z.string(),
  version: z.number().int(),
});
export type Task = z.infer<typeof TaskSchema>;
