/**
 * Changing the Harness Account (ADR-0082, ADR-0096). Confirming only records
 * the change. The next start checks again, then applies it:
 *
 * 1. in one transaction, the account, the change and a hold on each unfinished Job;
 * 2. `config.json` gets the account's Harness settings, and the change says so.
 *
 * A crash between them is finished at the next start. A start that can't apply
 * it, or finds a hand edit, keeps the active account's settings and starts no
 * Harness Run. No credential is read or stored.
 */
import { createHash } from 'node:crypto';
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  BillingSchema,
  describeAccountChangeState,
  JobStatusSchema,
  TERMINAL_JOB_STATUSES,
  type AccountChangePreview,
  type AccountChangeState,
  type AccountChangeTarget,
  type AccountSettings,
  type AuditEntry,
  type ConfirmAccountChangeInput,
  type HarnessWaitReason,
} from '@factory/domain';
import {
  accountSettings,
  HarnessConfigSchema,
  readConfig,
  writeHarnessConfig,
  type FactoryHome,
  type HarnessConfig,
} from '@factory/home';
import { and, asc, eq, notInArray, sql } from 'drizzle-orm';
import { auditOf, recordAudit } from './audit.js';
import type { BudgetService } from './budgets.js';
import { changeJobIn } from './engine.js';
import { ApiFailure } from './errors.js';
import {
  activeAccount,
  openRuns,
  requireActiveAccount,
  type HarnessAccountService,
} from './harness-accounts.js';
import { newId } from './ids.js';

/** Every change's audit entries, whichever accounts it names. */
const TARGET = 'account_change';
const STARTUP = 'system:startup';

type AccountRow = typeof schema.harnessAccounts.$inferSelect;
type ChangeRow = typeof schema.accountChanges.$inferSelect;

function pendingChange(db: FactoryDb | Tx): ChangeRow | undefined {
  return db
    .select()
    .from(schema.accountChanges)
    .where(eq(schema.accountChanges.state, 'pending'))
    .get();
}

/** A pending change, or a hand edit found at startup. */
export function accountChangeState(db: FactoryDb | Tx): AccountChangeState {
  const pending = pendingChange(db);
  return {
    pending:
      pending === undefined
        ? null
        : {
            id: pending.id,
            toName: pending.toName,
            confirmedAt: pending.confirmedAt,
            failedCheck: pending.failedCheck,
          },
    mismatch: activeAccount(db)?.configMismatch ?? null,
  };
}

/** Why an account change, a hand edit or a Job's hold lets no Harness Run of the Job start. */
export function changeWaitReasons(db: FactoryDb | Tx, jobId: string): HarnessWaitReason[] {
  const reasons: HarnessWaitReason[] = [];
  const state = accountChangeState(db);
  const detail = describeAccountChangeState(state);
  if (detail !== undefined) {
    const reason = state.mismatch === null ? 'account_change_pending' : 'account_mismatch';
    reasons.push({ reason, detail });
  }
  const job = db
    .select({ held: schema.jobs.heldByAccountChange })
    .from(schema.jobs)
    .where(eq(schema.jobs.id, jobId))
    .get();
  if (job?.held != null) {
    reasons.push({
      reason: 'job_held',
      detail: `the Harness Account changed. Let this Job use the new one (factory job resume ${jobId}), or cancel it`,
    });
  }
  return reasons;
}

function same(a: AccountSettings, b: AccountSettings): boolean {
  return a.harnessId === b.harnessId && a.billing === b.billing;
}

function settingsOf(account: AccountRow): AccountSettings {
  return {
    harnessId: account.harnessId,
    billing: account.billing === null ? null : BillingSchema.parse(account.billing),
  };
}

function storedConfig(json: string): HarnessConfig {
  return HarnessConfigSchema.parse(JSON.parse(json));
}

/** The account a change is to, and the Harness settings it would use. */
interface Target {
  account: AccountRow | undefined;
  name: string;
  harness: HarnessConfig;
}

export class AccountChangeService {
  constructor(
    private readonly deps: {
      db: FactoryDb;
      home: FactoryHome;
      accounts: HarnessAccountService;
      budgets: BudgetService;
      onCommit: () => void;
    },
  ) {}

  state(): AccountChangeState {
    return accountChangeState(this.deps.db);
  }

  /** Every confirmation, withdrawal and activation, oldest first. */
  audit(): AuditEntry[] {
    return auditOf(this.deps.db, TARGET);
  }

  preview(target: AccountChangeTarget): AccountChangePreview {
    return this.previewOf(this.resolve(target));
  }

