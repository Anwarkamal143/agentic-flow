/**
 * The factory's Claude Code hooks (#150, #151; ADR-0086, ADR-0103, ADR-0104),
 * with a stand-in CLI (`tests/support/claude-stub.mjs`) that follows Claude
 * Code's published hooks reference. It is NOT Claude Code: nothing here shows
 * that the real CLI runs these hooks.
 */
import { existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  initializedHome,
  startRuntime,
  tempDir,
  type RunningRuntime,
  type TestHome,
} from '../support/factory.js';
import {
  json,
  post,
  registeredRepo,
  skipPlanApproval,
  waitForJob,
  type EventBody,
  type JobBody,
} from '../support/api.js';
import {
  claudeStub,
  flagValues,
  useClaudeCode,
  validResponses,
  type StubScenario,
} from '../support/claude.js';
import { startDashboard } from '../support/dashboard.js';
import { killGroupsOnFinish, waitFor } from '../support/processes.js';
import { makeBackup, releasedCopy } from '../support/restore.js';
import { validOutput } from '../support/scripts.js';

interface ItemBody {
  id: string;
  kind: string;
  taskId: string | null;
  stageId: string | null;
  subjectRef: string;
  question: string;
  why: string;
  options: { id: string }[];
  version: number;
}
interface TaskBody {
  id: string;
  key: string;
  state: string;
  maxRetries: number;
  blocker: { kind: string; reason: string; detail: string } | null;
}
interface AttemptBody {
  id: string;
  taskId: string;
  n: number;
  cause: string;
  state: string;
  exitReason: string | null;
  headSha: string | null;
  commits: string[];
  verificationRuns: { id: string }[];
}

