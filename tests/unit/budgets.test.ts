/**
 * The Budget rules (ADR-0082, ADR-0095): what each limit does, what unknown
 * usage does, which edits would bypass the Approval, and monthly periods in a
 * timezone. Pure; tested through `@factory/domain`.
 */
import {
  BudgetLimitsSchema,
  editBypassesApproval,
  evaluateBudget,
  monthOf,
  nextMonthStart,
  TimezoneSchema,
  type BudgetLimits,
} from '@factory/domain';
import { describe, expect, it } from 'vitest';

const limits = (values: Partial<BudgetLimits>): BudgetLimits => ({
  warn: null,
  soft: null,
  hard: null,
  cancelOnHard: false,
  ...values,
});
const nothing = { added: 0, unknownRuns: 0, unenforceable: false };
const evaluate = (
  values: Partial<BudgetLimits>,
  known: number,
  more: { unknownRuns?: number; authorized?: typeof nothing; enforceable?: boolean } = {},
) =>
  evaluateBudget({
    limits: limits(values),
    used: { known, unknownRuns: more.unknownRuns ?? 0 },
    authorized: more.authorized ?? nothing,
    enforceable: more.enforceable ?? true,
  });

describe('evaluateBudget', () => {
  it('does nothing without a limit, and only warns at a warning', () => {
    expect(evaluate({}, 1e9, { unknownRuns: 5 })).toMatchObject({ stops: false, warns: false });
    expect(evaluate({ warn: 100 }, 99)).toMatchObject({ stops: false, warns: false });
    expect(evaluate({ warn: 100 }, 100, { unknownRuns: 1 })).toMatchObject({
      stops: false,
      warns: true,
    });
  });

  it('stops at a soft or hard limit, and cancels only at a hard one that says so', () => {
    expect(evaluate({ soft: 100 }, 99).stops).toBe(false);
    expect(evaluate({ soft: 100 }, 100)).toMatchObject({ stops: true, reached: ['soft'] });
    expect(evaluate({ soft: 100, hard: 200 }, 200)).toMatchObject({
      stops: true,
      cancels: false,
      reached: ['soft', 'hard'],
    });
    const cancelling = { hard: 200, cancelOnHard: true };
    expect(evaluate(cancelling, 199).cancels).toBe(false);
    expect(evaluate(cancelling, 200)).toMatchObject({ stops: true, cancels: true });
  });

  it('adds what a human authorized to both limits, never to the warning', () => {
    const authorized = { ...nothing, added: 50 };
    const all = { warn: 80, soft: 100, hard: 200, cancelOnHard: true };
    expect(evaluate(all, 149, { authorized })).toMatchObject({ stops: false, warns: true });
    expect(evaluate(all, 150, { authorized })).toMatchObject({ stops: true, cancels: false });
    expect(evaluate(all, 250, { authorized }).cancels).toBe(true);
  });

  it('never counts unknown usage as zero: it stops new work until authorized, and cancels nothing', () => {
    const hard = { hard: 100, cancelOnHard: true };
    expect(evaluate(hard, 1, { unknownRuns: 1 })).toMatchObject({
      stops: true,
      cancels: false,
      incomplete: true,
      reached: [],
    });
    const authorized = { ...nothing, added: 10, unknownRuns: 1 };
    // Still incomplete, and said so; the next unknown one stops it again.
    expect(evaluate(hard, 1, { unknownRuns: 1, authorized })).toMatchObject({
      stops: false,
      incomplete: true,
    });
    expect(evaluate(hard, 1, { unknownRuns: 2, authorized }).stops).toBe(true);
  });

  it('a dollar limit that cannot work stops new work until authorized, unless it only warns', () => {
    expect(evaluate({ soft: 5 }, 0, { enforceable: false })).toMatchObject({
      stops: true,
      cancels: false,
      unenforceable: true,
    });
    expect(evaluate({ warn: 5 }, 9, { enforceable: false })).toMatchObject({
      stops: false,
      warns: false,
      unenforceable: true,
    });
    const authorized = { added: 1, unknownRuns: 0, unenforceable: true };
    expect(evaluate({ soft: 5 }, 0, { enforceable: false, authorized }).stops).toBe(false);
  });

  it('asks once per period about a dollar limit that cannot work, whatever its unknown costs', () => {
    const authorized = { added: 1, unknownRuns: 1, unenforceable: true };
    const more = { enforceable: false, unknownRuns: 5, authorized };
    expect(evaluate({ soft: 5 }, 0, more).stops).toBe(false);
    expect(evaluate({ soft: 5 }, 0, { ...more, enforceable: true }).stops).toBe(true);
  });
});

