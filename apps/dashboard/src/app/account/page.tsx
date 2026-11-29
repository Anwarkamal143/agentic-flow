import { ACCOUNT_LOGIN_NOTE, describeUsageTotals, type HarnessAccount } from '@factory/domain';
import { connection } from 'next/server';
import { AccountPauseNotice, RuntimeUnavailableNotice } from '@/components/states';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { harnessAccounts, RuntimeUnavailable } from '@/lib/runtime';

export default async function AccountPage() {
  await connection();
  let accounts: HarnessAccount[];
  try {
    accounts = await harnessAccounts();
  } catch (err) {
    if (err instanceof RuntimeUnavailable)
      return <RuntimeUnavailableNotice message={err.message} />;
    throw err;
  }

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Harness Account</h1>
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
    </div>
  );
}
