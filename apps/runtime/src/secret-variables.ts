/**
 * Environment variables marked secret by name (#125, ADR-0087). The Factory
 * Level stores the names; the values are read from the runtime's own
 * environment, taught to redaction and kept nowhere else.
 */
import type { FactoryLevelConfig, Secret } from '@factory/domain';
import { ApiFailure } from './errors.js';

/** Teaches redaction the value of every marked variable that is set. Nothing is ever unlearned. */
export function learnSecretVariables(
  config: FactoryLevelConfig,
  env: NodeJS.ProcessEnv,
  learn: (secret: Secret) => void,
): void {
  for (const name of config.redaction?.secretVariables ?? []) {
    const value = env[name];
    if (value !== undefined) learn({ name, value });
  }
}

/** Refuses a variable's value given in place of its name, without repeating it. */
export function assertNamesOnly(
  config: FactoryLevelConfig,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const values = new Set(Object.values(env));
  if ((config.redaction?.secretVariables ?? []).some((name) => values.has(name))) {
    throw new ApiFailure(
      400,
      'invalid_config_value',
      "redaction.secretVariables: one entry is an environment variable's value; give its name",
    );
  }
}
