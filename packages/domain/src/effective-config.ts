/** The Effective Configuration and how its levels resolve (ARCHITECTURE §15, ADR-0049, ADR-0057). */
import { z } from 'zod';
import { ReviewRerunOnBaseChangeSchema, type ReviewRerunOnBaseChange } from './base-change.js';
import { SetupCommandSchema } from './setup.js';
import {
  DEFAULT_SENSITIVE_PATHS,
  ProfileCommandsSchema,
  type RepositoryProfile,
} from './profile.js';
import {
  ChainLinkSchema,
  ConfigSourceSchema,
  narrowingChain,
  PlanApprovalPolicySchema,
  type ConcurrencyOverride,
  type ConfigSource,
  type ConfigViolation,
  type PlanApprovalPolicy,
} from './config-levels.js';
import {
  EffectiveMergePolicySchema,
  MergeMethodSchema,
  MergePolicySchema,
  type MergeMethod,
  type MergePolicy,
} from './merge-gate.js';
import {
  DEFAULT_TOOL_POLICIES,
  ToolPoliciesSchema,
  withInvariants,
  type HarnessRole,
  type ToolPolicy,
} from './tool-policy.js';
import type { ProjectConfig } from './project-contracts.js';

const effectiveValue = <T extends z.ZodType>(value: T) =>
  z.object({ value, source: ConfigSourceSchema });

/** A permission value: its value, its source, and (since Phase D) its chain of narrowings. */
const permissionValue = <T extends z.ZodType>(value: T) =>
  z.object({
    value,
    source: ConfigSourceSchema,
    /** Each level that set it, least specific first. Absent in snapshots from before Phase D. */
    chain: z.array(ChainLinkSchema).optional(),
  });

/**
 * One Repository's section of a Job's Effective Configuration (ADR-0049),
 * resolved for every Repository of the Project at creation.
 */
export const RepositoryEffectiveConfigSchema = z.object({
  repositoryId: z.string(),
  name: z.string(),
  /** The Merge Policy (ADR-0038): the Repository's, or the Job's stricter override. */
  mergePolicy: permissionValue(MergePolicySchema),
  mergeMethod: effectiveValue(MergeMethodSchema),
  /** The Worktree setup command (ADR-0047); `null`: none. */
  setup: effectiveValue(SetupCommandSchema.nullable()),
  /** The profile's named commands (v1 snapshots' `{test, typecheck}` read as named). */
  commands: effectiveValue(ProfileCommandsSchema),
  /**
   * The profile's Sensitive Paths (ADR-0051). Snapshots from before #100
   * have none frozen: they read as the fixed defaults.
   */
  sensitivePaths: effectiveValue(z.array(z.string())).default({
    value: [...DEFAULT_SENSITIVE_PATHS],
    source: 'repository',
  }),
  /** The Merge Gate's `requiredChecks`; empty: every check counts. */
  requiredChecks: effectiveValue(z.array(z.string())),
  /**
   * The profile's instruction files, given to the developer as context
   * (ADR-0051). Snapshots from before #102 froze none: they give none.
   */
  instructionFiles: effectiveValue(z.array(z.string())).default({
    value: [],
    source: 'repository',
  }),
});
export type RepositoryEffectiveConfig = z.infer<typeof RepositoryEffectiveConfigSchema>;

/** The settings for one Job once every level is resolved; each value records its source level. */
export const EffectiveConfigSchema = z.object({
  maxAttempts: effectiveValue(z.number().int().positive()),
  /** Jobs created before #13 have none frozen; they get the recipe default. */
  maxRetries: effectiveValue(z.number().int().nonnegative()).default({
    value: 2,
    source: 'recipe',
  }),
  /**
   * The Tier 0 tool policy per Role (ARCHITECTURE §11). Recipe-level only: a
   * Project can't widen it. Jobs created before #14 get the recipe default.
   */
  toolPolicies: effectiveValue(ToolPoliciesSchema).default({
    value: DEFAULT_TOOL_POLICIES,
    source: 'recipe',
  }),
  /** Jobs created before #35 get the recipe default. */
  maxQuestions: effectiveValue(z.number().int().nonnegative()).default({
    value: 3,
    source: 'recipe',
  }),
  /** Jobs created before #35 have no `plan_approval` Stage; the value is unused there. */
  planApproval: permissionValue(PlanApprovalPolicySchema).default({
    value: 'required',
    source: 'recipe',
  }),
  /** Jobs created before Phase B get the recipe default. */
  maxReplans: effectiveValue(z.number().int().nonnegative()).default({
    value: 2,
    source: 'recipe',
  }),
  /** Jobs created before Phase B get the recipe defaults. */
  concurrency: z
    .object({
      perRepository: effectiveValue(z.number().int().positive()),
      perJob: effectiveValue(z.number().int().positive()),
    })
    .default({
      perRepository: { value: 2, source: 'recipe' },
      perJob: { value: 2, source: 'recipe' },
    }),
  /** `review.rerunOnBaseChange` (ADR-0041). Jobs created before #62 get the recipe default. */
  reviewRerunOnBaseChange: effectiveValue(ReviewRerunOnBaseChangeSchema).default({
    value: 'if_diff_changed',
    source: 'recipe',
  }),
  /**
   * A section per Repository of the Project at creation, by name (ADR-0049).
   * Jobs created before Phase D have none: `repositoryConfigOf` builds their
   * one Repository's section from `mergePolicy` and `setup` below.
   */
  repositories: z.array(RepositoryEffectiveConfigSchema).default([]),
  /** Before Phase D only: the Job's one Repository's Merge Policy (ADR-0038). Unset before #59: `never_auto`. */
  mergePolicy: EffectiveMergePolicySchema.optional(),
  /** Before Phase D only: the Job's one Repository's setup command (ADR-0047). */
  setup: z
    .object({ value: SetupCommandSchema.nullable(), source: z.literal('repository') })
    .optional(),
});
export type EffectiveConfig = z.infer<typeof EffectiveConfigSchema>;

