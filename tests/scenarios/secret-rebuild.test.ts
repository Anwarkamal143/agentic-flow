/**
 * Rebuilding work that holds a secret (#127, #128, ADR-0080, ADR-0089). Nothing
 * is rebuilt until a human, shown every affected Task and Integration Branch,
 * chooses to, naming the version and the heads they saw. Old commits, Worktrees
 * and results are kept. The secrets are generated and fake; GitHub is the fake
 * one, so nothing here is evidence against the real GitHub.
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addRepository,
  capAttempts,
  createJob,
  createProject,
  declareCommands,
  json,
  post,
  skipPlanApproval,
  waitForJob,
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
import { fakeGitHub } from '../support/github.js';
import { killGroupsOnFinish, waitFor } from '../support/processes.js';
import {
  scriptWith,
  validOutput,
  validReviewResponse,
  validTaskResponse,
} from '../support/scripts.js';
import { fakeGitHubToken, fakePlainValue } from '../support/secrets.js';

const FULL_NAME = 'acme/tiny-ts';
const GH_ACCESS = 'fake-gh-access-0123456789';

interface RebuildBody {
  finding: string;
  tasks: { taskId: string; key: string; headSha: string | null; why: string }[];
  branches: { branch: string; headSha: string | null }[];
}
interface ItemBody {
  id: string;
  jobId: string;
  taskId: string | null;
  kind: string;
  state: string;
  subjectRef: string;
  version: number;
  why: string;
  options: { id: string }[];
  rebuild: RebuildBody | null;
}
interface TaskBody {
  id: string;
  key: string;
  kind: string;
  state: string;
  maxAttempts: number;
  blocker: { reason: string } | null;
}
interface AttemptBody {
  id: string;
  taskId: string;
  n: number;
  cause: string;
  state: string;
  headSha: string | null;
  baseSha: string;
  worktreeId: string;
  packet: {
    context: {
      priorFindings: { rule: string; problem: string }[];
      answers: unknown[];
      guidance: unknown[];
    };
  };
}
interface WorktreeBody {
  id: string;
  path: string;
  branch: string;
  state: string;
}
interface RepoBody {
  id: string;
  projectId: string;
  clonePath: string;
}

const get = <T>(rt: RunningRuntime, path: string) => json<T>(rt.request(path));
const tasksOf = (rt: RunningRuntime, id: string) => get<TaskBody[]>(rt, `/v1/jobs/${id}/tasks`);
const attemptsOf = (rt: RunningRuntime, id: string) =>
  get<AttemptBody[]>(rt, `/v1/jobs/${id}/attempts`);
const worktreesOf = (rt: RunningRuntime, id: string) =>
  get<WorktreeBody[]>(rt, `/v1/jobs/${id}/worktrees`);
const openItems = async (rt: RunningRuntime, id: string) =>
  (await get<ItemBody[]>(rt, '/v1/inbox')).filter((i) => i.jobId === id && i.kind === 'blocker');

async function onlyItem(rt: RunningRuntime, jobId: string): Promise<ItemBody> {
  const [item, ...more] = await openItems(rt, jobId);
  expect(more).toEqual([]);
  if (item === undefined) throw new Error(`no Blocker Approval: ${rt.output()}`);
  return item;
}

const headsOf = (item: ItemBody) =>
  Object.fromEntries((item.rebuild?.tasks ?? []).map((t) => [t.taskId, t.headSha ?? 'none']));

const rebuild = (rt: RunningRuntime, item: ItemBody, heads = headsOf(item)) =>
  post(rt, `/v1/inbox/${item.id}/decide`, {
    expectedVersion: item.version,
    subjectRef: item.subjectRef,
    option: 'rebuild',
    heads,
  });

/** Whether `ref` in `repo` reaches `commit`. */
function reaches(repo: string, ref: string, commit: string): boolean {
  return git(repo, ['rev-list', ref]).split('\n').includes(commit);
}

async function project(rt: RunningRuntime, source: string): Promise<RepoBody> {
  await createProject(rt, 'demo');
  await addRepository(rt, source);
  const [repo] = await get<RepoBody[]>(rt, '/v1/repositories');
  if (repo === undefined) throw new Error('no Repository');
  await declareCommands(rt, repo.id);
  await skipPlanApproval(rt, repo.projectId);
  return repo;
}

