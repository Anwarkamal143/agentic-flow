/**
 * Budgets (ADR-0082, ADR-0095): stored limits, where each one's current period
 * stands, its one warning, and the Approval that adds to it. Usage is always
 * read from the Harness Runs, never kept as a second total.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  budgetPeriod,
  BudgetLimitsSchema,
  BudgetScopeSchema,
  BudgetUnitSchema,
  DEFAULT_BUDGET_TIMEZONE,
  describeBudget,
  editBypassesApproval,
  evaluateBudget,
  HarnessRunStateSchema,
  JobStatusSchema,
  monthOf,
  nextMonthStart,
  TERMINAL_JOB_STATUSES,
  usageTotals,
  type ApprovalOption,
  type AuditEntry,
  type Budget,
  type BudgetAuthorized,
  type BudgetInput,
  type BudgetVerdict,
  type DecideInput,
  type ExpiresPolicy,
  type SetBudgetInput,
} from '@factory/domain';
import { and, asc, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import { auditOf, recordAudit } from './audit.js';
import type { Clock } from './clock.js';
import { ApiFailure } from './errors.js';
import { read as readFactoryLevel } from './factory-level.js';
import { activeAccount } from './harness-accounts.js';
import { newId } from './ids.js';
import { bumpItem, markDecided, refuseUnless, type AnyApprovalRow } from './inbox-items.js';

const ACTOR = 'system:budgets';
const KIND = 'budget';
const MONTH_MS = 32 * 24 * 3_600_000;

type BudgetRow = typeof schema.budgets.$inferSelect;

const KEEP_PAUSED: ApprovalOption = {
  id: 'keep_paused',
  label: 'Keep paused',
  description:
    'Start no new Harness Run. This item is set aside (deferred) and can still be decided.',
  agentProposed: false,
};

/**
 * What a Budget's Approval asks, and what each option does. Authorizing a
 * limit that can't be enforced turns it off for the rest of the period, so
 * its text says that, and never that there is no unlimited option.
 */
function approvalText(
  db: FactoryDb | Tx,
  standing: Standing,
): Pick<AnyApprovalRow, 'question' | 'why' | 'optionsJson'> {
  const shown = show(db, standing);
  const subject = `The Budget for ${shown.scope} ${shown.subjectName}`;
  const authorize = (label: string, description: string): string =>
    JSON.stringify([
      { id: 'authorize', label, description, agentProposed: false },
      KEEP_PAUSED,
    ] satisfies ApprovalOption[]);
  if (standing.enforceable) {
    return {
      question: `${subject} stopped new Harness Runs. Add to it?`,
      why: describeBudget(shown),
      optionsJson: authorize(
        'Authorize more',
        'Add a specific amount to the soft and hard limits, for this period only. It also accepts the unknown usage so far; more unknown usage asks again. There is no unlimited option.',
      ),
    };
  }
  const rest = shown.scope === 'job' ? 'this Job' : `${shown.period} (this period)`;
  return {
    question: `${subject} has a dollar limit that can't be enforced on a subscription. Go on without it?`,
    why: `${describeBudget(shown)}. A token Budget is the limit that works on a subscription`,
    optionsJson: authorize(
      'Go on without this limit',
      `While the account is on a subscription, this dollar limit then won't limit anything for the rest of ${rest}. The amount only matters if this limit can be enforced again in the same period: it is then added to the soft and hard limits. Other Budgets still apply. To limit usage on a subscription, set a token Budget.`,
    ),
  };
}

export function budgetTimezone(db: FactoryDb | Tx): string {
  return readFactoryLevel(db)?.config.budgets?.timezone ?? DEFAULT_BUDGET_TIMEZONE;
}

/** A Budget's current period: everything its rules read. */
interface Standing extends BudgetInput {
  row: BudgetRow;
  period: string;
  verdict: BudgetVerdict;
  warnedAt: string | null;
  /** When each backup was made that the factory was restored from in this period. */
  restoredFrom: string[];
}

