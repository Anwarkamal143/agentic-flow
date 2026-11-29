/**
 * Why a Harness Account is paused, until when, and what may start meanwhile
 * (ADR-0082, ADR-0094). A pause is capacity, never a failure. It comes only
 * from a Harness's structured signals, never from an agent's text. Pure.
 */
import { z } from 'zod';

/**
 * A limit that ended a Harness Run. `usage_window`: the subscription's Usage
 * Window is used up. `rate_limited` and `overloaded`: temporary API limits,
 * not a Usage Window. `login` and `credit`: only a human can fix these.
 */
export const HarnessLimitKindSchema = z.enum([
  'usage_window',
  'rate_limited',
  'overloaded',
  'login',
  'credit',
]);
export type HarnessLimitKind = z.infer<typeof HarnessLimitKindSchema>;

export const HarnessLimitSchema = z.object({
  kind: HarnessLimitKindSchema,
  /** When it resets, if the Harness said. */
  resetAt: z.iso.datetime().nullable(),
});
export type HarnessLimit = z.infer<typeof HarnessLimitSchema>;

export const AccountPauseSchema = z.object({
  kind: HarnessLimitKindSchema,
  since: z.string(),
  /** `null`: until a human resumes it. */
  until: z.string().nullable(),
  /** The Harness reported no reset: at `until`, one Harness Run is tried. */
  estimated: z.boolean(),
  /** How many tries in a row met the limit again. */
  failedTries: z.number().int(),
  /** The Harness Run being tried, or the last one. */
  triedRunId: z.string().nullable(),
});
export type AccountPause = z.infer<typeof AccountPauseSchema>;

const MINUTE = 60_000;

/** The first estimated wait, which doubles after each failed try, and the longest. */
function estimate(kind: HarnessLimitKind): { first: number; longest: number } {
  return kind === 'usage_window'
    ? { first: 15 * MINUTE, longest: 120 * MINUTE }
    : { first: MINUTE, longest: 15 * MINUTE };
}

function needsHuman(kind: HarnessLimitKind): boolean {
  return kind === 'login' || kind === 'credit';
}

/**
 * The pause after a Harness Run met `limit`. `tried`: it was the one tried
 * after an estimated wait. Only that one makes the wait longer: others that
 * were already running say nothing new.
 */
export function pauseAfterLimit(
  current: AccountPause | null,
  limit: HarnessLimit,
  ctx: { now: number; tried: boolean },
): AccountPause {
  if (current !== null && needsHuman(current.kind)) return current;
  const pause = {
    kind: limit.kind,
    since: current?.since ?? new Date(ctx.now).toISOString(),
    estimated: false,
    failedTries: 0,
    triedRunId: null,
  };
  if (needsHuman(limit.kind)) return { ...pause, until: null };
  const currentUntil = current?.until == null ? undefined : Date.parse(current.until);
  const known = current?.estimated === false && currentUntil !== undefined;
  const reset = limit.resetAt === null ? undefined : Date.parse(limit.resetAt);
  if (reset !== undefined && reset > ctx.now) {
    if (known && currentUntil >= reset) return current;
    return { ...pause, until: new Date(reset).toISOString() };
  }
  if (known && currentUntil > ctx.now) return current;
  const estimated = current?.estimated === true ? current : undefined;
  // Usage Windows and temporary limits each have their own wait. A Usage Window takes over
  // from a temporary limit at once; the other way round, only the tried run says so.
  const isWindow = limit.kind === 'usage_window';
  const sameWait = estimated !== undefined && (estimated.kind === 'usage_window') === isWindow;
  if (estimated !== undefined && !ctx.tried && (sameWait || !isWindow)) return estimated;
  const failedTries = sameWait ? estimated.failedTries + 1 : 0;
  const { first, longest } = estimate(limit.kind);
  const wait = Math.min(first * 2 ** failedTries, longest);
  return {
    ...pause,
    until: new Date(ctx.now + wait).toISOString(),
    estimated: true,
    failedTries,
    // One that is still being tried stays the only one.
    triedRunId: ctx.tried ? null : (estimated?.triedRunId ?? null),
  };
}

/**
 * What the pause lets start now: anything (`open`), only this Harness Run, as
 * the one that is tried (`try`), or nothing (`paused`).
 */
export function pauseAdmission(
  pause: AccountPause | null,
  now: number,
  ctx: {
    /** Its claim already reserved its place in the account. */
    reserved: boolean;
    /** Places reserved by other claims: one of them has the try. */
    otherPlaces: number;
    /** The Harness Run being tried may still be running. */
    trying: boolean;
  },
): 'open' | 'try' | 'paused' {
  if (pause === null) return 'open';
  if (pause.until === null || now < Date.parse(pause.until)) return 'paused';
  if (!pause.estimated) return 'open';
  if (ctx.trying || (!ctx.reserved && ctx.otherPlaces > 0)) return 'paused';
  return 'try';
}

const REASONS: Readonly<Record<HarnessLimitKind, string>> = {
  usage_window: 'its Usage Window is used up',
  rate_limited: 'a temporary rate limit (not a Usage Window)',
  overloaded: 'the service is overloaded (not a Usage Window)',
  login: 'its login was refused',
  credit: 'it has a billing or credit problem',
};

/** The pause in words, the same in the CLI and the dashboard. Pure. */
export function describeAccountPause(pause: AccountPause): string {
  const why = `paused: ${REASONS[pause.kind]}`;
  if (pause.until === null) {
    return `${why}. Fix it, then resume the account (factory account resume <account>); nothing is retried on its own`;
  }
  return pause.estimated
    ? `${why}. No reset time was reported: one Harness Run is tried at about ${pause.until} (an estimate)`
    : `${why}. It resets at ${pause.until}, and work goes on by itself`;
}
