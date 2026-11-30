/**
 * Harness Accounts (ADR-0082, ADR-0092): created from the Harness settings,
 * known by id and name only, and what each has used. Each change a human makes
 * here is one transaction with its audit row and its event. Pauses
 * (`account-pause.ts`) and account changes (`account-change.ts`) have their own.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  BillingSchema,
  defaultAccountName,
  HarnessExitSchema,
  HarnessRunRecordSchema,
  HarnessRunStateSchema,
  OPEN_HARNESS_RUN_STATES,
  usageTotals,
  type AccountPause,
  type AccountSettings,
  type AuditEntry,
  type HarnessAccount,
  type HarnessRunRecord,
  type JobUsage,
  type ResumeAccountInput,
  type SetAccountInput,
} from '@factory/domain';
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { pauseOf } from './account-pause.js';
import { auditOf, recordAudit } from './audit.js';
import { parseProcess } from './attempt-process.js';
import type { Clock } from './clock.js';
import { ApiFailure } from './errors.js';
import { jobHarnessWaits, placesInUse } from './harness-admission.js';
import { newId } from './ids.js';
import { stageIdOfTask } from './task-stage.js';

type AccountRow = typeof schema.harnessAccounts.$inferSelect;
type HarnessRunRow = typeof schema.harnessRuns.$inferSelect;

/** The account Harness Runs use; `undefined` before a Harness is configured. */
export function activeAccount(db: FactoryDb | Tx): AccountRow | undefined {
  return db
    .select()
    .from(schema.harnessAccounts)
    .where(eq(schema.harnessAccounts.active, true))
    .get();
}

/** The Harness Runs whose process may still be running. */
export function openRuns(db: FactoryDb | Tx): HarnessRunRow[] {
  return db
    .select()
    .from(schema.harnessRuns)
    .where(inArray(schema.harnessRuns.state, [...OPEN_HARNESS_RUN_STATES]))
    .all();
}

export function requireActiveAccount(db: FactoryDb | Tx): AccountRow {
  const row = activeAccount(db);
  if (row === undefined) throw new Error('no Harness Account is active');
  return row;
}

export class HarnessAccountService {
  constructor(
    private readonly db: FactoryDb,
    private readonly clock: Clock,
    private readonly onCommit: () => void,
  ) {}

  /**
   * Creates the account from the current settings on the first start that has
   * a Harness; after that this does nothing. A Harness Run that a runtime from
   * before accounts left in progress gets its record too, so it counts as
   * running. Nothing is paused, and older usage gets no record.
   */
  ensure(settings: AccountSettings): void {
    this.db.transaction(
      (tx) => {
        if (tx.select().from(schema.harnessAccounts).get() !== undefined) return;
        const row: AccountRow = {
          id: newId('hac'),
          name: defaultAccountName(settings),
          ...settings,
          maxConcurrentRuns: null,
          pauseJson: null,
          harnessJson: null,
          configMismatch: null,
          active: true,
          createdAt: new Date().toISOString(),
          version: 1,
        };
        tx.insert(schema.harnessAccounts).values(row).run();
        record(tx, {
          actor: 'system:migration',
          action: 'harness_account.created',
          before: {},
          after: row,
        });
        listUnrecorded(tx, row.id, adoptRunning(tx, row.id));
      },
      { behavior: 'immediate' },
    );
  }

  /** Every account, the active one first. */
  list(): HarnessAccount[] {
    return this.db
      .select()
      .from(schema.harnessAccounts)
      .orderBy(sql`"harness_accounts"."active" desc`, asc(schema.harnessAccounts.createdAt))
      .all()
      .map((row) => this.show(row));
  }

  /** The active account and its pause, for `status`. */
  activePause(): { id: string; name: string; pause: AccountPause | null } | null {
    const row = activeAccount(this.db);
    return row === undefined ? null : { id: row.id, name: row.name, pause: pauseOf(row) };
  }

  set(id: string, input: SetAccountInput, actor: string): HarnessAccount {
    return this.change(id, input.expectedVersion, actor, 'harness_account.set', () => ({
      [input.key]: input.value,
    }));
  }

  /** A human ends the account's pause; if the limit still holds, the next Harness Run pauses it again. */
  resume(id: string, input: ResumeAccountInput, actor: string): HarnessAccount {
    return this.change(id, input.expectedVersion, actor, 'harness_account.resumed', (before) => {
      if (before.pauseJson === null) {
        throw new ApiFailure(409, 'not_paused', `Harness Account ${id} is not paused`);
      }
      return { pauseJson: null };
    });
  }

  private change(
    id: string,
    expectedVersion: number | undefined,
    actor: string,
    action: string,
    values: (before: AccountRow) => Partial<AccountRow>,
  ): HarnessAccount {
    const updated = this.db.transaction(
      (tx) => {
        const before = requireAccount(tx, id);
        if (expectedVersion !== undefined && expectedVersion !== before.version) {
          throw new ApiFailure(
            409,
            'version_conflict',
            `Harness Account ${id} is at version ${String(before.version)}, not ${String(expectedVersion)}`,
          );
        }
        const after: AccountRow = {
          ...before,
          ...values(before),
          version: before.version + 1,
        };
        tx.update(schema.harnessAccounts).set(after).where(eq(schema.harnessAccounts.id, id)).run();
        record(tx, { actor, action, before, after });
        return after;
      },
      { behavior: 'immediate' },
    );
    this.onCommit();
    return this.show(updated);
  }