function standingOf(db: FactoryDb | Tx, row: BudgetRow, now: number): Standing {
  const scope = BudgetScopeSchema.parse(row.scope);
  const zone = budgetTimezone(db);
  const period = budgetPeriod(scope, now, zone);
  const stored = db
    .select()
    .from(schema.budgetPeriods)
    .where(and(eq(schema.budgetPeriods.budgetId, row.id), eq(schema.budgetPeriods.period, period)))
    .get();
  const authorized: BudgetAuthorized = {
    added: stored?.added ?? 0,
    unknownRuns: stored?.acceptedUnknownRuns ?? 0,
    unenforceable: stored?.acceptedUnenforceable ?? false,
  };
  const restoredFrom = restoresIn(db, row, { period, zone });
  const used = usedBy(db, row, { period, zone, now });
  const input: BudgetInput = {
    limits: limitsOf(row),
    // What was used after each backup is unknown, so it counts like a run with unknown usage.
    used: { ...used, unknownRuns: used.unknownRuns + restoredFrom.length },
    authorized,
    enforceable: enforceable(db, row),
  };
  const verdict = evaluateBudget(input);
  return { ...input, row, period, verdict, warnedAt: stored?.warnedAt ?? null, restoredFrom };
}

function limitsOf(row: BudgetRow) {
  const { warn, soft, hard, cancelOnHard } = row;
  return BudgetLimitsSchema.parse({ warn, soft, hard, cancelOnHard });
}

/** What the ended (or unconfirmed) Harness Runs of the Budget's period used. */
function usedBy(
  db: FactoryDb | Tx,
  row: BudgetRow,
  at: { period: string; zone: string; now: number },
): BudgetInput['used'] {
  const endedAt = sql<string>`coalesce(${schema.harnessRuns.finishedAt}, ${schema.harnessRuns.startedAt})`;
  const subject = {
    job: eq(schema.harnessRuns.jobId, row.subjectId),
    project: eq(schema.jobs.projectId, row.subjectId),
    account: eq(schema.harnessRuns.accountId, row.subjectId),
  }[BudgetScopeSchema.parse(row.scope)];
  const monthly = row.scope !== 'job';
  const runs = db
    .select({ run: schema.harnessRuns, endedAt })
    .from(schema.harnessRuns)
    .innerJoin(schema.jobs, eq(schema.jobs.id, schema.harnessRuns.jobId))
    .where(
      and(
        subject,
        ne(schema.harnessRuns.state, 'running'),
        // Only to read fewer rows: the period decides below.
        monthly ? gte(endedAt, new Date(at.now - MONTH_MS).toISOString()) : undefined,
      ),
    )
    .all()
    .filter((r) => !monthly || monthOf(Date.parse(r.endedAt), at.zone) === at.period)
    .map(({ run }) => ({ state: HarnessRunStateSchema.parse(run.state), usage: run }));
  const totals = usageTotals(runs);
  const older = unrecordedIn(db, row, at);
  return row.unit === 'usd'
    ? { known: totals.costUsd, unknownRuns: totals.unknownCostRuns + older }
    : { known: totals.tokens, unknownRuns: totals.unknownTokenRuns + older };
}

/** The Budget's Harness Runs from before accounts, in its period: unknown, never zero. */
function unrecordedIn(
  db: FactoryDb | Tx,
  row: BudgetRow,
  at: { period: string; zone: string },
): number {
  const older = schema.unrecordedHarnessRuns;
  const subject = {
    job: eq(older.jobId, row.subjectId),
    project: eq(schema.jobs.projectId, row.subjectId),
    account: eq(older.accountId, row.subjectId),
  }[BudgetScopeSchema.parse(row.scope)];
  return db
    .select({ startedAt: older.startedAt })
    .from(older)
    .innerJoin(schema.jobs, eq(schema.jobs.id, older.jobId))
    .where(subject)
    .all()
    .filter((r) => row.scope === 'job' || monthOf(Date.parse(r.startedAt), at.zone) === at.period)
    .length;
}

/**
 * The restores that lost some of the Budget's usage in its period, each by when
 * its backup was made: a Job's, if it was unfinished then; a month's, if that
 * month had any time between the backup and the original being confirmed stopped.
 */
