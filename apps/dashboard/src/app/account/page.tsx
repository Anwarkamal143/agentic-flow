import {
  ACCOUNT_LOGIN_NOTE,
  BUDGET_OVERSHOOT_NOTE,
  describeAccountChangeState,
  describeBudget,
  describeUsageTotals,
  type AccountChangeState,
  type Budget,
  type HarnessAccount,
} from '@factory/domain';
import Link from 'next/link';
import { connection } from 'next/server';
import { AccountPauseNotice, RuntimeUnavailableNotice } from '@/components/states';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { accountChange, budgets, harnessAccounts, RuntimeUnavailable } from '@/lib/runtime';

export default async function AccountPage() {
  await connection();
  let accounts: HarnessAccount[];
  let limits: Budget[];
  let change: AccountChangeState;
  try {
    [accounts, limits, change] = await Promise.all([harnessAccounts(), budgets(), accountChange()]);
  } catch (err) {
    if (err instanceof RuntimeUnavailable)
      return <RuntimeUnavailableNotice message={err.message} />;
    throw err;
  }

  const stopped = describeAccountChangeState(change);
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Harness Account</h1>
      {stopped !== undefined && (
        <p role="status" className="rounded-xl border p-5 text-sm">
          {stopped}
        </p>
      )}
      <AccountPauseNotice accounts={accounts} />
      <p className="text-sm text-muted-foreground">{ACCOUNT_LOGIN_NOTE}</p>
      {accounts.length === 0 && (
        <p className="rounded-xl border p-5 text-sm text-muted-foreground">
          No Harness has been configured.
        </p>
      )}
      {accounts.map((a) => (
        <Card key={a.id} data-testid="harness-account">
          <CardHeader>
            <CardTitle>{a.name}</CardTitle>
            <CardDescription>
              {a.active ? 'Active' : 'Not active'}: {a.harnessId}
              {a.billing === null ? '' : `, billing ${a.billing}`}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            <p>
              {a.maxConcurrentRuns === null
                ? `${String(a.runsInUse)} Harness Runs in use (no limit)`
                : `${String(a.runsInUse)} of ${String(a.maxConcurrentRuns)} Harness Runs in use`}
            </p>
            <p>{describeUsageTotals(a.usage)}</p>
            <p className="font-mono text-xs text-muted-foreground">{a.id}</p>
          </CardContent>
        </Card>
      ))}
      <Card data-testid="budgets">
        <CardHeader>
          <CardTitle>Budgets</CardTitle>
          <CardDescription>{BUDGET_OVERSHOOT_NOTE}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          {limits.length === 0 && <p>No Budgets: nothing is limited.</p>}
          {limits.map((b) => (
            <p key={b.id}>
              {describeBudget(b)}
              {b.approvalId !== null && (
                <>
                  {' '}
                  <Link href={`/inbox/${b.approvalId}`} className="underline">
                    Decide
                  </Link>
                </>
              )}
            </p>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