async function markSecret(rt: RunningRuntime): Promise<void> {
  const names = JSON.stringify(['PAYMENTS_DSN']);
  const marked = await rt.home.cli(['config', 'set', 'redaction.secretVariables', names]);
  expect(marked.code, marked.stderr).toBe(0);
}

describe('an unapproved Task (#127)', { timeout: 120_000 }, () => {
  /** Blocked on a secret the developer committed and deleted; its next Run would be clean. */
  async function blocked() {
    const token = fakeGitHubToken();
    const leaky = validTaskResponse();
    leaky.steps.push(
      { write: { path: 'test/leak.txt', content: `${token}\n` } },
      { commit: 'Add a file' },
      { run: 'git rm -q test/leak.txt && git commit -qm "Remove it"' },
    );
    const home = await initializedHome();
    useFakeHarness(
      home,
      scriptWith(
        {},
        { 'add-sum': [leaky, validTaskResponse()] },
        { 'add-sum': [validReviewResponse()] },
      ),
    );
    const rt = await startRuntime(home);
    const repo = await project(rt, tinyTsRepo());
    await capAttempts(rt, repo.projectId, 1); // a rebuild that counted as Rework could not run
    const created = await createJob(rt, repo.id);
    const job = await waitForJob(rt, created.id, (j) => j.status !== 'active', 20_000);
    expect(job.status, rt.output()).toBe('waiting_human');
    return { home, rt, repo, jobId: job.id, token };
  }

  it('is rebuilt from its clean base only once a human names what they saw', async () => {
    const { rt, repo, jobId, token } = await blocked();
    const [first] = await attemptsOf(rt, jobId);
    const [old] = await worktreesOf(rt, jobId);
    if (first?.headSha == null || old === undefined) throw new Error('no first Attempt');
    const item = await onlyItem(rt, jobId);
    expect(item.options.map((o) => o.id)).toEqual(['rebuild', 'cancel_job']);
    expect(item.rebuild).toMatchObject({
      finding: expect.stringContaining('github_token in test/leak.txt:1') as string,
      tasks: [{ key: 'add-sum', headSha: first.headSha, why: 'contains' }],
      branches: [],
    });
    const shown = await rt.home.cli(['inbox', 'show', item.id]);
    expect(shown.stdout).toContain('add-sum');
    expect(shown.stdout).toContain(`--head ${first.taskId}=${first.headSha}`);
    const dashboard = await startDashboard(rt.home);
    const page = await (await dashboard.request(`/inbox/${item.id}`)).text();
    expect(page).toContain(first.headSha);

    // Refused: no heads, another head, an old version. Nothing starts.
    const without = {
      expectedVersion: item.version,
      subjectRef: item.subjectRef,
      option: 'rebuild',
    };
    expect((await post(rt, `/v1/inbox/${item.id}/decide`, without)).status).toBe(400);
    const other = await rebuild(rt, item, { [first.taskId]: first.baseSha });
    expect(other.status).toBe(409);
    expect(await other.text()).toContain('stale_rebuild');
    const oldVersion = await rebuild(rt, { ...item, version: item.version + 1 });
    expect(oldVersion.status).toBe(409);
    expect(await attemptsOf(rt, jobId)).toHaveLength(1);

    const uncommitted = join(old.path, 'uncommitted.txt');
    writeFileSync(uncommitted, 'kept\n');
    const decided = await rt.home.cli([
      ...['inbox', 'decide', item.id, 'rebuild'],
      ...['--expect-version', String(item.version)],
      ...['--head', `${first.taskId}=${first.headSha}`],
    ]);
    expect(decided.code, decided.stderr).toBe(0);
    const done = await waitForJob(rt, jobId, (j) => j.status === 'completed', 30_000);
    expect(done.status, rt.output()).toBe('completed');

    const attempts = (await attemptsOf(rt, jobId)).filter((a) => a.taskId === first.taskId);
    expect(attempts.map((a) => [a.n, a.cause, a.state])).toEqual([
      [1, 'initial', 'failed'],
      [2, 'rebuild', 'passed'],
    ]);
    const second = attempts[1];
    if (second?.headSha == null) throw new Error('no rebuilt head');
    // From the clean base, in a new Worktree, with only the redacted Finding.
    expect(second.baseSha).toBe(first.baseSha);
    expect(reaches(repo.clonePath, second.headSha, first.headSha)).toBe(false);
    expect(git(repo.clonePath, ['log', '-p', '--format=%B', second.headSha])).not.toContain(token);
    expect(second.worktreeId).not.toBe(first.worktreeId);
    expect(second.packet.context).toMatchObject({ answers: [], guidance: [] });
    expect(second.packet.context.priorFindings).toEqual([
      expect.objectContaining({
        rule: 'secret_scan',
        problem: expect.stringContaining('github_token in test/leak.txt:1') as string,
      }),
    ]);
    expect(JSON.stringify(second.packet)).not.toContain(token);

    // The old work is kept, and is under no branch.
    const quarantine = `refs/factory/quarantine/${first.id}`;
    expect(git(repo.clonePath, ['rev-parse', quarantine]).trim()).toBe(first.headSha);
    expect(
      git(repo.clonePath, ['for-each-ref', '--contains', first.headSha, 'refs/heads']).trim(),
    ).toBe('');
    expect((await worktreesOf(rt, jobId)).find((w) => w.id === old.id)?.state).toBe('quarantined');
    expect(existsSync(uncommitted)).toBe(true);
    const audit = await get<{ action: string; actor: string }[]>(rt, `/v1/jobs/${jobId}/audit`);
    expect(audit.map((a) => [a.action, a.actor])).toContainEqual([
      'secret_rebuild.approved',
      'user:local',
    ]);
  });

  it('survives a crash during the rebuild: nothing is lost, and only one new Attempt runs', async () => {
    const { home, rt, repo, jobId } = await blocked();
    const [first] = await attemptsOf(rt, jobId);
    const [old] = await worktreesOf(rt, jobId);
    if (first?.headSha == null || old === undefined) throw new Error('no first Attempt');
    const item = await onlyItem(rt, jobId);
    expect(await rt.stop()).toBe(0);

    const crashing = await startRuntime(home, {
      env: { FACTORY_TEST_CRASH_AT: 'rebuild.after_worktree' },
    });
    expect((await rebuild(crashing, item)).status).toBe(200);
    expect(await crashing.exited).toBeNull(); // killed

    const again = await startRuntime(home);
    const done = await waitForJob(again, jobId, (j) => j.status === 'completed', 30_000);
    expect(done.status, again.output()).toBe('completed');
    const attempts = (await attemptsOf(again, jobId)).filter((a) => a.taskId === first.taskId);
    expect(attempts.map((a) => [a.n, a.cause, a.state])).toEqual([
      [1, 'initial', 'failed'],
      [2, 'rebuild', 'passed'],
    ]);
    const quarantine = `refs/factory/quarantine/${first.id}`;
    expect(git(repo.clonePath, ['rev-parse', quarantine]).trim()).toBe(first.headSha);
    expect(reaches(repo.clonePath, attempts[1]?.headSha ?? '', first.headSha)).toBe(false);
    expect(existsSync(old.path)).toBe(true);
  });
});