function restoresIn(
  db: FactoryDb | Tx,
  row: BudgetRow,
  at: { period: string; zone: string },
): string[] {
  const { restores, restoredJobs } = schema;
  const all = db.select().from(restores).where(ne(restores.state, 'snapshot')).all();
  if (all.length === 0) return [];
  if (row.scope === 'job') {
    const own = db
      .select({ id: restoredJobs.restoreId })
      .from(restoredJobs)
      .where(eq(restoredJobs.jobId, row.subjectId))
      .all();
    return all.filter((r) => own.some((o) => o.id === r.id)).map((r) => r.backedUpAt);
  }
  return all
    .filter((r) => {
      const from = monthOf(Date.parse(r.backedUpAt), at.zone);
      // Until a human confirms that the original is stopped, it may still be using some.
      const to =
        r.stoppedConfirmedAt === null
          ? at.period
          : monthOf(Date.parse(r.stoppedConfirmedAt), at.zone);
      return from <= at.period && at.period <= to;
    })
    .map((r) => r.backedUpAt);
}

/** A dollar limit can't work on a subscription: no Harness Run's cost is known. */
function enforceable(db: FactoryDb | Tx, row: Pick<BudgetRow, 'scope' | 'subjectId' | 'unit'>) {
  if (row.unit !== 'usd') return true;
  const account =
    row.scope === 'account'
      ? db
          .select()
          .from(schema.harnessAccounts)
          .where(eq(schema.harnessAccounts.id, row.subjectId))
          .get()
      : activeAccount(db);
  return account?.billing !== 'subscription';
}

/** A `budget` item's `subject_ref`: one Budget's one period. */
function subjectRefOf(budgetId: string, period: string): string {
  return `${budgetId}:${period}`;
}

/** The Budget a `budget` item is about. */
function budgetIdOf(item: Pick<AnyApprovalRow, 'subjectRef'>): string {
  return item.subjectRef.slice(0, item.subjectRef.lastIndexOf(':'));
}

/** Every Budget a Harness Run of the Job on the account must fit. */
function applicable(
  db: FactoryDb | Tx,
  run: { jobId: string; accountId: string },
  now: number,
): Standing[] {
  const rows = db.select().from(schema.budgets).all();
  if (rows.length === 0) return [];
  const projectId = db
    .select({ projectId: schema.jobs.projectId })
    .from(schema.jobs)
    .where(eq(schema.jobs.id, run.jobId))
    .get()?.projectId;
  const subjects: Record<string, string | undefined> = {
    job: run.jobId,
    project: projectId,
    account: run.accountId,
  };
  return rows
    .filter((row) => subjects[row.scope] === row.subjectId)
    .map((row) => standingOf(db, row, now));
}

/** Why Budgets let no Harness Run of the Job start on the account now, in words; empty when they do. */
export function budgetStops(
  db: FactoryDb | Tx,
  run: { jobId: string; accountId: string },
  now: number,
): string[] {
  return applicable(db, run, now)
    .filter((s) => s.verdict.stops)
    .map((s) => `Budget for ${describeBudget(show(db, s))}`);
}

/** The Budget that cancels a running Harness Run now, if one does. */
export function cancellingBudget(
  db: FactoryDb | Tx,
  run: { jobId: string; accountId: string },
  now: number,
): string | undefined {
  return applicable(db, run, now).find((s) => s.verdict.cancels)?.row.id;
}

/**
 * Brings every Budget's warning and Approval up to date, in the transaction
 * that changed its usage, its limits, its account or its period. Each period
 * warns once. A stopped Budget has exactly one open Approval, whose text says
 * what authorizing does now; one that no
 * longer stops, or whose period ended, has none.
 */
