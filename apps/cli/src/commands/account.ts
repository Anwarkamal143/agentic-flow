import {
  ACCOUNT_LOGIN_NOTE,
  describeAccountPause,
  describeUsageTotals,
  SetAccountInputSchema,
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
    `  runs:     ${describePlaces(a)}`,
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

/** How many of the account's concurrent Harness Runs are in use. */
function describePlaces(a: HarnessAccount): string {
  return a.maxConcurrentRuns === null
    ? `${String(a.runsInUse)} in use, no limit`
    : `${String(a.runsInUse)} of ${String(a.maxConcurrentRuns)} in use`;
}
