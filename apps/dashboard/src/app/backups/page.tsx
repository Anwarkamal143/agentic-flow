import {
  BACKUP_WARNINGS,
  describeRetention,
  RETENTION_KEEPS_NOTE,
  VERIFY_NOTE,
  type Backup,
  type Restore,
  type Retention,
} from '@factory/domain';
import { connection } from 'next/server';
import { RestoreCard } from '@/components/restore';
import { RuntimeUnavailableNotice } from '@/components/states';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { backups, restore, retention, RuntimeUnavailable } from '@/lib/runtime';

export default async function BackupsPage() {
  await connection();
  let all: Backup[];
  let restored: Restore | null;
  let kept: Retention;
  try {
    [all, restored, kept] = await Promise.all([backups(), restore(), retention()]);
  } catch (err) {
    if (err instanceof RuntimeUnavailable)
      return <RuntimeUnavailableNotice message={err.message} />;
    throw err;
  }

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Backups</h1>
      {restored !== null && <RestoreCard restore={restored} />}
      <Card data-testid="backups">
        <CardHeader>
          <CardTitle>
            {all.some((b) => b.state === 'succeeded')
              ? 'Every backup, newest first'
              : 'No backup has succeeded'}
          </CardTitle>
          <CardDescription>
            Made with <code>factory backup create &lt;dir&gt;</code> and checked with{' '}
            <code>factory backup verify &lt;dir&gt;</code>. {VERIFY_NOTE}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          {all.map((b) => (
            <p key={b.id} data-testid={`backup-${b.state}`}>
              {b.startedAt}: {b.state}, <code>{b.directory}</code>
              {b.error === null ? '' : ` (${b.error})`}
            </p>
          ))}
          <ul className="list-disc pl-5 pt-2 text-muted-foreground">
            {BACKUP_WARNINGS.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </CardContent>
      </Card>
      <Card data-testid="retention">
        <CardHeader>
          <CardTitle>Retention is {describeRetention(kept)}</CardTitle>
          <CardDescription>
            {RETENTION_KEEPS_NOTE} Preview a period with <code>factory retention preview</code>{' '}
            before you turn it on.
          </CardDescription>
        </CardHeader>
      </Card>
    </div>
  );
}
