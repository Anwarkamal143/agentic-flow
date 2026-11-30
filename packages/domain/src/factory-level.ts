/**
 * The Factory Level (ADR-0049, ADR-0056): factory-wide configuration, one row in
 * the database above every Project, with a version for optimistic concurrency.
 * `config.json` is bootstrap-only; the one key it used to hold here,
 * `concurrency.global`, is copied in once on the first start and is stale after.
 * Pure rules, shared by the runtime and the CLI.
 */
import { z } from 'zod';
import { TimezoneSchema } from './budget.js';
import { DEFAULT_GLOBAL_CONCURRENCY } from './capacity.js';
import { LEVEL_CONFIG_SHAPE } from './config-levels.js';
import { ProjectJobLimitSchema, SchedulingConfigSchema } from './scheduling.js';
import { createRedactor } from './redaction.js';
import { configLeafKeys, setConfigKey, type ConfigKeyChange } from './projects.js';

const looksSecret = (() => {
  const redact = createRedactor([]);
  return (text: string) => redact(text) !== text;
})();

/**
 * Environment variables marked secret by name (#125, ADR-0087), besides those
 * whose name already says so (`secretsFromEnv`). Never a value: an entry that
 * can't be a variable's name, or looks like a secret, is refused without being
 * repeated.
 */
export const SecretVariablesSchema = z
  .array(
    z
      .string('give a list of variable names, for example ["PAYMENTS_DSN"]')
      .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "must be a variable's name, never its value")
      .refine((name) => !looksSecret(name), "must be a variable's name; this looks like a secret"),
    'give a list of variable names, for example ["PAYMENTS_DSN"]',
  )
  .max(100);

/**
 * Operator-set Factory Level configuration. Every field is optional: unset
 * means the default. The Job-wide keys are the Project's (ADR-0057): a Project
 * that sets one wins over the Factory Level.
 */
export const FactoryLevelConfigSchema = z
  .object({
    ...LEVEL_CONFIG_SHAPE,
    concurrency: z
      .object({
        /** Tasks in flight at once, over every Job and Repository (ARCHITECTURE §12, ADR-0020). */
        global: z.number().int().min(1).max(64).optional(),
        /** The default per-Repository and per-Job Task limits, below a Project's or a Job's. */
        perRepository: z.number().int().min(1).max(16).optional(),
        perJob: z.number().int().min(1).max(16).optional(),
        /** Jobs of one Project with work in flight at once (ADR-0050); a Project may override it. Unset: unlimited. */
        perProjectJobs: ProjectJobLimitSchema.optional(),
      })
      .strict()
      .optional(),
    /** The fair-scheduling aging constants (ADR-0050), read at each claim. */
    scheduling: SchedulingConfigSchema.optional(),
    /** The timezone of the months that Project and account Budgets use (ADR-0095), read live. */
    budgets: z.object({ timezone: TimezoneSchema.optional() }).strict().optional(),
    /** Read by the runtime's redactor at start and on each change, never frozen into a Job. */
    redaction: z.object({ secretVariables: SecretVariablesSchema.optional() }).strict().optional(),
  })
  .strict();
export type FactoryLevelConfig = z.infer<typeof FactoryLevelConfigSchema>;

/** `GET /v1/factory/config`. */
export const FactoryLevelSchema = z.object({
  config: FactoryLevelConfigSchema,
  /** Starts at 1; each change adds one. */
  version: z.number().int().min(1),
  updatedAt: z.string(),
});
export type FactoryLevel = z.infer<typeof FactoryLevelSchema>;

/** `POST /v1/factory/config/set` (`factory config set`): one key, dotted when nested. */
export const SetFactoryConfigInputSchema = z.object({
  key: z.string().min(1).max(200),
  value: z.unknown(),
  /** When given, the change is refused unless the Factory Level is at this version. */
  expectedVersion: z.number().int().min(1).optional(),
});
export type SetFactoryConfigInput = z.infer<typeof SetFactoryConfigInputSchema>;

/** The settable Factory Level keys, dotted (`concurrency.global`). */
export function factoryConfigKeys(): string[] {
  return configLeafKeys(FactoryLevelConfigSchema);
}

/** `config` with one key set (`factory config set`), validated; `config` is not changed. */
export function setFactoryConfigKey(
  config: FactoryLevelConfig,
  key: string,
  value: unknown,
): ConfigKeyChange<FactoryLevelConfig> {
  return setConfigKey(FactoryLevelConfigSchema, 'Factory Level', config, key, value);
}

/** The global Task limit the Factory Level sets, or the default (3). */
export function factoryGlobalConcurrency(config: FactoryLevelConfig): number {
  return config.concurrency?.global ?? DEFAULT_GLOBAL_CONCURRENCY;
}

/** What `config.json` may still hold of the Factory Level's keys (read before Phase D). */
export interface BootstrapFactoryKeys {
  concurrency?: { global?: number | undefined } | undefined;
}

/** The Factory Level keys `config.json` sets: copied once on the first start, stale after. */
export function staleBootstrapKeys(file: BootstrapFactoryKeys | undefined): string[] {
  return file?.concurrency?.global === undefined ? [] : ['concurrency.global'];
}

/** The Factory Level the first start creates: `config.json`'s keys copied in, or nothing set. */
export function bootstrapFactoryLevel(file: BootstrapFactoryKeys | undefined): FactoryLevelConfig {
  const global = file?.concurrency?.global;
  return global === undefined ? {} : { concurrency: { global } };
}
