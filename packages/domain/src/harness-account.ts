/**
 * Harness Accounts and the usage of every Harness Run (ADR-0082, ADR-0092).
 * A Harness Account is one set of credentials a Harness runs under; the
 * factory knows it by its permanent id and the operator's name for it, never
 * by the credentials. Pure rules and the API's shapes.
 */
import { z } from 'zod';
import { AccountPauseSchema } from './account-pause.js';
import { BillingSchema, CostTagSchema, type Billing } from './billing.js';
import { UsageTagSchema } from './execution.js';
import { HarnessExitSchema } from './logs.js';
import { RuleIssueSchema } from './proposals.js';

/** The Harness settings that say which account is used: never a credential. */
export interface AccountSettings {
  harnessId: string;
  /** `null`: the Harness isn't billed (the Fake Harness). */
  billing: Billing | null;
}

/** What every place that shows an account says about it (ADR-0082). */
export const ACCOUNT_LOGIN_NOTE =
  "The factory can't reliably detect a login changed outside it, so usage recorded after such a change may belong to another account.";

/** The name an account gets when it is created; the human can change it. */
export function defaultAccountName(settings: AccountSettings): string {
  if (settings.harnessId === 'claude-code') {
    return settings.billing === 'api_key' ? 'Claude Code (API key)' : 'Claude Code (subscription)';
  }
  return settings.harnessId === 'fake' ? 'Fake Harness' : settings.harnessId;
}

// ---- the usage of Harness Runs ---------------------------------------------------

/**
 * One Harness Run's usage. `inputTokens` includes the cache reads and writes,
 * which are also given on their own. `null` is unknown, never zero.
 */
export const HarnessRunUsageSchema = z.object({
  tag: UsageTagSchema,
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cacheReadTokens: z.number().nullable(),
  cacheWriteTokens: z.number().nullable(),
  costUsd: z.number().nullable(),
  costTag: CostTagSchema,
});
export type HarnessRunUsage = z.infer<typeof HarnessRunUsageSchema>;

export const UNKNOWN_USAGE: HarnessRunUsage = {
  tag: 'unknown',
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  costUsd: null,
  costTag: 'unknown',
};

/**
 * `running`: its process may be running. `uncertain`: the factory can't prove
 * that its process stopped, so it still counts as running. `finished`: its end
 * was recorded. `lost`: its process stopped while nothing watched, so its
 * usage is unknown.
 */
export const HarnessRunStateSchema = z.enum(['running', 'uncertain', 'finished', 'lost']);
export type HarnessRunState = z.infer<typeof HarnessRunStateSchema>;

/** The Harness Runs whose process may still be running. */
export const OPEN_HARNESS_RUN_STATES: readonly HarnessRunState[] = ['running', 'uncertain'];

export const HarnessRunRecordSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  stageRunId: z.string().nullable(),
  taskId: z.string().nullable(),
  attemptId: z.string().nullable(),
  stageId: z.string(),
  role: z.string(),
  /** Its number in its Stage Run or Attempt; a re-prompt is 2. */
  n: z.number().int(),
  state: HarnessRunStateSchema,
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  exit: HarnessExitSchema.nullable(),
  usage: HarnessRunUsageSchema,
});
export type HarnessRunRecord = z.infer<typeof HarnessRunRecordSchema>;

/**
 * What Harness Runs used together. `tokens` and `costUsd` add up only what is
 * known. While `unknownTokenRuns` or `unknownCostRuns` isn't 0, that total is
 * incomplete. Running Harness Runs are left out: their usage isn't due yet.
 */
export const UsageTotalsSchema = z.object({
  runs: z.number().int(),
  tokens: z.number(),
  unknownTokenRuns: z.number().int(),
  costUsd: z.number(),
  unknownCostRuns: z.number().int(),
});
export type UsageTotals = z.infer<typeof UsageTotalsSchema>;

/** Input (with cache reads and writes) and output tokens; `null` when either is unknown. Pure. */
export function totalTokens(
  usage: Pick<HarnessRunUsage, 'inputTokens' | 'outputTokens'>,
): number | null {
  return usage.inputTokens === null || usage.outputTokens === null
    ? null
    : usage.inputTokens + usage.outputTokens;
}

/** Pure. */
export function usageTotals(
  runs: readonly {
    state: HarnessRunState;
    usage: Pick<HarnessRunUsage, 'inputTokens' | 'outputTokens' | 'costUsd'>;
  }[],
): UsageTotals {
  const totals = { runs: 0, tokens: 0, unknownTokenRuns: 0, costUsd: 0, unknownCostRuns: 0 };
  for (const { state, usage } of runs) {
    if (state === 'running') continue;
    totals.runs++;
    const tokens = totalTokens(usage);
    if (tokens === null) totals.unknownTokenRuns++;
    else totals.tokens += tokens;
    if (usage.costUsd === null) totals.unknownCostRuns++;
    else totals.costUsd += usage.costUsd;
  }
  return totals;
}

/** One Harness Run's usage in words, the same in the CLI and the dashboard. Pure. */
export function describeRunUsage(run: Pick<HarnessRunRecord, 'state' | 'usage'>): string {
  if (run.state === 'running') return 'running';
  const { usage } = run;
  const count = (n: number | null) => (n === null ? 'unknown' : String(n));
  const tokens =
    totalTokens(usage) === null
      ? 'tokens unknown'
      : `${count(usage.inputTokens)} in (${count(usage.cacheReadTokens)} cache read, ${count(usage.cacheWriteTokens)} cache write) / ${count(usage.outputTokens)} out tokens`;
  const cost =
    usage.costUsd === null
      ? `cost ${usage.costTag}`
      : `cost $${usage.costUsd.toFixed(4)} (${usage.costTag})`;
  return `${tokens}, ${cost}${run.state === 'finished' ? '' : ` (${run.state})`}`;
}

