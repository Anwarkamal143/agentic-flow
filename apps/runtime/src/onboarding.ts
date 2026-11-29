/**
 * The onboarding wizard's record (#114, ADR-0053, ADR-0074): one row holding
 * the last step completed, nothing else. A step's Next is one call: what the
 * step writes (a Project and Repository, a preset, the concurrency limits)
 * and its completion, with their audit rows and events, are one transaction,
 * so a step is never half-applied. The version and the step order are checked
 * first. The Project and Repository step needs a registered Repository, and
 * the last step (Finish) needs every mandatory check to pass.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  completeOnboardingStep,
  nextOnboardingStep,
  onboardingChecks,
  ONBOARDING_STEPS,
  OnboardingStepSchema,
  type Onboarding,
  type OnboardingCheckInput,
  type OnboardingChecks,
  type OnboardingStep,
  type OnboardingStepInput,
} from '@factory/domain';
import { eq, sql } from 'drizzle-orm';
import { ApiFailure } from './errors.js';
import { applyPresetIn, setManyIn } from './factory-level.js';
import { newId } from './ids.js';
import type { RepositoryService } from './repositories.js';

const ROW_ID = 'onboarding';
const TARGET = 'onboarding';

/** What the finish checks read from the environment: doctor's tools, login and billing. */
export type EnvironmentChecks = () => Promise<Omit<OnboardingCheckInput, 'repositories'>>;

export class OnboardingService {
  constructor(
    private readonly db: FactoryDb,
    private readonly repositories: Pick<RepositoryService, 'register' | 'isRegisteredIn'>,
    private readonly environment: EnvironmentChecks,
    /** Called after every committed change, so the outbox publishes promptly. */
    private readonly onCommit: () => void = () => undefined,
  ) {}

  /** Creates the row on the first start (no step completed); does nothing after. */
  ensure(): void {
    this.db
      .insert(schema.onboarding)
      .values({
        id: ROW_ID,
        lastCompletedStep: null,
        version: 1,
        updatedAt: new Date().toISOString(),
      })
      .onConflictDoNothing()
      .run();
  }

  show(): Onboarding {
    return view(readRow(this.db));
  }

  /** The finish checks as they stand now (doctor's probes, the Repository count). */
  async checks(): Promise<OnboardingChecks> {
    const env = await this.environment();
    const checks = onboardingChecks({ ...env, repositories: repositoryCount(this.db) });
    return { checks, canFinish: checks.every((c) => c.status !== 'fail') };
  }

  /**
   * Next (or Finish) on a step, with what it writes: all of it or nothing.
   * Refused on a stale version, out of order, or while the step's need is unmet.
   */
  async completeStep(input: OnboardingStepInput, actor: string): Promise<Onboarding> {
    switch (input.step) {
      case 'basics':
      case 'harnesses':
      case 'github':
        return this.inOneTransaction((tx) => advance(tx, input, actor));
      case 'project':
        return this.completeProject(input, actor);
      case 'preset':
        return this.inOneTransaction((tx) => {
          const after = advance(tx, input, actor);
          applyPresetIn(tx, input, actor);
          return after;
        });
      case 'concurrency': {
        const changes = Object.entries(input.limits).flatMap(([key, value]) =>
          value === undefined ? [] : [{ key: `concurrency.${key}`, value }],
        );
        return this.inOneTransaction((tx) => {
          const after = advance(tx, input, actor);
          if (changes.length > 0) setManyIn(tx, changes, actor);
          return after;
        });
      }
      case 'verification': {
        const { checks, canFinish } = await this.checks();
        if (!canFinish) {
          const failing = checks.filter((c) => c.status === 'fail');
          throw new ApiFailure(
            409,
            'onboarding_checks_failed',
            `setup can't finish while a mandatory check fails: ${failing
              .map((c) => `${c.label}: ${c.message}`)
              .join('; ')}`,
          );
        }
        return this.inOneTransaction((tx) => advance(tx, input, actor));
      }
    }
  }

