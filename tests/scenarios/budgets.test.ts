/**
 * Budgets (#137, #138; ROADMAP exit test E1; ADR-0082, ADR-0095). Off by
 * default. At a soft or hard limit no new Harness Run starts, a review
 * included, while running ones and the factory's own steps finish. A human
 * adds a specific amount, through one Approval. Unknown usage is never zero. A
 * hard limit cancels running work only when that was turned on; the work is
 * kept, and neither Retry nor Rework is used.
 */
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import {
  createJob,
  json,
  phaseAConfig,
  post,
  registeredRepo,
  waitForJob,
  type EventBody,
} from '../support/api.js';
import { claudeStub, useClaudeCode } from '../support/claude.js';
import { testClock } from '../support/clock.js';
import { startDashboard } from '../support/dashboard.js';
import {
  initializedHome,
  startRuntime,
  useFakeHarness,
  type RunningRuntime,
  type TestHome,
} from '../support/factory.js';
import { groupAlive, killGroupsOnFinish, waitFor } from '../support/processes.js';
import {
  scriptWith,
  validOutput,
  validReviewResponse,
  validTaskResponse,
} from '../support/scripts.js';

interface BudgetBody {
  id: string;
  version: number;
  period: string;
  used: { known: number; unknownRuns: number };
  added: number;
  stops: boolean;
  incomplete: boolean;
  approvalId: string | null;
}
interface ItemBody {
  id: string;
  kind: string;
  version: number;
  state: string;
  deferred: boolean;
  options: { id: string }[];
}
interface AttemptBody {
  id: string;
  cause: string;
  state: string;
  exitReason: string | null;
  headSha: string | null;
}
interface UsageBody {
  runs: { role: string; n: number; exit: { kind: string; stoppedBy?: string } | null }[];
  waits: { reasons: { reason: string; detail: string }[] }[];
}
type Response = Record<string, unknown>;

