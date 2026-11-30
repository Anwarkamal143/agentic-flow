/**
 * `factory restore` and Restore Hold (#142; ROADMAP exit test E6, its main
 * part; ADR-0083, ADR-0098). A backup is restored into an empty directory. The
 * copy shows its history, and nothing runs or changes outside it, also after a
 * restart. The original runs beside it in these tests, as it could in reality.
 */
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
import { testClock } from '../support/clock.js';
import { startDashboard } from '../support/dashboard.js';
import {
  emptyHome,
  git,
  initializedHome,
  patchFactoryConfig,
  startRuntime,
  tempDir,
  tinyTsRepo,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import { filesUnder } from '../support/files.js';
import { fakeGitHub } from '../support/github.js';
import { factoryGroups, killGroupsOnFinish, waitFor } from '../support/processes.js';
import { makeBackup, restoreInto } from '../support/restore.js';
import { scriptWith, VALID_SCRIPT, validTaskResponse } from '../support/scripts.js';

const HELD = 'restore_hold';

interface AttemptBody {
  id: string;
  state: string;
  exitReason: string | null;
  headSha: string | null;
}
interface WorktreeBody {
  path: string;
  state: string;
}
interface TaskBody {
  state: string;
  blocker: { kind: string; reason: string; detail: string } | null;
}
interface BudgetBody {
  id: string;
  scope: string;
  subjectId: string;
  unit: string;
  incomplete: boolean;
  stops: boolean;
  restoredFrom: string | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const of = <T>(rt: RunningRuntime, jobId: string, what: string) =>
  json<T>(rt.request(`/v1/jobs/${jobId}/${what}`));

/** Every file under `dir` with its size and time, to see whether anything changed. */
const filesIn = (dir: string) =>
  filesUnder(dir).map((f) => [f, statSync(f).size, statSync(f).mtimeMs]);

describe('factory restore', () => {
  it('E6: restores a backup taken while a Job runs, with its history, and holds everything beside a running original', async () => {
    const home = await initializedHome();
    const hold = join(tempDir(), 'hold');
    const ran = join(tempDir(), 'ran');
    const task = validTaskResponse();
    task.steps.unshift({ run: `echo ran >> ${ran}; while [ -f ${hold} ]; do sleep 0.1; done` });
    const script = useFakeHarness(home, scriptWith({}, { 'add-sum': [task] }));
    const original = await startRuntime(home);
    killGroupsOnFinish(original);
    const repo = await registeredRepo(original);
    const done = await createJob(original, repo.id, 'Finished');
    await waitForJob(original, done.id, (j) => j.status === 'completed', 20_000);
    writeFileSync(hold, '');
    const running = await createJob(original, repo.id, 'Running');
    await waitFor(
      () => readFileSync(ran, 'utf8') === 'ran\nran\n',
      20_000,
      `the second Job's developer\n${original.output()}`,
    );
    const backup = await makeBackup(home);
    // The original goes on: a Job the copy knows nothing about.
    const later = await createJob(original, repo.id, 'After the backup');
    await waitFor(
      () => readFileSync(ran, 'utf8') === 'ran\nran\nran\n',
      20_000,
      `the third Job's developer\n${original.output()}`,
    );
    const groups = factoryGroups(home.dir);
    expect(groups).toHaveLength(2);

    const restored = await restoreInto(backup);
    expect(readFileSync(join(restored.dir, 'token'), 'utf8')).not.toContain(home.token());
    expect(statSync(join(restored.dir, 'token')).mode & 0o077).toBe(0);
    const kept = filesIn(backup);
    const [working] = await of<WorktreeBody[]>(original, running.id, 'worktrees');
    const worktree = filesIn(working?.path ?? '');
    expect(worktree.length).toBeGreaterThan(3);
    const runs = () => readFileSync(`${script}.runs.json`, 'utf8');
    const scripted = runs();
    const copy = await startRuntime(restored);
    expect((await copy.request('/v1/jobs', { token: home.token() })).status).toBe(401);

    // Its history, as it was: everything but the Job created since.
    const jobs = await json<JobBody[]>(copy.request('/v1/jobs'));
    expect(jobs.map((j) => j.id).sort()).toEqual([done.id, running.id].sort());
    expect(jobs.map((j) => j.id)).not.toContain(later.id);
    expect((await json<JobBody>(copy.request(`/v1/jobs/${done.id}`))).status).toBe('completed');
    for (const what of ['events', 'attempts', 'reviews', 'artifacts', 'logs']) {
      expect(await of(copy, done.id, what), what).toEqual(await of(original, done.id, what));
    }
    const artifacts = await of<{ id: string }[]>(copy, done.id, 'artifacts');
    expect(artifacts.length).toBeGreaterThan(5);
    for (const { id } of artifacts) {
      const content = `/v1/artifacts/${id}/content`;
      expect(await (await copy.request(content)).text()).toBe(
        await (await original.request(content)).text(),
      );
    }
    const before = await of<EventBody[]>(original, running.id, 'events');
    const after = await of<EventBody[]>(copy, running.id, 'events');
    expect(after.slice(0, before.length)).toEqual(before);

    // New local paths, with the clone's commits, files and origin.
    const [repository] = await json<[{ clonePath: string; source: string }]>(
      copy.request('/v1/repositories'),
    );
    expect(repository.clonePath.startsWith(restored.workspaceRoot)).toBe(true);
    const [attempt] = await of<AttemptBody[]>(copy, done.id, 'attempts');
    expect(git(repository.clonePath, ['show', `${attempt?.headSha ?? ''}:src/math.ts`])).toContain(
      'export function sum',
    );
    expect(existsSync(join(repository.clonePath, 'src', 'math.ts'))).toBe(true);
    expect(git(repository.clonePath, ['remote', 'get-url', 'origin']).trim()).toBe(
      repository.source,
    );

    // The interrupted work is marked for recovery, and its Worktree is lost, never clean.
    const [lost] = await of<WorktreeBody[]>(copy, running.id, 'worktrees');
    const [live] = await of<WorktreeBody[]>(original, running.id, 'worktrees');
    expect(lost?.state).toBe('lost');
    expect(lost?.path.startsWith(restored.workspaceRoot)).toBe(true);
    expect(live?.state).toBe('active');
    expect(lost?.path).not.toBe(live?.path);
    expect(await of<AttemptBody[]>(copy, running.id, 'attempts')).toMatchObject([
      { state: 'interrupted', exitReason: 'interrupted' },
    ]);
    const [blocked] = await of<TaskBody[]>(copy, running.id, 'tasks');
    expect(blocked).toMatchObject({
      state: 'blocked',
      blocker: { kind: 'recovery', reason: 'recovery_uncertain' },
    });
    expect(blocked?.blocker?.detail).toMatch(/uncommitted work .*lost/i);
    expect(await json(copy.request('/v1/activity'))).toMatchObject({ attempts: [] });

    // Nothing can be changed through the API, the Inbox included.
    const items = await json<{ id: string; version: number; jobId: string }[]>(
      copy.request('/v1/inbox'),
    );
    expect(items).toHaveLength(1);
    const [item] = items;
    const refused: [string, unknown][] = [
      ['/v1/jobs', { repositoryId: repo.id, title: 'New', description: 'x' }],
      [`/v1/jobs/${running.id}/cancel`, { expectedVersion: 0 }],
      [`/v1/jobs/${running.id}/resume`, { expectedVersion: 0 }],
      [
        `/v1/inbox/${item?.id ?? ''}/decide`,
        { expectedVersion: item?.version, option: 'retry_now' },
      ],
      ['/v1/factory/config/set', { key: 'concurrency.global', value: 2 }],
      ['/v1/repositories/inspect', { path: repository.source }],
      ['/v1/backups', { directory: join(tempDir(), 'again') }],
    ];
    for (const [path, body] of refused) {
      const res = await post(copy, path, body);
      expect([path, res.status, (await json<{ error: string }>(res)).error]).toEqual([
        path,
        409,
        HELD,
      ]);
    }
    // Nor do reads that reach outside it.
    for (const path of ['/v1/doctor', '/v1/onboarding/checks']) {
      expect((await copy.request(path)).status, path).toBe(409);
    }

    // It stays held across a restart (and a crash), and says so everywhere.
    const shows = async (rt: RunningRuntime) => {
      expect(await json(rt.request('/v1/restore'))).toMatchObject({ state: 'held' });
      const status = await restored.cli(['status']);
      expect(status.stdout).toMatch(/RESTORE HOLD/);
    };
    await shows(copy);
    const settled = await of<EventBody[]>(copy, running.id, 'events');
    expect(await copy.stop()).toBe(0);
    const again = await startRuntime(restored);
    await shows(again);
    await again.kill();
    const third = await startRuntime(restored);
    await shows(third);
    const dash = await startDashboard(restored);
    for (const page of ['/', '/backups']) expect(await dash.html(page)).toContain('Restore Hold');
    await sleep(2_000); // longer than a scheduler's poll
    expect(await of<EventBody[]>(third, running.id, 'events')).toEqual(settled);

    // Nothing outside it changed: no Harness ran, and the original's process and work live on.
    expect(runs()).toBe(scripted);
    expect(factoryGroups(restored.dir)).toEqual([]);
    expect(factoryGroups(home.dir)).toEqual(groups);
    expect(existsSync(lost?.path ?? '')).toBe(false);
    expect(await original.request('/v1/status')).toMatchObject({ status: 200 });
    expect(filesIn(backup)).toEqual(kept);
    expect(filesIn(live?.path ?? '')).toEqual(worktree);
    expect((await home.cli(['backup', 'verify', backup])).code).toBe(0);
  }, 90_000);

  it('refuses anything but a whole backup and empty directories, and writes nothing then', async () => {
    const home = await initializedHome();
    useFakeHarness(home, VALID_SCRIPT);
    const rt = await startRuntime(home);
    await registeredRepo(rt);
    const backup = await makeBackup(home);
    expect(await rt.stop()).toBe(0);

    // Never over another factory, whichever of its directories is named.
    const other = await initializedHome();
    const token = other.token();
    const over = await other.cli(['restore', backup, '--workspace-root', join(tempDir(), 'ws')]);
    expect(over.code).toBe(1);
    expect(over.stderr).toMatch(/not empty/);
    expect(other.token()).toBe(token);
    const fresh = emptyHome();
    const used = await fresh.cli(['restore', backup, '--workspace-root', home.workspaceRoot]);
    expect(used.code).toBe(1);
    expect(used.stderr).toMatch(/not empty/);
    expect(existsSync(fresh.dir)).toBe(false);
    const inside = await fresh.cli(['restore', backup, '--workspace-root', join(backup, 'ws')]);
    expect(inside.code).toBe(1);
    expect(existsSync(join(backup, 'ws'))).toBe(false);

    const config = join(backup, 'config.json');
    const content = readFileSync(config);
    writeFileSync(config, content.toString().replace('{', '{ '));
    const damaged = await fresh.cli(['restore', backup]);
    expect(damaged.code).toBe(1);
    expect(damaged.stderr).toMatch(/config\.json is damaged or changed/);
    expect(existsSync(fresh.dir)).toBe(false);
    writeFileSync(config, content);
    const ok = await fresh.cli(['restore', backup]); // control
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/Restore Hold/);
    expect((await fresh.cli(['restore', backup])).code).toBe(1);
  });

  it('two restores into one home at once: exactly one wins, and the other deletes none of its files', async () => {
    const home = await initializedHome();
    useFakeHarness(home, VALID_SCRIPT);
    const rt = await startRuntime(home);
    await registeredRepo(rt);
    const backup = await makeBackup(home);
    expect(await rt.stop()).toBe(0);
    const target = emptyHome();
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        target.cli(['restore', backup, '--workspace-root', target.workspaceRoot]),
      ),
    );
    expect(results.map((r) => r.code).sort()).toEqual([0, 1, 1]);
    const copy = await startRuntime(target);
    expect(await json(copy.request('/v1/restore'))).toMatchObject({ state: 'held' });
    const [repo] = await json<[{ clonePath: string }]>(copy.request('/v1/repositories'));
    expect(git(repo.clonePath, ['status', '--porcelain'])).toBe('');
  });

  it("never starts on a backup's database that was only copied into a home", async () => {
    const home = await initializedHome();
    const rt = await startRuntime(home);
    const backup = await makeBackup(home);
    expect(await rt.stop()).toBe(0);

    const copied = await initializedHome();
    copyFileSync(join(backup, 'factory.db'), join(copied.dir, 'factory.db'));
    await expect(startRuntime(copied)).rejects.toThrow(/factory restore/);
    await (await startRuntime(home)).stop(); // control: the original starts
  });
});