/** A Plan Task that writes `test/<key>.txt`. */
function planTask(key: string, dependsOn: string[] = []) {
  const [base] = (validOutput('planning') as { tasks: Record<string, unknown>[] }).tasks;
  return {
    ...structuredClone(base),
    key,
    title: `Write ${key}`,
    scope: { writable: [`test/${key}.txt`], forbidden: [] },
    dependsOn,
    acceptance: ['AC-01'],
    verification: [
      { key: 'test', command: 'exists', args: [`test/${key}.txt`], criteria: ['AC-01'] },
    ],
  };
}

function writes(key: string, content: string, more: Record<string, unknown>[] = []) {
  return {
    ...validTaskResponse(),
    steps: [
      { write: { path: `test/${key}.txt`, content: `${content}\n` } },
      { commit: `Write ${key}` },
      ...more,
    ],
  };
}

describe('approved work that was not pushed (#128)', { timeout: 180_000 }, () => {
  it('rebuilds the Task that has the secret and its dependents in order, and nothing else', async () => {
    const value = fakePlainValue();
    const marker = tempDir('factory-rebuild-');
    const wait = {
      run: `touch ${marker}/started; while [ ! -e ${marker}/go ]; do sleep 0.1; done`,
    };
    const home = await initializedHome();
    const tasks = [planTask('a'), planTask('b', ['a']), planTask('c')];
    useFakeHarness(
      home,
      scriptWith(
        { planning: [{ output: { tasks } }] },
        {
          a: [writes('a', value), writes('a', 'clean')],
          b: [writes('b', 'one', [wait]), writes('b', 'two')],
          c: [writes('c', 'c')],
        },
        {
          a: [validReviewResponse(), validReviewResponse()],
          b: [validReviewResponse()],
          c: [validReviewResponse()],
          integration: [validReviewResponse()],
        },
      ),
    );
    const rt = await startRuntime(home, { env: { PAYMENTS_DSN: value } });
    killGroupsOnFinish(rt);
    const repo = await project(rt, tinyTsRepo());
    const created = await createJob(rt, repo.id);
    // `a` is approved with the value; it is marked secret while `b` runs on top of it.
    await waitFor(() => filesUnder(marker).length > 0, 60_000, '`b` to start');
    await markSecret(rt);
    writeFileSync(join(marker, 'go'), '');
    const job = await waitForJob(rt, created.id, (j) => j.status !== 'active', 60_000);
    expect(job.status, rt.output()).toBe('waiting_human');

    const before = await tasksOf(rt, job.id);
    const id = (key: string) => before.find((t) => t.key === key)?.id ?? '';
    expect(before.map((t) => [t.key, t.state, t.blocker?.reason ?? null])).toEqual([
      ['a', 'approved', null],
      ['b', 'blocked', 'secret_found_approved'],
      ['c', 'approved', null],
    ]);
    const item = await onlyItem(rt, job.id);
    expect(item.rebuild?.tasks.map((t) => [t.key, t.why])).toEqual([
      ['a', 'contains'],
      ['b', 'contains'],
    ]);
    const old = await attemptsOf(rt, job.id);
    expect((await rebuild(rt, item)).status).toBe(200);

    const done = await waitForJob(rt, job.id, (j) => j.status === 'completed', 90_000);
    expect(done.status, rt.output()).toBe('completed');
    const attempts = await attemptsOf(rt, job.id);
    const of = (key: string) =>
      attempts.filter((a) => a.taskId === id(key)).map((a) => [a.n, a.cause, a.state]);
    expect(of('a')).toEqual([
      [1, 'initial', 'invalidated'],
      [2, 'rebuild', 'passed'],
    ]);
    expect(of('b')).toEqual([
      [1, 'initial', 'failed'],
      [2, 'rebuild', 'passed'],
    ]);
    expect(of('c')).toEqual([[1, 'initial', 'passed']]);
    // In order: `b` starts from the rebuilt `a`.
    const newest = (key: string) => attempts.filter((a) => a.taskId === id(key)).at(-1);
    expect(newest('b')?.baseSha).toBe(newest('a')?.headSha);
    // The same Plan, and the review of the replaced work is kept.
    const artifacts = await get<{ kind: string }[]>(rt, `/v1/jobs/${job.id}/artifacts`);
    expect(artifacts.filter((a) => a.kind === 'plan')).toHaveLength(1);
    const reviews = await get<{ attemptId: string }[]>(rt, `/v1/jobs/${job.id}/reviews`);
    const oldA = old.find((a) => a.taskId === id('a'));
    expect(reviews.some((r) => r.attemptId === oldA?.id)).toBe(true);
    const branch = `refs/heads/factory/${job.id}/integration`;
    expect(reaches(repo.clonePath, branch, oldA?.headSha ?? '')).toBe(false);
    expect(reaches(repo.clonePath, branch, newest('b')?.headSha ?? '')).toBe(true);
  });

  it('starts nothing on top of approved work that holds a secret, and rebuilds it first', async () => {
    const value = fakePlainValue();
    const marker = tempDir('factory-rebuild-');
    const wait = {
      run: `touch ${marker}/started; while [ ! -e ${marker}/go ]; do sleep 0.1; done`,
    };
    const home = await initializedHome();
    // `b` needs both: `a` is approved long before `x`, so it is marked secret in between.
    const tasks = [planTask('a'), planTask('x'), planTask('b', ['a', 'x'])];
    useFakeHarness(
      home,
      scriptWith(
        { planning: [{ output: { tasks } }] },
        {
          a: [writes('a', value), writes('a', 'clean')],
          x: [writes('x', 'x', [wait])],
          b: [writes('b', 'b')],
        },
        {
          a: [validReviewResponse(), validReviewResponse()],
          x: [validReviewResponse()],
          b: [validReviewResponse()],
          integration: [validReviewResponse()],
        },
      ),
    );
    const rt = await startRuntime(home, { env: { PAYMENTS_DSN: value } });
    killGroupsOnFinish(rt);
    const repo = await project(rt, tinyTsRepo());
    const created = await createJob(rt, repo.id);
    const deadline = Date.now() + 60_000;
    while (
      filesUnder(marker).length === 0 ||
      (await tasksOf(rt, created.id)).find((t) => t.key === 'a')?.state !== 'approved'
    ) {
      if (Date.now() > deadline) throw new Error(`\`a\` was not approved: ${rt.output()}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    await markSecret(rt);
    writeFileSync(join(marker, 'go'), '');
    const job = await waitForJob(rt, created.id, (j) => j.status !== 'active', 60_000);
    expect(job.status, rt.output()).toBe('waiting_human');
    const before = await tasksOf(rt, job.id);
    expect(before.map((t) => [t.key, t.state, t.blocker?.reason ?? null])).toEqual([
      ['a', 'approved', null],
      ['x', 'approved', null],
      ['b', 'blocked', 'secret_found_approved'],
    ]);
    const b = before.find((t) => t.key === 'b');
    expect((await attemptsOf(rt, job.id)).filter((a) => a.taskId === b?.id)).toEqual([]);

    const item = await onlyItem(rt, job.id);
    expect(item.rebuild?.tasks.map((t) => [t.key, t.headSha === null])).toEqual([
      ['a', false],
      ['b', true],
    ]);
    expect((await rebuild(rt, item)).status).toBe(200);
    const done = await waitForJob(rt, job.id, (j) => j.status === 'completed', 90_000);
    expect(done.status, rt.output()).toBe('completed');
    const attempts = await attemptsOf(rt, job.id);
    const of = (key: string) =>
      attempts
        .filter((a) => a.taskId === before.find((t) => t.key === key)?.id)
        .map((a) => [a.cause, a.state]);
    expect(of('a')).toEqual([
      ['initial', 'invalidated'],
      ['rebuild', 'passed'],
    ]);
    expect(of('x')).toEqual([['initial', 'passed']]);
    expect(of('b')).toEqual([['initial', 'passed']]);
  });

  /** Two Tasks that would start on `a`; `x` holds both back until the value is marked. */
  function dependents(value: string, marker: string, more: Record<string, unknown> = {}) {
    const wait = {
      run: `touch ${marker}/started; while [ ! -e ${marker}/go ]; do sleep 0.1; done`,
    };
    return {
      a: [writes('a', value), writes('a', 'clean')],
      x: [writes('x', 'x', [wait])],
      b: [writes('b', 'b')],
      c: [writes('c', 'c')],
      ...more,
    };
  }

  async function approvedThenMarked(rt: RunningRuntime, jobId: string, marker: string) {
    const deadline = Date.now() + 60_000;
    while (
      filesUnder(marker).length === 0 ||
      (await tasksOf(rt, jobId)).find((t) => t.key === 'a')?.state !== 'approved'
    ) {
      if (Date.now() > deadline) throw new Error(`\`a\` was not approved: ${rt.output()}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    await markSecret(rt);
  }

  it('opens one item for one secret, however many Tasks would start on it', async () => {
    const value = fakePlainValue();
    const marker = tempDir('factory-rebuild-');
    const home = await initializedHome();
    const tasks = [
      planTask('a'),
      planTask('x'),
      planTask('b', ['a', 'x']),
      planTask('c', ['a', 'x']),
    ];
    const ok = validReviewResponse();
    useFakeHarness(
      home,
      scriptWith({ planning: [{ output: { tasks } }] }, dependents(value, marker), {
        ...{ a: [ok, ok], x: [ok], b: [ok], c: [ok], integration: [ok] },
      }),
    );
    const rt = await startRuntime(home, { env: { PAYMENTS_DSN: value } });
    killGroupsOnFinish(rt);
    const repo = await project(rt, tinyTsRepo());
    const { id: jobId } = await createJob(rt, repo.id);
    await approvedThenMarked(rt, jobId, marker);
    writeFileSync(join(marker, 'go'), '');
    const job = await waitForJob(rt, jobId, (j) => j.status !== 'active', 60_000);
    expect(job.status, rt.output()).toBe('waiting_human');
    const blocked = (await tasksOf(rt, jobId)).filter((t) => t.state === 'blocked');
    expect(blocked.map((t) => t.key)).toEqual(['b', 'c']); // control: both were stopped

    const item = await onlyItem(rt, jobId);
    expect(item.rebuild?.tasks.map((t) => t.key)).toEqual(['a', 'b', 'c']);
    expect((await rebuild(rt, item)).status).toBe(200);
    const done = await waitForJob(rt, jobId, (j) => j.status === 'completed', 90_000);
    expect(done.status, rt.output()).toBe('completed');
  });

  it('never starts a rebuild while the process of an affected Task may still be running', async () => {
    const value = fakePlainValue();
    const marker = tempDir('factory-rebuild-');
    const home = await initializedHome();
    const tasks = [planTask('a'), planTask('x'), planTask('b', ['a']), planTask('c', ['a', 'x'])];
    const ok = validReviewResponse();
    const hung = { ...validTaskResponse(), steps: [], delayMs: 120_000 };
    useFakeHarness(
      home,
      scriptWith(
        { planning: [{ output: { tasks } }] },
        dependents(value, marker, { b: [hung, hung] }),
        { a: [ok, ok], x: [ok], b: [ok], c: [ok], integration: [ok] },
      ),
    );
    // No heartbeat: `b`'s lease expires, and nothing proves that its process is gone.
    const rt = await startRuntime(home, {
      env: {
        PAYMENTS_DSN: value,
        FACTORY_TEST_FREEZE_HEARTBEAT: '1',
        FACTORY_TEST_LEASE_TTL_MS: '12000',
      },
    });
    killGroupsOnFinish(rt);
    const repo = await project(rt, tinyTsRepo());
    const { id: jobId } = await createJob(rt, repo.id);
    await approvedThenMarked(rt, jobId, marker);
    const taskId = (await tasksOf(rt, jobId)).find((t) => t.key === 'b')?.id;
    const pidFile = () =>
      filesUnder(join(home.dir, 'run')).find((f) => f.endsWith('developer-1/pid') && bRun(f));
    let attemptId: string | undefined;
    const bRun = (file: string) => attemptId !== undefined && file.includes(attemptId);
    const deadline = Date.now() + 10_000;
    while (pidFile() === undefined) {
      if (Date.now() > deadline) throw new Error(`\`b\` did not start: ${rt.output()}`);
      attemptId = (await attemptsOf(rt, jobId)).find((a) => a.taskId === taskId)?.id;
      await new Promise((r) => setTimeout(r, 25));
    }
    rmSync(pidFile() ?? '');
    writeFileSync(join(marker, 'go'), '');
    const stopped = (tasks: TaskBody[]) =>
      ['b', 'c'].every((key) => tasks.find((t) => t.key === key)?.state === 'blocked');
    const until = Date.now() + 40_000;
    while (!stopped(await tasksOf(rt, jobId))) {
      if (Date.now() > until) throw new Error(`not stopped: ${rt.output()}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const b = (await tasksOf(rt, jobId)).find((t) => t.key === 'b');
    expect(b?.blocker?.reason).toBe('recovery_uncertain'); // control

    const items = await openItems(rt, jobId);
    const uncertain = items.find((i) => i.taskId === taskId);
    const secret = items.find((i) => i.rebuild !== null);
    if (secret === undefined) throw new Error('no item offers a rebuild');
    let refused = await rebuild(rt, secret);
    if ((await refused.clone().text()).includes('stale_rebuild')) {
      // `b` was stopped, which recorded its head, after the item opened: read the item again.
      refused = await rebuild(rt, await get<ItemBody>(rt, `/v1/inbox/${secret.id}`));
    }
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.text()).toContain('process_unconfirmed');
    expect((await attemptsOf(rt, jobId)).filter((a) => a.taskId === taskId)).toHaveLength(1);
    expect((await openItems(rt, jobId)).map((i) => i.id)).toContain(uncertain?.id);
  });

  it('can still be rebuilt after the secret is rotated and the runtime restarts', async () => {
    const s = await heldAtFirstPush();
    const old = await attemptsOf(s.rt, s.jobId);
    expect(await s.rt.stop()).toBe(0);
    const env = { ...s.env, PAYMENTS_DSN: fakePlainValue() };
    const rt = await startRuntime(s.home, { env });
    const decided = await rebuild(rt, await onlyItem(rt, s.jobId));
    expect(decided.status, await decided.clone().text()).toBe(200);
    await expectRebuiltAndPushed(rt, s, old);
  });

  /** Integrated, then marked secret right before the first push. */
  async function heldAtFirstPush() {
    const value = fakePlainValue();
    const leaky = validTaskResponse();
    leaky.steps.push(
      { write: { path: 'test/leak.txt', content: `dsn = ${value}\n` } },
      { commit: 'Add a file' },
    );
    const gh = await fakeGitHub();
    const source = tinyTsRepo();
    const remote = gh.addRepository(FULL_NAME, source);
    git(source, ['remote', 'add', 'origin', remote.remoteUrl]);
    const home: TestHome = await initializedHome();
    useFakeHarness(
      home,
      scriptWith(
        {},
        { 'add-sum': [leaky, validTaskResponse()] },
        { 'add-sum': [validReviewResponse(), validReviewResponse()] },
      ),
    );
    patchFactoryConfig(home, {
      github: { token: 'env:GH_ACCESS', apiBaseUrl: gh.url, pollIntervalMs: 250, checksGraceMs: 0 },
    });
    const env = { ...gh.gitEnv(), GH_ACCESS, PAYMENTS_DSN: value };
    const rt = await startRuntime(home, { env });
    const repo = await project(rt, source);
    let release: () => void = () => undefined;
    gh.simulate(
      { kind: 'held', release: new Promise<void>((resolve) => (release = resolve)) },
      { path: /\/pulls$/ },
    );
    const created = await createJob(rt, repo.id);
    await waitFor(
      () => gh.requests.some((r) => /\/pulls\?/.test(r.path)),
      60_000,
      'the pull request lookup',
    );
    await markSecret(rt);
    release();
    const job = await waitForJob(rt, created.id, (j) => j.status !== 'active', 60_000);
    expect(job.status, rt.output()).toBe('waiting_human');
    const item = await onlyItem(rt, job.id);
    const branch = `factory/${job.id}/integration`;
    return { gh, home, env, rt, repo, jobId: job.id, item, branch };
  }

  async function expectRebuiltAndPushed(
    rt: RunningRuntime,
    s: Awaited<ReturnType<typeof heldAtFirstPush>>,
    old: AttemptBody[],
  ) {
    const { gh, repo, jobId, branch } = s;
    await waitFor(() => gh.pullRequests(FULL_NAME).length > 0, 60_000, 'the pull request');
    const job = await waitForJob(rt, jobId, (j) => j.status === 'waiting_human', 60_000);
    expect(job.stageRuns.filter((r) => r.stageId === 'pull_request').map((r) => r.state)).toEqual([
      'superseded',
      'succeeded',
    ]);
    const attempts = await attemptsOf(rt, jobId);
    const [planTaskRow, integration] = await tasksOf(rt, jobId);
    const of = (task: TaskBody | undefined) => attempts.filter((a) => a.taskId === task?.id);
    expect(of(planTaskRow).map((a) => [a.cause, a.state])).toEqual([
      ['initial', 'invalidated'],
      ['rebuild', 'passed'],
    ]);
    expect(of(integration).map((a) => [a.cause, a.state])).toEqual([
      ['merge', 'invalidated'],
      ['rebuild_merge', 'passed'],
    ]);
    const pushed = gh.branchHead(FULL_NAME, branch);
    expect(pushed).toBe(of(integration).at(-1)?.headSha);
    for (const attempt of old) {
      expect(reaches(repo.clonePath, pushed ?? '', attempt.headSha ?? '')).toBe(false);
      const ref = `refs/factory/quarantine/${attempt.id}`;
      expect(git(repo.clonePath, ['rev-parse', ref]).trim()).toBe(attempt.headSha);
    }
    expect(gh.pullRequests(FULL_NAME)).toHaveLength(1);
  }

  it('rebuilds the unpublished Integration Branch too, then pushes only the new history', async () => {
    const s = await heldAtFirstPush();
    const { rt, jobId, item, branch } = s;
    const old = await attemptsOf(rt, jobId);
    expect(item.why).toContain('known_secret:PAYMENTS_DSN in test/leak.txt:1');
    expect(item.rebuild?.tasks.map((t) => [t.key, t.why])).toEqual([
      ['add-sum', 'contains'],
      ['integration', 'contains'],
    ]);
    expect(item.rebuild?.branches).toEqual([
      expect.objectContaining({ branch, headSha: old.at(-1)?.headSha }),
    ]);
    // Chosen on the dashboard, with the heads its form carries.
    const dashboard = await startDashboard(rt.home);
    const page = await (await dashboard.request(`/inbox/${item.id}`)).text();
    const heads = /name="heads" value="([^"]*)"/.exec(page)?.[1]?.replaceAll('&quot;', '"') ?? '';
    expect(JSON.parse(heads)).toEqual(headsOf(item));
    const form = {
      expectedVersion: String(item.version),
      subjectRef: item.subjectRef,
      option: 'rebuild',
    };
    const path = `/api/inbox/${item.id}/decide`;
    expect((await dashboard.postForm(path, form)).status).toBe(400); // without the heads
    expect((await dashboard.postForm(path, { ...form, heads })).status).toBe(303);
    await expectRebuiltAndPushed(rt, s, old);
  });

  it('recovers when the runtime crashes between the steps of a rebuild', async () => {
    const s = await heldAtFirstPush();
    const old = await attemptsOf(s.rt, s.jobId);
    expect(await s.rt.stop()).toBe(0);
    const env = { ...s.env, FACTORY_TEST_CRASH_AT: 'rebuild.after_worktree' };
    // Once while the Task is rebuilt.
    const first = await startRuntime(s.home, { env });
    expect((await rebuild(first, s.item)).status).toBe(200);
    expect(await first.exited).toBeNull();
    // Once while the Integration Branch is.
    const second = await startRuntime(s.home, {
      env: { ...s.env, FACTORY_TEST_CRASH_AT: 'rebuild.after_merge' },
    });
    expect(await second.exited).toBeNull();
    const third = await startRuntime(s.home, { env: s.env });
    await expectRebuiltAndPushed(third, s, old);
  });

  it('is refused once the branch was published meanwhile, and the published branch is not touched', async () => {
    const { gh, rt, jobId, item, branch } = await heldAtFirstPush();
    const foreign = gh.pushForeignCommit(FULL_NAME, branch, { 'NOTES.md': 'someone else\n' });
    const refused = await rebuild(rt, item);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('already_published');
    expect(gh.branchHead(FULL_NAME, branch)).toBe(foreign);
    expect((await attemptsOf(rt, jobId)).every((a) => a.state === 'passed')).toBe(true);
    const now = await onlyItem(rt, jobId);
    expect(now.rebuild).toBeNull();
    expect(now.options.map((o) => o.id)).not.toContain('rebuild');
    expect(now.version).toBeGreaterThan(item.version);
  });
});
