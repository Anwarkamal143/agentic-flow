import { describeRestore, ORIGINAL_STOPPED_NOTE, type Restore } from '@factory/domain';
import { connection } from 'next/server';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { restore, RuntimeUnavailable } from '@/lib/runtime';

/** On every page: the factory is in Restore Hold (ADR-0098). Nothing is shown otherwise. */
export async function RestoreHoldNotice() {
  await connection();
  let current: Restore | null;
  try {
    current = await restore();
  } catch (err) {
    // The page itself says that the runtime is unavailable.
    if (err instanceof RuntimeUnavailable) return null;
    throw err;
  }
  if (current === null || (current.state === 'released' && !current.restartNeeded)) return null;
  return (
    <Card role="status" data-testid="restore-hold" className="mb-4">
      <CardHeader>
        <CardTitle>Restore Hold</CardTitle>
        <CardDescription>{describeRestore(current)}</CardDescription>
      </CardHeader>
    </Card>
  );
}

/** The restore this factory was made by, and the newest report of its checks (ADR-0099). */
export function RestoreCard({ restore: r }: { restore: Restore }) {
  return (
    <Card data-testid="restore">
      <CardHeader>
        <CardTitle>Restored from a backup of {r.backedUpAt}</CardTitle>
        <CardDescription>
          {r.stoppedConfirmedAt === null
            ? `Nobody has confirmed that the original is stopped. ${ORIGINAL_STOPPED_NOTE}`
            : `${r.stoppedConfirmedBy ?? ''} confirmed at ${r.stoppedConfirmedAt} that the original is stopped.`}{' '}
          Decide with <code>factory hold</code>.
        </CardDescription>
      </CardHeader>
      {r.report !== null && (
        <CardContent className="space-y-2 text-sm">
          <p>
            Checked at {r.report.checkedAt}
            {r.state === 'held' && !r.report.current && '. Check again before you release the hold'}
          </p>
          {r.report.repositories.map((repo) => (
            <Lines
              key={repo.repositoryId}
              title={repo.name}
              lines={[...repo.problems, ...repo.changes]}
            />
          ))}
          {r.report.jobs.map((job) => (
            <Lines
              key={job.jobId}
              title={`${job.title} (${job.status})`}
              lines={[
                ...job.problems.map((p) => `Can't be resumed: ${p}`),
                ...job.changes,
                ...job.lostWorktrees.map((path) => `Lost, with any uncommitted work: ${path}`),
                ...(job.unknownUsageRuns === 0
                  ? []
                  : [`${String(job.unknownUsageRuns)} Harness Runs have unknown usage`]),
              ]}
            />
          ))}
        </CardContent>
      )}
    </Card>
  );
}

function Lines({ title, lines }: { title: string; lines: readonly string[] }) {
  return (
    <div>
      <p className="font-medium">{title}</p>
      <ul className="list-disc pl-5">
        {lines.length === 0 && <li>Nothing differs</li>}
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}