export function reconcileBudgets(tx: Tx, now: number): void {
  const active = activeAccount(tx)?.id;
  for (const row of tx.select().from(schema.budgets).all()) {
    const standing = standingOf(tx, row, now);
    const subjectRef = subjectRefOf(row.id, standing.period);
    const finished = row.scope === 'job' && jobFinished(tx, row.subjectId);
    const applies = !finished && (row.scope !== 'account' || row.subjectId === active);
    const stops = applies && standing.verdict.stops;
    const open = openItems(tx, row.id);
    for (const item of open.filter((i) => !stops || i.subjectRef !== subjectRef)) {
      bumpItem(tx, item, { state: 'superseded' });
      const reason = item.subjectRef === subjectRef ? 'no_longer_stopped' : 'period_ended';
      itemEvent(tx, item, 'approval.superseded', ACTOR, { reason });
    }
    if (stops) {
      const item = open.find((i) => i.subjectRef === subjectRef);
      if (item === undefined) openItem(tx, standing, subjectRef);
      else updateItem(tx, standing, item);
    }
    if (applies && standing.verdict.warns && standing.warnedAt === null) {
      const warnedAt = new Date(now).toISOString();
      writePeriod(tx, standing, { warnedAt });
      appendEvent(tx, {
        entityKind: KIND,
        entityId: row.id,
        ...(row.scope === 'job' ? { jobId: row.subjectId } : {}),
        type: 'budget.warned',
        actor: ACTOR,
        payload: { period: standing.period, used: standing.used, warn: row.warn },
      });
    }
  }
}

function jobFinished(tx: Tx, jobId: string): boolean {
  const job = tx
    .select({ status: schema.jobs.status })
    .from(schema.jobs)
    .where(eq(schema.jobs.id, jobId))
    .get();
  return job === undefined || TERMINAL_JOB_STATUSES.includes(JobStatusSchema.parse(job.status));
}

function openItems(db: FactoryDb | Tx, budgetId: string): AnyApprovalRow[] {
  return db
    .select()
    .from(schema.approvals)
    .where(and(eq(schema.approvals.kind, KIND), eq(schema.approvals.state, 'open')))
    .all()
    .filter((item) => budgetIdOf(item) === budgetId);
}

/**
 * What authorizing does changed while the item was open (its limit can now be
 * enforced, or no longer can): its text changes, and a decision on the version
 * with the old text is refused. It stays deferred if it was.
 */
function updateItem(tx: Tx, standing: Standing, item: AnyApprovalRow): void {
  const text = approvalText(tx, standing);
  if (text.optionsJson === item.optionsJson) return;
  bumpItem(tx, item, text);
  itemEvent(tx, item, 'approval.updated', ACTOR, {
    reason: 'enforceability_changed',
    enforceable: standing.enforceable,
    version: item.version + 1,
  });
}

function openItem(tx: Tx, standing: Standing, subjectRef: string): void {
  const { row } = standing;
  const item: AnyApprovalRow = {
    id: newId('apr'),
    // A Job's own item goes with the Job; the others belong to none.
    jobId: row.scope === 'job' ? row.subjectId : null,
    taskId: null,
    stageRunId: null,
    kind: KIND,
    subjectRef,
    ...approvalText(tx, standing),
    questionsJson: null,
    scopeRequestJson: null,
    rebuildJson: null,
    secretCommitsJson: null,
    restoreId: null,
    recommended: null,
    evidenceJson: '[]',
    state: 'open',
    deferred: false,
    requestedBy: ACTOR,
    decidedBy: null,
    decidedAt: null,
    decisionJson: null,
    expiresPolicy: 'remain_pending' satisfies ExpiresPolicy,
    createdAt: new Date().toISOString(),
    version: 0,
  };
  tx.insert(schema.approvals).values(item).run();
  itemEvent(tx, item, 'approval.created', ACTOR, { budgetId: row.id, period: standing.period });
}

function itemEvent(
  tx: Tx,
  item: AnyApprovalRow,
  type: string,
  actor: string,
  payload: Record<string, unknown>,
): void {
  appendEvent(tx, {
    entityKind: 'approval',
    entityId: item.id,
    ...(item.jobId === null ? {} : { jobId: item.jobId }),
    type,
    actor,
    payload: { kind: item.kind, subjectRef: item.subjectRef, ...payload },
  });
}

