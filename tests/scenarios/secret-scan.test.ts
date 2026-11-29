/**
 * E7: the secret-scan Gate (#126, ADR-0080, ADR-0088). A secret in any commit a
 * Job adds, even one deleted later, blocks approval and every factory push.
 * History already in the fetched base doesn't count. Only the rule and the
 * place are shown, never the value. The secrets are generated and fake; GitHub
 * is the fake one, so nothing here is evidence against the real GitHub.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addRepository,
  createJob,
  createProject,
  declareCommands,
  json,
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
  tinyTsRepo,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import { filesUnder } from '../support/files.js';
import { fakeGitHub } from '../support/github.js';
import { waitFor } from '../support/processes.js';
import { scriptWith, validReviewResponse, validTaskResponse } from '../support/scripts.js';
import { fakeGitHubToken, fakePlainValue } from '../support/secrets.js';

interface ScanBody {
  taskId: string;
  attemptId: string | null;
  purpose: string;
  headSha: string;
  baseSha: string;
  remoteBaseSha: string | null;
  rulesVersion: string;
  status: string;
  matches: {
    rule: string;
    commit: string;
    where: string;
    path: string | null;
    line: number | null;
  }[];
  error: string | null;
}
interface TaskBody {
  id: string;
  key: string;
  kind: string;
  state: string;
  blocker: { reason: string; detail: string } | null;
}
interface AttemptBody {
  id: string;
  taskId: string;
  n: number;
  cause: string;
  state: string;
  exitReason: string | null;
  headSha: string | null;
  baseSha: string;
  findings: { rule: string | null; problem: string }[];
}
interface ItemBody {
  id: string;
  jobId: string;
  taskId: string | null;
  kind: string;
  state: string;
  why: string;
  version: number;
  options: { id: string }[];
}

const scansOf = (rt: RunningRuntime, jobId: string) =>
  json<ScanBody[]>(rt.request(`/v1/jobs/${jobId}/secret-scans`));
const tasksOf = (rt: RunningRuntime, jobId: string) =>
  json<TaskBody[]>(rt.request(`/v1/jobs/${jobId}/tasks`));
const attemptsOf = (rt: RunningRuntime, jobId: string) =>
  json<AttemptBody[]>(rt.request(`/v1/jobs/${jobId}/attempts`));
const blockersOf = async (rt: RunningRuntime, jobId: string) =>
  (await json<ItemBody[]>(rt.request('/v1/inbox'))).filter(
    (i) => i.kind === 'blocker' && i.jobId === jobId,
  );

/** A Job whose developer also runs `steps` once its work is committed. */
async function runWith(
  steps: Record<string, unknown>[],
  opts: { seed?: (source: string) => void } = {},
) {
  const task = validTaskResponse();
  task.steps.push(...steps);
  const home = await initializedHome();
  useFakeHarness(
    home,
    scriptWith({}, { 'add-sum': [task] }, { 'add-sum': [validReviewResponse()] }),
  );
  const rt = await startRuntime(home);
  await createProject(rt, 'demo');
  const source = tinyTsRepo();
  opts.seed?.(source);
  await addRepository(rt, source);
  const [repo] = await json<[{ id: string; projectId: string }]>(rt.request('/v1/repositories'));
  await declareCommands(rt, repo.id);
  await skipPlanApproval(rt, repo.projectId);
  const created = await createJob(rt, repo.id);
  const job = await waitForJob(rt, created.id, (j) => j.status !== 'active', 20_000);
  return { rt, job };
}

