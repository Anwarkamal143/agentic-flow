/** Projects and Repositories: their configuration, records and API contracts. */
import { z } from 'zod';
import { GitHubCoordinatesSchema, parseCoordinates } from './github.js';
import { SetupCommandSchema } from './setup.js';
import { IntakeLabelSchema } from './issue-intake.js';
import { DetectedProfileSchema, RepositoryProfileSchema, AbsolutePathSchema } from './profile.js';
import { ProjectJobLimitSchema } from './scheduling.js';
import { ConcurrencyOverrideSchema, LEVEL_CONFIG_SHAPE } from './config-levels.js';
import { MergeMethodSchema, MergePolicySchema } from './merge-gate.js';

/** Operator-set Project configuration. Every field is optional: unset means inherit. */
export const ProjectConfigSchema = z
  .object({
    ...LEVEL_CONFIG_SHAPE,
    /**
     * Task concurrency limits (ARCHITECTURE §12); a Job may override them at
     * creation. `perProjectJobs` (ADR-0050) is read at each claim, not frozen.
     */
    concurrency: ConcurrencyOverrideSchema.extend({
      perProjectJobs: ProjectJobLimitSchema.optional(),
    })
      .strict()
      .optional(),
  })
  .strict();
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Operator-set config. Jobs freeze it into their Effective Configuration at creation. */
  config: ProjectConfigSchema,
  createdAt: z.string(),
});
export type Project = z.infer<typeof ProjectSchema>;

/** `POST /v1/projects` (`project create`). Names are unique. */
export const CreateProjectInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'must be letters, digits, ".", "_" or "-"'),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

/** `POST /v1/projects/:ref/config/set` (`project config set`): one key, dotted when nested. */
export const SetProjectConfigInputSchema = z.object({
  key: z.string().min(1).max(200),
  value: z.unknown(),
});
export type SetProjectConfigInput = z.infer<typeof SetProjectConfigInputSchema>;

/** A Job of a Project that has not reached a terminal status. */
export const ProjectJobSchema = z.object({ id: z.string(), title: z.string(), status: z.string() });
export type ProjectJob = z.infer<typeof ProjectJobSchema>;

/** `GET /v1/projects`: each Project with its Repositories and active Jobs. */
export const ProjectSummarySchema = ProjectSchema.extend({
  repositories: z.array(z.object({ id: z.string(), name: z.string() })),
  activeJobs: z.array(ProjectJobSchema),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

export const RepositorySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  /** The path given at registration. The factory never writes to it (ADR-0001). */
  source: z.string(),
  /** The source's `origin` URL at registration, when it had one. */
  remoteUrl: z.string().nullable(),
  /** The Factory Clone, under the workspace root. */
  clonePath: z.string(),
  defaultBranch: z.string(),
  profile: RepositoryProfileSchema,
  /**
   * Where the Repository lives on GitHub (ADR-0033): from a github.com
   * `remoteUrl`, or set with `repo add --github`. `null`: no GitHub remote.
   */
  github: GitHubCoordinatesSchema.nullable(),
  /** Set at `repo add` (default `never_auto`); a Job may only make it stricter (ADR-0038). */
  mergePolicy: MergePolicySchema,
  /** How the factory merges under `human_approval` (default `merge`, a merge commit; ADR-0038). */
  mergeMethod: MergeMethodSchema,
  /** The GitHub label that opts it into issue intake (#112, ADR-0072); `null`: none. */
  intakeLabel: z.string().nullable(),
  createdAt: z.string(),
});
export type Repository = z.infer<typeof RepositorySchema>;

/** `POST /v1/repositories/:ref/intake` (`repo intake set|off`): the intake label, or none. */
export const SetIntakeLabelInputSchema = z.object({ label: IntakeLabelSchema.nullable() });
export type SetIntakeLabelInput = z.infer<typeof SetIntakeLabelInputSchema>;

/** `GET /v1/projects/:ref` (`project show`): the Project, its Repositories in full and its active Jobs. */
export const ProjectDetailSchema = ProjectSchema.extend({
  repositories: z.array(RepositorySchema),
  activeJobs: z.array(ProjectJobSchema),
});
export type ProjectDetail = z.infer<typeof ProjectDetailSchema>;

/** `POST /v1/repositories/inspect`: read-only look at a path before registering it. */
export const InspectRepositoryInputSchema = z.object({ path: AbsolutePathSchema });
export type InspectRepositoryInput = z.infer<typeof InspectRepositoryInputSchema>;

export const RepositoryInspectionSchema = z.object({
  /** The working tree root of the repository that contains `path`. */
  source: z.string(),
  name: z.string(),
  remoteUrl: z.string().nullable(),
  /** The GitHub coordinates `remoteUrl` gives, when it is a github.com URL. */
  github: GitHubCoordinatesSchema.nullable(),
  /**
   * What Profile Detection proposes (ADR-0060), from the source's HEAD; for
   * the human to confirm or replace. Never a setup command.
   */
  detected: DetectedProfileSchema,
});
export type RepositoryInspection = z.infer<typeof RepositoryInspectionSchema>;

/** `POST /v1/repositories`. `commands` are the human-confirmed ones. */
export const RegisterRepositoryInputSchema = z.object({
  path: AbsolutePathSchema,
  /** An existing Project's name or id; an unknown one is refused, never created (ADR-0055). */
  project: z.string().trim().min(1).max(100),
  /**
   * The detected profile fields as the human confirmed them (`repo add`
   * shows each one; `--yes` accepts them). Saved with detection `detected`.
   */
  profile: DetectedProfileSchema,
  /** The Merge Gate's `requiredChecks`, from `repo add --required-check` (repeatable). */
  requiredChecks: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  /** `repo add --setup`: the Worktree setup command (ADR-0047). Never inferred. */
  setup: SetupCommandSchema.optional(),
  /** `owner/name`, from `repo add --github`. Wins over the coordinates the origin URL gives. */
  github: z
    .string()
    .refine((text) => parseCoordinates(text).ok, {
      message: 'must be a GitHub repository as owner/name (for example acme/widgets)',
    })
    .optional(),
  /** `repo add --merge-policy`; default `never_auto`. `auto_if_low_risk_and_green` is refused until Phase E. */
  mergePolicy: MergePolicySchema.optional(),
  /** `repo add --merge-method`; default `merge`. */
  mergeMethod: MergeMethodSchema.optional(),
  /** `repo add --intake-label`: opts the Repository into issue intake (#112); needs GitHub coordinates. */
  intakeLabel: IntakeLabelSchema.optional(),
});
export type RegisterRepositoryInput = z.infer<typeof RegisterRepositoryInputSchema>;

export const RegisterRepositoryResultSchema = z.object({
  project: ProjectSchema,
  repository: RepositorySchema,
  /** How the Factory Clone was made. */
  cloneMethod: z.enum(['origin_with_reference', 'path']),
});
export type RegisterRepositoryResult = z.infer<typeof RegisterRepositoryResultSchema>;

/** Error body of every non-2xx API response. */
export const ApiErrorSchema = z.object({ error: z.string(), message: z.string().optional() });
export type ApiError = z.infer<typeof ApiErrorSchema>;
