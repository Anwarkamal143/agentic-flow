/**
 * Checking a restored factory and releasing its hold (#143; ADR-0083,
 * ADR-0099). A human confirms that the original is stopped, which the factory
 * can't verify, and only then is GitHub read. Releasing is a second decision,
 * on the current report. After it, every unfinished Job is still paused.
 *
 * GitHub is the fake one only.
 */
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createJob,
  createProject,
  declareCommands,
  json,
  post,
  registeredRepo,
  skipPlanApproval,
  waitForJob,
  type EventBody,
  type JobBody,
} from '../support/api.js';
import { startDashboard } from '../support/dashboard.js';
import {
  git,
  initializedHome,
  patchFactoryConfig,
  startRuntime,
  tempDir,
  tinyTsRepo,
  useFakeHarness,
  type RunningRuntime,
  type TestHome,
} from '../support/factory.js';
import { filesUnder } from '../support/files.js';
import { fakeGitHub, type FakeGitHub } from '../support/github.js';
import { factoryGroups, killGroupsOnFinish, waitFor } from '../support/processes.js';
import { makeBackup, restoreInto } from '../support/restore.js';
import { scriptWith, VALID_SCRIPT, validTaskResponse } from '../support/scripts.js';

const FULL_NAME = 'acme/tiny-ts';