function writePeriod(
  tx: Tx,
  standing: Standing,
  values: Partial<typeof schema.budgetPeriods.$inferInsert>,
): void {
  tx.insert(schema.budgetPeriods)
    .values({
      budgetId: standing.row.id,
      period: standing.period,
      added: standing.authorized.added,
      acceptedUnknownRuns: standing.authorized.unknownRuns,
      acceptedUnenforceable: standing.authorized.unenforceable,
      warnedAt: standing.warnedAt,
      ...values,
    })
    .onConflictDoUpdate({
      target: [schema.budgetPeriods.budgetId, schema.budgetPeriods.period],
      set: values,
    })
    .run();
}

/**
 * A human's decision on a Budget's Approval, in its transaction: a specific
 * amount more for this period, or keeping it paused. Keeping it paused leaves
 * the same item open but deferred, so the human can still change it.
 */
export function decideBudget(
  tx: Tx,
  row: AnyApprovalRow,
  input: DecideInput,
  ctx: { actor: string; now: number },
): void {
  const { actor, now } = ctx;
  refuseUnless(row, { actor, ...input });
  if (input.option === 'keep_paused') {
    if (input.amount !== undefined) {
      throw new ApiFailure(400, 'invalid_amount', 'keep_paused takes no amount');
    }
    bumpItem(tx, row, { deferred: true });
    itemEvent(tx, row, 'approval.kept_paused', actor, { comment: input.comment ?? null });
    return;
  }
  const budget = tx
    .select()
    .from(schema.budgets)
    .where(eq(schema.budgets.id, budgetIdOf(row)))
    .get();
  if (budget === undefined) throw new Error(`Inbox Item ${row.id} names no Budget`);
  const before = standingOf(tx, budget, now);
  if (row.subjectRef !== subjectRefOf(budget.id, before.period)) {
    throw new ApiFailure(409, 'period_ended', 'this period has ended, so its limits apply no more');
  }
  const { amount } = input;
  if (amount === undefined || (budget.unit === 'tokens' && !Number.isInteger(amount))) {
    throw new ApiFailure(
      400,
      'invalid_amount',
      budget.unit === 'tokens'
        ? 'authorize needs an amount: a whole number of tokens, from 1'
        : 'authorize needs an amount of dollars, above 0',
    );
  }
  const authorized: BudgetAuthorized = {
    added: before.authorized.added + amount,
    unknownRuns: before.used.unknownRuns,
    // Asked once per period, also if the limit could be enforced again in between.
    unenforceable: before.authorized.unenforceable || !before.enforceable,
  };
  writePeriod(tx, before, {
    added: authorized.added,
    acceptedUnknownRuns: authorized.unknownRuns,
    acceptedUnenforceable: authorized.unenforceable,
  });
  markDecided(tx, row, actor, { option: input.option, comment: input.comment ?? null, amount });
  const change = {
    before: { period: before.period, ...before.authorized },
    after: { period: before.period, ...authorized },
  };
  const auditId = recordAudit(tx, {
    ...{ actor, action: 'budget.authorized', target: targetOf(budget.id) },
    ...{ ...change, policyRef: `inbox:${row.id}/${input.option}`, correlationId: row.id },
    jobId: row.jobId,
  });
  appendEvent(tx, {
    entityKind: KIND,
    entityId: budget.id,
    ...(row.jobId === null ? {} : { jobId: row.jobId }),
    type: 'budget.authorized',
    actor,
    payload: { auditId, approvalId: row.id, amount, used: before.used, ...change },
  });
  reconcileBudgets(tx, now);
}

/** The Project of a Project's `budget` item, for its Inbox view. */
export function budgetProject(
  db: FactoryDb | Tx,
  item: Pick<AnyApprovalRow, 'kind' | 'subjectRef'>,
): string | undefined {
  if (item.kind !== KIND) return undefined;
  const budget = db
    .select()
    .from(schema.budgets)
    .where(eq(schema.budgets.id, budgetIdOf(item)))
    .get();
  return budget?.scope === 'project' ? budget.subjectId : undefined;
}

function targetOf(budgetId: string): string {
  return `budget:${budgetId}`;
}

