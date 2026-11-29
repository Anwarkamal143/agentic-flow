import {
  ACCOUNT_LOGIN_NOTE,
  AccountChangeTargetSchema,
  describeAccountChangeState,
  describeAccountPause,
  describeBudget,
  describeUsageTotals,
  SetAccountInputSchema,
  type AccountChangePreview,
  type AccountChangeState,
  type ConfirmAccountChangeInput,
  type HarnessAccount,
  type ResumeAccountInput,
} from '@factory/domain';
import { client } from './job.js';
import { EXIT_NOT_RUNNING } from './lifecycle.js';

/** `factory account list`: each Harness Account and what it used; the active one first. */
export async function accountList(opts: { json: boolean }): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const accounts = await api.json<HarnessAccount[]>('GET', '/v1/harness-accounts');
  if (opts.json) {
    process.stdout.write(JSON.stringify(accounts, null, 2) + '\n');
    return 0;
  }
  if (accounts.length === 0) {
    process.stdout.write('No Harness Account: no Harness has been configured.\n');
    return 0;
  }
  const out = accounts.flatMap((a) => [
    `${a.name}${a.active ? ' (active)' : ''}`,
    `  id:       ${a.id} (version ${String(a.version)})`,
    `  harness:  ${a.harnessId}${a.billing === null ? '' : `, billing ${a.billing}`}`,
    `  in use:   ${describePlaces(a)}`,
    ...(a.pause === null ? [] : [`  ${describeAccountPause(a.pause)}`]),
    `  usage:    ${describeUsageTotals(a.usage)}`,
  ]);
  process.stdout.write([...out, ACCOUNT_LOGIN_NOTE].join('\n') + '\n');
  return 0;
}

/** `factory account set <account id> <key> <value> [--expect-version <n>]`. */
export async function accountSet(
  id: string,
  input: { key: string; value: string; expectVersion?: number },
): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const limit = input.value === 'unlimited' ? null : Number(input.value);
  const body = SetAccountInputSchema.safeParse({
    key: input.key,
    value: input.key === 'maxConcurrentRuns' ? limit : input.value,
    ...(input.expectVersion === undefined ? {} : { expectedVersion: input.expectVersion }),
  });
  if (!body.success) {
    process.stderr.write(
      'factory: account settings: name <text>; maxConcurrentRuns <1-64|unlimited>\n',
    );
    return 2;
  }
  const path = `/v1/harness-accounts/${encodeURIComponent(id)}/set`;
  const account = await api.json<HarnessAccount>('POST', path, { body: body.data });
  process.stdout.write(
    `Harness Account ${account.id}: ${input.key} = ${input.value} (version ${String(account.version)})\n`,
  );
  return 0;
}

/** `factory account resume <account id>`: ends its pause, once the human fixed what caused it. */
export async function accountResume(id: string, expectVersion?: number): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const body: ResumeAccountInput =
    expectVersion === undefined ? {} : { expectedVersion: expectVersion };
  const path = `/v1/harness-accounts/${encodeURIComponent(id)}/resume`;
  const account = await api.json<HarnessAccount>('POST', path, { body });
  process.stdout.write(
    `Harness Account ${account.id} is resumed (version ${String(account.version)}). If its limit still holds, it is paused again.\n`,
  );
  return 0;
}

export interface ChangeFlags {
  to?: string | undefined;
  new?: string | undefined;
  billing?: string | undefined;
  'from-config'?: boolean | undefined;
  confirm?: string | undefined;
  json?: boolean | undefined;
}

/**
 * `factory account change`: shows what a change of account affects, with the
 * command that confirms exactly that; `--confirm` records it.
 */
