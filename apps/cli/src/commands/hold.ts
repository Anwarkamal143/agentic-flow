import {
  describeRestore,
  ORIGINAL_STOPPED_NOTE,
  type ConfirmOriginalStoppedInput,
  type ReleaseRestoreInput,
  type Restore,
} from '@factory/domain';
import { client } from './job.js';
import { EXIT_NOT_RUNNING } from './lifecycle.js';

/** Checking reads every Artifact, commit and pull request. */
const CHECK_TIMEOUT_MS = 10 * 60_000;

/** `factory hold show`: the hold, and the newest report. */
export async function holdShow(opts: { json: boolean }): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const restore = await api.json<Restore | null>('GET', '/v1/restore');
  if (opts.json) process.stdout.write(JSON.stringify(restore, null, 2) + '\n');
  else if (restore === null) process.stdout.write('This factory was never restored.\n');
  else process.stdout.write(describe(restore));
  return 0;
}

/** `factory hold confirm-original-stopped --expect-version <n>`: then the first checks run. */
export async function holdConfirm(expectedVersion: number): Promise<number> {
  const body: ConfirmOriginalStoppedInput = { expectedVersion };
  return post('/v1/restore/confirm-original-stopped', body, `${ORIGINAL_STOPPED_NOTE}\n`);
}

/** `factory hold check`: runs the read-only checks again. */
export function holdCheck(): Promise<number> {
  return post('/v1/restore/check', {}, '');
}

/** `factory hold release --report <id> --expect-version <n>`. */
export function holdRelease(input: ReleaseRestoreInput): Promise<number> {
  return post(
    '/v1/restore/release',
    input,
    'Restore Hold is released, and nothing has started. Restart the runtime: factory stop, then factory start.\nEvery unfinished Job is still paused: resume each one (factory job resume <job>) or cancel it.\n',
  );
}

async function post(path: string, body: unknown, note: string): Promise<number> {
  const api = client();
  if (api === undefined) return EXIT_NOT_RUNNING;
  const restore = await api.json<Restore>('POST', path, { body, timeoutMs: CHECK_TIMEOUT_MS });
  process.stdout.write(note + describe(restore));
  return 0;
}

function describe(restore: Restore): string {
  const out = [
    describeRestore(restore),
    `  backup:   ${restore.id} (version ${String(restore.version)})`,
  ];
  if (restore.stoppedConfirmedAt === null) {
    out.push(
      `Next, once you know the original is stopped: factory hold confirm-original-stopped --expect-version ${String(restore.version)}`,
      ORIGINAL_STOPPED_NOTE,
    );
    return out.join('\n') + '\n';
  }
  out.push(
    `  original: confirmed stopped by ${restore.stoppedConfirmedBy ?? ''} at ${restore.stoppedConfirmedAt}`,
  );
  if (restore.releasedAt !== null) {
    out.push(`  released: by ${restore.releasedBy ?? ''} at ${restore.releasedAt}`);
  }
  const { report } = restore;
  if (report !== null) out.push(...describeReport(report));
  if (restore.state === 'held') {
    out.push(
      report?.current === true
        ? `To release on this report: factory hold release --report ${report.id} --expect-version ${String(restore.version)}`
        : 'Check again before you release: factory hold check',
    );
  }
  return out.join('\n') + '\n';
}

function describeReport(report: NonNullable<Restore['report']>): string[] {
  const out = [
    `Report ${report.id} of ${report.checkedAt}${report.current ? '' : ' (from before the last restart)'}:`,
  ];
  const list = (title: string, lines: readonly string[]) => {
    if (lines.length > 0) out.push(`    ${title}:`, ...lines.map((l) => `      - ${l}`));
  };
  for (const repo of report.repositories) {
    if (repo.changes.length + repo.problems.length === 0) continue;
    out.push(`  Repository ${repo.name}`);
    list("changed, or can't be checked", [...repo.problems, ...repo.changes]);
  }
  for (const job of report.jobs) {
    out.push(`  Job ${job.jobId} ${job.title} (${job.status}${job.paused ? ', paused' : ''})`);
    list("can't be resumed", job.problems);
    list('changed since the backup', job.changes);
    list('Worktrees lost, with any uncommitted work', job.lostWorktrees);
    if (job.unknownUsageRuns > 0) {
      out.push(`    ${String(job.unknownUsageRuns)} Harness Runs have unknown usage`);
    }
  }
  out.push('  Usage since the backup is unknown. Nothing on GitHub was changed or adopted.');
  return out;
}