  /** Records exactly the previewed change and its audit entry, in one transaction. */
  confirm(input: ConfirmAccountChangeInput, actor: string): AccountChangeState {
    const { db } = this.deps;
    db.transaction(
      (tx) => {
        if (pendingChange(tx) !== undefined) {
          throw new ApiFailure(409, 'change_pending', 'another account change is pending');
        }
        const target = this.resolve(input.target);
        const preview = this.previewOf(target);
        if (preview.preview !== input.preview) {
          throw new ApiFailure(
            409,
            'preview_changed',
            'what this change affects is not what was previewed. Preview it again',
          );
        }
        if (preview.openRuns > 0) {
          throw new ApiFailure(
            409,
            'harness_run_open',
            `${String(preview.openRuns)} Harness Run(s) are running, or not proven stopped. Wait until there are none`,
          );
        }
        const row: ChangeRow = {
          id: newId('acc'),
          state: 'pending',
          fromAccountId: preview.from.id,
          toAccountId: target.account?.id ?? null,
          toName: target.name,
          harnessJson: JSON.stringify(target.harness),
          confirmedBy: actor,
          confirmedAt: new Date().toISOString(),
          endedAt: null,
          failedCheck: null,
          configWritten: false,
        };
        tx.insert(schema.accountChanges).values(row).run();
        record(tx, actor, 'account_change.confirmed', {}, { ...row, jobs: preview.jobs });
      },
      { behavior: 'immediate' },
    );
    this.deps.onCommit();
    return this.state();
  }

  /** Withdraws the pending change. `config.json` was never touched for it. */
  withdraw(actor: string): AccountChangeState {
    this.deps.db.transaction(
      (tx) => {
        const row = pendingChange(tx);
        if (row === undefined) {
          throw new ApiFailure(409, 'no_pending_change', 'no account change is pending');
        }
        const values = { state: 'withdrawn', endedAt: new Date().toISOString() };
        tx.update(schema.accountChanges)
          .set(values)
          .where(eq(schema.accountChanges.id, row.id))
          .run();
        record(tx, actor, 'account_change.withdrawn', row, { ...row, ...values });
      },
      { behavior: 'immediate' },
    );
    this.deps.onCommit();
    return this.state();
  }

  private resolve(target: AccountChangeTarget): Target {
    const { db, home } = this.deps;
    const active = activeAccount(db);
    if (active?.harnessJson == null) {
      throw new ApiFailure(409, 'no_account', 'there is no Harness Account to change from');
    }
    const account =
      target.accountId === undefined
        ? undefined
        : db
            .select()
            .from(schema.harnessAccounts)
            .where(eq(schema.harnessAccounts.id, target.accountId))
            .get();
    if (target.accountId !== undefined && account?.harnessJson == null) {
      throw new ApiFailure(404, 'account_not_found', `no Harness Account ${target.accountId}`);
    }
    if (account?.active === true) {
      throw new ApiFailure(409, 'account_active', `${account.name} is already active`);
    }
    const current = storedConfig(active.harnessJson);
    const harness =
      target.fromConfig === true
        ? fileHarness(home)
        : account?.harnessJson != null
          ? storedConfig(account.harnessJson)
          : withBilling(current, target.billing);
    if (account !== undefined && !same(settingsOf(account), accountSettings(harness))) {
      throw new ApiFailure(
        409,
        'settings_differ',
        `config.json has other settings than ${account.name}. Name a new account for them`,
      );
    }
    return { account, name: account?.name ?? target.name ?? '', harness };
  }

  private previewOf(target: Target): AccountChangePreview {
    const { db, accounts, budgets } = this.deps;
    const from = accounts.list().find((a) => a.active);
    if (from === undefined) throw new Error('no Harness Account is active');
    const settings = accountSettings(target.harness);
    const facts = {
      from,
      to: {
        id: target.account?.id ?? null,
        name: target.name,
        ...settings,
        maxConcurrentRuns: target.account?.maxConcurrentRuns ?? null,
      },
      jobs: unfinishedJobs(db),
      budgets: budgets.list().map((b) => ({
        ...b,
        unenforceable:
          b.scope === 'account'
            ? b.unenforceable
            : b.unit === 'usd' && settings.billing === 'subscription',
      })),
    };
    // Usage isn't part of it: it says nothing about what the human decides.
    const named = {
      from: [from.id, from.version],
      to: facts.to,
      harness: target.harness,
      jobs: facts.jobs.map((j) => j.id),
      budgets: facts.budgets.map((b) => [b.id, b.version, b.period, b.added]),
    };
    return {
      preview: createHash('sha256').update(JSON.stringify(named)).digest('hex').slice(0, 16),
      ...facts,
      openRuns: openRuns(db).length,
    };
  }
}

function fileHarness(home: FactoryHome): HarnessConfig {
  const harness = readConfig(home)?.harness;
  if (harness === undefined) {
    throw new ApiFailure(409, 'no_harness', 'config.json names no Harness');
  }
  return harness;
}