/** A GitHub token pattern: a secret that must never be stored. */
const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4)}`;

async function started(
  scenario: StubScenario,
  opts: {
    config?: Record<string, unknown>;
    env?: Record<string, string>;
    prepare?: (home: TestHome) => void;
  } = {},
) {
  const stub = claudeStub(scenario);
  const home = await initializedHome();
  useClaudeCode(home, stub.command);
  opts.prepare?.(home);
  const rt = await startRuntime(home, opts.env === undefined ? {} : { env: opts.env });
  killGroupsOnFinish(rt);
  const repo = await registeredRepo(rt);
  await skipPlanApproval(rt, repo.projectId, opts.config ?? {});
  const res = await post(rt, '/v1/jobs', { repositoryId: repo.id, title: 'Add sum()' });
  expect(res.status).toBe(201);
  return { rt, stub, job: (await res.json()) as JobBody };
}

const items = (rt: RunningRuntime) => json<ItemBody[]>(rt.request('/v1/inbox'));
const tasks = (rt: RunningRuntime, id: string) =>
  json<TaskBody[]>(rt.request(`/v1/jobs/${id}/tasks`));
const attempts = (rt: RunningRuntime, id: string) =>
  json<AttemptBody[]>(rt.request(`/v1/jobs/${id}/attempts`));
const events = (rt: RunningRuntime, id: string) =>
  json<EventBody[]>(rt.request(`/v1/jobs/${id}/events?limit=1000`));
const settled = (job: JobBody) => job.status !== 'active';
const finished = (job: JobBody) => ['completed', 'failed'].includes(job.status);

async function decided(rt: RunningRuntime, item: ItemBody, option: string) {
  const res = await post(rt, `/v1/inbox/${item.id}/decide`, {
    ...{ expectedVersion: item.version, subjectRef: item.subjectRef, option },
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

/** The one open item: the Blocker Approval of a hook that couldn't be confirmed. */
async function hookItem(rt: RunningRuntime, jobId: string): Promise<ItemBody> {
  const job = await waitForJob(rt, jobId, settled, 30_000);
  expect(job.status, rt.output()).toBe('waiting_human');
  const [item, ...others] = await items(rt);
  expect(others).toEqual([]);
  expect(item).toMatchObject({ kind: 'blocker' });
  expect(item?.options.map((o) => o.id)).toEqual(['retry_now', 'cancel_job']);
  // What the check can't do is said where the human decides.
  expect(item?.why).toContain('after a tool has run');
  expect(item?.why).toContain('forged');
  if (item === undefined) throw new Error('unreachable');
  return item;
}

const runsOf = (stub: ReturnType<typeof claudeStub>, role: string) =>
  stub.invocations().filter((r) => r.role === role && r.child === undefined).length;

const [developer] = validResponses()['developer'] as [Record<string, unknown>];
const [reviewer] = validResponses()['reviewer'] as [Record<string, unknown>];
const [planner] = validResponses()['planner'] as [Record<string, unknown>];

describe('dangerous operations are denied through factory hooks', () => {
  it('denies them and tells the agent why, records each one redacted, and the Attempt goes on', async () => {
    const outside = tempDir('factory-hooks-outside-');
    const marker = join(outside, 'ran');
    const link = join(outside, 'token-link');
    const bash = (command: string) => ({ name: 'Bash', input: { command } });
    const write = (file_path: string) => ({ name: 'Write', input: { file_path, content: 'x' } });
    const read = (file_path: string) => ({ name: 'Read', input: { file_path } });
    const { rt, stub, job } = await started(
      {
        responses: {
          developer: [
            {
              ...developer,
              tools: [
                bash(`touch '${marker}' && git push https://x:${TOKEN}@example.test main`),
                bash(`sh -c "psql -c 'DROP TABLE users'"`),
                write(join(outside, 'a.txt')),
                bash(`ln -s '${outside}' escape`),
                write('escape/b.txt'),
                read('~/.ssh/id_ed25519'),
                read(link),
                // Allowed: the same words as data, and a file in the Worktree.
                bash('grep -rn "DROP TABLE" src; rm escape'),
                write('src/allowed.txt'),
                bash('rm src/allowed.txt'),
              ],
            },
          ],
        },
      },
      {
        prepare: (home) => {
          symlinkSync(join(home.dir, 'token'), link);
        },
      },
    );
    expect((await waitForJob(rt, job.id, finished, 30_000)).status, rt.output()).toBe('completed');

    const calls = stub.toolCalls().filter((c) => c.role === 'developer');
    expect(calls.slice(0, 10).map((c) => c.denied !== null)).toEqual([
      ...[true, true, true, false, true, true, true, false, false, false],
    ]);
    // The agent was told why, and nothing that was denied ran.
    expect(calls[0]?.denied).toContain('always denies this to agents');
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(outside, 'a.txt'))).toBe(false);
    expect(existsSync(join(outside, 'b.txt'))).toBe(false);

    const all = await events(rt, job.id);
    const denied = all.filter((e) => e.type === 'harness_run.tool_denied');
    expect(denied.map((e) => [e.payload['tool'], e.payload['rule']])).toEqual([
      ['Bash', 'git.push'],
      ['Bash', 'sql.destructive'],
      ['Write', 'file.outside_worktree'],
      ['Write', 'file.outside_worktree'],
      ['Read', 'file.credentials'],
      ['Read', 'file.credentials'],
    ]);
    expect(denied[0]?.payload).toMatchObject({ role: 'developer', rulesVersion: 2 });
    expect(JSON.stringify(all)).not.toContain(TOKEN);
    const [attempt, ...more] = (await attempts(rt, job.id)).filter((a) => a.cause !== 'merge');
    expect(more).toEqual([]);
    expect(attempt).toMatchObject({ state: 'passed', exitReason: 'completed' });
  });

  it('loads hooks only from its own settings, for every Role, and keeps the older denials', async () => {
    const { rt, stub, job } = await started({});
    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');
    const runs = stub.invocations();
    expect(new Set(runs.map((r) => r.role)).size).toBe(6);
    for (const run of runs) {
      expect(flagValues(run.argv, '--setting-sources')).toEqual(['']);
      const [settings] = flagValues(run.argv, '--settings');
      expect(settings?.startsWith(join(rt.home.dir, 'run'))).toBe(true);
      expect(flagValues(run.argv, '--disallowed-tools')).toContain('Bash(gh:*)');
    }
    const dev = runs.find((r) => r.role === 'developer');
    for (const rule of ['Bash(git push:*)', 'Bash(git reset --hard:*)', 'Bash(git clean:*)']) {
      expect(flagValues(dev?.argv ?? [], '--disallowed-tools')).toContain(rule);
    }
  });

  it('doctor and startup refuse a CLI that can’t load the hooks safely, without a Harness Run', async () => {
    for (const [scenario, problem] of [
      [{ helpOmits: ['--settings'] }, /does not list --settings/],
      // Before 2.1.295, a hook that fails lets the tool call go ahead.
      [{ version: '2.1.294' }, /2\.1\.295 or later/],
    ] as const) {
      const stub = claudeStub({ ...scenario, helpOmits: [...(scenario.helpOmits ?? [])] });
      const home = await initializedHome();
      useClaudeCode(home, stub.command);
      await expect(startRuntime(home)).rejects.toThrow(problem);
      expect(stub.invocations()).toEqual([]);
    }
    const doctor = async (stub: ReturnType<typeof claudeStub>) => {
      const env = { PATH: `${stub.dir}:${String(process.env['PATH'])}` };
      const rt = await startRuntime(await initializedHome(), { env });
      const { stdout } = await rt.home.cli(['doctor'], { env });
      expect(stub.invocations()).toEqual([]);
      return stdout;
    };
    expect(await doctor(claudeStub({ version: '2.1.294' }))).toContain('2.1.295 or later');
    const fine = await doctor(claudeStub({}));
    expect(fine).toContain('guardrail');
    expect(fine).toContain('not been tested with the real Claude Code');
  });
});