export const RECIPE_DEFAULTS: {
  readonly maxAttempts: number;
  readonly maxRetries: number;
  readonly maxQuestions: number;
  readonly planApproval: PlanApprovalPolicy;
  readonly maxReplans: number;
  readonly concurrency: { readonly perRepository: number; readonly perJob: number };
  readonly reviewRerunOnBaseChange: ReviewRerunOnBaseChange;
} = {
  maxAttempts: 3,
  maxRetries: 2,
  maxQuestions: 3,
  planApproval: 'required',
  maxReplans: 2,
  concurrency: { perRepository: 2, perJob: 2 },
  reviewRerunOnBaseChange: 'if_diff_changed',
};

/**
 * The Tier 0 tool policy of `role` in a Job's frozen Effective Configuration
 * (its JSON), with the invariant denials added (`withInvariants`). Pure.
 */
export function toolPolicyOf(configSnapshotJson: string, role: HarnessRole): ToolPolicy {
  return withInvariants(
    EffectiveConfigSchema.parse(JSON.parse(configSnapshotJson)).toolPolicies.value[role],
  );
}

/** What a Repository contributes to the hierarchy: its own settings and its profile's. */
export interface RepositoryConfigLevel {
  id: string;
  name: string;
  mergePolicy: MergePolicy;
  mergeMethod: MergeMethod;
  profile: Pick<RepositoryProfile, 'commands' | 'sensitivePaths'> & {
    instructionFiles?: string[] | undefined;
    requiredChecks?: string[] | undefined;
    setup?: string | undefined;
  };
}

/** The Job-wide keys a level sets; the Factory Level's `concurrency.global` is read by the scheduler only. */
export type LevelValues = Omit<ProjectConfig, 'concurrency'> & {
  concurrency?: (ConcurrencyOverride & { global?: number | undefined }) | undefined;
};

/** The levels `resolveEffectiveConfig` reads, least specific first (recipe defaults are built in). */
export interface EffectiveConfigLevels {
  factory?: LevelValues | undefined;
  project: ProjectConfig;
  /** Every Repository of the Project; each gets a section. */
  repositories?: readonly RepositoryConfigLevel[] | undefined;
  /** The Job's own overrides, given at creation (ARCHITECTURE §12). */
  job?:
    | { concurrency?: ConcurrencyOverride | undefined; mergePolicy?: MergePolicy | undefined }
    | undefined;
}

export type EffectiveConfigResolution =
  { ok: true; config: EffectiveConfig } | ({ ok: false } & ConfigViolation);

/**
 * Resolves the Effective Configuration (ADR-0049, ADR-0057): recipe < Factory
 * < Project < Repository < Job, the most specific level that sets a value
 * wins, and a permission value wider than its parent is refused with the
 * parent's value. Pure; frozen onto the Job at creation.
 */
