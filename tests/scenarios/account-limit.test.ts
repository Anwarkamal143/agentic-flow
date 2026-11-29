/**
 * The Harness Account's limit on concurrent Harness Runs (#134, ADR-0082,
 * ADR-0093). Every Harness Run counts: the proposal Stages', the developer's
 * and the reviewer's. Waiting work holds no Lease or capacity token and says
 * why it waits. A run that can't be proven stopped still counts.
 */
import { rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createJob,
  declareCommands,
  json,
  post,
  registeredRepo,
  waitForJob,
  type EventBody,
} from '../support/api.js';
import { startDashboard } from '../support/dashboard.js';
import {
  initializedHome,
  startRuntime,
  useFakeHarness,
  type RunningRuntime,
  type TestHome,
} from '../support/factory.js';
import { killGroup, killGroupsOnFinish, waitFor } from '../support/processes.js';
import {
  FIXTURE_COMMANDS,
  scriptWith,
  validOutput,
  validReviewResponse,
  validTaskResponse,
} from '../support/scripts.js';

interface WaitBody {
  taskKey: string | null;
  stageId: string;
  reasons: { reason: string; detail: string }[];
}
interface JobUsageBody {
  runs: { role: string; state: string }[];
  waits: WaitBody[];
}
interface AttemptBody {
  id: string;
  cause: string;
  state: string;
}

const events = (rt: RunningRuntime, jobId: string) =>
  json<EventBody[]>(rt.request(`/v1/jobs/${jobId}/events`));
const usage = (rt: RunningRuntime, jobId: string) =>
  json<JobUsageBody>(rt.request(`/v1/jobs/${jobId}/usage`));
const attempts = (rt: RunningRuntime, jobId: string) =>
  json<AttemptBody[]>(rt.request(`/v1/jobs/${jobId}/attempts`));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

async function accountId(rt: RunningRuntime): Promise<string> {
  const [account] = await json<{ id: string }[]>(rt.request('/v1/harness-accounts'));
  if (account === undefined) throw new Error('no Harness Account');
  return account.id;
}

async function setLimit(rt: RunningRuntime, value: string): Promise<void> {
  const set = await rt.home.cli([
    'account',
    'set',
    await accountId(rt),
    'maxConcurrentRuns',
    value,
  ]);
  expect(set.code, set.stderr).toBe(0);
}

async function eventOf(
  rt: RunningRuntime,
  jobId: string,
  type: string,
  role?: string,
): Promise<EventBody> {
  let found: EventBody | undefined;
  await waitFor(
    async () => {
      found = (await events(rt, jobId)).find(
        (e) => e.type === type && (role === undefined || e.payload['role'] === role),
      );
      return found !== undefined;
    },
    30_000,
    `${type} ${role ?? ''}\n${rt.output()}`,
  );
  if (found === undefined) throw new Error('unreachable');
  return found;
}

const waitsFor = (rt: RunningRuntime, jobId: string, reason: string) =>
  waitFor(
    async () =>
      (await usage(rt, jobId)).waits.some((w) => w.reasons.some((r) => r.reason === reason)),
    20_000,
    `a wait for ${reason}\n${rt.output()}`,
  );

/** The most Harness Runs of these Jobs that ran at once. */
async function mostAtOnce(rt: RunningRuntime, jobIds: string[]): Promise<number> {
  const all = (await Promise.all(jobIds.map((id) => events(rt, id))))
    .flat()
    .sort((a, b) => a.seq - b.seq);
  let now = 0;
  let most = 0;
  for (const { type } of all) {
    if (type === 'harness_run.started') most = Math.max(most, ++now);
    if (type === 'harness_run.finished') now--;
  }
  return most;
}

async function runtimeWith(script: string, home?: TestHome): Promise<RunningRuntime> {
  const h = home ?? (await initializedHome());
  useFakeHarness(h, script);
  const rt = await startRuntime(h);
  killGroupsOnFinish(rt);
  return rt;
}