function withBilling(
  harness: HarnessConfig,
  billing: AccountChangeTarget['billing'],
): HarnessConfig {
  if (billing === undefined) return harness;
  if (harness.id !== 'claude-code') {
    throw new ApiFailure(400, 'no_billing', `the ${harness.id} Harness has no billing`);
  }
  return { ...harness, billing };
}

function unfinishedJobs(db: FactoryDb | Tx): AccountChangePreview['jobs'] {
  return db
    .select({ id: schema.jobs.id, title: schema.jobs.title, status: schema.jobs.status })
    .from(schema.jobs)
    .where(notInArray(schema.jobs.status, [...TERMINAL_JOB_STATUSES]))
    .orderBy(asc(schema.jobs.createdAt), asc(schema.jobs.id))
    .all()
    .map((j) => ({ ...j, status: JobStatusSchema.parse(j.status) }));
}

function record(
  tx: Tx,
  actor: string,
  action: string,
  before: Record<string, unknown>,
  after: Record<string, unknown> & { id: string },
): void {
  const entry = { actor, action, target: TARGET, before, after };
  const auditId = recordAudit(tx, { ...entry, correlationId: after.id });
  appendEvent(tx, {
    entityKind: 'account_change',
    entityId: after.id,
    type: action,
    actor,
    payload: { auditId, after },
  });
}

// ---- at startup -------------------------------------------------------------------------

/**
 * Settles the accounts before anything can run, and returns the Harness
 * settings this runtime uses: the active account's.
 */
export async function settleAccounts(deps: {
  db: FactoryDb;
  home: FactoryHome;
  accounts: HarnessAccountService;
  /** `config.json`'s Harness settings. */
  file: HarnessConfig;
  /** Settles the Harness Runs that are proven stopped (`HarnessRuns.check`). */
  checkRuns: () => void;
  /** Why the Harness can't be used with these settings; `undefined` when it can. */
  problem: (harness: HarnessConfig) => Promise<string | undefined>;
  /** Test-only fault injection (`account_change.after_activate`). */
  crash: () => void;
  log: (message: string) => void;
}): Promise<HarnessConfig> {
  const { db, home, accounts, log } = deps;
  accounts.ensure(accountSettings(deps.file));
  // An activation that a crash cut short: its `config.json` is written now.
  let { file } = deps;
  const unwritten = db
    .select()
    .from(schema.accountChanges)
    .where(
      and(
        eq(schema.accountChanges.state, 'active'),
        eq(schema.accountChanges.configWritten, false),
      ),
    )
    .get();
  if (unwritten !== undefined) file = writeConfigOf(db, home, unwritten, file);

  const pending = pendingChange(db);
  if (pending !== undefined) {
    deps.checkRuns();
    const failed = await failedCheck(db, pending, file, deps.problem);
    if (failed === undefined) {
      activate(db, pending);
      log(
        `the Harness Account changed to ${pending.toName}; each unfinished Job waits for its resume`,
      );
      deps.crash();
      file = writeConfigOf(db, home, pending, file);
    } else {
      db.transaction((tx) => {
        const { changes } = tx
          .update(schema.accountChanges)
          .set({ failedCheck: failed })
          .where(stillPending(pending.id))
          .run();
        if (changes === 1) changeEvent(tx, pending.id, 'account_change.check_failed', { failed });
      });
      log(`the pending account change was not applied: ${failed}`);
    }
  }
  return settleFile(db, file, log);
}

function stillPending(id: string) {
  return and(eq(schema.accountChanges.id, id), eq(schema.accountChanges.state, 'pending'));
}

function changeEvent(tx: Tx, id: string, type: string, payload: Record<string, unknown>): void {
  appendEvent(tx, { entityKind: 'account_change', entityId: id, type, actor: STARTUP, payload });
}

async function failedCheck(
  db: FactoryDb,
  change: ChangeRow,
  file: HarnessConfig,
  problem: (harness: HarnessConfig) => Promise<string | undefined>,
): Promise<string | undefined> {
  const open = openRuns(db).length;
  if (open > 0) return `${String(open)} Harness Run(s) may still be running`;
  const harness = storedConfig(change.harnessJson);
  const active = settingsOf(requireActiveAccount(db));
  const found = accountSettings(file);
  if (!same(found, active) && !same(found, accountSettings(harness))) {
    return 'config.json matches neither account';
  }
  return problem(harness);
}

/**
 * Switches the account, with its settings (`config.json` may not have them
 * yet), and holds each unfinished Job. Done once: the change is then `active`.
 */