describe('Restore Hold', () => {
  it('makes no GitHub call, push, merge or cleanup that the original would make', async () => {
    const FULL_NAME = 'acme/tiny-ts';
    const gh = await fakeGitHub();
    const src = tinyTsRepo();
    git(src, ['remote', 'add', 'origin', gh.addRepository(FULL_NAME, src).remoteUrl]);
    const home = await initializedHome();
    useFakeHarness(home, VALID_SCRIPT);
    patchFactoryConfig(home, {
      github: {
        ...{ token: 'env:GH_ACCESS', apiBaseUrl: gh.url },
        ...{ pollIntervalMs: 250, checksGraceMs: 600_000 },
      },
    });
    const env = { ...gh.gitEnv(), GH_ACCESS: 'fake-gh-access-0123456789' };
    const original = await startRuntime(home, { env });
    await createProject(original, 'demo');
    const added = await home.cli([
      ...['repo', 'add', src, '--project', 'demo', '--yes', '--intake-label', 'factory'],
      ...['--merge-policy', 'human_approval'],
    ]);
    expect(added.code, added.stderr).toBe(0);
    const [repo] = await json<[{ id: string; projectId: string }]>(
      original.request('/v1/repositories'),
    );
    await declareCommands(original, repo.id);
    await skipPlanApproval(original, repo.projectId);

    // One Job waits for its merge. Another is cancelled, and GitHub is failing the cleanup
    // a human decided, so it is still to be carried out.
    const open = await createJob(original, repo.id, 'Open');
    await waitForJob(original, open.id, (j) => j.status === 'waiting_human', 25_000);
    const cancelled = await createJob(original, repo.id, 'Cancelled');
    const waiting = await waitForJob(
      original,
      cancelled.id,
      (j) => j.status === 'waiting_human',
      25_000,
    );
    const branch = (id: string) => gh.branchHead(FULL_NAME, `factory/${id}/integration`);
    expect(branch(open.id)).toBeDefined();
    expect(branch(cancelled.id)).toBeDefined();
    await waitFor(
      async () => {
        const now = await json<JobBody>(original.request(`/v1/jobs/${cancelled.id}`));
        const res = await post(original, `/v1/jobs/${cancelled.id}/cancel`, {
          expectedVersion: now.version,
        });
        return res.ok;
      },
      10_000,
      `${waiting.id} to be cancelled`,
    );
    const items = await json<{ id: string; kind: string; version: number }[]>(
      original.request('/v1/inbox'),
    );
    const cleanup = items.find((i) => i.kind === 'cleanup');
    for (let i = 0; i < 50; i++) {
      gh.simulate({ kind: 'server_error', status: 503 }, { path: /pulls\/2$/ });
    }
    const answered = await home.cli([
      ...['inbox', 'answer', cleanup?.id ?? '', '--answer', 'worktrees=discard'],
      ...['--answer', 'pull_request=close', '--answer', 'remote_branch=delete'],
    ]);
    expect(answered.code, answered.stderr).toBe(0);
    const backup = await makeBackup(home);
    expect(gh.pullRequests(FULL_NAME).map((p) => p.state)).toEqual(['open', 'open']);
    expect(await original.stop()).toBe(0);

    gh.addIssue(FULL_NAME, { title: 'Labelled since', labels: ['factory'] });
    const refs = () => [branch(open.id), branch(cancelled.id)];
    const heads = refs();
    const restored = await restoreInto(backup);
    const calls = gh.requests.length;
    const copy = await startRuntime(restored, { env });
    expect(await json(copy.request('/v1/restore'))).toMatchObject({ state: 'held' });
    expect((await json<JobBody[]>(copy.request('/v1/jobs'))).length).toBe(2);
    await sleep(3_000);
    expect(gh.requests.length).toBe(calls);
    expect(refs()).toEqual(heads);
    expect(gh.pullRequests(FULL_NAME).map((p) => p.state)).toEqual(['open', 'open']);
    expect(await copy.stop()).toBe(0);

    // Control: the original, started again, does call GitHub.
    await startRuntime(home, { env });
    await waitFor(() => gh.requests.length > calls, 10_000, 'a GitHub call');
  }, 90_000);

  it('marks Budgets incomplete, and keeps a saved Usage Window', async () => {
    const home = await initializedHome();
    const clock = testClock(home);
    const until = new Date(clock.now() + 3_600_000).toISOString();
    useFakeHarness(
      home,
      scriptWith({
        triage: [
          { usage: { inputTokens: 10, outputTokens: 0 }, ...triage() },
          { usage: { inputTokens: 10, outputTokens: 0 }, ...triage() },
        ],
        discovery: [{ limit: { kind: 'usage_window', resetAt: until }, exitCode: 1 }],
      }),
    );
    const rt = await startRuntime(home, { env: clock.env });
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    const account = async (from: RunningRuntime) => {
      const [active] = await json<[{ id: string; pause: { until: string | null } | null }]>(
        from.request('/v1/harness-accounts'),
      );
      return active;
    };
    await waitFor(async () => (await account(rt)).pause !== null, 20_000, 'the Usage Window');
    const { id: accountId, pause } = await account(rt);
    const budgets = (from: RunningRuntime) => json<BudgetBody[]>(from.request('/v1/budgets'));
    for (const [scope, subject] of [
      ['job', job.id],
      ['project', 'demo'],
      ['account', accountId],
    ] as const) {
      const set = await home.cli(
        ['budget', 'set', scope, subject, 'tokens'].concat(
          scope === 'project' ? ['--warn', '1000000'] : ['--soft', '1000000'],
        ),
      );
      expect(set.code, set.stderr).toBe(0);
    }
    const backup = await makeBackup(home);
    const was = await budgets(rt);
    expect(was.map((b) => b.restoredFrom)).toEqual([null, null, null]);

    const restored = await restoreInto(backup);
    const copy = await startRuntime(restored);
    const now = await budgets(copy);
    expect(now.map((b) => [b.scope, b.incomplete, b.restoredFrom !== null])).toEqual([
      ['job', true, true],
      ['project', true, true],
      ['account', true, true],
    ]);
    // A warning alone never stops work; a soft limit does, until a human authorizes more.
    expect(now.map((b) => [b.scope, b.stops])).toEqual([
      ['job', true],
      ['project', false],
      ['account', true],
    ]);
    const listed = await restored.cli(['budget', 'list']);
    expect(listed.stdout).toMatch(/incomplete: .*restored/);
    expect((await account(copy)).pause).toEqual(pause);
    expect(pause?.until).toBe(until);
  });
});

function triage(): Record<string, unknown> {
  return { output: { summary: 'Add a sum() helper.', type: 'feature', risk: 'low' } };
}