describe('the limit on concurrent Harness Runs', { timeout: 120_000 }, () => {
  it('is never exceeded by Tasks, reviews and proposal Stages together, and is unlimited by default', async () => {
    const slow = { delayMs: 1_000 };
    const script = scriptWith(
      { triage: [{ output: validOutput('triage'), ...slow }] },
      { 'add-sum': [{ ...validTaskResponse(), ...slow }] },
      { 'add-sum': [{ ...validReviewResponse(), ...slow }] },
    );
    const run = async (limit?: string) => {
      const rt = await runtimeWith(script);
      const repo = await registeredRepo(rt);
      if (limit !== undefined) await setLimit(rt, limit);
      const ids: string[] = [];
      for (const title of ['One', 'Two', 'Three']) {
        ids.push((await createJob(rt, repo.id, title)).id);
      }
      for (const id of ids) {
        const job = await waitForJob(rt, id, (j) => j.status !== 'active', 90_000);
        expect(job.status, rt.output()).toBe('completed');
      }
      return mostAtOnce(rt, ids);
    };
    // The control: without a limit, they do run at once.
    expect(await run()).toBeGreaterThan(1);
    expect(await run('1')).toBe(1);
  });

  it('says why work waits, and starts it once the limit is raised', async () => {
    const rt = await runtimeWith(
      scriptWith({}, { 'add-sum': [{ ...validTaskResponse(), delayMs: 15_000 }] }),
    );
    const repo = await registeredRepo(rt);
    await setLimit(rt, '1');
    const first = await createJob(rt, repo.id);
    await eventOf(rt, first.id, 'harness_run.started', 'developer');
    const second = await createJob(rt, repo.id, 'Waits');
    await waitsFor(rt, second.id, 'account_limit');
    expect((await usage(rt, second.id)).waits).toMatchObject([
      { taskKey: null, stageId: 'triage', reasons: [{ reason: 'account_limit' }] },
    ]);
    const shown = await rt.home.cli(['job', 'show', second.id]);
    expect(shown.stdout).toContain('1 of 1 Harness Runs are in use');
    const dash = await startDashboard(rt.home);
    expect(text(await dash.html(`/jobs/${second.id}`))).toContain('1 of 1 Harness Runs are in use');
    expect(text(await dash.html('/account'))).toContain('1 of 1 Harness Runs in use');
    expect((await rt.home.cli(['account', 'list'])).stdout).toContain('1 of 1 Harness Runs');

    await setLimit(rt, 'unlimited');
    await eventOf(rt, second.id, 'harness_run.started', 'triager');
    expect((await usage(rt, first.id)).runs.at(-1)).toMatchObject({
      role: 'developer',
      state: 'running',
    });
    const audit = await json<{ actor: string; after: Record<string, unknown> }[]>(
      rt.request(`/v1/harness-accounts/${await accountId(rt)}/audit`),
    );
    expect(audit.slice(1).map((a) => [a.actor, a.after['maxConcurrentRuns']])).toEqual([
      ['user:local', 1],
      ['user:local', null],
    ]);
  });

  it('refuses a limit that is not a whole number from 1', async () => {
    const rt = await runtimeWith(scriptWith({}));
    for (const value of [0, -1, 1.5, '2']) {
      const res = await post(rt, `/v1/harness-accounts/${await accountId(rt)}/set`, {
        key: 'maxConcurrentRuns',
        value,
      });
      expect(res.status, String(value)).toBe(400);
    }
    const cli = await rt.home.cli([
      'account',
      'set',
      await accountId(rt),
      'maxConcurrentRuns',
      '0',
    ]);
    expect(cli.code).not.toBe(0);
  });

  /** Job one waits for its review while Job two's triage has the account's only Harness Run. */
  async function reviewWaiting(
    triageMs: number,
  ): Promise<{ rt: RunningRuntime; one: string; two: string }> {
    const triage = (delayMs: number) => ({ output: validOutput('triage'), delayMs });
    const planning = validOutput('planning') as { tasks: { verification: object[] }[] };
    planning.tasks[0]?.verification.push({ key: 'slow', command: 'slow', required: true });
    const rt = await runtimeWith(
      scriptWith({
        planning: [{ output: planning }],
        // The second response is for Job two's triage, run again after a crash.
        triage: [triage(triageMs), triage(0)],
      }),
    );
    const repo = await registeredRepo(rt);
    await declareCommands(rt, repo.id, { ...FIXTURE_COMMANDS, slow: { run: 'sleep 3' } });
    await setLimit(rt, '1');
    const one = await createJob(rt, repo.id, 'One');
    await eventOf(rt, one.id, 'harness_run.finished', 'developer');
    const two = await createJob(rt, repo.id, 'Two');
    await eventOf(rt, two.id, 'harness_run.started', 'triager');
    await eventOf(rt, one.id, 'attempt.waiting');
    return { rt, one: one.id, two: two.id };
  }

  it('lets a review wait without a Lease, across a restart, then runs it without the implementation', async () => {
    const { rt: before, one, two } = await reviewWaiting(5_000);
    expect(await attempts(before, one)).toMatchObject([{ cause: 'initial', state: 'in_review' }]);
    expect((await usage(before, one)).waits).toMatchObject([
      { taskKey: 'add-sum', stageId: 'execution', reasons: [{ reason: 'account_limit' }] },
    ]);
    const { attempts: active } = await json<{ attempts: { heartbeat: unknown }[] }>(
      before.request('/v1/activity'),
    );
    expect(active, 'no Task lease, so no heartbeat').toMatchObject([{ heartbeat: null }]);

    await before.kill();
    const rt = await startRuntime(before.home);
    killGroupsOnFinish(rt);
    for (const id of [one, two]) {
      const job = await waitForJob(rt, id, (j) => j.status !== 'active', 60_000);
      expect(job.status, rt.output()).toBe('completed');
    }
    expect((await attempts(rt, one)).map((a) => [a.cause, a.state])).toEqual([
      ['initial', 'passed'],
      ['merge', 'passed'],
    ]);
    const started = (await events(rt, one)).filter((e) => e.type === 'harness_run.started');
    expect(started.map((e) => e.payload['role']).filter((r) => r === 'developer')).toHaveLength(1);
    expect(await mostAtOnce(rt, [one])).toBe(1);
  });

  it('cancels a Job whose review waits, and keeps its work', async () => {
    const { rt, one } = await reviewWaiting(12_000);
    const cancelled = await rt.home.cli(['job', 'cancel', one]);
    expect(cancelled.code, cancelled.stderr).toBe(0);
    expect(await attempts(rt, one)).toMatchObject([{ state: 'cancelled' }]);
    expect((await usage(rt, one)).waits).toEqual([]);
    expect(await json<{ state: string }[]>(rt.request(`/v1/jobs/${one}/worktrees`))).toMatchObject([
      { state: 'preserved' },
    ]);
  });

  it('counts a process that is not proven stopped until it is, and starts nothing beside it', async () => {
    const first = { ...validTaskResponse(), steps: [], delayMs: 12_000 };
    let rt = await runtimeWith(scriptWith({}, { 'add-sum': [first, validTaskResponse()] }));
    const repo = await registeredRepo(rt);
    await setLimit(rt, '1');
    const one = await createJob(rt, repo.id, 'One');
    await eventOf(rt, one.id, 'harness_run.started', 'developer');
    const [attempt] = await attempts(rt, one.id);
    await rt.kill();
    // Nothing can now show whether the process stopped, until it writes its own exit status.
    const spools = join(rt.home.dir, 'run', attempt?.id ?? '');
    for (const dir of readdirSync(spools)) rmSync(join(spools, dir, 'pid'));

    rt = await startRuntime(rt.home);
    killGroupsOnFinish(rt);
    const two = await createJob(rt, repo.id, 'Two');
    await waitsFor(rt, two.id, 'account_limit');
    expect((await usage(rt, one.id)).runs.at(-1)).toMatchObject({ state: 'uncertain' });
    expect(
      (await events(rt, one.id)).filter(
        (e) => e.type === 'harness_run.started' && e.payload['role'] === 'developer',
      ),
    ).toHaveLength(1);

    // It ends by itself, which proves it stopped: the capacity is free again.
    await eventOf(rt, one.id, 'harness_run_record.lost');
    await eventOf(rt, two.id, 'harness_run.started', 'triager');
  });

  it('goes on when the process group is gone, though its spool has no pid', async () => {
    const first = { ...validTaskResponse(), steps: [], delayMs: 60_000 };
    let rt = await runtimeWith(scriptWith({}, { 'add-sum': [first, validTaskResponse()] }));
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    const started = await eventOf(rt, job.id, 'harness_run.started', 'developer');
    const [attempt] = await attempts(rt, job.id);
    await rt.kill();
    killGroup(started.payload['pid'] as number);
    // As if the crash came before the process wrote its pid (seen under load).
    const spools = join(rt.home.dir, 'run', attempt?.id ?? '');
    for (const dir of readdirSync(spools)) rmSync(join(spools, dir, 'pid'));

    rt = await startRuntime(rt.home);
    killGroupsOnFinish(rt);
    const done = await waitForJob(rt, job.id, (j) => j.status !== 'active', 40_000);
    expect(done.status, rt.output()).toBe('completed');
    const developers = (await usage(rt, job.id)).runs.filter((r) => r.role === 'developer');
    expect(developers.map((r) => r.state)).toEqual(['lost', 'finished']);
  });
});