describe('E7: before approval', { timeout: 60_000 }, () => {
  it('a secret deleted by a later commit still blocks the Task, and its value is shown nowhere', async () => {
    const token = fakeGitHubToken();
    const { rt, job } = await runWith([
      { write: { path: 'test/leak.txt', content: `one\ntoken = ${token}\n` } },
      { commit: 'Add a file' },
      { run: 'git rm -q test/leak.txt && git commit -qm "Remove it"' },
    ]);
    expect(job.status, rt.output()).toBe('waiting_human');
    const [task] = await tasksOf(rt, job.id);
    const [attempt, ...more] = await attemptsOf(rt, job.id);
    expect(more).toEqual([]); // no Rework: it can't remove a secret from history
    expect(attempt).toMatchObject({ state: 'failed', exitReason: 'secret_found' });
    expect(task).toMatchObject({ state: 'blocked', blocker: { reason: 'secret_found' } });
    // Neither verification nor the review ran on it.
    expect(await json<unknown[]>(rt.request(`/v1/jobs/${job.id}/reviews`))).toEqual([]);

    const [scan, ...others] = await scansOf(rt, job.id);
    expect(others).toEqual([]);
    expect(scan).toMatchObject({
      taskId: task?.id,
      attemptId: attempt?.id,
      purpose: 'approval',
      status: 'found',
      headSha: attempt?.headSha,
      baseSha: attempt?.baseSha,
      matches: [{ rule: 'github_token', where: 'file', path: 'test/leak.txt', line: 2 }],
    });
    expect(scan?.rulesVersion).toMatch(/^1/);
    const place = `github_token in test/leak.txt:2 (commit ${scan?.matches[0]?.commit.slice(0, 12) ?? ''})`;
    expect(attempt?.findings).toEqual([
      expect.objectContaining({
        rule: 'secret_scan',
        problem: expect.stringContaining(place) as string,
      }),
    ]);

    // One Blocker, owned by the Task, with no way to ignore the match.
    const [item, ...rest] = await blockersOf(rt, job.id);
    expect(rest).toEqual([]);
    expect(item?.taskId).toBe(task?.id);
    expect(item?.why).toContain(place);
    expect(item?.options.map((o) => o.id)).toContain('cancel_job');
    expect(item?.options.map((o) => o.id)).not.toContain('ignore');
    expect(item?.options.map((o) => o.id)).not.toContain('rework');

    const shown = await rt.home.cli(['job', 'show', job.id]);
    expect(shown.stdout).toContain(place);
    const dashboard = await startDashboard(rt.home);
    const page = await (await dashboard.request(`/jobs/${job.id}`)).text();
    expect(page).toContain('test/leak.txt:2');
    const events = await (await rt.request(`/v1/jobs/${job.id}/events?limit=1000`)).text();
    expect(events).toContain('secret_scan.recorded');
    for (const text of [JSON.stringify(scan), JSON.stringify(item), shown.stdout, page, events]) {
      expect(text).not.toContain(token);
    }
    expect(await rt.stop()).toBe(0);
    for (const file of filesUnder(rt.home.dir)) {
      expect(readFileSync(file).includes(token), file).toBe(false);
    }
  });

  it('reads commit messages and file names too', async () => {
    const inMessage = fakeGitHubToken();
    const inName = fakeGitHubToken();
    const { rt, job } = await runWith([
      { write: { path: `test/${inName}.txt`, content: 'nothing here\n' } },
      { commit: `Use ${inMessage}` },
    ]);
    expect(job.status).toBe('waiting_human');
    const [scan] = await scansOf(rt, job.id);
    expect(scan?.matches.map((m) => [m.rule, m.where, m.path])).toEqual([
      ['github_token', 'message', null],
      ['github_token', 'file_name', null],
    ]);
    expect(JSON.stringify(scan)).not.toContain(inName);
  });

  it('a secret already in the fetched base does not block, even in a file the Job changes', async () => {
    const token = fakeGitHubToken();
    const { rt, job } = await runWith(
      [{ run: 'echo "another line" >> test/fixture.txt' }, { commit: 'Change the fixture' }],
      {
        seed: (source) => {
          writeFileSync(join(source, 'test/fixture.txt'), `token = ${token}\n`);
          git(source, ['add', '-A']);
          git(source, ['commit', '-qm', 'An old fixture']);
        },
      },
    );
    expect(job.status, rt.output()).toBe('completed');
    const scans = await scansOf(rt, job.id);
    expect(scans.length).toBeGreaterThan(0);
    expect(scans.every((s) => s.status === 'passed' && s.matches.length === 0)).toBe(true);
  });

  it('a moved remote-tracking branch does not hide a secret', async () => {
    const token = fakeGitHubToken();
    const { rt, job } = await runWith([
      { write: { path: 'test/leak.txt', content: `${token}\n` } },
      { commit: 'Add a file' },
      { run: 'git update-ref refs/remotes/origin/main HEAD' },
    ]);
    expect(job.status).toBe('waiting_human');
    expect((await tasksOf(rt, job.id))[0]?.blocker?.reason).toBe('secret_found');
  });

  it("a scan that can't finish never passes, and scanning again runs no Harness", async () => {
    // The agent deletes an object of its own history, so the scan can't read it.
    const { rt, job } = await runWith([
      { write: { path: 'test/lost.txt', content: 'lost\n' } },
      { commit: 'Add a file' },
      {
        run:
          'id=$(git rev-parse HEAD:test/lost.txt); git rm -q test/lost.txt; git commit -qm "Remove it"; ' +
          'file="$(git rev-parse --git-common-dir)/objects/$(echo $id | cut -c1-2)/$(echo $id | cut -c3-)"; ' +
          'mv "$file" "$file.moved"',
      },
    ]);
    expect(job.status).toBe('waiting_human');
    const [task] = await tasksOf(rt, job.id);
    expect(task).toMatchObject({ state: 'blocked', blocker: { reason: 'secret_scan_failed' } });
    const [scan] = await scansOf(rt, job.id);
    expect(scan).toMatchObject({ status: 'failed', matches: [] });
    expect(scan?.error).toMatch(/missing/);
    const [item] = await blockersOf(rt, job.id);
    expect(item?.options.map((o) => o.id)).toEqual(['rescan', 'cancel_job']);

    // The object is back: only the factory's own checks run again.
    const [repo] = await json<[{ clonePath: string }]>(rt.request('/v1/repositories'));
    const [moved] = filesUnder(join(repo.clonePath, '.git/objects')).filter((f) =>
      f.endsWith('.moved'),
    );
    writeFileSync((moved ?? '').replace(/\.moved$/, ''), readFileSync(moved ?? ''));
    const decided = await rt.home.cli([
      'inbox',
      'decide',
      item?.id ?? '',
      'rescan',
      '--expect-version',
      String(item?.version),
    ]);
    expect(decided.code, decided.stderr).toBe(0);
    const done = await waitForJob(rt, job.id, (j) => j.status === 'completed', 20_000);
    expect(done.status).toBe('completed');
    const attempts = (await attemptsOf(rt, job.id)).filter((a) => a.taskId === task?.id);
    expect(attempts.map((a) => [a.n, a.cause, a.state])).toEqual([
      [1, 'initial', 'failed'],
      [2, 'rescan', 'passed'],
    ]);
    const events = await json<EventBody[]>(rt.request(`/v1/jobs/${job.id}/events?limit=1000`));
    const developerRuns = events.filter(
      (e) => e.type === 'harness_run.started' && e.payload['role'] === 'developer',
    );
    expect(developerRuns).toHaveLength(1);
  });
});