describe('editBypassesApproval', () => {
  const edit = (
    before: Partial<BudgetLimits>,
    after: Partial<BudgetLimits>,
    known: number,
    more: { unknownRuns?: number; enforceable?: boolean } = {},
  ) =>
    editBypassesApproval({
      before: limits(before),
      after: limits(after),
      used: { known, unknownRuns: more.unknownRuns ?? 0 },
      authorized: nothing,
      enforceable: more.enforceable ?? true,
    });

  it('refuses raising or removing a limit already reached, however small the change', () => {
    expect(edit({ soft: 100 }, { soft: 101 }, 100)).toBe(true);
    expect(edit({ soft: 100 }, { soft: null }, 100)).toBe(true);
    expect(edit({ hard: 100 }, { hard: 500 }, 400)).toBe(true);
    // The other limit still stops it, but this one was raised.
    expect(edit({ soft: 100, hard: 200 }, { soft: 150, hard: 200 }, 250)).toBe(true);
  });

  it('refuses removing limits that unknown usage stopped', () => {
    expect(edit({ soft: 100 }, { warn: 100 }, 1, { unknownRuns: 1 })).toBe(true);
  });

  it('allows any edit before a limit is reached, and lowering one after', () => {
    expect(edit({ soft: 100 }, { soft: 1000 }, 99)).toBe(false);
    expect(edit({ soft: 100 }, {}, 99)).toBe(false);
    expect(edit({ soft: 100 }, { soft: 50 }, 100)).toBe(false);
    expect(edit({ soft: 100 }, { soft: 100, hard: 120 }, 110)).toBe(false);
  });

  it('allows removing a dollar limit that cannot work', () => {
    expect(edit({ soft: 5 }, {}, 0, { enforceable: false })).toBe(false);
  });

  it('still refuses raising a limit that was reached, once more was authorized', () => {
    const input = {
      before: limits({ soft: 100 }),
      after: limits({ soft: 1e9 }),
      used: { known: 100, unknownRuns: 0 },
      authorized: { ...nothing, added: 1 },
      enforceable: true,
    };
    expect(editBypassesApproval(input)).toBe(true);
  });

  it('refuses removing a dollar limit that was reached before it stopped working', () => {
    expect(edit({ soft: 5 }, {}, 5, { enforceable: false })).toBe(true);
  });
});

describe('BudgetLimitsSchema', () => {
  it('needs rising limits, and a hard limit to cancel on', () => {
    expect(BudgetLimitsSchema.safeParse(limits({ warn: 1, soft: 2, hard: 3 })).success).toBe(true);
    expect(BudgetLimitsSchema.safeParse(limits({ warn: 3, soft: 2 })).success).toBe(false);
    expect(BudgetLimitsSchema.safeParse(limits({ warn: 3, hard: 2 })).success).toBe(false);
    expect(BudgetLimitsSchema.safeParse(limits({ soft: 3, hard: 2 })).success).toBe(false);
    expect(BudgetLimitsSchema.safeParse(limits({ soft: 0 })).success).toBe(false);
    expect(BudgetLimitsSchema.safeParse(limits({ soft: 1, cancelOnHard: true })).success).toBe(
      false,
    );
  });
});

describe('monthly periods', () => {
  const ms = (iso: string) => Date.parse(iso);
  const start = (iso: string, zone: string) =>
    new Date(nextMonthStart(ms(iso), zone)).toISOString();

  it('follow the calendar month of the timezone, not of UTC', () => {
    const late = ms('2026-11-30T20:00:00Z');
    expect(monthOf(late, 'UTC')).toBe('2026-11');
    expect(monthOf(late, 'Asia/Karachi')).toBe('2026-12');
    expect(monthOf(ms('2026-12-01T03:00:00Z'), 'America/New_York')).toBe('2026-11');
  });

  it('end exactly at local midnight, through short months, leap years and new years', () => {
    expect(start('2026-02-10T00:00:00Z', 'UTC')).toBe('2026-03-01T00:00:00.000Z');
    expect(start('2026-01-31T23:59:59Z', 'UTC')).toBe('2026-02-01T00:00:00.000Z');
    expect(start('2028-02-29T23:59:59Z', 'UTC')).toBe('2028-03-01T00:00:00.000Z');
    expect(start('2026-12-31T23:59:59.999Z', 'UTC')).toBe('2027-01-01T00:00:00.000Z');
    expect(start('2026-12-01T00:00:00Z', 'UTC')).toBe('2027-01-01T00:00:00.000Z');
    expect(start('2026-11-30T12:00:00Z', 'Asia/Karachi')).toBe('2026-11-30T19:00:00.000Z');
  });

  it('follow daylight-saving changes within the month', () => {
    // New York goes from UTC-5 to UTC-4 on 2026-03-08, and back on 2026-11-01.
    expect(start('2026-03-01T06:00:00Z', 'America/New_York')).toBe('2026-04-01T04:00:00.000Z');
    expect(start('2026-10-31T12:00:00Z', 'America/New_York')).toBe('2026-11-01T04:00:00.000Z');
    expect(start('2026-11-01T12:00:00Z', 'America/New_York')).toBe('2026-12-01T05:00:00.000Z');
  });

  it('take only a real timezone', () => {
    expect(TimezoneSchema.safeParse('Asia/Karachi').success).toBe(true);
    expect(TimezoneSchema.safeParse('Mars/Olympus').success).toBe(false);
  });
});
