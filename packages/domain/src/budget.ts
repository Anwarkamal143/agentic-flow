/**
 * Budgets (ADR-0082, ADR-0095): limits a human sets on the tokens or dollars
 * that a Job, a Project or a Harness Account may use. Off unless set. They
 * are checked against recorded usage, so Harness Runs that run at the same
 * time can go over a limit. Pure rules and the API's shapes.
 */
import { z } from 'zod';

export const BudgetScopeSchema = z.enum(['job', 'project', 'account']);
export type BudgetScope = z.infer<typeof BudgetScopeSchema>;

export const BudgetUnitSchema = z.enum(['tokens', 'usd']);
export type BudgetUnit = z.infer<typeof BudgetUnitSchema>;

/** What every place that shows Budgets says about them. */
export const BUDGET_OVERSHOOT_NOTE =
  'Limits are checked before each Harness Run, against the usage recorded so far. Harness Runs already running, and ones that run at the same time, can go over a limit.';

const limit = z.number().positive().max(Number.MAX_SAFE_INTEGER).nullable();

/** Each limit is optional. `warn` shows once per period; `soft` and `hard` start no new Harness Run. */
export const BudgetLimitsSchema = z
  .object({
    warn: limit,
    soft: limit,
    hard: limit,
    /** At the hard limit, also cancel the Harness Runs that are running. Off unless a human turns it on. */
    cancelOnHard: z.boolean(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const set = [v.warn, v.soft, v.hard].filter((n) => n !== null);
    if (set.some((n, i) => i > 0 && n < (set[i - 1] ?? 0))) {
      ctx.addIssue({ code: 'custom', message: 'limits must rise: warn, then soft, then hard' });
    }
    if (v.cancelOnHard && v.hard === null) {
      ctx.addIssue({ code: 'custom', message: 'cancelOnHard needs a hard limit' });
    }
  });
export type BudgetLimits = z.infer<typeof BudgetLimitsSchema>;

/** What a period used: the known total, and the Harness Runs whose usage is unknown. */
export interface BudgetUsed {
  known: number;
  unknownRuns: number;
}

/** What a human authorized for this period through its Approval. */
export interface BudgetAuthorized {
  /** Added to the soft and hard limits. */
  added: number;
  /** How many Harness Runs with unknown usage were accepted. */
  unknownRuns: number;
  /** Going on although the limit can't be enforced was accepted. */
  unenforceable: boolean;
}

export interface BudgetInput {
  limits: BudgetLimits;
  used: BudgetUsed;
  authorized: BudgetAuthorized;
  /** `false`: a dollar limit on a subscription, whose cost is never known. */
  enforceable: boolean;
}

export interface BudgetVerdict {
  /** No new Harness Run starts. */
  stops: boolean;
  /** Running Harness Runs are cancelled too. */
  cancels: boolean;
  warns: boolean;
  reached: ('soft' | 'hard')[];
  /** Some usage is unknown, so the total is at least this much. */
  incomplete: boolean;
  unenforceable: boolean;
}

/** Pure. */
export function evaluateBudget(input: BudgetInput): BudgetVerdict {
  const { limits, used, authorized, enforceable } = input;
  const reaches = (max: number | null) =>
    enforceable && max !== null && used.known >= max + authorized.added;
  const reached = (['soft', 'hard'] as const).filter((name) => reaches(limits[name]));
  const stopping = limits.soft !== null || limits.hard !== null;
  const any = stopping || limits.warn !== null;
  return {
    stops:
      reached.length > 0 ||
      // A dollar limit that can't work asks once per period: every cost is unknown.
      (stopping &&
        (enforceable ? used.unknownRuns > authorized.unknownRuns : !authorized.unenforceable)),
    // Only what is known can cancel work.
    cancels: limits.cancelOnHard && reached.includes('hard'),
    warns: enforceable && limits.warn !== null && used.known >= limits.warn,
    reached,
    incomplete: any && used.unknownRuns > 0,
    unenforceable: any && !enforceable,
  };
}

/**
 * Whether an edit would continue past a limit without its Approval: it raises
 * or removes a limit this period already reached (whatever was authorized
 * since), or lets stopped work go on. A dollar limit that can't work may be
 * removed, unless it was reached while it still could. Pure.
 */
export function editBypassesApproval(
  input: Omit<BudgetInput, 'limits'> & { before: BudgetLimits; after: BudgetLimits },
): boolean {
  const { before, after, ...rest } = input;
  const raised = (['soft', 'hard'] as const).some((name) => {
    const [from, to] = [before[name], after[name]];
    return from !== null && rest.used.known >= from && (to === null || to > from);
  });
  if (raised || !rest.enforceable) return raised;
  const stops = (limits: BudgetLimits) => evaluateBudget({ ...rest, limits }).stops;
  return stops(before) && !stops(after);
}

// ---- periods ------------------------------------------------------------------------

/** The timezone of monthly periods when none is set. */
export const DEFAULT_BUDGET_TIMEZONE = 'UTC';

export const TimezoneSchema = z.string().refine((zone) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}, 'must be a timezone name, for example Asia/Karachi');