const FULL_NAME = 'acme/tiny-ts';
const GH_ACCESS = 'fake-gh-access-0123456789';

/** A Job on the fake GitHub whose developer writes `value`, which is not marked secret yet. */
async function startWithGitHub(
  value: string,
  opts: { integration?: Record<string, unknown>[]; reviews?: Record<string, unknown>[] } = {},
) {
  const task = validTaskResponse();
  if (opts.integration === undefined) {
    task.steps.push(
      { write: { path: 'test/leak.txt', content: `dsn = ${value}\n` } },
      { commit: 'Add a file' },
    );
  }
  const gh = await fakeGitHub();
  const source = tinyTsRepo();
  const remote = gh.addRepository(FULL_NAME, source);
  git(source, ['remote', 'add', 'origin', remote.remoteUrl]);
  const home = await initializedHome();
  useFakeHarness(
    home,
    scriptWith(
      {},
      {
        'add-sum': [task],
        ...(opts.integration === undefined ? {} : { integration: opts.integration }),
      },
      {
        'add-sum': [validReviewResponse()],
        ...(opts.reviews === undefined ? {} : { integration: opts.reviews }),
      },
    ),
  );
  patchFactoryConfig(home, {
    github: { token: 'env:GH_ACCESS', apiBaseUrl: gh.url, pollIntervalMs: 250, checksGraceMs: 0 },
  });
  const rt = await startRuntime(home, {
    env: { ...gh.gitEnv(), GH_ACCESS, PAYMENTS_DSN: value },
  });
  await createProject(rt, 'demo');
  await addRepository(rt, source);
  const [repo] = await json<[{ id: string; projectId: string; clonePath: string }]>(
    rt.request('/v1/repositories'),
  );
  await declareCommands(rt, repo.id);
  await skipPlanApproval(rt, repo.projectId);
  return { gh, rt, repo };
}

async function markSecret(rt: RunningRuntime): Promise<void> {
  const names = JSON.stringify(['PAYMENTS_DSN']);
  const marked = await rt.home.cli(['config', 'set', 'redaction.secretVariables', names]);
  expect(marked.code, marked.stderr).toBe(0);
}

/** Holds the next GitHub request to `path` until `release` is called. */
function hold(gh: Awaited<ReturnType<typeof fakeGitHub>>, path: RegExp): () => void {
  let release: () => void = () => undefined;
  gh.simulate(
    { kind: 'held', release: new Promise<void>((resolve) => (release = resolve)) },
    { path },
  );
  return () => {
    release();
  };
}