describe('a run whose hook can’t be confirmed is never accepted', () => {
  it.each([
    'off',
    'no_session',
    'no_decision',
    'crash',
    'other_session',
    'other_tool',
    'other_value',
  ])('developer, exit 0 (%s): its work is kept, and only a human starts another', async (hooks) => {
    const { rt, stub, job } = await started(
      {
        responses: {
          developer: [
            { ...developer, hooks },
            { ...developer, steps: [] },
          ],
        },
      },
      { config: { maxRetries: 0, maxAttempts: 1 } },
    );
    const item = await hookItem(rt, job.id);
    const [task] = await tasks(rt, job.id);
    expect(task).toMatchObject({
      state: 'blocked',
      blocker: { kind: 'human', reason: 'hook_unconfirmed' },
    });
    expect(item.taskId).toBe(task?.id);
    const [first] = await attempts(rt, job.id);
    expect(first).toMatchObject({ state: 'interrupted', exitReason: 'hook_unconfirmed' });
    expect(first?.verificationRuns).toEqual([]);
    // The stand-in's hooks fail closed when they crash, so only then did nothing run.
    expect(first?.commits).toHaveLength(hooks === 'crash' ? 0 : 1);
    const artifacts = await json<{ kind: string }[]>(rt.request(`/v1/jobs/${job.id}/artifacts`));
    expect(artifacts.map((a) => a.kind)).not.toContain('task_result');
    // No Retry is left, and none starts by itself.
    await new Promise((r) => setTimeout(r, 1_500));
    expect(runsOf(stub, 'developer')).toBe(1);
    if (hooks !== 'off') return;

    await decided(rt, item, 'retry_now');
    expect((await waitForJob(rt, job.id, finished, 30_000)).status, rt.output()).toBe('completed');
    const all = (await attempts(rt, job.id)).filter((a) => a.taskId === task?.id);
    expect(all.map((a) => [a.cause, a.state])).toEqual([
      ['initial', 'interrupted'],
      ['retry', 'passed'],
    ]);
    expect(all[1]?.commits).toContain(first?.headSha);
    expect((await tasks(rt, job.id))[0]?.maxRetries).toBe(1);
  });

  it('stops the run as soon as a tool has run unchecked, and the dashboard says what that means', async () => {
    const { rt, stub, job } = await started({
      responses: { developer: [{ ...developer, hooks: 'no_decision', afterTools: 'hang' }] },
    });
    const item = await hookItem(rt, job.id);
    const run = stub.invocations().filter((r) => r.role === 'developer');
    // It would never end by itself. It may be stopped before it starts its child process.
    const pids = [run[0]?.pid, run[1]?.child].filter((p) => p !== undefined);
    expect(pids.length).toBeGreaterThan(0);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
    expect(await json(rt.request('/v1/activity'))).toMatchObject({ attempts: [] });
    const dashboard = await startDashboard(rt.home);
    const page = await dashboard.html(`/inbox/${item.id}`);
    expect(page).toContain('after a tool has run');
    expect(page).toContain('forged');
  });

  it('review: a retry repeats only the review, on the same Attempt and SHAs', async () => {
    const { rt, stub, job } = await started(
      {
        // Exit 0 with no tool call at all: only the session record is missing.
        responses: { reviewer: [{ ...reviewer, hooks: 'no_session' }, reviewer] },
      },
      { config: { maxRetries: 0, maxAttempts: 1 } },
    );
    const item = await hookItem(rt, job.id);
    const [held] = await attempts(rt, job.id);
    expect(held).toMatchObject({ n: 1, state: 'in_review', exitReason: null });
    expect((await tasks(rt, job.id))[0]).toMatchObject({
      ...{ id: item.taskId, state: 'blocked', blocker: { reason: 'hook_unconfirmed' } },
    });
    expect(await json(rt.request(`/v1/jobs/${job.id}/reviews`))).toEqual([]);

    // It holds nothing, and is still held after a restart.
    expect(await rt.stop()).toBe(0);
    const again = await startRuntime(rt.home);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(runsOf(stub, 'reviewer')).toBe(1);

    await decided(again, item, 'retry_now');
    expect((await waitForJob(again, job.id, finished, 30_000)).status).toBe('completed');
    const all = (await attempts(again, job.id)).filter((a) => a.taskId === item.taskId);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: held?.id, headSha: held?.headSha, state: 'passed' });
    expect(all[0]?.verificationRuns).toEqual(held?.verificationRuns);
    expect([runsOf(stub, 'developer'), runsOf(stub, 'reviewer')]).toEqual([1, 2]);
    expect((await tasks(again, job.id))[0]?.maxRetries).toBe(0);
  });

  it.each(['cancel', 'replan'])('review: a %s while it waits ends its Attempt too', async (how) => {
    const { rt, job } = await started({
      responses: {
        planner: [planner, { output: { tasks: [otherTask('new-task')] } }],
        reviewer: [{ ...reviewer, hooks: 'no_session' }],
      },
    });
    const item = await hookItem(rt, job.id);
    if (how === 'cancel') {
      await decided(rt, item, 'cancel_job');
    } else {
      const { version } = await json<JobBody>(rt.request(`/v1/jobs/${job.id}`));
      const res = await post(rt, `/v1/jobs/${job.id}/replan`, {
        ...{ expectedVersion: version, feedback: 'Do something else.' },
      });
      expect(res.status, await res.clone().text()).toBe(200);
    }
    const taskState = async () => (await tasks(rt, job.id)).find((t) => t.id === item.taskId);
    const deadline = Date.now() + 20_000;
    while ((await taskState())?.state !== 'cancelled' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const held = (await attempts(rt, job.id)).filter((a) => a.taskId === item.taskId);
    expect(held.map((a) => a.state)).toEqual(['cancelled']);
    const worktrees = await json<{ taskId: string; state: string }[]>(
      rt.request(`/v1/jobs/${job.id}/worktrees`),
    );
    expect(worktrees.find((w) => w.taskId === item.taskId)?.state).toBe('preserved');
    expect((await items(rt)).map((i) => i.id)).not.toContain(item.id);
  });

  it('review: after a restore its Worktree is lost, so its Attempt ends and a retry starts another', async () => {
    const { rt, job } = await started({
      responses: {
        developer: [developer, { ...developer, steps: [] }],
        reviewer: [{ ...reviewer, hooks: 'no_session' }, reviewer],
      },
    });
    const item = await hookItem(rt, job.id);
    const backup = await makeBackup(rt.home);
    expect(await rt.stop()).toBe(0);

    const copy = await releasedCopy(backup);
    killGroupsOnFinish(copy);
    const [held] = (await attempts(copy, job.id)).filter((a) => a.taskId === item.taskId);
    expect(held?.state).toBe('interrupted');
    const [open, ...others] = await items(copy);
    expect(others).toEqual([]);
    expect(open?.id).not.toBe(item.id);
    expect((await tasks(copy, job.id))[0]?.blocker?.reason).toBe('recovery_uncertain');

    const resumed = await copy.home.cli(['job', 'resume', job.id]);
    expect(resumed.code, resumed.stderr).toBe(0);
    if (open === undefined) throw new Error('unreachable');
    await decided(copy, open, 'retry_now');
    expect((await waitForJob(copy, job.id, finished, 30_000)).status).toBe('completed');
    const all = (await attempts(copy, job.id)).filter((a) => a.taskId === item.taskId);
    expect(all.map((a) => [a.cause, a.state])).toEqual([
      ['initial', 'interrupted'],
      ['retry', 'passed'],
    ]);
  });

  it.each(['developer', 'reviewer'])(
    'an expired lease never retries it (%s)',
    async (role) => {
      const [valid] = validResponses()[role] as [Record<string, unknown>];
      const { rt, stub, job } = await started(
        {
          responses: {
            [role]: [
              {
                ...{ ...valid, hooks: 'no_session', steps: [], afterTools: 'hang' },
                // Its call never gets a result, so only the end shows the missing record.
                pendingCall: true,
              },
              valid,
            ],
          },
        },
        { env: { FACTORY_TEST_FREEZE_HEARTBEAT: '1', FACTORY_TEST_LEASE_TTL_MS: '6000' } },
      );
      const item = await hookItem(rt, job.id);
      expect(runsOf(stub, role)).toBe(1);
      const [swept] = await attempts(rt, job.id);
      expect(swept).toMatchObject(
        role === 'developer'
          ? { state: 'interrupted', exitReason: 'hook_unconfirmed' }
          : { state: 'in_review', exitReason: null },
      );
      // With normal leases again, the human's retry repeats only that step.
      expect(await rt.stop()).toBe(0);
      const again = await startRuntime(rt.home);
      killGroupsOnFinish(again);
      await decided(again, item, 'retry_now');
      expect((await waitForJob(again, job.id, finished, 30_000)).status).toBe('completed');
      expect([runsOf(stub, 'developer'), runsOf(stub, 'reviewer')]).toEqual(
        role === 'developer' ? [2, 1] : [1, 2],
      );
    },
    60_000,
  );

  it.each(['planner', 'developer'])(
    'a shutdown never hides it, so nothing starts again by itself (%s)',
    async (role) => {
      const [valid] = validResponses()[role] as [Record<string, unknown>];
      const fault = { hooks: 'no_session', steps: [], afterTools: 'hang', pendingCall: true };
      const { rt, stub, job } = await started({
        responses: { [role]: [{ ...valid, ...fault }, valid] },
      });
      const hung = () => stub.invocations().some((r) => r.role === role && r.child !== undefined);
      await waitFor(hung, 30_000, `the ${role} to hang`);
      expect(await rt.stop()).toBe(0);
      const again = await startRuntime(rt.home);
      killGroupsOnFinish(again);
      await hookItem(again, job.id);
      expect(runsOf(stub, role)).toBe(1);
    },
  );

  it('Integration Review: the Integration Task owns it, and the retry repeats only that review', async () => {
    const write = (key: string) => ({
      ...developer,
      steps: [
        { write: { path: `docs/${key}.md`, content: key } },
        { commit: `Write docs/${key}.md` },
      ],
    });
    const { rt, stub, job } = await started({
      responses: {
        planner: [{ output: { tasks: [otherTask('a'), otherTask('b', ['a'])] } }],
        developer: [write('a'), write('b')],
        reviewer: [reviewer, reviewer],
        // How the stand-in names the Role of the Integration Review's prompt.
        Integration: [{ ...reviewer, hooks: 'no_session' }, reviewer],
      },
    });
    const item = await hookItem(rt, job.id);
    const integration = (await tasks(rt, job.id)).find((t) => t.key === 'integration');
    expect(item).toMatchObject({ taskId: integration?.id, stageId: 'integration_review' });
    expect(integration?.state).toBe('blocked');
    await decided(rt, item, 'retry_now');
    expect((await waitForJob(rt, job.id, finished, 30_000)).status, rt.output()).toBe('completed');
    const own = (await attempts(rt, job.id)).filter((a) => a.taskId === integration?.id);
    expect(own.map((a) => [a.cause, a.state])).toEqual([['merge', 'passed']]);
    expect(['developer', 'reviewer', 'Integration'].map((role) => runsOf(stub, role))).toEqual([
      2, 2, 2,
    ]);
  });

  it('proposal Stage: the Stage Run owns it, and the retry repeats only that run', async () => {
    const { rt, stub, job } = await started({
      responses: {
        // The re-prompt's hook fails: the first planner run isn't repeated.
        planner: [{ output: { tasks: [] } }, { ...planner, hooks: 'off' }, planner],
      },
    });
    const item = await hookItem(rt, job.id);
    expect(item).toMatchObject({ taskId: null, stageId: 'planning' });
    const held = await json<JobBody>(rt.request(`/v1/jobs/${job.id}`));
    expect(held.stageRuns.find((s) => s.stageId === 'planning')).toMatchObject({
      ...{ state: 'waiting_human', blocker: { reason: 'hook_unconfirmed' } },
    });
    const artifacts = await json<{ kind: string }[]>(rt.request(`/v1/jobs/${job.id}/artifacts`));
    expect(artifacts.map((a) => a.kind)).not.toContain('plan');
    await decided(rt, item, 'retry_now');
    expect((await waitForJob(rt, job.id, finished, 30_000)).status, rt.output()).toBe('completed');
    expect([runsOf(stub, 'specifier'), runsOf(stub, 'planner')]).toEqual([1, 3]);
    const prompts = stub.invocations().filter((r) => r.role === 'planner');
    expect(prompts[2]?.prompt).toBe(prompts[1]?.prompt);
  });

  it.each(['planner', 'developer', 'reviewer'])(
    'a crash after the problem is saved still waits for a human (%s)',
    async (role) => {
      const [valid] = validResponses()[role] as [Record<string, unknown>];
      const { rt, stub, job } = await started(
        {
          responses: {
            [role]: [
              {
                ...{ ...valid, hooks: 'no_decision', afterTools: 'hang' },
                // It may be killed at any point after this call, so it changes nothing.
                ...{ tools: [{ name: 'Bash', input: { command: 'true' } }], steps: [] },
              },
              valid,
            ],
          },
        },
        { env: { FACTORY_TEST_CRASH_AT: 'hook.after_problem_saved' } },
      );
      await rt.exited;
      const again = await startRuntime(rt.home);
      killGroupsOnFinish(again);
      const item = await hookItem(again, job.id);
      await new Promise((r) => setTimeout(r, 1_500));
      expect(runsOf(stub, role)).toBe(1);
      const pids = stub.invocations().flatMap((r) => (r.role === role ? [r.child ?? r.pid] : []));
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow('ESRCH');

      await decided(again, item, 'retry_now');
      expect((await waitForJob(again, job.id, finished, 30_000)).status).toBe('completed');
      expect(runsOf(stub, role)).toBe(2);
    },
  );
});

/** A Plan Task that writes `docs/<key>.md`. */
function otherTask(key: string, dependsOn: string[] = []) {
  const [base] = (validOutput('planning') as { tasks: Record<string, unknown>[] }).tasks;
  return {
    ...structuredClone(base),
    ...{ key, title: `Write docs/${key}.md`, dependsOn },
    scope: { writable: [`docs/${key}.md`], forbidden: [] },
    verification: [
      { key: 'test', command: 'exists', args: [`docs/${key}.md`], criteria: ['AC-01'] },
    ],
  };
}
