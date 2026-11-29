/**
 * Secrets that are already on GitHub (#129, ADR-0080, ADR-0090). The factory
 * says they are exposed and must be rotated, holds approval, the merge and its
 * own pushes, and never rewrites the branch. A human can only check again,
 * which reads the remote's current commits, or cancel the Job. The secrets are
 * generated and fake; GitHub is the fake one (tests/support/github.ts), so
 * nothing here is evidence against the real GitHub.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createJob,
  createProject,
  declareCommands,
  json,
  post,
  skipPlanApproval,
  waitForJob,
  type JobBody,
} from '../support/api.js';
import {
  git,
  initializedHome,
  patchFactoryConfig,
  startRuntime,
  tempDir,
  tinyTsRepo,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import { fakeGitHub } from '../support/github.js';
import { waitFor } from '../support/processes.js';
import {
  scriptWith,
  SUM_SOURCE,
  validReviewResponse,
  validTaskResponse,
} from '../support/scripts.js';
import { fakeGitHubToken, fakePlainValue } from '../support/secrets.js';

const FULL_NAME = 'acme/tiny-ts';
const GH_ACCESS = 'fake-gh-access-0123456789';

interface ItemBody {
  id: string;
  jobId: string;
  taskId: string | null;
  kind: string;
  state: string;
  subjectRef: string;
  version: number;
  question: string;
  why: string;
  options: { id: string }[];
  rebuild: { tasks: { taskId: string; headSha: string | null }[] } | null;
}
interface TaskBody {
  id: string;
  kind: string;
  state: string;
  blocker: { reason: string } | null;
}
interface AttemptBody {
  taskId: string;
  cause: string;
  state: string;
  headSha: string | null;
}
interface ScanBody {
  purpose: string;
  status: string;
  headSha: string;
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${what}: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Starts a Job whose commits hold `value`, if given: it is not marked secret yet. */
async function start(value?: string) {
  const task = validTaskResponse();
  if (value !== undefined) {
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
  const review = validReviewResponse();
  useFakeHarness(
    home,
    scriptWith({}, { 'add-sum': [task] }, { 'add-sum': [review], integration: [review, review] }),
  );
  patchFactoryConfig(home, {
    github: { token: 'env:GH_ACCESS', apiBaseUrl: gh.url, pollIntervalMs: 250, checksGraceMs: 0 },
  });
  const env = {
    ...gh.gitEnv(),
    GH_ACCESS,
    ...(value === undefined ? {} : { PAYMENTS_DSN: value }),
  };
  const rt = await startRuntime(home, { env });
  await createProject(rt, 'demo');
  const added = await rt.home.cli([
    ...['repo', 'add', source, '--project', 'demo', '--yes'],
    ...['--merge-policy', 'human_approval'],
  ]);
  expect(added.code, added.stderr).toBe(0);
  const [repo] = await json<[{ id: string; projectId: string; clonePath: string }]>(
    rt.request('/v1/repositories'),
  );
  await declareCommands(rt, repo.id);
  await skipPlanApproval(rt, repo.projectId);
  const { id: jobId } = await createJob(rt, repo.id);
  return { gh, remote, home, env, rt, repo, jobId, branch: `factory/${jobId}/integration` };
}

const itemsOf = async (rt: RunningRuntime, jobId: string) =>
  (await json<ItemBody[]>(rt.request('/v1/inbox'))).filter((i) => i.jobId === jobId);

const openItem = (rt: RunningRuntime, jobId: string, option: string) =>
  until(
    async () =>
      (await itemsOf(rt, jobId)).find((i) => i.options.some((o) => o.id === option)) ?? null,
    (i) => i !== null,
    `an item offering ${option} (${rt.output().slice(-500)})`,
  ).then((i) => i as ItemBody);

const decide = (rt: RunningRuntime, item: ItemBody, option: string) =>
  post(rt, `/v1/inbox/${item.id}/decide`, {
    expectedVersion: item.version,
    subjectRef: item.subjectRef,
    option,
  });

const integrationTask = async (rt: RunningRuntime, jobId: string) =>
  (await json<TaskBody[]>(rt.request(`/v1/jobs/${jobId}/tasks`))).find(
    (t) => t.kind === 'integration',
  );

async function markSecret(rt: RunningRuntime): Promise<void> {
  const names = JSON.stringify(['PAYMENTS_DSN']);
  const marked = await rt.home.cli(['config', 'set', 'redaction.secretVariables', names]);
  expect(marked.code, marked.stderr).toBe(0);
}

function expectExposed(item: ItemBody, place: string) {
  expect(item.question).toContain('rotate');
  expect(item.why).toContain(place);
  expect(item.why).toContain('already exposed');
  expect(item.why).toContain('does not undo the exposure');
  expect(item.why).not.toMatch(/prevent/i);
  expect(item.options.map((o) => o.id)).toEqual(['check_again', 'cancel_job']);
  expect(item.rebuild).toBeNull();
}

describe('secrets already on GitHub (#129)', { timeout: 180_000 }, () => {
  it('in a foreign push: nothing goes on until no commit on the remote holds it', async () => {
    const token = fakeGitHubToken();
    const { gh, remote, rt, jobId, branch } = await start();
    await openItem(rt, jobId, 'cancel_job');
    const clean = gh.branchHead(FULL_NAME, branch) ?? '';
    expect(clean).toMatch(/^[0-9a-f]{40}$/);
    const bad = gh.pushForeignCommit(FULL_NAME, branch, { 'test/leak.txt': `${token}\n` });

    const item = await openItem(rt, jobId, 'check_again');
    expectExposed(item, 'github_token in test/leak.txt:1');
    expect(item.why).not.toContain(token);
    const task = await integrationTask(rt, jobId);
    expect(task).toMatchObject({ state: 'blocked', blocker: { reason: 'secret_exposed' } });
    expect(item.taskId).toBe(task?.id);
    expect((await itemsOf(rt, jobId)).filter((i) => i.kind === 'merge')).toEqual([]);

    // Changing only the newest contents leaves the commit on the remote.
    const tidied = gh.pushForeignCommit(FULL_NAME, branch, { 'test/leak.txt': 'gone\n' });
    const refused = await decide(rt, item, 'check_again');
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('still_exposed');
    const still = await openItem(rt, jobId, 'check_again');
    expect(still.id).toBe(item.id);
    expect(still.version).toBeGreaterThan(item.version);
    expect(still.why).toContain(bad.slice(0, 12));
    // The factory changed nothing on GitHub.
    expect(gh.branchHead(FULL_NAME, branch)).toBe(tidied);
    expect(gh.pullRequests(FULL_NAME).map((p) => [p.state, p.merged])).toEqual([['open', false]]);

    // The human takes the commits off the branch.
    git(remote.bareDir, ['update-ref', `refs/heads/${branch}`, clean]);
    expect((await decide(rt, still, 'check_again')).status).toBe(200);
    const merge = await until(
      async () => (await itemsOf(rt, jobId)).find((i) => i.kind === 'merge') ?? null,
      (i) => i !== null,
      'the merge item to be back',
    );
    expect(merge).not.toBeNull();
    expect(gh.branchHead(FULL_NAME, branch)).toBe(clean);
    expect((await integrationTask(rt, jobId))?.state).toBe('approved');
  });

  it('in the pull request the factory pushed, once the rules know it: the merge is held, and a rewrite is scanned', async () => {
    const value = fakePlainValue();
    const { gh, rt, jobId, branch } = await start(value);
    const merge = await openItem(rt, jobId, 'merge');
    const pushed = gh.branchHead(FULL_NAME, branch);
    await markSecret(rt);

    const item = await openItem(rt, jobId, 'check_again');
    expectExposed(item, 'known_secret:PAYMENTS_DSN in test/leak.txt:1');
    expect((await itemsOf(rt, jobId)).filter((i) => i.kind === 'merge')).toEqual([]);
    expect((await decide(rt, merge, 'merge')).status).toBe(409);
    expect((await decide(rt, item, 'check_again')).status).toBe(409);
    // Feedback and a moved base start no work on it, and nothing more is pushed.
    const [pr] = gh.pullRequests(FULL_NAME);
    gh.addComment(FULL_NAME, pr?.number ?? 0, { user: 'octocat', body: '/factory tidy up' });
    gh.moveBase(FULL_NAME, { 'OTHER.md': 'moved\n' });
    await new Promise((r) => setTimeout(r, 1_500));
    const attempts = await json<AttemptBody[]>(rt.request(`/v1/jobs/${jobId}/attempts`));
    expect(attempts.map((a) => a.cause)).toEqual(['initial', 'merge']);
    expect(gh.branchHead(FULL_NAME, branch)).toBe(pushed);
    expect(gh.pullRequests(FULL_NAME)[0]?.merged).toBe(false);

    // The human rewrites the branch on GitHub: a human adopts the rewrite, and it is scanned.
    const rewritten = gh.forcePushForeignCommit(FULL_NAME, branch, { 'src/math.ts': SUM_SOURCE });
    const adopt = await openItem(rt, jobId, 'adopt_rewrite');
    expect((await itemsOf(rt, jobId)).map((i) => i.id)).toEqual([adopt.id]);
    expect((await decide(rt, adopt, 'adopt_rewrite')).status).toBe(200);
    const scans = await until(
      () => json<ScanBody[]>(rt.request(`/v1/jobs/${jobId}/secret-scans`)),
      (all) => all.some((s) => s.headSha === rewritten && s.purpose === 'approval'),
      'the rewritten head to be scanned',
    );
    expect(scans.find((s) => s.headSha === rewritten)?.status).toBe('passed');
  });

  it('stays exposed after the secret is rotated and the runtime restarts, until its commits are gone', async () => {
    const { gh, home, env, rt, jobId } = await start(fakePlainValue());
    await openItem(rt, jobId, 'merge');
    await markSecret(rt);
    await openItem(rt, jobId, 'check_again');
    expect(await rt.stop()).toBe(0);

    // Rotated, as the item asks: the factory no longer knows the old value.
    const again = await startRuntime(home, { env: { ...env, PAYMENTS_DSN: fakePlainValue() } });
    const item = await openItem(again, jobId, 'check_again');
    const refused = await decide(again, item, 'check_again');
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('still_exposed');
    expect((await itemsOf(again, jobId)).filter((i) => i.kind === 'merge')).toEqual([]);
    expect(gh.pullRequests(FULL_NAME)[0]?.merged).toBe(false);
  });

  it('holds the merge after a crash between recording the scan and holding it', async () => {
    const { home, env, rt, jobId } = await start(fakePlainValue());
    await openItem(rt, jobId, 'merge');
    expect(await rt.stop()).toBe(0);
    const crashing = await startRuntime(home, {
      env: { ...env, FACTORY_TEST_CRASH_AT: 'secret_scan.after_published' },
    });
    await markSecret(crashing);
    expect(await crashing.exited).toBeNull(); // killed

    const again = await startRuntime(home, { env });
    const scans = await json<ScanBody[]>(again.request(`/v1/jobs/${jobId}/secret-scans`));
    expect(scans.at(-1)).toMatchObject({ purpose: 'published', status: 'found' }); // control
    expectExposed(
      await openItem(again, jobId, 'check_again'),
      'known_secret:PAYMENTS_DSN in test/leak.txt:1',
    );
    expect((await itemsOf(again, jobId)).filter((i) => i.kind === 'merge')).toEqual([]);
  });

  it('does not take history that a foreign merge of the newer base brings in for a secret of the Job', async () => {
    const token = fakeGitHubToken();
    const { gh, remote, rt, jobId, branch } = await start();
    await openItem(rt, jobId, 'merge');
    // As GitHub's "Update branch" does: main moves, and is merged into the branch. Both appear
    // at once, so the factory has fetched neither.
    const dir = tempDir('factory-update-branch-');
    git(dir, ['clone', '-q', remote.bareDir, 'work']);
    const work = join(dir, 'work');
    writeFileSync(join(work, 'old-fixture.txt'), `${token}\n`);
    git(work, ['checkout', '-q', 'main']);
    git(work, ['add', '-A']);
    git(work, ['commit', '-qm', 'A secret that is already in the base']);
    git(work, ['checkout', '-q', branch]);
    git(work, ['merge', '-q', '--no-ff', '-m', 'Update branch', 'main']);
    const merged = git(work, ['rev-parse', 'HEAD']).trim();
    git(work, ['push', '-q', '--atomic', 'origin', 'main', branch]);
    expect(gh.branchHead(FULL_NAME, branch)).toBe(merged); // control

    const scans = await until(
      () => json<ScanBody[]>(rt.request(`/v1/jobs/${jobId}/secret-scans`)),
      (all) => all.some((s) => s.headSha === merged),
      'the merged head to be scanned',
    );
    expect(scans.filter((s) => s.headSha === merged).map((s) => s.status)).not.toContain('found');
    expect((await itemsOf(rt, jobId)).flatMap((i) => i.options.map((o) => o.id))).not.toContain(
      'check_again',
    );
  });

  it('is never merged, even after a human approved the merge', async () => {
    const value = fakePlainValue();
    const { gh, rt, jobId } = await start(value);
    const merge = await openItem(rt, jobId, 'merge');
    // The poller's read of the PR is held first, so only the merger can notice; then the merger's.
    const reads = () =>
      gh.requests.filter((r) => /\/pulls\/\d+$/.test(r.path) && r.status === undefined);
    const hold = (n: number) => {
      let release: () => void = () => undefined;
      gh.simulate(
        { kind: 'held', release: new Promise<void>((resolve) => (release = resolve)) },
        { path: /\/pulls\/\d+$/ },
      );
      return {
        release: () => {
          release();
        },
        held: () => waitFor(() => reads().length >= n, 60_000, `held read ${String(n)}`),
      };
    };
    const poll = hold(1);
    await poll.held();
    const merging = hold(2);
    expect((await decide(rt, merge, 'merge')).status).toBe(200);
    await merging.held();
    await markSecret(rt);
    merging.release();

    const item = await openItem(rt, jobId, 'check_again');
    expectExposed(item, 'known_secret:PAYMENTS_DSN in test/leak.txt:1');
    poll.release();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(gh.requests.filter((r) => r.path.endsWith('/merge'))).toEqual([]);
    expect(gh.pullRequests(FULL_NAME)[0]?.merged).toBe(false);
    const job = await json<JobBody>(rt.request(`/v1/jobs/${jobId}`));
    expect(job.status).toBe('waiting_human');
  });

  it('a rebuild becomes an exposure when the secret reached the remote meanwhile', async () => {
    const value = fakePlainValue();
    const { gh, remote, rt, repo, jobId, branch } = await start(value);
    // Nothing is on the remote yet: the first push is held below.
    expect(gh.branchHead(FULL_NAME, branch)).toBeUndefined();
    let release: () => void = () => undefined;
    gh.simulate(
      { kind: 'held', release: new Promise<void>((resolve) => (release = resolve)) },
      { path: /\/pulls$/ },
    );
    await waitFor(
      () => gh.requests.some((r) => /\/pulls\?/.test(r.path)),
      60_000,
      'the pull request lookup',
    );
    await markSecret(rt);
    release();
    const item = await openItem(rt, jobId, 'rebuild');
    const job = await waitForJob(rt, jobId, (j) => j.status === 'waiting_human', 60_000);
    expect(job.status).toBe('waiting_human');
    const head = (await json<AttemptBody[]>(rt.request(`/v1/jobs/${jobId}/attempts`))).at(-1);
    git(repo.clonePath, [
      'push',
      '-q',
      remote.bareDir,
      `${head?.headSha ?? ''}:refs/heads/${branch}`,
    ]);

    const refused = await post(rt, `/v1/inbox/${item.id}/decide`, {
      expectedVersion: item.version,
      subjectRef: item.subjectRef,
      option: 'rebuild',
      heads: Object.fromEntries(
        (item.rebuild?.tasks ?? []).map((t) => [t.taskId, t.headSha ?? 'none']),
      ),
    });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('already_published');
    const exposed = await openItem(rt, jobId, 'check_again');
    expectExposed(exposed, 'known_secret:PAYMENTS_DSN in test/leak.txt:1');
    expect((await itemsOf(rt, jobId)).map((i) => i.id)).toEqual([exposed.id]);
    expect(gh.branchHead(FULL_NAME, branch)).toBe(head?.headSha);
  });
});