function show(db: FactoryDb | Tx, standing: Standing): Budget {
  const { row, verdict, limits, authorized, period, warnedAt, restoredFrom } = standing;
  const { known, unknownRuns } = standing.used;
  const used = { known, unknownRuns: unknownRuns - restoredFrom.length };
  return {
    id: row.id,
    scope: BudgetScopeSchema.parse(row.scope),
    subjectId: row.subjectId,
    subjectName: subjectName(db, row),
    unit: BudgetUnitSchema.parse(row.unit),
    ...{ limits, version: row.version, period, used, added: authorized.added },
    stops: verdict.stops,
    warns: verdict.warns,
    incomplete: verdict.incomplete,
    restoredFrom: restoredFrom.at(-1) ?? null,
    unenforceable: verdict.unenforceable,
    warnedAt,
    approvalId:
      openItems(db, row.id).find((i) => i.subjectRef === subjectRefOf(row.id, period))?.id ?? null,
  };
}

function subjectName(db: FactoryDb | Tx, row: Pick<BudgetRow, 'scope' | 'subjectId'>): string {
  if (row.scope === 'job') return row.subjectId;
  const table = row.scope === 'project' ? schema.projects : schema.harnessAccounts;
  const found = db
    .select({ name: table.name })
    .from(table)
    .where(eq(table.id, row.subjectId))
    .get();
  return found?.name ?? row.subjectId;
}

export class BudgetService {
  private alarm: { at: number; cancel: () => void } | undefined;
  private closed = false;

  constructor(
    private readonly db: FactoryDb,
    private readonly clock: Clock,
    private readonly onCommit: () => void,
  ) {}

  list(): Budget[] {
    return this.db
      .select()
      .from(schema.budgets)
      .orderBy(asc(schema.budgets.createdAt), asc(sql`"budgets"."rowid"`))
      .all()
      .map((row) => show(this.db, standingOf(this.db, row, this.clock.now())));
  }

  audit(id: string): AuditEntry[] {
    return auditOf(this.db, targetOf(id));
  }

  /** Sets a Budget's limits, creating it if needed. Never continues past a limit (ADR-0095). */
  set(input: SetBudgetInput, actor: string): Budget {
    const now = this.clock.now();
    const id = this.db.transaction(
      (tx) => {
        const key = { scope: input.scope, subjectId: subjectId(tx, input), unit: input.unit };
        const current = tx
          .select()
          .from(schema.budgets)
          .where(
            and(
              eq(schema.budgets.scope, key.scope),
              eq(schema.budgets.subjectId, key.subjectId),
              eq(schema.budgets.unit, key.unit),
            ),
          )
          .get();
        if (input.expectedVersion !== undefined && input.expectedVersion !== current?.version) {
          throw new ApiFailure(
            409,
            'version_conflict',
            `this Budget is at version ${String(current?.version ?? 'none')}, not ${String(input.expectedVersion)}`,
          );
        }
        const before = { warn: null, soft: null, hard: null, cancelOnHard: false };
        const limits = BudgetLimitsSchema.safeParse({
          ...(current === undefined ? before : limitsOf(current)),
          ...definedLimits(input),
        });
        if (!limits.success) {
          throw new ApiFailure(
            400,
            'invalid_budget',
            limits.error.issues.map((i) => i.message).join('; '),
          );
        }
        refuseLimits(tx, key, input, limits.data, current, now);
        const ts = new Date().toISOString();
        const row: BudgetRow = {
          id: current?.id ?? newId('bdg'),
          ...key,
          ...limits.data,
          version: (current?.version ?? 0) + 1,
          createdAt: current?.createdAt ?? ts,
          updatedAt: ts,
        };
        tx.insert(schema.budgets)
          .values(row)
          .onConflictDoUpdate({ target: schema.budgets.id, set: row })
          .run();
        const auditId = recordAudit(tx, {
          ...{ actor, action: 'budget.set', target: targetOf(row.id) },
          ...{ before: current ?? {}, after: row },
          jobId: row.scope === 'job' ? row.subjectId : null,
        });
        appendEvent(tx, {
          entityKind: KIND,
          entityId: row.id,
          ...(row.scope === 'job' ? { jobId: row.subjectId } : {}),
          type: 'budget.set',
          actor,
          payload: { auditId, before: current ?? null, after: row },
        });
        reconcileBudgets(tx, now);
        return row.id;
      },
      { behavior: 'immediate' },
    );
    this.onCommit();
    const updated = this.list().find((b) => b.id === id);
    if (updated === undefined) throw new Error(`no Budget ${id}`);
    return updated;
  }

