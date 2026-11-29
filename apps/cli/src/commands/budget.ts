import {
  BUDGET_OVERSHOOT_NOTE,
  describeBudget,
  SetBudgetInputSchema,
  type Budget,
} from '@factory/domain';
import { client } from './job.js';
import { EXIT_NOT_RUNNING } from './lifecycle.js';

/** `factory budget list`: each Budget and where its current period stands. */
export async function budgetList(opts: { json: boolean }): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const budgets = await api.json<Budget[]>('GET', '/v1/budgets');
  if (opts.json) {
    process.stdout.write(JSON.stringify(budgets, null, 2) + '\n');
    return 0;
  }
  const out =
    budgets.length === 0 ? ['No Budgets: nothing is limited.'] : budgets.flatMap(describe);
  process.stdout.write([...out, BUDGET_OVERSHOOT_NOTE].join('\n') + '\n');
  return 0;
}

function describe(b: Budget): string[] {
  return [
    describeBudget(b),
    `  id: ${b.id} (version ${String(b.version)})`,
    ...(b.approvalId === null ? [] : [`  decide: factory inbox show ${b.approvalId}`]),
  ];
}

export interface BudgetFlags {
  warn?: string | undefined;
  soft?: string | undefined;
  hard?: string | undefined;
  'cancel-on-hard'?: string | undefined;
  'expect-version'?: string | undefined;
}

/** `factory budget set <job|project|account> <subject> <tokens|usd> [limits]`. */
export async function budgetSet(
  [scope, subject, unit]: readonly (string | undefined)[],
  flags: BudgetFlags,
): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const cancel = flags['cancel-on-hard'];
  const limits = Object.fromEntries(
    Object.entries({
      warn: amount(flags.warn),
      soft: amount(flags.soft),
      hard: amount(flags.hard),
      cancelOnHard: cancel === 'true' ? true : cancel === 'false' ? false : cancel,
      expectedVersion: amount(flags['expect-version']),
    }).filter(([, value]) => value !== undefined),
  );
  const body = SetBudgetInputSchema.safeParse({ scope, subject, unit, ...limits });
  if (!body.success || Object.keys(limits).length === 0) {
    process.stderr.write(
      'factory: usage: budget set <job|project|account> <id|name> <tokens|usd> [--warn <n|off>] [--soft <n|off>] [--hard <n|off>] [--cancel-on-hard true|false] [--expect-version <n>]\n',
    );
    return 2;
  }
  const budget = await api.json<Budget>('POST', '/v1/budgets/set', { body: body.data });
  process.stdout.write([...describe(budget), BUDGET_OVERSHOOT_NOTE].join('\n') + '\n');
  return 0;
}

/** A limit: a number, `off` (none), or `undefined` (left as it is). */
function amount(raw: string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  return raw === 'off' ? null : Number(raw);
}