export function resolveEffectiveConfig(levels: EffectiveConfigLevels): EffectiveConfigResolution {
  const factory = levels.factory ?? {};
  const { project } = levels;
  const pick = <T>(
    recipe: T,
    ...set: [ConfigSource, T | undefined][]
  ): { value: T; source: ConfigSource } => {
    let found: { value: T; source: ConfigSource } = { value: recipe, source: 'recipe' };
    for (const [source, value] of set) if (value !== undefined) found = { value, source };
    return found;
  };
  const cap = (key: 'maxAttempts' | 'maxRetries' | 'maxQuestions' | 'maxReplans') =>
    pick(RECIPE_DEFAULTS[key], ['factory', factory[key]], ['project', project[key]]);
  const limit = (key: keyof ConcurrencyOverride) =>
    pick(
      RECIPE_DEFAULTS.concurrency[key],
      ['factory', factory.concurrency?.[key]],
      ['project', project.concurrency?.[key]],
      ['job', levels.job?.concurrency?.[key]],
    );

  const planApproval = narrowingChain(
    'planApproval',
    [
      { source: 'factory', value: factory.planApproval },
      { source: 'project', value: project.planApproval },
    ],
    { value: RECIPE_DEFAULTS.planApproval, source: 'recipe' },
  );
  if (!planApproval.ok)
    return { ok: false, code: planApproval.code, message: planApproval.message };

  const repositories: RepositoryEffectiveConfig[] = [];
  const sorted = [...(levels.repositories ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  for (const repo of sorted) {
    const merge = narrowingChain(
      'mergePolicy',
      [
        { source: 'factory', value: factory.mergePolicy },
        { source: 'project', value: project.mergePolicy },
        { source: 'repository', name: repo.name, value: repo.mergePolicy },
        { source: 'job', value: levels.job?.mergePolicy },
      ],
      { value: repo.mergePolicy, source: 'repository' },
    );
    if (!merge.ok) return { ok: false, code: merge.code, message: merge.message };
    repositories.push({
      repositoryId: repo.id,
      name: repo.name,
      mergePolicy: {
        value: MergePolicySchema.parse(merge.value),
        source: merge.source,
        chain: merge.chain,
      },
      mergeMethod: { value: repo.mergeMethod, source: 'repository' },
      setup: { value: repo.profile.setup ?? null, source: 'repository' },
      commands: { value: repo.profile.commands, source: 'repository' },
      sensitivePaths: { value: repo.profile.sensitivePaths, source: 'repository' },
      requiredChecks: { value: repo.profile.requiredChecks ?? [], source: 'repository' },
      instructionFiles: { value: repo.profile.instructionFiles ?? [], source: 'repository' },
    });
  }

  return {
    ok: true,
    config: {
      maxAttempts: cap('maxAttempts'),
      maxRetries: cap('maxRetries'),
      toolPolicies: { value: DEFAULT_TOOL_POLICIES, source: 'recipe' },
      maxQuestions: cap('maxQuestions'),
      planApproval: {
        value: PlanApprovalPolicySchema.parse(planApproval.value),
        source: planApproval.source,
        chain: planApproval.chain,
      },
      maxReplans: cap('maxReplans'),
      concurrency: { perRepository: limit('perRepository'), perJob: limit('perJob') },
      reviewRerunOnBaseChange: pick(
        RECIPE_DEFAULTS.reviewRerunOnBaseChange,
        ['factory', factory.review?.rerunOnBaseChange],
        ['project', project.review?.rerunOnBaseChange],
      ),
      repositories,
    },
  };
}

/**
 * The section of `repository` in a Job's Effective Configuration. A Job
 * created before Phase D has none: its section is built from its frozen
 * `mergePolicy` and `setup` and, for what it never froze (the merge method,
 * the commands, the required checks), the Repository as it is now.
 */
export function repositoryConfigOf(
  config: EffectiveConfig,
  repository: RepositoryConfigLevel,
): RepositoryEffectiveConfig {
  const frozen = config.repositories.find((r) => r.repositoryId === repository.id);
  if (frozen !== undefined) return frozen;
  return {
    repositoryId: repository.id,
    name: repository.name,
    mergePolicy: config.mergePolicy ?? { value: 'never_auto', source: 'repository' },
    mergeMethod: { value: repository.mergeMethod, source: 'repository' },
    setup: config.setup ?? { value: null, source: 'repository' },
    commands: { value: repository.profile.commands, source: 'repository' },
    sensitivePaths: { value: repository.profile.sensitivePaths, source: 'repository' },
    requiredChecks: { value: repository.profile.requiredChecks ?? [], source: 'repository' },
    instructionFiles: { value: repository.profile.instructionFiles ?? [], source: 'repository' },
  };
}

/**
 * A Task's `maxAttempts`: the Plan's narrower cap (source `task`; Plan
 * validation refuses a wider one, ADR-0017), else the Job's.
 */
export function taskMaxAttempts(
  config: EffectiveConfig,
  planned: number | undefined,
): { value: number; source: ConfigSource } {
  return planned === undefined ? config.maxAttempts : { value: planned, source: 'task' };
}

/**
 * `GET /v1/projects/:ref/effective-config` and `GET /v1/repositories/:id/effective-config`:
 * the Effective Configuration a new Job of the Project would freeze now, with no Job-level
 * overrides (ADR-0059). Resolved at each read, never stored. A Repository's preview keeps
 * only that Repository's section.
 */
export const EffectiveConfigPreviewSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  /** The Repository the preview is for; `null` for a Project's (every section). */
  repositoryId: z.string().nullable(),
  config: EffectiveConfigSchema,
});
export type EffectiveConfigPreview = z.infer<typeof EffectiveConfigPreviewSchema>;