  /** Its creation and every change a human made to it, oldest first. */
  audit(id: string): AuditEntry[] {
    requireAccount(this.db, id);
    return auditOf(this.db, targetOf(id));
  }

  /** A Job's Harness Runs, in the order they started, and what they used together. */
  jobUsage(jobId: string): JobUsage {
    const runs = this.db
      .select()
      .from(schema.harnessRuns)
      .where(eq(schema.harnessRuns.jobId, jobId))
      .orderBy(asc(sql`"harness_runs"."rowid"`))
      .all()
      .map(toRecord);
    return {
      runs,
      totals: usageTotals(runs),
      waits: jobHarnessWaits(this.db, jobId, this.clock.now()),
    };
  }

  private show(row: AccountRow): HarnessAccount {
    const runs = this.db
      .select()
      .from(schema.harnessRuns)
      .where(eq(schema.harnessRuns.accountId, row.id))
      .all();
    const { id, name, harnessId, active, maxConcurrentRuns, version, createdAt } = row;
    return {
      ...{ id, name, harnessId, active, maxConcurrentRuns, version, createdAt },
      billing: row.billing === null ? null : BillingSchema.parse(row.billing),
      runsInUse: placesInUse(this.db, row.id),
      pause: pauseOf(row),
      usage: usageTotals(
        runs.map((r) => ({ state: HarnessRunStateSchema.parse(r.state), usage: r })),
      ),
    };
  }
}

function requireAccount(db: FactoryDb | Tx, id: string): AccountRow {
  const row = db
    .select()
    .from(schema.harnessAccounts)
    .where(eq(schema.harnessAccounts.id, id))
    .get();
  if (row === undefined) {
    throw new ApiFailure(404, 'account_not_found', `no Harness Account ${id}`);
  }
  return row;
}

function targetOf(id: string): string {
  return `harness_account:${id}`;
}

function record(
  tx: Tx,
  change: {
    actor: string;
    action: string;
    before: AccountRow | Record<string, never>;
    after: AccountRow;
  },
): void {
  const { after } = change;
  const auditId = recordAudit(tx, { ...change, target: targetOf(after.id) });
  appendEvent(tx, {
    entityKind: 'harness_account',
    entityId: after.id,
    type: change.action,
    actor: change.actor,
    payload: { auditId, before: change.before, after },
  });
}

/** Records the Harness Runs a runtime from before accounts left in progress. */
function adoptRunning(tx: Tx, accountId: string): Set<string> {
  const adopted = new Set<string>();
  const left = tx
    .select({ attempt: schema.attempts, task: schema.tasks })
    .from(schema.attempts)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.attempts.taskId))
    .where(
      and(
        inArray(schema.attempts.state, ['running', 'verifying', 'in_review']),
        isNotNull(schema.attempts.processJson),
      ),
    )
    .all();
  for (const { attempt, task } of left) {
    if (attempt.processJson === null) continue;
    const process = parseProcess(attempt.processJson);
    if (process.kind !== 'harness' || process.role === undefined) continue;
    const id = newId('hr');
    tx.insert(schema.harnessRuns)
      .values({
        id,
        accountId,
        jobId: task.jobId,
        taskId: task.id,
        attemptId: attempt.id,
        stageId: stageIdOfTask(tx, task.id),
        role: process.role,
        n: process.run ?? 1,
        state: 'running',
        spool: process.spool,
        pid: process.pid ?? null,
        startedAt: new Date(process.startedAt).toISOString(),
      })
      .run();
    tx.update(schema.attempts)
      .set({ processJson: JSON.stringify({ ...process, harnessRunId: id }) })
      .where(eq(schema.attempts.id, attempt.id))
      .run();
    appendEvent(tx, {
      ...{ entityKind: 'harness_run_record', entityId: id, jobId: task.jobId },
      ...{ type: 'harness_run_record.adopted', actor: 'system:migration' },
      payload: {
        ...{ harnessRunId: id, executionId: process.executionId ?? null, to: 'running' },
        ...{ accountId, attemptId: attempt.id, role: process.role, n: process.run ?? 1 },
      },
    });
    if (process.executionId !== undefined) adopted.add(process.executionId);
  }
  return adopted;
}

/** Lists every older Harness Run but the `adopted` ones: their usage is unknown, never zero. */
function listUnrecorded(tx: Tx, accountId: string, adopted: ReadonlySet<string>): void {
  const started = tx
    .select({
      executionId: schema.events.entityId,
      jobId: schema.events.jobId,
      startedAt: schema.events.ts,
    })
    .from(schema.events)
    .where(eq(schema.events.type, 'harness_run.started'))
    .all();
  let listed = 0;
  for (const { executionId, jobId, startedAt } of started) {
    if (jobId === null || adopted.has(executionId)) continue;
    tx.insert(schema.unrecordedHarnessRuns)
      .values({ executionId, accountId, jobId, startedAt })
      .run();
    listed++;
  }
  if (listed === 0) return;
  appendEvent(tx, {
    ...{ entityKind: 'harness_account', entityId: accountId },
    ...{ type: 'harness_account.unrecorded_runs_listed', actor: 'system:migration' },
    payload: { runs: listed },
  });
}

function toRecord(row: typeof schema.harnessRuns.$inferSelect): HarnessRunRecord {
  return HarnessRunRecordSchema.parse({
    ...row,
    exit: row.exitJson === null ? null : HarnessExitSchema.parse(JSON.parse(row.exitJson)),
    usage: { ...row, tag: row.usageTag },
  });
}