  /**
   * Starts the current periods and waits for the next month. Call at start and
   * after a configuration change (the timezone may have changed).
   */
  startPeriods(): void {
    if (this.closed) return;
    const now = this.clock.now();
    this.db.transaction(
      (tx) => {
        reconcileBudgets(tx, now);
      },
      { behavior: 'immediate' },
    );
    const at = nextMonthStart(now, budgetTimezone(this.db));
    if (this.alarm?.at === at) return;
    this.alarm?.cancel();
    const cancel = this.clock.alarm(at, () => {
      this.startPeriods();
      this.onCommit();
    });
    this.alarm = { at, cancel };
  }

  /** Closes the Approval of a Job that has finished. Call after every change. */
  closeFinished(): void {
    const finished = this.db
      .select({ jobId: schema.approvals.jobId })
      .from(schema.approvals)
      .innerJoin(schema.jobs, eq(schema.jobs.id, schema.approvals.jobId))
      .where(
        and(
          eq(schema.approvals.kind, KIND),
          eq(schema.approvals.state, 'open'),
          inArray(schema.jobs.status, [...TERMINAL_JOB_STATUSES]),
        ),
      )
      .get();
    if (this.closed || finished === undefined) return;
    this.db.transaction(
      (tx) => {
        reconcileBudgets(tx, this.clock.now());
      },
      { behavior: 'immediate' },
    );
    this.onCommit();
  }

  close(): void {
    this.closed = true;
    this.alarm?.cancel();
  }
}

function definedLimits(input: SetBudgetInput) {
  const { warn, soft, hard, cancelOnHard } = input;
  return Object.fromEntries(
    Object.entries({ warn, soft, hard, cancelOnHard }).filter(([, v]) => v !== undefined),
  );
}

function refuseLimits(
  tx: Tx,
  key: Pick<BudgetRow, 'scope' | 'subjectId' | 'unit'>,
  input: SetBudgetInput,
  after: BudgetInput['limits'],
  current: BudgetRow | undefined,
  now: number,
): void {
  const given = [input.warn, input.soft, input.hard].filter((n) => n != null);
  if (key.unit === 'tokens' && given.some((n) => !Number.isInteger(n))) {
    throw new ApiFailure(400, 'invalid_budget', 'a token limit must be a whole number');
  }
  if (given.length > 0 && !enforceable(tx, key)) {
    throw new ApiFailure(
      400,
      'dollar_budget_on_subscription',
      "a dollar limit can't work on a subscription, whose cost is never known. Set a token limit",
    );
  }
  if (current === undefined) return;
  const standing = standingOf(tx, current, now);
  if (!editBypassesApproval({ ...standing, before: standing.limits, after })) return;
  const item = openItems(tx, current.id).map((i) => i.id);
  throw new ApiFailure(
    409,
    'limit_reached',
    `this limit is already reached, so an edit can't raise or remove it. Decide its Approval instead: ${item.join(', ')} (factory inbox show)`,
  );
}

/** The id of the Job, Project (by id or name) or Harness Account the Budget is for. */
function subjectId(tx: Tx, input: SetBudgetInput): string {
  const { scope, subject } = input;
  if (scope === 'job') {
    if (tx.select().from(schema.jobs).where(eq(schema.jobs.id, subject)).get() !== undefined) {
      return subject;
    }
  } else if (scope === 'project') {
    const projects = tx.select().from(schema.projects).all();
    const found =
      projects.find((p) => p.id === subject) ?? projects.find((p) => p.name === subject);
    if (found !== undefined) return found.id;
  } else {
    const accounts = tx.select().from(schema.harnessAccounts).all();
    if (accounts.some((a) => a.id === subject)) return subject;
  }
  throw new ApiFailure(404, 'subject_not_found', `no ${scope} ${subject}`);
}