export async function accountChange(flags: ChangeFlags): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const target = AccountChangeTargetSchema.safeParse({
    ...(flags.to === undefined ? {} : { accountId: flags.to }),
    ...(flags.new === undefined ? {} : { name: flags.new }),
    ...(flags.billing === undefined ? {} : { billing: flags.billing }),
    ...(flags['from-config'] === true ? { fromConfig: true } : {}),
  });
  if (!target.success) {
    process.stderr.write(
      'factory: usage: account change (--to <account> | --new <name> [--billing subscription|api_key]) [--from-config] [--confirm <preview>]\n',
    );
    return 2;
  }
  if (flags.confirm !== undefined) {
    const body: ConfirmAccountChangeInput = { target: target.data, preview: flags.confirm };
    const path = '/v1/account-changes/confirm';
    writeState(await api.json<AccountChangeState>('POST', path, { body }));
    return 0;
  }
  const shown = await api.json<AccountChangePreview>('POST', '/v1/account-changes/preview', {
    body: target.data,
  });
  process.stdout.write(
    flags.json === true ? JSON.stringify(shown, null, 2) + '\n' : describeChange(shown, flags),
  );
  return 0;
}

/** `factory account withdraw`: withdraws the pending change, before the restart that applies it. */
export async function accountWithdraw(): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  writeState(
    await api.json<AccountChangeState>('POST', '/v1/account-changes/withdraw', { body: {} }),
  );
  return 0;
}

function writeState(state: AccountChangeState): void {
  process.stdout.write(`${describeAccountChangeState(state) ?? 'No account change is pending.'}\n`);
}

function describeChange(p: AccountChangePreview, flags: ChangeFlags): string {
  const account = (a: AccountChangePreview['to'] | AccountChangePreview['from']) =>
    `${a.name} (${a.harnessId}${a.billing === null ? '' : `, billing ${a.billing}`}; ` +
    `${a.maxConcurrentRuns === null ? 'no limit' : `limit ${String(a.maxConcurrentRuns)}`} on concurrent Harness Runs)`;
  const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const command = [
    'factory account change',
    ...(flags.to === undefined ? [] : [`--to ${quoted(flags.to)}`]),
    ...(flags.new === undefined ? [] : [`--new ${quoted(flags.new)}`]),
    ...(flags.billing === undefined ? [] : [`--billing ${flags.billing}`]),
    ...(flags['from-config'] === true ? ['--from-config'] : []),
    `--confirm ${p.preview}`,
  ].join(' ');
  const none = (lines: string[]) => (lines.length === 0 ? ['  none'] : lines);
  return (
    [
      `From: ${account(p.from)}`,
      ...(p.from.pause === null ? [] : [`  ${describeAccountPause(p.from.pause)}`]),
      `To:   ${p.to.id === null ? 'a new account, ' : ''}${account(p.to)}`,
      'Unfinished Jobs. After the change, each waits until you resume or cancel it:',
      ...none(p.jobs.map((j) => `  ${j.id} (${j.status}) ${j.title}`)),
      "Budgets. Nothing is moved or reset, and an account's Budget stays with that account:",
      ...none(
        p.budgets.map(
          (b) =>
            `  ${describeBudget(b)}${b.unenforceable && b.limits.soft === null && b.limits.hard === null ? '' : b.unenforceable ? '; it would stop new work until you authorize it' : ''}`,
        ),
      ),
      ...(p.openRuns === 0
        ? []
        : [
            `${String(p.openRuns)} Harness Run(s) may still be running: it can't be confirmed until there are none.`,
          ]),
      ACCOUNT_LOGIN_NOTE,
      'It takes effect at the next restart. Until then no Harness Run starts. Confirm exactly this with:',
      `  ${command}`,
    ].join('\n') + '\n'
  );
}

/** How many of the account's concurrent Harness Runs are in use. */
function describePlaces(a: HarnessAccount): string {
  return a.maxConcurrentRuns === null
    ? `${String(a.runsInUse)} Harness Runs, no limit`
    : `${String(a.runsInUse)} of ${String(a.maxConcurrentRuns)} Harness Runs`;
}