/** The totals in words, the same in the CLI and the dashboard. Pure. */
export function describeUsageTotals(totals: UsageTotals): string {
  if (totals.runs === 0) return 'no Harness Run recorded';
  const unknown = (n: number) =>
    n === 0 ? '' : `, ${String(n)} of ${String(totals.runs)} Harness Runs unknown`;
  const known = (n: number) => (n === 0 ? '' : ' known');
  return [
    `${String(totals.tokens)} tokens${known(totals.unknownTokenRuns)}${unknown(totals.unknownTokenRuns)}`,
    totals.unknownCostRuns === totals.runs
      ? 'cost unknown'
      : `cost $${totals.costUsd.toFixed(4)}${known(totals.unknownCostRuns)}${unknown(totals.unknownCostRuns)}`,
  ].join('; ');
}

// ---- waiting for a Harness Run --------------------------------------------------------

/**
 * Why a Harness Run can't start now (ADR-0093). `account_limit`: the account's
 * concurrent Harness Runs are all in use. `process_unconfirmed`: an earlier
 * one's process is not proven stopped. `account_paused`: the account met a
 * limit (ADR-0094). `budget`: a Budget is at its limit, or is incomplete
 * (ADR-0095). `account_change_pending`, `account_mismatch` (`config.json` was
 * edited by hand) and `job_held` (its Job waits for its resume after a change):
 * ADR-0096. Waiting is capacity, never a failure.
 */
export const HarnessWaitReasonSchema = z.object({
  reason: z.enum([
    'account_change_pending',
    'account_limit',
    'account_mismatch',
    'account_paused',
    'budget',
    'job_held',
    'job_paused',
    'process_unconfirmed',
    'restore_hold',
  ]),
  detail: z.string(),
});
export type HarnessWaitReason = z.infer<typeof HarnessWaitReasonSchema>;

/** A proposal Stage Run or a Task that waits for a Harness Run, and every reason why. */
export const HarnessWaitSchema = z.object({
  stageId: z.string(),
  taskId: z.string().nullable(),
  taskKey: z.string().nullable(),
  reasons: z.array(HarnessWaitReasonSchema),
});
export type HarnessWait = z.infer<typeof HarnessWaitSchema>;

/**
 * The one Harness Run a waiting Attempt or proposal Stage Run starts next.
 * Nothing it already produced is made again.
 */
export const HarnessWaitStateSchema = z.object({
  role: z.string(),
  /** Its number; a re-prompt is 2. */
  run: z.number().int().min(1),
  /** A re-prompt: what was wrong with the output before it. */
  rejected: z.array(RuleIssueSchema).optional(),
});
export type HarnessWaitState = z.infer<typeof HarnessWaitStateSchema>;

/** One wait in words, the same in the CLI and the dashboard. Pure. */
export function describeHarnessWait(wait: HarnessWait): string {
  const what = wait.taskKey === null ? `Stage ${wait.stageId}` : `Task ${wait.taskKey}`;
  return `${what} waits for a Harness Run: ${wait.reasons.map((r) => r.detail).join('; ')}`;
}

export const JobUsageSchema = z.object({
  runs: z.array(HarnessRunRecordSchema),
  totals: UsageTotalsSchema,
  /** What waits for a Harness Run now. */
  waits: z.array(HarnessWaitSchema),
});
export type JobUsage = z.infer<typeof JobUsageSchema>;

// ---- the account API ---------------------------------------------------------------

export const HarnessAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
  harnessId: z.string(),
  billing: BillingSchema.nullable(),
  /** The one account Harness Runs use. */
  active: z.boolean(),
  /** Harness Runs at once; `null`: unlimited. */
  maxConcurrentRuns: z.number().int().nullable(),
  /** Harness Runs in use now: running, not proven stopped, or about to start. */
  runsInUse: z.number().int(),
  /** The limit the account met, while it is paused. */
  pause: AccountPauseSchema.nullable(),
  version: z.number().int(),
  createdAt: z.string(),
  usage: UsageTotalsSchema,
});
export type HarnessAccount = z.infer<typeof HarnessAccountSchema>;

/** `POST /v1/harness-accounts/:id/set`: one setting. */
export const SetAccountInputSchema = z.discriminatedUnion('key', [
  z
    .object({
      key: z.literal('name'),
      value: z.string().trim().min(1).max(100),
      expectedVersion: z.number().int().min(1).optional(),
    })
    .strict(),
  z
    .object({
      key: z.literal('maxConcurrentRuns'),
      /** `null`: unlimited. */
      value: z.number().int().min(1).max(64).nullable(),
      expectedVersion: z.number().int().min(1).optional(),
    })
    .strict(),
]);
export type SetAccountInput = z.infer<typeof SetAccountInputSchema>;

/** `POST /v1/harness-accounts/:id/resume`: a human ends the account's pause. */
export const ResumeAccountInputSchema = z
  .object({ expectedVersion: z.number().int().min(1).optional() })
  .strict();
export type ResumeAccountInput = z.infer<typeof ResumeAccountInputSchema>;