  /**
   * The Project and Repository step. Registering clones outside the
   * transaction, so the version and the order are checked before the clone and
   * again inside the transaction that registers and records the step; the
   * clone is removed if that fails. A Repository already registered in that
   * Project (a retry) is kept as it is and the step recorded.
   */
  private async completeProject(
    input: Extract<OnboardingStepInput, { step: 'project' }>,
    actor: string,
  ): Promise<Onboarding> {
    const { register } = input;
    if (
      register === undefined ||
      (await this.repositories.isRegisteredIn(register.path, register.project))
    ) {
      return this.inOneTransaction((tx) => {
        if (repositoryCount(tx) === 0) {
          throw new ApiFailure(
            409,
            'onboarding_step_incomplete',
            'register a Repository before going on: the factory needs one to work on',
          );
        }
        return advance(tx, input, actor);
      });
    }
    completionOf(readRow(this.db), input);
    await this.repositories.register(register, {
      createProject: true,
      alongside: (tx) => advance(tx, input, actor),
    });
    this.onCommit();
    return this.show();
  }

  private inOneTransaction(body: (tx: Tx) => Onboarding): Onboarding {
    const updated = this.db.transaction(body, { behavior: 'immediate' });
    this.onCommit();
    return updated;
  }
}

type StepRequest = Pick<OnboardingStepInput, 'step' | 'expectedVersion'>;

/** The furthest step once `request`'s is completed; throws on a stale version or out of order. */
function completionOf(row: Row, request: StepRequest): OnboardingStep {
  if (request.expectedVersion !== undefined && request.expectedVersion !== row.version) {
    throw new ApiFailure(
      409,
      'version_conflict',
      `the wizard is at version ${String(row.version)}, not ${String(request.expectedVersion)}: the page is stale`,
    );
  }
  const result = completeOnboardingStep(row.lastCompleted, request.step);
  if (!result.ok) throw new ApiFailure(409, result.code, result.message);
  return result.lastCompleted;
}

/** Records the step, with its audit row and event, unless a later one is already completed. */
function advance(tx: Tx, request: StepRequest, actor: string): Onboarding {
  const row = readRow(tx);
  const lastCompleted = completionOf(row, request);
  if (lastCompleted === row.lastCompleted) return view(row);
  const next = { lastCompleted, version: row.version + 1, updatedAt: new Date().toISOString() };
  tx.update(schema.onboarding)
    .set({
      lastCompletedStep: next.lastCompleted,
      version: next.version,
      updatedAt: next.updatedAt,
    })
    .where(eq(schema.onboarding.id, ROW_ID))
    .run();
  record(tx, actor, row.lastCompleted, next);
  return view(next);
}

interface Row {
  lastCompleted: OnboardingStep | null;
  version: number;
  updatedAt: string;
}

function readRow(db: FactoryDb | Tx): Row {
  const row = db.select().from(schema.onboarding).where(eq(schema.onboarding.id, ROW_ID)).get();
  if (row === undefined) throw new Error('the onboarding record has not been created');
  return {
    lastCompleted:
      row.lastCompletedStep === null ? null : OnboardingStepSchema.parse(row.lastCompletedStep),
    version: row.version,
    updatedAt: row.updatedAt,
  };
}

function view(row: Row): Onboarding {
  const next = nextOnboardingStep(row.lastCompleted);
  return {
    steps: [...ONBOARDING_STEPS],
    lastCompleted: row.lastCompleted,
    next,
    finished: next === null,
    version: row.version,
    updatedAt: row.updatedAt,
  };
}

function repositoryCount(db: FactoryDb | Tx): number {
  return (
    db
      .select({ n: sql<number>`count(*)` })
      .from(schema.repositories)
      .get()?.n ?? 0
  );
}

function record(tx: Tx, actor: string, before: OnboardingStep | null, after: Row): void {
  const auditId = newId('aud');
  tx.insert(schema.auditLog)
    .values({
      id: auditId,
      ts: after.updatedAt,
      actor,
      action: 'onboarding.step_completed',
      target: TARGET,
      jobId: null,
      beforeJson: JSON.stringify({ lastCompleted: before }),
      afterJson: JSON.stringify({ lastCompleted: after.lastCompleted }),
      policyRef: null,
      correlationId: null,
    })
    .run();
  appendEvent(tx, {
    entityKind: 'onboarding',
    entityId: ROW_ID,
    type: 'onboarding.step_completed',
    actor,
    payload: { auditId, step: after.lastCompleted, version: after.version },
  });
}
