/**
 * Changing the Harness Account (ADR-0082, ADR-0096): what a human previews and
 * confirms, and what the runtime reports until it is applied. The API's shapes.
 */
import { z } from 'zod';
import { BillingSchema } from './billing.js';
import { BudgetSchema } from './budget.js';
import { HarnessAccountSchema } from './harness-account.js';
import { JobStatusSchema } from './workflow.js';

/**
 * The account to change to: one the factory knows (`accountId`), or a new one
 * (`name`). A new one keeps the Harness settings, with `billing` if given.
 * `fromConfig`: with the settings `config.json` has now, after a hand edit.
 */
export const AccountChangeTargetSchema = z
  .object({
    accountId: z.string().min(1).optional(),
    name: z.string().trim().min(1).max(100).optional(),
    billing: BillingSchema.optional(),
    fromConfig: z.boolean().optional(),
  })
  .strict()
  .refine((t) => (t.accountId === undefined) !== (t.name === undefined), {
    message: 'give either an account id or the name of a new account',
  })
  .refine((t) => t.billing === undefined || (t.name !== undefined && t.fromConfig !== true), {
    message: 'billing is only for a new account that does not come from config.json',
  });
export type AccountChangeTarget = z.infer<typeof AccountChangeTargetSchema>;

/** `POST /v1/account-changes/preview`. */
export const AccountChangePreviewSchema = z.object({
  /** Names exactly what was shown; confirming another is refused. */
  preview: z.string(),
  from: HarnessAccountSchema,
  to: z.object({
    /** `null`: a new account. */
    id: z.string().nullable(),
    name: z.string(),
    harnessId: z.string(),
    billing: BillingSchema.nullable(),
    maxConcurrentRuns: z.number().int().nullable(),
  }),
  /** The unfinished Jobs, each of which then waits for its own resume or cancel. */
  jobs: z.array(z.object({ id: z.string(), title: z.string(), status: JobStatusSchema })),
  /** Every Budget. `unenforceable`: after the change. An account's Budget stays with that account. */
  budgets: z.array(BudgetSchema),
  /** Harness Runs that may still be running: confirming is refused until there are none. */
  openRuns: z.number().int(),
});
export type AccountChangePreview = z.infer<typeof AccountChangePreviewSchema>;

/** `POST /v1/account-changes/confirm`. */
export const ConfirmAccountChangeInputSchema = z
  .object({ target: AccountChangeTargetSchema, preview: z.string().min(1) })
  .strict();
export type ConfirmAccountChangeInput = z.infer<typeof ConfirmAccountChangeInputSchema>;

/** `GET /v1/account-changes`: what keeps the account from being used, if anything. */
export const AccountChangeStateSchema = z.object({
  pending: z
    .object({
      id: z.string(),
      toName: z.string(),
      confirmedAt: z.string(),
      /** Why the last start didn't apply it. */
      failedCheck: z.string().nullable(),
    })
    .nullable(),
  /** `config.json` names other Harness settings than the active account's. */
  mismatch: z.string().nullable(),
});
export type AccountChangeState = z.infer<typeof AccountChangeStateSchema>;

/** What stops every Harness Run, the same everywhere; `undefined` when nothing does. Pure. */
export function describeAccountChangeState(state: AccountChangeState): string | undefined {
  if (state.mismatch !== null) {
    return `config.json was changed by hand (${state.mismatch}), so no Harness Run starts. Restore it and restart, or confirm it: factory account change --from-config --new <name> (or --to <account>)`;
  }
  if (state.pending === null) return undefined;
  const { toName, failedCheck } = state.pending;
  const why = failedCheck === null ? '' : ` The last start did not apply it: ${failedCheck}.`;
  return `an account change is pending (to ${toName}), so no Harness Run starts.${why} Restart the runtime to apply it, or withdraw it: factory account withdraw`;
}

/** `POST /v1/jobs/:id/resume`: a human lets the Job use the account changed to. */
export const ResumeJobInputSchema = z
  .object({ expectedVersion: z.number().int().nonnegative() })
  .strict();
export type ResumeJobInput = z.infer<typeof ResumeJobInputSchema>;