describe('E7: before a push', { timeout: 120_000 }, () => {
  it('rules changed since approval are applied before the first push, and nothing is pushed', async () => {
    const value = fakePlainValue();
    const { gh, rt, repo } = await startWithGitHub(value);
    // The PR lookup right before the push is held; the variable is marked meanwhile.
    const release = hold(gh, /\/pulls$/);
    const created = await createJob(rt, repo.id);
    const lookups = () => gh.requests.filter((r) => /\/pulls\?/.test(r.path));
    await waitFor(() => lookups().length > 0, 60_000, 'the pull request lookup');
    const before = await scansOf(rt, created.id);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((s) => s.status === 'passed')).toBe(true); // control: it was approved
    await markSecret(rt);
    // Control: the lookup is still held, so nothing was pushed before the rules changed.
    expect(lookups().map((r) => r.status)).toEqual([undefined]);
    release();

    const job: JobBody = await waitForJob(rt, created.id, (j) => j.status !== 'active', 60_000);
    expect(job.status, rt.output()).toBe('waiting_human');
    const push = (await scansOf(rt, job.id)).at(-1);
    expect(push).toMatchObject({
      purpose: 'push',
      status: 'found',
      matches: [{ rule: 'known_secret:PAYMENTS_DSN', path: 'test/leak.txt', line: 1 }],
    });
    expect(push?.rulesVersion).not.toBe(before.at(-1)?.rulesVersion);
    expect(gh.branchHead(FULL_NAME, `factory/${job.id}/integration`)).toBeUndefined();
    expect(gh.pullRequests(FULL_NAME)).toEqual([]);
    const [item, ...rest] = await blockersOf(rt, job.id);
    expect(rest).toEqual([]);
    const integration = (await tasksOf(rt, job.id)).find((t) => t.kind === 'integration');
    expect(item?.taskId).toBe(integration?.id);
    expect(item?.why).toContain('known_secret:PAYMENTS_DSN in test/leak.txt:1');
    expect(item?.why).not.toContain(value);
  });

  it('an update to an open pull request is scanned too, and its branch stays as it was', async () => {
    const value = fakePlainValue();
    const review = validReviewResponse();
    const { gh, rt, repo } = await startWithGitHub(value, {
      // The Rework after PR feedback adds the value, slowly enough to hold the next PR read.
      integration: [
        {
          steps: [
            { write: { path: 'test/leak.txt', content: `dsn = ${value}\n` } },
            { commit: 'Rework after PR feedback' },
            { run: 'sleep 1' },
          ],
          result: validTaskResponse().result,
        },
      ],
      reviews: [review],
    });
    const created = await createJob(rt, repo.id);
    const job = await waitForJob(rt, created.id, (j) => j.status !== 'active', 60_000);
    const branch = `factory/${job.id}/integration`;
    const pushed = gh.branchHead(FULL_NAME, branch);
    expect(pushed, rt.output()).toBeDefined(); // control: the first push went through
    const [pr] = gh.pullRequests(FULL_NAME);
    gh.addComment(FULL_NAME, pr?.number ?? 0, { user: 'octocat', body: '/factory add a file' });
    const reworked = async () =>
      (await attemptsOf(rt, job.id)).some((a) => a.cause === 'rework' && a.state === 'running');
    const deadline = Date.now() + 60_000;
    while (!(await reworked())) {
      if (Date.now() > deadline) throw new Error(`no Rework started: ${rt.output()}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    // Nothing polls the PR during the Rework: its next read is the one before the push.
    const release = hold(gh, /\/pulls\/\d+$/);
    const pending = () =>
      gh.requests.filter((r) => /\/pulls\/\d+$/.test(r.path) && r.status === undefined);
    await waitFor(() => pending().length > 0, 60_000, 'the read before the update');
    expect((await scansOf(rt, job.id)).every((s) => s.status === 'passed')).toBe(true); // control
    await markSecret(rt);
    expect(pending()).toHaveLength(1); // control: still held
    release();

    const blocked = await waitForJob(rt, job.id, (j) => j.status === 'waiting_human', 60_000);
    expect(blocked.status).toBe('waiting_human');
    const scan = (await scansOf(rt, job.id)).at(-1);
    expect(scan).toMatchObject({ purpose: 'push', status: 'found' });
    expect((await blockersOf(rt, job.id))[0]?.why).toContain('known_secret:PAYMENTS_DSN');
    expect(gh.branchHead(FULL_NAME, branch)).toBe(pushed);
    expect(gh.comments(FULL_NAME, pr?.number ?? 0).map((c) => c.author)).toEqual(['octocat']);
  });
});