const used = (inputTokens: number) => ({ usage: { inputTokens, outputTokens: 0 } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

/** A script whose every Harness Run reports 10 tokens, unless its response says otherwise. */
function metered(
  stages: Record<string, unknown[]> = {},
  tasks?: Record<string, unknown[]>,
  reviews?: Record<string, unknown[]>,
): string {
  const script = parse(scriptWith(stages, tasks, reviews)) as Record<
    'stages' | 'tasks' | 'reviews',
    Record<string, Response[]>
  >;
  for (const part of [script.stages, script.tasks, script.reviews]) {
    for (const responses of Object.values(part)) {
      responses.forEach((r, i) => (responses[i] = { ...used(10), ...r }));
    }
  }
  return stringify(script);
}

const events = (rt: RunningRuntime, jobId: string) =>
  json<EventBody[]>(rt.request(`/v1/jobs/${jobId}/events`));
const attempts = (rt: RunningRuntime, jobId: string) =>
  json<AttemptBody[]>(rt.request(`/v1/jobs/${jobId}/attempts`));
const usage = (rt: RunningRuntime, jobId: string) =>
  json<UsageBody>(rt.request(`/v1/jobs/${jobId}/usage`));
const roles = async (rt: RunningRuntime, jobId: string) =>
  (await usage(rt, jobId)).runs.map((r) => `${r.role}#${String(r.n)}`);
const budgets = (rt: RunningRuntime) => json<BudgetBody[]>(rt.request('/v1/budgets'));
const items = async (rt: RunningRuntime) =>
  (await json<ItemBody[]>(rt.request('/v1/inbox?all=true'))).filter((i) => i.kind === 'budget');
const openItems = async (rt: RunningRuntime) => (await items(rt)).filter((i) => i.state === 'open');

async function setBudget(
  rt: RunningRuntime,
  scope: 'job' | 'project' | 'account',
  subject: string,
  ...limits: string[]
) {
  return rt.home.cli(['budget', 'set', scope, subject, ...limits]);
}

async function mustSet(...args: Parameters<typeof setBudget>): Promise<void> {
  const set = await setBudget(...args);
  expect(set.code, set.stderr).toBe(0);
}

/** Authorizes `amount` more through each open Approval; there is one for each stopped Budget. */
async function authorize(rt: RunningRuntime, amount: number, stopped = 1): Promise<void> {
  const open = await openItems(rt);
  expect(open).toHaveLength(stopped);
  for (const item of open) {
    const decided = await rt.home.cli([
      ...['inbox', 'decide', item.id, 'authorize'],
      ...['--expect-version', String(item.version), '--amount', String(amount)],
    ]);
    expect(decided.code, decided.stderr).toBe(0);
  }
}

const waitsForBudget = (rt: RunningRuntime, jobId: string) =>
  waitFor(
    async () =>
      (await usage(rt, jobId)).waits.some((w) => w.reasons.some((r) => r.reason === 'budget')),
    40_000,
    `${jobId} to wait for a Budget\n${rt.output()}`,
  );

const developerStarted = (rt: RunningRuntime, jobId: string) =>
  waitFor(
    async () =>
      (await events(rt, jobId)).some(
        (e) => e.type === 'harness_run.started' && e.payload['role'] === 'developer',
      ),
    30_000,
    `the developer of ${jobId}\n${rt.output()}`,
  );

async function completed(rt: RunningRuntime, jobId: string): Promise<void> {
  const job = await waitForJob(rt, jobId, (j) => j.status !== 'active', 60_000);
  expect(job.status, rt.output()).toBe('completed');
}

async function accountId(rt: RunningRuntime): Promise<string> {
  const [account] = await json<{ id: string }[]>(rt.request('/v1/harness-accounts'));
  return account?.id ?? '';
}

async function start(script: string, env: NodeJS.ProcessEnv = {}, home?: TestHome) {
  const h = home ?? (await initializedHome());
  useFakeHarness(h, script);
  const rt = await startRuntime(h, { env });
  killGroupsOnFinish(rt);
  const repo = await registeredRepo(rt);
  return { rt, repo };
}

describe('a soft limit', { timeout: 150_000 }, () => {
  it('E1: stops a review that holds nothing, until a human authorizes an amount; the implementation never runs again', async () => {
    const { rt: first, repo } = await start(
      metered({}, { 'add-sum': [{ ...validTaskResponse(), ...used(100) }] }),
    );
    expect(await budgets(first), 'off by default').toEqual([]);
    expect((await first.home.cli(['config', 'set', 'concurrency.global', '1'])).code).toBe(0);
    const job = await createJob(first, repo.id);
    // Four proposals use 40, and the developer 100: the review would go past 120.
    await mustSet(first, 'job', job.id, 'tokens', '--warn', '30', '--soft', '120');
    await waitsForBudget(first, job.id);
    const [before] = await attempts(first, job.id);
    expect(before).toMatchObject({ cause: 'initial', state: 'in_review' });
    expect(await roles(first, job.id)).not.toContain('reviewer#1');
    expect(await budgets(first)).toMatchObject([
      { period: 'job', used: { known: 140, unknownRuns: 0 }, stops: true },
    ]);

    // It holds no capacity token: with room for one Task, another Job still completes.
    const other = await createJob(first, repo.id, 'Another');
    await completed(first, other.id);

    const [item] = await openItems(first);
    expect(item?.options.map((o) => o.id)).toEqual(['authorize', 'keep_paused']);
    for (const raised of [
      ['--soft', '500'],
      ['--soft', 'off'],
    ]) {
      const edit = await setBudget(first, 'job', job.id, 'tokens', ...raised);
      expect(edit.code, 'an edit never replaces the Approval').not.toBe(0);
      expect(edit.stderr).toContain(item?.id);
    }
    const decide = (option: string, body: Response = {}) =>
      post(first, `/v1/inbox/${item?.id ?? ''}/decide`, {
        ...{ option, expectedVersion: item?.version, subjectRef: 'x' },
        ...body,
      });
    expect((await decide('authorize', { subjectRef: 'wrong', amount: 10 })).status).toBe(409);

    // Kept paused: the same item stays, set aside, and can still be decided. Also after a restart.
    const kept = await first.home.cli([
      ...['inbox', 'decide', item?.id ?? '', 'keep_paused'],
      ...['--expect-version', String(item?.version)],
    ]);
    expect(kept.code, kept.stderr).toBe(0);
    await first.kill();
    const rt = await startRuntime(first.home);
    killGroupsOnFinish(rt);
    await waitsForBudget(rt, job.id);
    expect(await items(rt)).toMatchObject([{ id: item?.id, state: 'open', deferred: true }]);
    const [again] = await openItems(rt);
    for (const amount of [undefined, '0', '-5', '1.5', 'unlimited']) {
      const refused = await rt.home.cli([
        ...['inbox', 'decide', item?.id ?? '', 'authorize'],
        ...['--expect-version', String(again?.version)],
        ...(amount === undefined ? [] : [`--amount=${amount}`]),
      ]);
      expect(refused.code, String(amount)).not.toBe(0);
    }

    await authorize(rt, 50);
    await completed(rt, job.id);
    expect((await roles(rt, job.id)).slice(4)).toEqual(['developer#1', 'reviewer#1']);
    expect((await attempts(rt, job.id))[0]).toMatchObject({
      state: 'passed',
      headSha: before?.headSha,
    });
    const [budget] = await budgets(rt);
    expect(budget).toMatchObject({ added: 50, stops: false, approvalId: null });
    const audit = await json<{ actor: string; action: string }[]>(
      rt.request(`/v1/budgets/${budget?.id ?? ''}/audit`),
    );
    expect(audit.map((a) => [a.actor, a.action])).toEqual([
      ['user:local', 'budget.set'],
      ['user:local', 'budget.authorized'],
    ]);
  });

  it('warns once per period, also across a restart, and asks nothing', async () => {
    const { rt: first, repo } = await start(metered());
    await mustSet(first, 'project', 'demo', 'tokens', '--warn', '25');
    await completed(first, (await createJob(first, repo.id)).id);
    await first.stop();
    const rt = await startRuntime(first.home);
    await completed(rt, (await createJob(rt, repo.id, 'Again')).id);
    const all = await json<EventBody[]>(rt.request('/v1/events?limit=1000'));
    expect(all.filter((e) => e.type === 'budget.warned')).toHaveLength(1);
    expect(await items(rt)).toEqual([]);
    const listed = await rt.home.cli(['budget', 'list']);
    expect(listed.stdout).toContain('project demo');
    expect(listed.stdout).toContain('warning reached');
    expect(listed.stdout).toContain('can go over a limit');
    const dash = await startDashboard(rt.home);
    const page = text(await dash.html('/account'));
    expect(page).toContain('warning reached');
    expect(page).toContain('can go over a limit');
  });

  it('every Budget must allow a Harness Run', async () => {
    const { rt, repo } = await start(metered());
    await mustSet(rt, 'project', 'demo', 'tokens', '--soft', '10');
    await mustSet(rt, 'account', await accountId(rt), 'tokens', '--soft', '10');
    const job = await createJob(rt, repo.id);
    await waitsForBudget(rt, job.id);
    const open = await openItems(rt);
    expect(open).toHaveLength(2);
    const decide = async (item: ItemBody | undefined) => {
      const decided = await rt.home.cli([
        ...['inbox', 'decide', item?.id ?? '', 'authorize'],
        ...['--expect-version', String(item?.version), '--amount', '1000'],
      ]);
      expect(decided.code, decided.stderr).toBe(0);
    };
    await decide(open[0]);
    await sleep(1_500);
    expect(await roles(rt, job.id)).toEqual(['triager#1']);
    await decide(open[1]);
    await completed(rt, job.id);
  });

  it("closes a Job's Approval when the Job finishes", async () => {
    const { rt, repo } = await start(metered());
    const job = await createJob(rt, repo.id);
    // Four proposals, the developer and the review: only the last one reaches 60.
    await mustSet(rt, 'job', job.id, 'tokens', '--soft', '60');
    await completed(rt, job.id);
    await waitFor(
      async () => (await items(rt)).some((i) => i.state === 'superseded'),
      5_000,
      `the Approval to close: ${JSON.stringify(await items(rt))}`,
    );
    expect(await openItems(rt)).toEqual([]);
  });
});

describe('unknown usage', { timeout: 90_000 }, () => {
  it('E1: is never zero: new work waits until a human authorizes it', async () => {
    const { rt, repo } = await start(
      metered({
        triage: [
          { output: validOutput('triage'), usage: { inputTokens: null, outputTokens: null } },
        ],
      }),
    );
    // Far below the limit, so only the unknown usage can stop it.
    await mustSet(rt, 'project', 'demo', 'tokens', '--hard', '100000');
    const job = await createJob(rt, repo.id);
    await waitsForBudget(rt, job.id);
    expect(await budgets(rt)).toMatchObject([
      { used: { known: 0, unknownRuns: 1 }, stops: true, incomplete: true },
    ]);
    expect((await setBudget(rt, 'project', 'demo', 'tokens', '--hard', 'off')).code).not.toBe(0);
    await authorize(rt, 1);
    await completed(rt, job.id);
    expect(await budgets(rt)).toMatchObject([{ incomplete: true, stops: false }]);
  });
});

describe('a monthly period', { timeout: 90_000 }, () => {
  it("lifts its pause at the start of the timezone's next month, and closes its Approval", async () => {
    const home = await initializedHome();
    const clock = testClock(home);
    const { rt, repo } = await start(metered(), clock.env, home);
    const zone = await home.cli(['config', 'set', 'budgets.timezone', 'Asia/Karachi']);
    expect(zone.code, zone.stderr).toBe(0);
    expect((await home.cli(['config', 'set', 'budgets.timezone', 'Nowhere'])).code).not.toBe(0);
    await mustSet(rt, 'project', 'demo', 'tokens', '--soft', '45');
    const job = await createJob(rt, repo.id);
    await waitsForBudget(rt, job.id);
    const [before] = await budgets(rt);
    const [item] = await openItems(rt);
    expect(before?.approvalId).toBe(item?.id);

    clock.advance(32 * 24 * 3_600_000);
    await completed(rt, job.id);
    const [after] = await budgets(rt);
    expect(after?.period).not.toBe(before?.period);
    expect((await items(rt)).find((i) => i.id === item?.id)?.state).toBe('superseded');
  });
});

describe('a hard limit', { timeout: 150_000 }, () => {
  /** A Job whose developer is running; its Project has used 40 tokens so far. */
  async function pastHard(env: NodeJS.ProcessEnv = {}) {
    const valid = validTaskResponse();
    const kept = { write: { path: 'test/kept.txt', content: 'kept\n' } };
    const { rt, repo } = await start(
      metered(
        {},
        {
          'add-sum': [
            // Cut short during the sleep, it leaves `kept.txt` uncommitted.
            { ...valid, steps: [kept, { run: 'sleep 6' }, ...valid.steps], ...used(1000) },
            { ...valid, steps: [{ run: 'test -f test/kept.txt' }, ...valid.steps] },
          ],
        },
      ),
      env,
    );
    const config = phaseAConfig({ maxAttempts: 1, maxRetries: 0 });
    const set = await post(rt, `/v1/projects/${repo.projectId}/config`, config);
    expect(set.status).toBe(200);
    const job = await createJob(rt, repo.id);
    await developerStarted(rt, job.id);
    return { rt, job };
  }

  it('E1: stops new work, but lets running work finish unless cancelling is turned on', async () => {
    const { rt, job } = await pastHard();
    // 40 are used already, so the limit is reached while the developer runs.
    await mustSet(rt, 'project', 'demo', 'tokens', '--hard', '40');
    await waitsForBudget(rt, job.id);
    const [run] = (await usage(rt, job.id)).runs.filter((r) => r.role === 'developer');
    expect(run?.exit).toMatchObject({ kind: 'exited', code: 0 });
  });

  it('E1: cancels running work when turned on, keeps it, and continues with neither a Retry nor Rework', async () => {
    const { rt, job } = await pastHard();
    await mustSet(
      rt,
      ...(['project', 'demo', 'tokens', '--hard', '40', '--cancel-on-hard', 'true'] as const),
    );
    await waitsForBudget(rt, job.id);
    const [run] = (await usage(rt, job.id)).runs.filter((r) => r.role === 'developer');
    expect(run?.exit).toEqual({ kind: 'cancelled', stoppedBy: 'budget' });
    expect(await attempts(rt, job.id)).toMatchObject([
      { cause: 'initial', state: 'interrupted', exitReason: 'budget_stopped' },
    ]);
    const shown = await json<{ status: string }>(rt.request(`/v1/jobs/${job.id}`));
    expect(shown.status, 'the Job stays open').toBe('active');

    // The cancelled run reported nothing, so its usage is unknown: the amount covers that too.
    expect(await budgets(rt)).toMatchObject([{ used: { known: 40, unknownRuns: 1 } }]);
    await authorize(rt, 5_000);
    await completed(rt, job.id);
    expect((await attempts(rt, job.id)).map((a) => [a.cause, a.state])).toEqual([
      ['initial', 'interrupted'],
      ['continue', 'passed'],
      ['merge', 'passed'],
    ]);
  });

  it('a cancelled review or proposal Stage repeats only that Harness Run', async () => {
    const { rt, repo } = await start(
      metered(
        {
          discovery: [
            { output: validOutput('discovery'), delayMs: 60_000 },
            { output: validOutput('discovery') },
          ],
        },
        {},
        { 'add-sum': [{ ...validReviewResponse(), delayMs: 60_000 }, validReviewResponse()] },
      ),
    );
    const job = await createJob(rt, repo.id);
    const set = (hard: string) =>
      mustSet(
        rt,
        ...(['job', job.id, 'tokens', '--hard', hard, '--cancel-on-hard', 'true'] as const),
      );
    const running = (role: string) =>
      waitFor(
        async () => (await usage(rt, job.id)).runs.at(-1)?.role === role,
        30_000,
        `the ${role}\n${rt.output()}`,
      );
    await running('researcher');
    await set('10');
    await waitsForBudget(rt, job.id);
    await authorize(rt, 100);
    await running('reviewer');
    // Lowering a limit is always allowed. With the 100 authorized, 50 used doesn't reach it.
    await mustSet(rt, 'job', job.id, 'tokens', '--hard', '1');
    const [budget] = await budgets(rt);
    expect(budget).toMatchObject({ used: { known: 50 }, added: 100, stops: false });
    expect(await roles(rt, job.id)).toEqual([
      'triager#1',
      'researcher#1',
      'researcher#1',
      'specifier#1',
      'planner#1',
      'developer#1',
      'reviewer#1',
    ]);
    const other = await setBudget(
      rt,
      'project',
      'demo',
      'tokens',
      '--hard',
      '50',
      '--cancel-on-hard',
      'true',
    );
    expect(other.code, other.stderr).toBe(0);
    await waitsForBudget(rt, job.id);
    // The cancelled review's unknown usage stopped the Job's Budget too.
    await authorize(rt, 1_000, 2);
    await completed(rt, job.id);
    expect((await roles(rt, job.id)).slice(-3)).toEqual([
      'developer#1',
      'reviewer#1',
      'reviewer#1',
    ]);
  });

  it('finishes the cancel after a crash, and an unconfirmed stop is recovery_uncertain', async () => {
    for (const confirmed of [true, false]) {
      const { rt: first, job } = await pastHard({
        FACTORY_TEST_CRASH_AT: 'budget.after_stop_requested',
      });
      const started = (await events(first, job.id)).find(
        (e) => e.type === 'harness_run.started' && e.payload['role'] === 'developer',
      );
      const pid = started?.payload['pid'] as number;
      const [attempt] = await attempts(first, job.id);
      await setBudget(
        first,
        ...(['project', 'demo', 'tokens', '--hard', '40', '--cancel-on-hard', 'true'] as const),
      );
      await first.exited;
      expect(groupAlive(pid), 'the crash came before the stop').toBe(true);
      if (!confirmed) {
        const spools = join(first.home.dir, 'run', attempt?.id ?? '');
        for (const dir of readdirSync(spools)) rmSync(join(spools, dir, 'pid'));
      }
      const rt = await startRuntime(first.home);
      killGroupsOnFinish(rt);
      await waitFor(
        async () => (await attempts(rt, job.id))[0]?.state === 'interrupted',
        20_000,
        `the Attempt to end\n${rt.output()}`,
      );
      const [ended, ...more] = await attempts(rt, job.id);
      expect(more).toEqual([]);
      const tasks = await json<{ blocker: { reason: string } | null }[]>(
        rt.request(`/v1/jobs/${job.id}/tasks`),
      );
      if (confirmed) {
        expect(ended?.exitReason).toBe('budget_stopped');
        expect(groupAlive(pid)).toBe(false);
        expect(tasks[0]?.blocker).toBeNull();
      } else {
        expect(tasks[0]?.blocker?.reason).toBe('recovery_uncertain');
      }
    }
  });

  it('believes how a Harness Run ended by itself before its stop was carried out', async () => {
    for (const limited of [false, true]) {
      const valid = validTaskResponse();
      const limit = limited ? { limit: { kind: 'credit', resetAt: null } } : {};
      const response = { ...valid, steps: [...valid.steps, { run: 'sleep 2' }], ...limit };
      const { rt: first, repo } = await start(metered({}, { 'add-sum': [response] }), {
        FACTORY_TEST_CRASH_AT: 'budget.after_stop_requested',
      });
      const job = await createJob(first, repo.id);
      await developerStarted(first, job.id);
      const started = (await events(first, job.id)).find(
        (e) => e.type === 'harness_run.started' && e.payload['role'] === 'developer',
      );
      await setBudget(
        first,
        ...(['project', 'demo', 'tokens', '--hard', '40', '--cancel-on-hard', 'true'] as const),
      );
      await first.exited;
      const pid = started?.payload['pid'] as number;
      await waitFor(() => !groupAlive(pid), 15_000, 'the developer to end by itself');

      const rt = await startRuntime(first.home);
      killGroupsOnFinish(rt);
      await waitsForBudget(rt, job.id);
      const run = (await usage(rt, job.id)).runs.find((r) => r.role === 'developer');
      expect(run?.exit).toMatchObject(
        limited ? { kind: 'exited', limit: { kind: 'credit' } } : { kind: 'exited', code: 0 },
      );
      const [account] = await json<{ pause: { kind: string } | null }[]>(
        rt.request('/v1/harness-accounts'),
      );
      expect(account?.pause?.kind).toBe(limited ? 'credit' : undefined);
    }
  });
});

describe('dollar limits', { timeout: 90_000 }, () => {
  it('are separate from token limits, use known costs only, and stop on an unknown one', async () => {
    const cost = (costUsd: number) => ({
      usage: { inputTokens: 1, outputTokens: 0, costUsd, costTag: 'estimated' },
    });
    const { rt, repo } = await start(
      metered({
        triage: [{ output: validOutput('triage'), ...cost(0.5) }],
        discovery: [{ output: validOutput('discovery'), ...cost(0.75) }],
      }),
    );
    await mustSet(rt, 'project', 'demo', 'usd', '--soft', '1.25');
    await mustSet(rt, 'project', 'demo', 'tokens', '--soft', '1000');
    const job = await createJob(rt, repo.id);
    await waitsForBudget(rt, job.id);
    expect(await roles(rt, job.id)).toEqual(['triager#1', 'researcher#1']);
    expect((await budgets(rt)).map((b) => [b.used.known, b.stops])).toEqual([
      [1.25, true],
      [2, false],
    ]);
    // The next ones report no cost, so each is unknown and needs its own authorization.
    await authorize(rt, 0.5);
    await waitFor(
      async () => (await roles(rt, job.id)).length === 3,
      20_000,
      `the specifier\n${rt.output()}`,
    );
    await waitsForBudget(rt, job.id);
    expect((await budgets(rt))[0]).toMatchObject({
      used: { known: 1.25, unknownRuns: 1 },
      incomplete: true,
    });
  });

  it('are refused at every scope on a subscription', async () => {
    const home = await initializedHome();
    useClaudeCode(home, claudeStub().command);
    const rt = await startRuntime(home);
    killGroupsOnFinish(rt);
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    for (const [scope, subject] of [
      ['job', job.id],
      ['project', 'demo'],
      ['account', await accountId(rt)],
    ] as const) {
      for (const name of ['--warn', '--soft', '--hard']) {
        const set = await setBudget(rt, scope, subject, 'usd', name, '5');
        expect(set.code, `${scope} ${name}`).not.toBe(0);
        expect(set.stderr).toContain('subscription');
      }
    }
    expect(await budgets(rt)).toEqual([]);
  });
});