interface CheckedJob {
  jobId: string;
  changes: string[];
  problems: string[];
  lostWorktrees: string[];
  unknownUsageRuns: number;
}
interface RestoreBody {
  state: string;
  version: number;
  stoppedConfirmedBy: string | null;
  releasedBy: string | null;
  restartNeeded: boolean;
  report: {
    id: string;
    current: boolean;
    jobs: CheckedJob[];
    repositories: { name: string; changes: string[]; problems: string[] }[];
  } | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const restore = (rt: RunningRuntime) => json<RestoreBody>(rt.request('/v1/restore'));
const audit = (rt: RunningRuntime) =>
  json<{ action: string; actor: string }[]>(rt.request('/v1/restore/audit'));
const text = (lines: readonly string[]) => lines.join('\n');

/** `factory hold <args>`, which must succeed. */
async function hold(home: TestHome, ...args: string[]): Promise<string> {
  const res = await home.cli(['hold', ...args]);
  expect(res.code, res.stderr).toBe(0);
  return res.stdout;
}

async function confirmStopped(rt: RunningRuntime): Promise<string> {
  const { version } = await restore(rt);
  return hold(rt.home, 'confirm-original-stopped', '--expect-version', String(version));
}

async function release(rt: RunningRuntime): Promise<string> {
  const { version, report } = await restore(rt);
  return hold(
    rt.home,
    ...['release', '--report', report?.id ?? '', '--expect-version', String(version)],
  );
}

function checked(body: RestoreBody, jobId: string): CheckedJob {
  const job = body.report?.jobs.find((j) => j.jobId === jobId);
  if (job === undefined) throw new Error(`${jobId} is not in ${JSON.stringify(body.report)}`);
  return job;
}

async function githubFactory(gh: FakeGitHub, script: string) {
  const src = tinyTsRepo();
  git(src, ['remote', 'add', 'origin', gh.addRepository(FULL_NAME, src).remoteUrl]);
  const home = await initializedHome();
  useFakeHarness(home, script);
  patchFactoryConfig(home, {
    github: {
      ...{ token: 'env:GH_ACCESS', apiBaseUrl: gh.url },
      ...{ pollIntervalMs: 250, checksGraceMs: 600_000 },
    },
  });
  const env = { ...gh.gitEnv(), GH_ACCESS: 'fake-gh-access-0123456789' };
  const rt = await startRuntime(home, { env });
  killGroupsOnFinish(rt);
  await createProject(rt, 'demo');
  const added = await home.cli(['repo', 'add', src, '--project', 'demo', '--yes']);
  expect(added.code, added.stderr).toBe(0);
  const [repo] = await json<[{ id: string; projectId: string }]>(rt.request('/v1/repositories'));
  await declareCommands(rt, repo.id);
  await skipPlanApproval(rt, repo.projectId);
  return { rt, home, env, repo };
}

describe('checking and releasing Restore Hold', () => {
  it('reads GitHub only once the original is confirmed stopped, reports what differs, and writes nothing', async () => {
    const gh = await fakeGitHub();
    const pause = join(tempDir(), 'pause');
    const task = validTaskResponse();
    task.steps.unshift({ run: `while [ -f ${pause} ]; do sleep 0.1; done` });
    const original = await githubFactory(gh, scriptWith({}, { 'add-sum': [task] }));
    const waiting = (j: JobBody) => j.status === 'waiting_human';
    const same = await createJob(original.rt, original.repo.id, 'Unchanged');
    await waitForJob(original.rt, same.id, waiting, 25_000);
    const moved = await createJob(original.rt, original.repo.id, 'Pushed to since');
    await waitForJob(original.rt, moved.id, waiting, 25_000);
    writeFileSync(pause, '');
    const running = await createJob(original.rt, original.repo.id, 'Running');
    await waitFor(
      () => factoryGroups(original.home.dir).length === 1,
      20_000,
      `the developer\n${original.rt.output()}`,
    );
    const backup = await makeBackup(original.home);
    expect(await original.rt.stop()).toBe(0);

    // What the original did after the backup: a push, and a whole Job.
    const branch = `factory/${moved.id}/integration`;
    const newer = gh.pushForeignCommit(FULL_NAME, branch, { 'src/new.ts': 'export {};\n' });
    gh.pushForeignCommit(FULL_NAME, 'factory/job_unknown/integration', { 'x.txt': 'x\n' });

    const home = await restoreInto(backup);
    const copy = await startRuntime(home, { env: original.env });
    const calls = gh.requests.length;

    // Nothing is read, checked or released before the human confirms.
    const before = await restore(copy);
    expect(before).toMatchObject({ state: 'held', stoppedConfirmedBy: null, report: null });
    for (const args of [
      ['check'],
      ['release', '--report', 'none', '--expect-version', String(before.version)],
    ]) {
      const refused = await home.cli(['hold', ...args]);
      expect(refused.code, args[0]).toBe(1);
      expect(refused.stderr).toMatch(/confirm.*original.*stopped/i);
    }
    const stale = ['hold', 'confirm-original-stopped', '--expect-version', '99'];
    expect((await home.cli(stale)).code).toBe(1);
    expect(gh.requests.length).toBe(calls);

    const confirmed = await confirmStopped(copy);
    expect(confirmed).toMatch(/can't verify/i);
    expect(await audit(copy)).toMatchObject([
      { action: 'restore.original_stopped_confirmed', actor: 'user:local' },
    ]);
    const body = await restore(copy);
    expect(body).toMatchObject({ state: 'held', stoppedConfirmedBy: 'user:local' });
    expect(body.report?.current).toBe(true);

    expect(checked(body, same.id)).toMatchObject({ changes: [], problems: [] });
    const changed = checked(body, moved.id);
    expect(text(changed.problems)).toContain(newer);
    expect(text(changed.problems)).toContain(branch);
    expect(checked(body, running.id).lostWorktrees).toHaveLength(1);
    expect(checked(body, running.id).unknownUsageRuns).toBeGreaterThan(0);
    expect(text(body.report?.repositories[0]?.changes ?? [])).toContain('factory/job_unknown/');
    const shown = await hold(home, 'show');
    for (const part of [newer, moved.id, running.id, 'job_unknown', 'lost', 'unknown']) {
      expect(shown).toContain(part);
    }
    const page = await (await startDashboard(home)).html('/backups');
    expect(page).toContain(newer);

    // Only reads, and nothing was adopted, fetched or changed.
    const made = gh.requests.slice(calls);
    expect(made.length).toBeGreaterThan(0);
    expect([...new Set(made.map((r) => r.method))]).toEqual(['GET']);
    expect(gh.branchHead(FULL_NAME, branch)).toBe(newer);
    const [repo] = await json<[{ clonePath: string }]>(copy.request('/v1/repositories'));
    expect(() => git(repo.clonePath, ['cat-file', '-e', newer])).toThrow();

    // Released on that report, audited, and still nothing written.
    const released = await release(copy);
    expect(released).toMatch(/restart/i);
    expect(await restore(copy)).toMatchObject({
      ...{ state: 'released', releasedBy: 'user:local', restartNeeded: true },
    });
    expect((await audit(copy)).map((a) => a.action)).toEqual([
      'restore.original_stopped_confirmed',
      'restore.released',
    ]);
    const early = await post(copy, `/v1/jobs/${same.id}/cancel`, { expectedVersion: 0 });
    expect((await json<{ message: string }>(early)).message).toMatch(/restart/i);
    expect(await copy.stop()).toBe(0);

    // After it, every unfinished Job is paused: nothing of it is polled, run or decided.
    const after = await startRuntime(home, { env: original.env });
    expect(await restore(after)).toMatchObject({ state: 'released', restartNeeded: false });
    const jobs = [same.id, moved.id, running.id];
    const history = () =>
      Promise.all(jobs.map((id) => json<EventBody[]>(after.request(`/v1/jobs/${id}/events`)))).then(
        (all) => all.map((events) => events.length),
      );
    const events = await history();
    await sleep(2_500);
    expect(await history()).toEqual(events);
    expect(factoryGroups(home.dir)).toEqual([]);
    for (const id of jobs) {
      const job = await json<JobBody & { pausedByRestore: unknown }>(
        after.request(`/v1/jobs/${id}`),
      );
      expect(job.pausedByRestore, id).not.toBeNull();
      expect((await home.cli(['job', 'show', id])).stdout).toMatch(/paused.*restore/i);
    }
    const items = await json<{ id: string; version: number; subjectRef: string }[]>(
      after.request('/v1/inbox'),
    );
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      const res = await post(after, `/v1/inbox/${item.id}/decide`, {
        ...{ expectedVersion: item.version, subjectRef: item.subjectRef },
        option: 'cancel_job',
      });
      expect(res.status).toBe(409);
      expect((await json<{ error: string }>(res)).error).toBe('job_paused');
    }
    const replan = { expectedVersion: 0, feedback: 'again' };
    expect((await post(after, `/v1/jobs/${running.id}/replan`, replan)).status).toBe(409);
    const writes = gh.requests.slice(calls).filter((r) => r.method !== 'GET');
    expect(writes).toEqual([]);
    // Control: the factory itself works again, and a new Job runs.
    const fresh = await createJob(after, original.repo.id, 'New');
    expect(existsSync(pause)).toBe(true);
    await waitFor(
      () => factoryGroups(home.dir).length === 1,
      20_000,
      `the new Job's developer\n${after.output()}`,
    );
    expect((await json<JobBody>(after.request(`/v1/jobs/${fresh.id}`))).status).toBe('active');
  }, 120_000);

  it('needs the checks to run again after a restart, and refuses an old report', async () => {
    const home = await initializedHome();
    useFakeHarness(home, VALID_SCRIPT);
    const original = await startRuntime(home);
    await registeredRepo(original);
    const restored = await restoreInto(await makeBackup(home));
    expect(await original.stop()).toBe(0);
    const first = await startRuntime(restored);
    await confirmStopped(first);
    const old = (await restore(first)).report;
    expect(await first.stop()).toBe(0);

    const second = await startRuntime(restored);
    const held = await restore(second);
    expect(held).toMatchObject({ state: 'held', stoppedConfirmedBy: 'user:local' });
    expect(held.report).toMatchObject({ id: old?.id, current: false });
    const refuse = async () => {
      const { version } = await restore(second);
      const args = ['--report', old?.id ?? '', '--expect-version', String(version)];
      const res = await restored.cli(['hold', 'release', ...args]);
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/not the report of the newest checks/);
    };
    await refuse();
    await hold(restored, 'check');
    await refuse(); // the new report isn't the one named
    await release(second);
    expect(await restore(second)).toMatchObject({ state: 'released' });
    expect((await restored.cli(['hold', 'check'])).code).toBe(1);
  });

  it('reports a damaged Artifact, a missing commit and an unreachable GitHub, and blocks those Jobs', async () => {
    const gh = await fakeGitHub();
    const original = await githubFactory(gh, VALID_SCRIPT);
    const job = await createJob(original.rt, original.repo.id);
    await waitForJob(original.rt, job.id, (j) => j.status === 'waiting_human', 25_000);
    const restored = await restoreInto(await makeBackup(original.home));
    expect(await original.rt.stop()).toBe(0);
    const copy = await startRuntime(restored, { env: original.env });
    await confirmStopped(copy);
    expect(checked(await restore(copy), job.id).problems).toEqual([]); // control

    for (let i = 0; i < 20; i++) gh.simulate({ kind: 'server_error', status: 503 });
    const [artifact] = filesUnder(join(restored.dir, 'artifacts'));
    if (artifact === undefined) throw new Error('no Artifact');
    chmodSync(artifact, 0o600);
    writeFileSync(artifact, '{}\n');
    const [{ clonePath }] = await json<[{ clonePath: string }]>(copy.request('/v1/repositories'));
    const [attempt] = await json<[{ headSha: string }]>(
      copy.request(`/v1/jobs/${job.id}/attempts`),
    );
    for (const ref of git(clonePath, ['for-each-ref', '--format=%(refname)'])
      .trim()
      .split('\n')
      .filter((r) => !r.endsWith('/main'))) {
      git(clonePath, ['update-ref', '-d', ref]);
    }
    git(clonePath, ['reflog', 'expire', '--expire=now', '--all']);
    git(clonePath, ['gc', '--quiet', '--prune=now']);

    await hold(restored, 'check');
    const problems = text(checked(await restore(copy), job.id).problems);
    expect(problems).toMatch(/Artifact .* does not match its hash/);
    expect(problems).toContain(attempt.headSha);
    expect(problems).toMatch(/can't be checked.*503/);
  }, 60_000);
});