/** A Job's one period. */
export const JOB_PERIOD = 'job';

/** The calendar month (`2026-11`) of `at` in `timezone`. Pure. */
export function monthOf(at: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}`;
}

/** The first millisecond of the calendar month after the one `at` is in. Pure. */
export function nextMonthStart(at: number, timezone: string): number {
  const month = monthOf(at, timezone);
  // Always in a later month. From late January it is already March, but everything after
  // January is "not January", so the search still ends at 1 February.
  let after = at + 32 * 24 * 3_600_000;
  let before = at;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (monthOf(middle, timezone) === month) before = middle;
    else after = middle;
  }
  return after;
}

/** The period a Budget of `scope` is in at `at`. Pure. */
export function budgetPeriod(scope: BudgetScope, at: number, timezone: string): string {
  return scope === 'job' ? JOB_PERIOD : monthOf(at, timezone);
}

// ---- the API --------------------------------------------------------------------------

/** One Budget and where its current period stands. */
export const BudgetSchema = z.object({
  id: z.string(),
  scope: BudgetScopeSchema,
  /** The Job, Project or Harness Account. */
  subjectId: z.string(),
  subjectName: z.string(),
  unit: BudgetUnitSchema,
  limits: BudgetLimitsSchema,
  version: z.number().int(),
  period: z.string(),
  used: z.object({ known: z.number(), unknownRuns: z.number().int() }),
  /** What a human added to the soft and hard limits for this period. */
  added: z.number(),
  stops: z.boolean(),
  warns: z.boolean(),
  incomplete: z.boolean(),
  /**
   * The backup the factory was restored from in this period, by when it was made:
   * what was used after it is unknown (ADR-0098). Null when there was none.
   */
  restoredFrom: z.string().nullable(),
  unenforceable: z.boolean(),
  /** When this period's one warning was given. */
  warnedAt: z.string().nullable(),
  /** The Inbox Item that decides whether work goes on, while it is stopped. */
  approvalId: z.string().nullable(),
});
export type Budget = z.infer<typeof BudgetSchema>;

/** `POST /v1/budgets/set`: the limits left out keep their value; `null` removes one. */
export const SetBudgetInputSchema = z
  .object({
    scope: BudgetScopeSchema,
    /** A Job id, a Project id or name, or a Harness Account id. */
    subject: z.string().min(1),
    unit: BudgetUnitSchema,
    warn: limit.optional(),
    soft: limit.optional(),
    hard: limit.optional(),
    cancelOnHard: z.boolean().optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();
export type SetBudgetInput = z.infer<typeof SetBudgetInputSchema>;

/** Pure. */
export function describeBudgetAmount(unit: BudgetUnit, amount: number): string {
  return unit === 'usd' ? `$${amount.toFixed(4)}` : `${String(amount)} tokens`;
}

/** Where a Budget stands, the same in the CLI, the dashboard, a wait and its Inbox Item. Pure. */
export function describeBudget(b: Omit<Budget, 'id' | 'version' | 'warnedAt' | 'approvalId'>) {
  const amount = (n: number) => describeBudgetAmount(b.unit, n);
  const limits = (['warn', 'soft', 'hard'] as const).flatMap((name) => {
    const value = b.limits[name];
    if (value === null) return [];
    const added = name === 'warn' || b.added === 0 ? '' : ` + ${amount(b.added)} authorized`;
    const cancels = name === 'hard' && b.limits.cancelOnHard ? ' (cancels running work)' : '';
    return [`${name} ${amount(value)}${added}${cancels}`];
  });
  const notes = [
    ...(b.incomplete && b.used.unknownRuns > 0
      ? [`incomplete: ${String(b.used.unknownRuns)} Harness Runs have unknown usage`]
      : []),
    ...(b.incomplete && b.restoredFrom !== null
      ? [`incomplete: restored from a backup of ${b.restoredFrom}, and usage since then is unknown`]
      : []),
    ...(b.unenforceable ? ['unenforceable: the cost on a subscription is never known'] : []),
    ...(b.stops ? ['no new Harness Run starts'] : b.warns ? ['warning reached'] : []),
  ];
  const period = b.period === JOB_PERIOD ? 'whole Job' : b.period;
  return (
    `${b.scope} ${b.subjectName}, ${period}: ${amount(b.used.known)} used; ` +
    (limits.length === 0 ? 'no limit' : limits.join(', ')) +
    notes.map((n) => `; ${n}`).join('')
  );
}