function activate(db: FactoryDb, change: ChangeRow): void {
  db.transaction(
    (tx) => {
      const now = new Date().toISOString();
      const harness = storedConfig(change.harnessJson);
      const current = pendingChange(tx);
      if (current?.id !== change.id || openRuns(tx).length > 0) {
        throw new Error(`account change ${change.id} changed while it was checked`);
      }
      const version = sql`${schema.harnessAccounts.version} + 1`;
      tx.update(schema.harnessAccounts)
        .set({ active: false, configMismatch: null, version })
        .where(eq(schema.harnessAccounts.id, change.fromAccountId))
        .run();
      const toAccountId = change.toAccountId ?? newId('hac');
      if (change.toAccountId === null) {
        tx.insert(schema.harnessAccounts)
          .values({
            id: toAccountId,
            name: change.toName,
            ...accountSettings(harness),
            harnessJson: change.harnessJson,
            active: true,
            createdAt: now,
            version: 1,
          })
          .run();
      } else {
        tx.update(schema.harnessAccounts)
          .set({ active: true, harnessJson: change.harnessJson, version })
          .where(eq(schema.harnessAccounts.id, toAccountId))
          .run();
      }
      const values = { state: 'active', toAccountId, endedAt: now, failedCheck: null };
      tx.update(schema.accountChanges)
        .set(values)
        .where(eq(schema.accountChanges.id, change.id))
        .run();
      const jobs = unfinishedJobs(tx).map((j) => j.id);
      for (const jobId of jobs) {
        // Also one a restore paused: only its hold is added, and refusing would stop every start.
        const op = {
          jobId,
          expectedVersion: 'current',
          actor: STARTUP,
          whilePaused: true,
        } as const;
        changeJobIn(tx, op, (_tx, { job }) => {
          // Held already, by a change before this one: one resume is still all it needs.
          if (job.heldByAccountChange !== null) return;
          tx.update(schema.jobs)
            .set({ heldByAccountChange: change.id })
            .where(eq(schema.jobs.id, jobId))
            .run();
          appendEvent(tx, {
            entityKind: 'job',
            entityId: jobId,
            jobId,
            type: 'job.held',
            actor: STARTUP,
            payload: { accountChangeId: change.id, toAccountId },
          });
        });
      }
      record(tx, STARTUP, 'account_change.activated', change, { ...change, ...values, jobs });
    },
    { behavior: 'immediate' },
  );
}

/** Writes the change's Harness settings, unless `config.json` has them, or a human changed it since. */
function writeConfigOf(
  db: FactoryDb,
  home: FactoryHome,
  change: ChangeRow,
  file: HarnessConfig,
): HarnessConfig {
  const harness = storedConfig(change.harnessJson);
  const from = db
    .select()
    .from(schema.harnessAccounts)
    .where(eq(schema.harnessAccounts.id, change.fromAccountId))
    .get();
  const untouched = from !== undefined && same(accountSettings(file), settingsOf(from));
  if (untouched) writeHarnessConfig(home, harness);
  db.transaction((tx) => {
    tx.update(schema.accountChanges)
      .set({ configWritten: true })
      .where(eq(schema.accountChanges.id, change.id))
      .run();
    changeEvent(tx, change.id, 'account_change.config_settled', { written: untouched });
  });
  return untouched ? harness : file;
}

/**
 * `config.json` must name the active account's settings: then its details
 * (the model, the command) are the account's. Otherwise it was edited by hand,
 * and the account's saved settings are used, with no Harness Run started.
 */
function settleFile(
  db: FactoryDb,
  file: HarnessConfig,
  log: (message: string) => void,
): HarnessConfig {
  const account = requireActiveAccount(db);
  const found = accountSettings(file);
  const matches = same(found, settingsOf(account));
  const describe = (s: AccountSettings) =>
    s.billing === null ? s.harnessId : `${s.harnessId}, billing ${s.billing}`;
  const mismatch = matches
    ? null
    : `it says ${describe(found)}; ${account.name} is ${describe(settingsOf(account))}`;
  if (mismatch !== null && account.harnessJson === null) {
    throw new Error(`${account.name} has no saved settings, and config.json doesn't match it`);
  }
  const harnessJson = matches ? JSON.stringify(file) : account.harnessJson;
  if (mismatch !== account.configMismatch || harnessJson !== account.harnessJson) {
    db.transaction((tx) => {
      tx.update(schema.harnessAccounts)
        .set({ configMismatch: mismatch, harnessJson })
        .where(eq(schema.harnessAccounts.id, account.id))
        .run();
      appendEvent(tx, {
        entityKind: 'harness_account',
        entityId: account.id,
        type: matches ? 'harness_account.config_matches' : 'harness_account.config_mismatch',
        actor: STARTUP,
        payload: {
          mismatch: { before: account.configMismatch, after: mismatch },
          settingsSaved: harnessJson !== account.harnessJson,
        },
      });
    });
  }
  if (matches || account.harnessJson === null) return file;
  log(`config.json was changed by hand (${mismatch ?? ''}); no Harness Run starts`);
  return storedConfig(account.harnessJson);
}
