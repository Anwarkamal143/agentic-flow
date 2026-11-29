/**
 * `repository_not_writable` and Partial Completion (#108, ADR-0052,
 * ADR-0068; ROADMAP exit test D5). Before a Task's first Attempt the factory
 * checks that the Factory Clone is writable and that the GitHub token may push
 * to the Repository. A Job over `api` and `web` where the token can't push to
 * api: api's Task is blocked with the exact reason, web is delivered, and the
 * Delivery Report shows "partial completion: 1 of 2 delivered" while the Job
 * stays blocked and after it is cancelled; checking again once the permission
 * is fixed delivers api in the same Job, in Delivery Order, without touching
 * web, and the Job completes. A single-repo Job blocked the same
 * way runs once the permission is fixed and the human checks again; a push
 * GitHub refuses for lack of permission raises the same Blocker.
 *
 * Runs against the fake GitHub only (tests/support/github.ts); asserted
 * through the API, the CLI and the fake's records.
 */
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import {
  git,
  initializedHome,
  patchFactoryConfig,
  startRuntime,
  tinyTsRepo,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import { fakeGitHub, type FakeGitHub } from '../support/github.js';
import {
  createProject,
  declareCommands,
  json,
  post,
  skipPlanApproval,
  waitForJob,
  type JobBody,
} from '../support/api.js';
import { scriptWith, SUM_SOURCE, validOutput } from '../support/scripts.js';

const GH_ACCESS = 'fake-gh-access-0123456789';
const POLL_MS = 250;
const API = 'acme/api';
const WEB = 'acme/web';
const NO_PUSH =
  "the GitHub token has no push permission on acme/api (GitHub reports the repository's permissions.push as false), so the factory could not push api's Integration Branch";

interface RepoBody {
  id: string;
  name: string;
  projectId: string;
}
interface TaskBody {
  id: string;
  kind: 'plan' | 'integration';
  key: string;
  state: string;
  repositoryId: string;
  blocker: { kind: string; reason: string; detail: string } | null;
}
interface ItemBody {
  id: string;
  kind: string;
  taskId: string | null;
  subjectRef: string;
  version: number;
  state: string;
  question: string;
  why: string;
  options: { id: string }[];
}
interface ReportBody {
  outcome: string;
  statement: string;
  notes: string[];
  partialCompletion?: { delivered: number; total: number; line: string } | null;
  repositories: {
    name: string;
    status: string;
    pullRequest: string | null;
    blocker?: { reason: string; detail: string } | null;
  }[];
}

const EXISTS = (path: string) => ({ command: 'exists', args: [path] });

function planTask(
  key: string,
  repository: string,
  writable: string,
  verify: object,
  dependsOn: string[] = [],
) {
  const [base] = (validOutput('planning') as { tasks: Record<string, unknown>[] }).tasks;
  return {
    ...structuredClone(base),
    key,
    title: `${key} in ${repository}`,
    repository,
    scope: { writable: [writable], forbidden: [] },
    dependsOn,
    acceptance: ['AC-01'],
    verification: [{ key: 'test', ...verify, criteria: ['AC-01'] }],
  };
}

function developerRun(path: string, content: string) {
  return [
    {
      steps: [{ write: { path, content } }, { commit: `Write ${path}` }],
      result: {
        status: 'done',
        summary: `Wrote ${path}.`,
        commits: [],
        criteria: [{ code: 'AC-01', claim: 'met', how: 'the factory checks it' }],
      },
    },
  ];
}

const APPROVE = {
  output: {
    outcome: 'approved',
    summary: 'The change is correct.',
    findings: [],
    criteria: [{ code: 'AC-01', verdict: 'pass', detail: 'the test command passed' }],
  },
};

/** api and web, independent: no Task of one depends on the other's. */
const TWO_REPOS = scriptWith(
  {
    planning: [
      {
        output: {
          tasks: [
            planTask('api-sum', 'api', 'src/math.ts', { command: 'has-sum' }),
            planTask('web-page', 'web', 'src/page.ts', {
              command: 'exists',
              args: ['src/page.ts'],
            }),
          ],
        },
      },
    ],
  },
  {
    'api-sum': developerRun('src/math.ts', SUM_SOURCE),
    'web-page': developerRun('src/page.ts', 'export const page = 1;\n'),
  },
  { 'api-sum': [APPROVE], 'web-page': [APPROVE], integration: [APPROVE, APPROVE] },
);

/** TWO_REPOS with api's developer Runs taking `api` too (a delay, a crash). */
function twoRepos(api: object): string {
  const script = parse(TWO_REPOS) as { tasks: Record<string, object[]> };
  script.tasks['api-sum'] = (script.tasks['api-sum'] ?? []).map((r) => ({ ...r, ...api }));
  return stringify(script);
}

/** api, cli and web, independent. */
const THREE_REPOS = scriptWith(
  {
    planning: [
      {
        output: {
          tasks: [
            planTask('api-sum', 'api', 'src/math.ts', { command: 'has-sum' }),
            planTask('cli-main', 'cli', 'src/main.ts', EXISTS('src/main.ts')),
            planTask('web-page', 'web', 'src/page.ts', EXISTS('src/page.ts')),
          ],
        },
      },
    ],
  },
  {
    'api-sum': developerRun('src/math.ts', SUM_SOURCE),
    'cli-main': developerRun('src/main.ts', 'export const main = 1;\n'),
    'web-page': developerRun('src/page.ts', 'export const page = 1;\n'),
  },
  {
    'api-sum': [APPROVE],
    'cli-main': [APPROVE],
    'web-page': [APPROVE],
    integration: [APPROVE, APPROVE, APPROVE],
  },
);

/** web's Task depends on api's, so api comes first in Delivery Order. */
const API_THEN_WEB = scriptWith(
  {
    planning: [
      {
        output: {
          tasks: [
            planTask('api-sum', 'api', 'src/math.ts', { command: 'has-sum' }),
            planTask('web-page', 'web', 'src/page.ts', EXISTS('src/page.ts'), ['api-sum']),
          ],
        },
      },
    ],
  },
  {
    'api-sum': developerRun('src/math.ts', SUM_SOURCE),
    'web-page': developerRun('src/page.ts', 'export const page = 1;\n'),
  },
  { 'api-sum': [APPROVE], 'web-page': [APPROVE], integration: [APPROVE, APPROVE] },
);

/**
 * api's first Task is slow, so its permission can be lost while it runs: web goes on from it,
 * and api's second Task is held. api comes before web, so web's merge waits on the held api.
 */
const API_LOSES_PERMISSION = scriptWith(
  {
    planning: [
      {
        output: {
          tasks: [
            planTask('api-sum', 'api', 'src/math.ts', { command: 'has-sum' }),
            planTask('api-more', 'api', 'src/more.ts', EXISTS('src/more.ts'), ['api-sum']),
            planTask('web-page', 'web', 'src/page.ts', EXISTS('src/page.ts'), ['api-sum']),
          ],
        },
      },
    ],
  },
  {
    'api-sum': developerRun('src/math.ts', SUM_SOURCE).map((r) => ({ ...r, delayMs: 1_500 })),
    'api-more': developerRun('src/more.ts', 'export const more = 1;\n'),
    'web-page': developerRun('src/page.ts', 'export const page = 1;\n'),
  },
  {
    'api-sum': [APPROVE],
    'api-more': [APPROVE],
    'web-page': [APPROVE],
    integration: [APPROVE, APPROVE],
  },
);

/** api alone. */
const ONE_REPO = scriptWith(
  {
    planning: [
      { output: { tasks: [planTask('api-sum', 'api', 'src/math.ts', { command: 'has-sum' })] } },
    ],
  },
  { 'api-sum': developerRun('src/math.ts', SUM_SOURCE) },
  { 'api-sum': [APPROVE], integration: [APPROVE] },
);

interface Setup {
  rt: RunningRuntime;
  gh: FakeGitHub;
  repos: Record<string, RepoBody>;
}

/** The named fixtures on the fake GitHub, with `before` applied to it, in one Project. */
async function setup(
  names: string[],
  script: string,
  before: (gh: FakeGitHub) => void,
  repoArgs: string[] = [],
): Promise<Setup> {
  const gh = await fakeGitHub();
  const sources: Record<string, string> = {};
  for (const name of names) {
    const src = tinyTsRepo(name);
    git(src, ['remote', 'add', 'origin', gh.addRepository(`acme/${name}`, src).remoteUrl]);
    sources[name] = src;
  }
  before(gh);
  const home = await initializedHome();
  useFakeHarness(home, script);
  patchFactoryConfig(home, {
    github: {
      token: 'env:GH_ACCESS',
      apiBaseUrl: gh.url,
      pollIntervalMs: POLL_MS,
      checksGraceMs: 0,
    },
  });
  const rt = await startRuntime(home, { env: { ...gh.gitEnv(), GH_ACCESS } });
  await createProject(rt, 'demo');
  for (const name of names) {
    const added = await rt.home.cli([
      'repo',
      'add',
      sources[name] ?? '',
      '--project',
      'demo',
      '--yes',
      ...repoArgs,
    ]);
    expect(added.code, added.stderr).toBe(0);
  }
  const all = await json<RepoBody[]>(rt.request('/v1/repositories'));
  const repos: Record<string, RepoBody> = {};
  for (const repo of all) {
    repos[repo.name] = repo;
    await declareCommands(rt, repo.id);
  }
  const first = all[0];
  if (first === undefined) throw new Error('no Repository');
  await skipPlanApproval(rt, first.projectId);
  return { rt, gh, repos };
}

async function createJob(s: Setup, names: string[]): Promise<JobBody> {
  const res = await post(s.rt, '/v1/jobs', {
    repositoryIds: names.map((n) => s.repos[n]?.id),
    title: 'Add sum()',
  });
  expect(res.status).toBe(201);
  return (await res.json()) as JobBody;
}

const tasksOf = (rt: RunningRuntime, jobId: string) =>
  json<TaskBody[]>(rt.request(`/v1/jobs/${jobId}/tasks`));

async function openItem(rt: RunningRuntime, jobId: string): Promise<ItemBody> {
  const items = await json<(ItemBody & { jobId: string })[]>(rt.request('/v1/inbox'));
  const item = items.find((i) => i.jobId === jobId && i.kind === 'blocker' && i.state === 'open');
  if (item === undefined) throw new Error('no open Blocker Approval');
  return item;
}

function decide(rt: RunningRuntime, item: ItemBody, option: string): Promise<Response> {
  return post(rt, `/v1/inbox/${item.id}/decide`, {
    expectedVersion: item.version,
    subjectRef: item.subjectRef,
    option,
  });
}

/** Every Delivery Report of the Job, oldest first. */
async function reportsOf(rt: RunningRuntime, jobId: string): Promise<ReportBody[]> {
  const artifacts = await json<{ id: string; kind: string }[]>(
    rt.request(`/v1/jobs/${jobId}/artifacts`),
  );
  const reports: ReportBody[] = [];
  for (const { id } of artifacts.filter((a) => a.kind === 'report')) {
    reports.push(await json<ReportBody>(rt.request(`/v1/artifacts/${id}/content`)));
  }
  return reports;
}

async function reportOf(rt: RunningRuntime, jobId: string): Promise<ReportBody> {
  const last = (await reportsOf(rt, jobId)).at(-1);
  if (last === undefined) throw new Error('no Delivery Report');
  return last;
}

interface PullRequestRecord {
  id: string;
  repositoryId: string;
  state: string;
  mergedBefore: string[];
  gate: { conditions: { id: string; status: string; reason: string }[] } | null;
}

const recordsOf = (rt: RunningRuntime, jobId: string) =>
  json<PullRequestRecord[]>(rt.request(`/v1/jobs/${jobId}/pull-requests`));

/** The `delivery_order` condition of the Repository's recorded PR, once its gate was evaluated. */
async function deliveryOrderOf(s: Setup, jobId: string, name: string) {
  const pr = (await recordsOf(s.rt, jobId)).find((p) => p.repositoryId === s.repos[name]?.id);
  return pr?.gate?.conditions.find((c) => c.id === 'delivery_order');
}

/** What was done for a Repository: its Tasks, their Attempts, its PRs and its published branch. */
async function workOf(s: Setup, jobId: string, name: string) {
  const id = s.repos[name]?.id;
  const tasks = (await tasksOf(s.rt, jobId)).filter((t) => t.repositoryId === id);
  const attempts = await json<{ id: string; taskId: string }[]>(
    s.rt.request(`/v1/jobs/${jobId}/attempts`),
  );
  return {
    tasks: tasks.map((t) => [t.id, t.state]),
    attempts: attempts.filter((a) => tasks.some((t) => t.id === a.taskId)).map((a) => a.id),
    pullRequests: s.gh.pullRequests(`acme/${name}`).map((p) => p.number),
    published: s.gh.branchHead(`acme/${name}`, `factory/${jobId}/integration`),
  };
}

function mergeOnGitHub(gh: FakeGitHub, fullName: string): void {
  const [pr] = gh.pullRequests(fullName);
  if (pr === undefined) throw new Error(`no pull request on ${fullName}`);
  gh.mergePullRequest(fullName, pr.number);
}

/** Polls `read` until `done` holds (30 s at most). */
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('repository_not_writable and Partial Completion (D5, #108)', { timeout: 150_000 }, () => {
  it('blocks the unwritable Repository with the exact reason, delivers the other, and reports partial completion while blocked and after a cancel', async () => {
    const s = await setup(['api', 'web'], TWO_REPOS, (gh) => {
      gh.denyPush(API);
    });
    const { rt, gh, repos } = s;
    const created = await createJob(s, ['api', 'web']);

    // web goes on to its PR while api's Task is blocked before any Attempt.
    await until(
      () => Promise.resolve(gh.pullRequests(WEB)),
      (prs) => prs.length === 1,
      "web's pull request",
    );
    const tasks = await tasksOf(rt, created.id);
    const apiTask = tasks.find((t) => t.kind === 'plan' && t.repositoryId === repos['api']?.id);
    expect(apiTask).toMatchObject({
      key: 'api-sum',
      state: 'blocked',
      blocker: { kind: 'infrastructure', reason: 'repository_not_writable', detail: NO_PUSH },
    });
    const attempts = await json<{ taskId: string }[]>(
      rt.request(`/v1/jobs/${created.id}/attempts`),
    );
    expect(
      attempts.filter((a) => a.taskId === apiTask?.id),
      'no Attempt is made on an unwritable Repository',
    ).toEqual([]);
    expect(
      tasks.filter((t) => t.kind === 'integration').map((t) => t.repositoryId),
      'only web is integrated',
    ).toEqual([repos['web']?.id]);
    expect(gh.pullRequests(API)).toEqual([]);
    const item = await openItem(rt, created.id);
    expect(item).toMatchObject({
      taskId: apiTask?.id,
      question: "Task api-sum can't start: its Repository is not writable",
      options: [{ id: 'retry_check' }, { id: 'cancel_job' }],
    });
    expect(item.why).toContain(NO_PUSH);

    // A human merges web on GitHub (never_auto): the report is written, and the Job stays blocked.
    const [webPr] = gh.pullRequests(WEB);
    gh.mergePullRequest(WEB, webPr?.number ?? 0);
    const blocked = await waitForJob(rt, created.id, (j) => j.status === 'blocked', 30_000);
    expect(blocked.stageRuns.find((r) => r.stageId === 'closure')).toMatchObject({
      state: 'blocked',
      blocker: { reason: 'repository_not_writable' },
    });
    const report = await reportOf(rt, created.id);
    expect(report.partialCompletion).toEqual({
      delivered: 1,
      total: 2,
      line: 'partial completion: 1 of 2 delivered',
    });
    expect(report.repositories.map((r) => [r.name, r.status])).toEqual([
      ['api', 'not_delivered'],
      ['web', 'merged'],
    ]);
    expect(report.repositories.map((r) => r.blocker)).toEqual([
      { reason: 'repository_not_writable', detail: NO_PUSH },
      null,
    ]);
    expect(report.notes).toContain(
      'partial completion: 1 of 2 delivered. Not delivered: api (repository_not_writable). The Job stays blocked until the Blocker is cleared or the Job is cancelled.',
    );
    const shown = await rt.home.cli(['job', 'show', created.id]);
    expect(shown.stdout).toContain('partial completion: 1 of 2 delivered');
    expect(shown.stdout).toContain('    api: not delivered (repository_not_writable)');

    // Cancelled: the report still shows the Partial Completion.
    const cancelled = await rt.home.cli(['job', 'cancel', created.id]);
    expect(cancelled.code, cancelled.stderr).toBe(0);
    await waitForJob(rt, created.id, (j) => j.status === 'cancelled', 10_000);
    expect((await reportOf(rt, created.id)).partialCompletion?.line).toBe(
      'partial completion: 1 of 2 delivered',
    );
    const after = await rt.home.cli(['job', 'show', created.id]);
    expect(after.stdout).toContain('partial completion: 1 of 2 delivered');
  });

  it('checks again after a Partial Completion: the held Repository is delivered, the delivered one is not touched, and the Job completes', async () => {
    const s = await setup(['api', 'web'], TWO_REPOS, (gh) => {
      gh.denyPush(API);
    });
    const { rt, gh } = s;
    const created = await createJob(s, ['api', 'web']);
    await until(
      () => Promise.resolve(gh.pullRequests(WEB)),
      (prs) => prs.length === 1,
      "web's pull request",
    );
    mergeOnGitHub(gh, WEB);
    const blocked = (j: JobBody) =>
      j.status === 'blocked' &&
      j.stageRuns.some((r) => r.stageId === 'closure' && r.state === 'blocked');
    await waitForJob(rt, created.id, blocked, 60_000);
    const [first] = await reportsOf(rt, created.id);
    const web = await workOf(s, created.id, 'web');

    // Still not writable: nothing is delivered, and the Job is blocked again on a new item.
    const item = await openItem(rt, created.id);
    const again = await decide(rt, item, 'retry_check');
    expect(again.status, await again.text()).toBe(200);
    await until(
      () => openItem(rt, created.id).catch(() => undefined),
      (i) => i !== undefined && i.id !== item.id,
      'a new Blocker Approval',
    );
    await waitForJob(rt, created.id, blocked, 30_000);
    expect(gh.pullRequests(API)).toEqual([]);
    expect((await reportOf(rt, created.id)).outcome).toBe('blocked');

    // Fixed and checked again: api's Stages run, and only api's.
    gh.allowPush(API);
    expect((await decide(rt, await openItem(rt, created.id), 'retry_check')).status).toBe(200);
    const waiting = await waitForJob(rt, created.id, (j) => j.status === 'waiting_human', 60_000);
    expect(waiting.currentStage).toBe('merge_approval');
    expect(gh.pullRequests(API)).toHaveLength(1);
    mergeOnGitHub(gh, API);
    const done = await waitForJob(rt, created.id, (j) => j.status === 'completed', 30_000);
    expect(done.status, rt.output()).toBe('completed');
    expect(await workOf(s, created.id, 'web'), 'web is not touched').toEqual(web);

    // The earlier reports are kept as they were; the last one says what happened since.
    const reports = await reportsOf(rt, created.id);
    expect(reports).toHaveLength(3);
    expect(reports[0]).toEqual(first);
    expect(reports[0]?.partialCompletion?.line).toBe('partial completion: 1 of 2 delivered');
    expect(reports[2]).toMatchObject({ outcome: 'completed', partialCompletion: null });
    expect(reports[2]?.repositories.map((r) => [r.name, r.status])).toEqual([
      ['api', 'merged'],
      ['web', 'merged'],
    ]);
    expect(reports[2]?.notes.join('\n')).toContain(
      'This report replaces 2 earlier Delivery Reports of this Job, kept as they were written',
    );
    const shown = await rt.home.cli(['job', 'show', created.id]);
    expect(shown.stdout).not.toContain('partial completion');
  });

  it('checks again while the delivered pull request still waits for its merge: the later Repository joins it in Delivery Order', async () => {
    const s = await setup(['api', 'web'], API_THEN_WEB, (gh) => {
      gh.denyPush(WEB);
    });
    const { rt, gh } = s;
    const created = await createJob(s, ['api', 'web']);
    await waitForJob(rt, created.id, (j) => j.status === 'waiting_human', 90_000);
    expect(gh.pullRequests(API)).toHaveLength(1);
    const api = await workOf(s, created.id, 'api');

    gh.allowPush(WEB);
    const again = await decide(rt, await openItem(rt, created.id), 'retry_check');
    expect(again.status, await again.text()).toBe(200);
    const pending = await until(
      () => deliveryOrderOf(s, created.id, 'web'),
      (c) => c !== undefined,
      "web's delivery_order condition",
    );
    expect(pending).toMatchObject({ status: 'pending' });
    expect(pending?.reason).toContain('waits for acme/api#');
    expect(await workOf(s, created.id, 'api'), 'api is not touched').toEqual(api);

    mergeOnGitHub(gh, API);
    await until(
      () => deliveryOrderOf(s, created.id, 'web'),
      (c) => c?.status === 'pass',
      "web's turn to merge",
    );
    mergeOnGitHub(gh, WEB);
    await waitForJob(rt, created.id, (j) => j.status === 'completed', 30_000);
    const reports = await reportsOf(rt, created.id);
    expect(reports, 'one closure, one report').toHaveLength(1);
    expect(reports[0]).toMatchObject({ outcome: 'completed', partialCompletion: null });
    expect((await recordsOf(rt, created.id)).map((p) => p.mergedBefore)).toEqual([[], []]);
  });

  it('checks again on the Repository that comes first in Delivery Order, which the delivered one waits for', async () => {
    const s = await setup(['api', 'web'], API_LOSES_PERMISSION, () => undefined);
    const { rt, gh } = s;
    const created = await createJob(s, ['api', 'web']);
    // The permission is lost while api's first Task runs.
    await until(
      () => json<unknown[]>(rt.request(`/v1/jobs/${created.id}/attempts`)),
      (attempts) => attempts.length > 0,
      "api-sum's Attempt",
    );
    gh.denyPush(API);
    const held = await until(
      () => deliveryOrderOf(s, created.id, 'web'),
      (c) => c !== undefined,
      "web's delivery_order condition",
    );
    expect(held).toMatchObject({ status: 'pending' });
    expect(gh.pullRequests(API)).toEqual([]);
    const web = await workOf(s, created.id, 'web');

    // Until api is checked again, web could only be merged out of order.
    gh.allowPush(API);
    const again = await decide(rt, await openItem(rt, created.id), 'retry_check');
    expect(again.status, await again.text()).toBe(200);
    await waitForJob(rt, created.id, () => gh.pullRequests(API).length === 1, 60_000);
    await waitForJob(rt, created.id, (j) => j.status === 'waiting_human', 30_000);
    expect(await workOf(s, created.id, 'web'), 'web is not touched').toEqual(web);
    expect((await deliveryOrderOf(s, created.id, 'web'))?.status).toBe('pending');
    mergeOnGitHub(gh, API);
    await until(
      () => deliveryOrderOf(s, created.id, 'web'),
      (c) => c?.status === 'pass',
      "web's turn to merge",
    );
    mergeOnGitHub(gh, WEB);
    await waitForJob(rt, created.id, (j) => j.status === 'completed', 30_000);
    expect((await reportOf(rt, created.id)).outcome).toBe('completed');
    expect((await recordsOf(rt, created.id)).map((p) => p.mergedBefore)).toEqual([[], []]);
  });

  it('keeps an approved merge when another Repository is checked again, and merges all of them once each is approved', async () => {
    const s = await setup(
      ['api', 'cli', 'web'],
      THREE_REPOS,
      (gh) => {
        gh.denyPush(API);
      },
      ['--merge-policy', 'human_approval'],
    );
    const { rt, gh } = s;
    const created = await createJob(s, ['api', 'cli', 'web']);
    /** Approves the Repository's merge item once its gate lets it. */
    const approve = async (name: string) => {
      const pr = await until(
        async () =>
          (await recordsOf(rt, created.id)).find((p) => p.repositoryId === s.repos[name]?.id),
        (p) => p !== undefined,
        `${name}'s pull request`,
      );
      const item = await until(
        async () => (await mergeItems()).find((i) => i.subjectRef.startsWith(`${pr?.id ?? ''}@`)),
        (i) => i?.state === 'open' && i.options.some((o) => o.id === 'merge'),
        `${name}'s merge to be offered`,
      );
      if (item === undefined) throw new Error(`no merge item for ${name}`);
      const res = await decide(rt, item, 'merge');
      expect(res.status, await res.text()).toBe(200);
      return item;
    };
    const mergeItems = async () =>
      (await json<ItemBody[]>(rt.request('/v1/inbox?all=true')))
        .filter((i) => i.kind === 'merge')
        .reverse();
    const web = await approve('web');

    gh.allowPush(API);
    const again = await decide(rt, await openItem(rt, created.id), 'retry_check');
    expect(again.status, await again.text()).toBe(200);
    await approve('api');
    const forWeb = (await mergeItems()).filter((i) => i.subjectRef === web.subjectRef);
    expect(
      forWeb.map((i) => i.state),
      "web's approval stands",
    ).toEqual(['decided']);
    expect(gh.pullRequests(WEB)[0]?.merged).toBe(false);
    await approve('cli');
    await waitForJob(rt, created.id, (j) => j.status === 'completed', 30_000);
    expect((await reportOf(rt, created.id)).repositories.map((r) => r.status)).toEqual([
      'merged',
      'merged',
      'merged',
    ]);
  });

  it('reports what was delivered when the Tasks checked again fail, and keeps the earlier report', async () => {
    const s = await setup(['api', 'web'], twoRepos({ exitCode: 3 }), (gh) => {
      gh.denyPush(API);
    });
    const { rt, gh } = s;
    const created = await createJob(s, ['api', 'web']);
    await waitForJob(rt, created.id, () => gh.pullRequests(WEB).length === 1, 90_000);
    mergeOnGitHub(gh, WEB);
    await waitForJob(
      rt,
      created.id,
      (j) => j.stageRuns.some((r) => r.stageId === 'closure' && r.state === 'blocked'),
      30_000,
    );
    const [first] = await reportsOf(rt, created.id);

    gh.allowPush(API);
    const again = await decide(rt, await openItem(rt, created.id), 'retry_check');
    expect(again.status, await again.text()).toBe(200);
    const done = await waitForJob(rt, created.id, (j) => j.status === 'failed', 60_000);
    expect(done.status, rt.output()).toBe('failed');
    expect(gh.pullRequests(API)).toEqual([]);

    const reports = await reportsOf(rt, created.id);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toEqual(first);
    expect(reports[1]?.outcome).toBe('failed');
    expect(reports[1]?.statement).toBe(
      'The Job failed (partial completion: 1 of 2 delivered): Task api-sum (harness_failed) failed, with no Rework route. What was delivered before stays delivered (each Repository is listed below); the pull requests are not atomic, and one still open stays on GitHub as it is.',
    );
    expect(reports[1]?.repositories.map((r) => [r.name, r.status])).toEqual([
      ['api', 'not_delivered'],
      ['web', 'merged'],
    ]);
    // The Job ended: no note may say that it stays blocked.
    expect(reports[1]?.notes.join('\n')).not.toContain('stays blocked');
  });

  it('sees an open pull request merge while another Repository is checked again', async () => {
    const s = await setup(['api', 'web'], twoRepos({ delayMs: 8_000 }), (gh) => {
      gh.denyPush(API);
    });
    const { rt, gh } = s;
    const created = await createJob(s, ['api', 'web']);
    await waitForJob(rt, created.id, (j) => j.status === 'waiting_human', 90_000);
    gh.allowPush(API);
    const again = await decide(rt, await openItem(rt, created.id), 'retry_check');
    expect(again.status, await again.text()).toBe(200);
    mergeOnGitHub(gh, WEB);

    const web = async () =>
      (await recordsOf(rt, created.id)).find((p) => p.repositoryId === s.repos['web']?.id);
    await until(web, (p) => p?.state === 'merged', 'web to be recorded merged');
    const during = await json<JobBody>(rt.request(`/v1/jobs/${created.id}`));
    expect(during.currentStage, 'api is still being worked on').toBe('execution');

    await waitForJob(rt, created.id, () => gh.pullRequests(API).length === 1, 60_000);
    mergeOnGitHub(gh, API);
    await waitForJob(rt, created.id, (j) => j.status === 'completed', 30_000);
    expect((await reportOf(rt, created.id)).repositories.map((r) => [r.name, r.status])).toEqual([
      ['api', 'merged'],
      ['web', 'merged'],
    ]);
  });

  it('asks about a pull request closed while another Repository is checked again', async () => {
    const s = await setup(['api', 'web'], twoRepos({ delayMs: 3_000 }), (gh) => {
      gh.denyPush(API);
    });
    const { rt, gh } = s;
    const created = await createJob(s, ['api', 'web']);
    await waitForJob(rt, created.id, (j) => j.status === 'waiting_human', 90_000);
    gh.allowPush(API);
    const again = await decide(rt, await openItem(rt, created.id), 'retry_check');
    expect(again.status, await again.text()).toBe(200);
    gh.closePullRequest(WEB, gh.pullRequests(WEB)[0]?.number ?? 0);

    const waiting = await waitForJob(
      rt,
      created.id,
      (j) =>
        j.stageRuns.some((r) => r.state === 'waiting_human' && r.blocker?.reason === 'pr_closed'),
      60_000,
    );
    expect(waiting.currentStage).toBe('merge_approval');
    expect((await openItem(rt, created.id)).options.map((o) => o.id)).toContain('reopen_pr');
  });

  it('a single-repo Job blocked by the preflight runs once the permission is fixed and checked again', async () => {
    const s = await setup(['api'], ONE_REPO, (gh) => {
      gh.denyPush(API);
    });
    const { rt, gh } = s;
    const created = await createJob(s, ['api']);
    const blocked = await waitForJob(rt, created.id, (j) => j.status === 'blocked', 30_000);
    expect(blocked.stageRuns.find((r) => r.stageId === 'execution')).toMatchObject({
      state: 'blocked',
      blocker: { reason: 'repository_not_writable' },
    });

    // Checked again while it is still not writable: blocked again, with a new item.
    const first = await openItem(rt, created.id);
    expect((await decide(rt, first, 'retry_check')).status).toBe(200);
    await until(
      () => openItem(rt, created.id).catch(() => undefined),
      (i) => i !== undefined && i.id !== first.id,
      'a new Blocker Approval',
    );

    gh.allowPush(API);
    const again = await openItem(rt, created.id);
    expect((await decide(rt, again, 'retry_check')).status).toBe(200);
    const waiting = await waitForJob(rt, created.id, (j) => j.status === 'waiting_human', 60_000);
    expect(waiting.currentStage).toBe('merge_approval');
    expect(gh.pullRequests(API)).toHaveLength(1);
  });

  it('a push GitHub refuses for lack of permission raises the same Blocker, and checking again pushes', async () => {
    // The REST API still reports push: only the push itself is refused (permission lost mid-Job).
    const s = await setup(['api'], ONE_REPO, (gh) => {
      gh.denyPush(API, { apiStillAllows: true });
    });
    const { rt, gh } = s;
    const created = await createJob(s, ['api']);
    const blocked = await waitForJob(rt, created.id, (j) => j.status === 'blocked', 60_000);
    const pr = blocked.stageRuns.find((r) => r.stageId === 'pull_request');
    expect(pr).toMatchObject({ state: 'blocked', blocker: { reason: 'repository_not_writable' } });
    const tasks = await tasksOf(rt, created.id);
    expect(tasks.find((t) => t.kind === 'integration')?.state).toBe('approved');
    const item = await openItem(rt, created.id);
    expect(item.question).toBe(
      "Integration Task can't be delivered: its Repository is not writable",
    );
    expect(item.why).toContain(
      `GitHub refused the push of factory/${created.id}/integration to acme/api for lack of permission`,
    );
    expect(item.why).toContain('Permission to acme/api.git denied');
    expect(gh.pullRequests(API)).toEqual([]);

    gh.allowPush(API);
    expect((await decide(rt, item, 'retry_check')).status).toBe(200);
    const waiting = await waitForJob(rt, created.id, (j) => j.status === 'waiting_human', 30_000);
    expect(waiting.currentStage).toBe('merge_approval');
    expect(gh.pullRequests(API)).toHaveLength(1);
  });
});
