import {
  ACCOUNT_LOGIN_NOTE,
  describeUsageTotals,
  type HarnessAccount,
  type SetAccountInput,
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
  if (input.key !== 'name') {
    process.stderr.write(`factory: unknown account setting '${input.key}' (settings: name)\n`);
    return 2;
  }
  const body: SetAccountInput = {
    key: input.key,
    value: input.value,
    ...(input.expectVersion === undefined ? {} : { expectedVersion: input.expectVersion }),
  };
  const path = `/v1/harness-accounts/${encodeURIComponent(id)}/set`;
  const account = await api.json<HarnessAccount>('POST', path, { body });
  process.stdout.write(
    `Harness Account ${account.id}: ${input.key} = ${input.value} (version ${String(account.version)})\n`,
  );
  return 0;
}
