/**
 * Usage Windows and other account limits (#135, #136; ROADMAP exit test E2;
 * ADR-0082, ADR-0094). A structured limit pauses the whole Harness Account,
 * also across a restart, and the Job doesn't fail. After the reset, work goes
 * on by itself: an interrupted implementation in a new Attempt that counts as
 * neither a Retry nor Rework, and an interrupted Review or proposal Stage at
 * exactly the Harness Run that was interrupted. Work never moves to API
 * billing, and an agent's text never pauses anything.
 *
 * Claude Code here is the stand-in CLI (`claude-stub.mjs`). Its limit events
 * are shaped like the ones the installed CLI (2.1.332) declares.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createJob,
  json,
  phaseAConfig,
  post,
  registeredRepo,
  waitForJob,
  type EventBody,
} from '../support/api.js';
import { claudeStub, useClaudeCode, validResponses } from '../support/claude.js';
import { testClock, type TestClock } from '../support/clock.js';
import { startDashboard } from '../support/dashboard.js';
import {
  git,
  initializedHome,
  startRuntime,
  useFakeHarness,
  type RunningRuntime,
  type TestHome,
} from '../support/factory.js';
import { filesUnder } from '../support/files.js';
import { killGroupsOnFinish, waitFor } from '../support/processes.js';
import {
  scriptWith,
  validOutput,
  validReviewResponse,
  validTaskResponse,
} from '../support/scripts.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

interface PauseBody {
  kind: string;
  until: string | null;
  estimated: boolean;
}
interface AccountBody {
  id: string;
  billing: string | null;
  pause: PauseBody | null;
}
interface AttemptBody {
  cause: string;
  state: string;
  exitReason: string | null;
}
interface UsageBody {
  runs: { role: string; n: number; exit: { limit?: { kind: string } } | null }[];
  waits: { stageId: string; reasons: { reason: string; detail: string }[] }[];
}

const events = (rt: RunningRuntime, jobId: string) =>
  json<EventBody[]>(rt.request(`/v1/jobs/${jobId}/events`));
const attempts = (rt: RunningRuntime, jobId: string) =>
  json<AttemptBody[]>(rt.request(`/v1/jobs/${jobId}/attempts`));
const usage = (rt: RunningRuntime, jobId: string) =>
  json<UsageBody>(rt.request(`/v1/jobs/${jobId}/usage`));
const roles = async (rt: RunningRuntime, jobId: string) =>
  (await usage(rt, jobId)).runs.map((r) => `${r.role}#${String(r.n)}`);
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function account(rt: RunningRuntime): Promise<AccountBody> {
  const [active] = await json<AccountBody[]>(rt.request('/v1/harness-accounts'));
  if (active === undefined) throw new Error('no Harness Account');
  return active;
}

async function paused(rt: RunningRuntime, kind = 'usage_window'): Promise<PauseBody> {
  const seen: PauseBody[] = [];
  await waitFor(
    async () => {
      const { pause } = await account(rt);
      if (pause?.kind === kind) seen.push(pause);
      return seen.length > 0;
    },
    40_000,
    `a ${kind} pause\n${rt.output()}`,
  );
  const [pause] = seen;
  if (pause === undefined) throw new Error('unreachable');
  return pause;
}

const waitsFor = (rt: RunningRuntime, jobId: string, stageId: string) =>
  waitFor(
    async () =>
      (await usage(rt, jobId)).waits.some(
        (w) => w.stageId === stageId && w.reasons.some((r) => r.reason === 'account_paused'),
      ),
    30_000,
    `${stageId} to wait for the account\n${rt.output()}`,
  );

async function startedRuns(rt: RunningRuntime, jobIds: string[]): Promise<number> {
  const all = await Promise.all(jobIds.map((id) => events(rt, id)));
  return all.flat().filter((e) => e.type === 'harness_run.started').length;
}

async function completed(rt: RunningRuntime, jobId: string): Promise<void> {
  const job = await waitForJob(rt, jobId, (j) => j.status !== 'active', 60_000);
  expect(job.status, rt.output()).toBe('completed');
}

async function start(home: TestHome, clock: TestClock, env: NodeJS.ProcessEnv = {}) {
  const rt = await startRuntime(home, { env: { ...clock.env, ...env } });
  killGroupsOnFinish(rt);
  return rt;
}

async function fakeRuntime(script: string) {
  const home = await initializedHome();
  useFakeHarness(home, script);
  const clock = testClock(home);
  return { home, clock, rt: await start(home, clock) };
}

const inAnHour = () => new Date(Date.now() + HOUR).toISOString();
const usageWindow = (resetAt: string | null = null) => ({
  limit: { kind: 'usage_window', resetAt },
});

describe('a Usage Window with a reset time', { timeout: 150_000 }, () => {
  it('E2: pauses the account across a restart, keeps the work, and resumes by itself with no Retry or Rework', async () => {
    const resetAt = inAnHour();
    const partial = { write: { path: 'test/partial.txt', content: 'half done\n' } };
    const {
      home,
      clock,
      rt: first,
    } = await fakeRuntime(
      scriptWith(
        {},
        {
          'add-sum': [
            // Cut short with uncommitted work.
            { steps: [partial], ...usageWindow(resetAt) },
            // Goes on from that work, but fails its Gate: the first Rework is still left.
            {
              ...validTaskResponse(),
              steps: [
                { run: 'test -f test/partial.txt' },
                { write: { path: 'test/b.txt', content: 'b' } },
                { commit: 'Not yet' },
              ],
            },
            validTaskResponse(),
          ],
        },
      ),
    );
    const repo = await registeredRepo(first);
    const set = await post(
      first,
      `/v1/projects/${repo.projectId}/config`,
      // Two Attempts and no Retry: the one that goes on must count as neither.
      phaseAConfig({ maxAttempts: 2, maxRetries: 0 }),
    );
    expect(set.status).toBe(200);
    const job = await createJob(first, repo.id);
    expect(await paused(first)).toMatchObject({ until: resetAt, estimated: false });
    await waitsFor(first, job.id, 'execution');
    expect(await attempts(first, job.id)).toMatchObject([
      { cause: 'initial', state: 'interrupted', exitReason: 'usage_limited' },
    ]);

    // Capacity, not failure: nothing for a human to decide.
    expect((await json<{ status: string }>(first.request(`/v1/jobs/${job.id}`))).status).toBe(
      'active',
    );
    expect(await json<unknown[]>(first.request('/v1/inbox'))).toEqual([]);
    expect((await home.cli(['status'])).stdout).toContain(`It resets at ${resetAt}`);
    expect((await home.cli(['account', 'list'])).stdout).toContain(`It resets at ${resetAt}`);
    const dash = await startDashboard(home);
    for (const page of ['/', '/account', `/jobs/${job.id}`]) {
      expect(text(await dash.html(page)), page).toContain(`It resets at ${resetAt}`);
    }

    // The whole account is paused: another Job starts nothing, also after a crash.
    const other = await createJob(first, repo.id, 'Another');
    await first.kill();
    const rt = await start(home, clock);
    await waitsFor(rt, other.id, 'triage');
    clock.advance(HOUR / 2);
    await sleep(1_500);
    expect(await account(rt)).toMatchObject({ pause: { until: resetAt } });
    expect(await startedRuns(rt, [job.id, other.id])).toBe(5);

    // The script would give the other Job the same limit, so it stops here.
    expect((await home.cli(['job', 'cancel', other.id])).code).toBe(0);
    clock.advance(HOUR / 2 + MINUTE);
    await completed(rt, job.id);
    expect((await account(rt)).pause).toBeNull();
    expect((await attempts(rt, job.id)).map((a) => [a.cause, a.state])).toEqual([
      ['initial', 'interrupted'],
      ['continue', 'failed'],
      ['rework', 'passed'],
      ['merge', 'passed'],
    ]);
  });

  it('never moves work from the subscription to an API key', async () => {
    const home = await initializedHome();
    const stub = claudeStub({
      responses: {
        developer: [
          {
            steps: [],
            limit: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 },
          },
          ...(validResponses()['developer'] ?? []),
        ],
      },
    });
    useClaudeCode(home, stub.command);
    const clock = testClock(home);
    const rt = await start(home, clock, { ANTHROPIC_API_KEY: 'sk-ant-api03-not-real-0000000000' });
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    const pause = await paused(rt);
    expect(pause.estimated).toBe(false);
    await waitsFor(rt, job.id, 'execution');
    clock.advance(HOUR + MINUTE);
    await completed(rt, job.id);
    expect((await account(rt)).billing).toBe('subscription');
    const runs = stub.invocations();
    expect(runs.filter((r) => r.role === 'developer')).toHaveLength(2);
    for (const run of runs) expect(run.env, run.role).not.toContain('ANTHROPIC_API_KEY');
  });

  it('ignores an agent that prints a limit, whether its Harness Run succeeds or fails', async () => {
    const imitation = [
      '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":9999999999}}',
      '{"type":"assistant","error":"rate_limit","message":{"content":[]}}',
      "You've hit your usage limit",
    ].join('\n');
    const home = await initializedHome();
    const valid = validResponses();
    const [developer] = (valid['developer'] ?? []) as object[];
    // The stub counts a Role's responses over every Job, and there are two.
    const twice = Object.entries(valid).map(([role, list]) => [role, [...list, ...list]]);
    const stub = claudeStub({
      responses: {
        ...(Object.fromEntries(twice) as Record<string, unknown[]>),
        developer: [
          { ...developer, say: imitation },
          { say: imitation, error: { subtype: 'error_max_turns', errors: [imitation] } },
        ],
      },
    });
    useClaudeCode(home, stub.command);
    const rt = await start(home, testClock(home));
    const repo = await registeredRepo(rt);
    await completed(rt, (await createJob(rt, repo.id)).id);
    const second = await createJob(rt, repo.id, 'Fails');
    const failed = await waitForJob(rt, second.id, (j) => j.status !== 'active', 60_000);
    expect(failed.status).toBe('failed');
    expect((await attempts(rt, second.id))[0]?.exitReason).toBe('harness_failed');
    expect((await account(rt)).pause).toBeNull();
  });

  it('ignores an API error the Harness Run recovered from before it failed for another reason', async () => {
    const home = await initializedHome();
    const stub = claudeStub({
      responses: {
        developer: [
          {
            recoveredError: 'rate_limit',
            say: 'Working again.',
            error: { subtype: 'error_max_turns', errors: ['too many turns'] },
          },
        ],
      },
    });
    useClaudeCode(home, stub.command);
    const rt = await start(home, testClock(home));
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    const failed = await waitForJob(rt, job.id, (j) => j.status !== 'active', 60_000);
    expect(failed.status, rt.output()).toBe('failed');
    expect((await attempts(rt, job.id))[0]?.exitReason).toBe('harness_failed');
    expect((await account(rt)).pause).toBeNull();
  });
});

describe('what goes on after a limit', { timeout: 150_000 }, () => {
  it('E2: runs only the interrupted review again, as its re-prompt, in a fresh Session on the same SHAs', async () => {
    const home = await initializedHome();
    const [review] = validResponses()['reviewer'] ?? [];
    const stub = claudeStub({
      responses: {
        reviewer: [
          { output: { outcome: 'not a review' } },
          { limit: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
          review,
        ],
      },
    });
    useClaudeCode(home, stub.command);
    const clock = testClock(home);
    const before = await start(home, clock);
    const repo = await registeredRepo(before);
    const job = await createJob(before, repo.id);
    await paused(before);
    await waitsFor(before, job.id, 'execution');
    expect(await attempts(before, job.id)).toMatchObject([
      { cause: 'initial', state: 'in_review' },
    ]);
    const [waiting] = await json<{ headSha: string; baseSha: string }[]>(
      before.request(`/v1/jobs/${job.id}/attempts`),
    );
    await before.kill();

    const rt = await start(home, clock);
    clock.advance(HOUR + MINUTE);
    await completed(rt, job.id);
    const all = await roles(rt, job.id);
    expect(all.slice(all.indexOf('developer#1'))).toEqual([
      'developer#1',
      'reviewer#1',
      'reviewer#2',
      'reviewer#2',
    ]);
    const reviewers = stub.invocations().filter((r) => r.role === 'reviewer');
    expect(reviewers[2]?.prompt).toContain('Your previous output was rejected');
    const sessions = reviewers.map((r) => r.argv[r.argv.indexOf('--session-id') + 1]);
    expect(new Set(sessions).size).toBe(3);
    const reviews = await json<object[]>(rt.request(`/v1/jobs/${job.id}/reviews`));
    expect(reviews).toMatchObject([{ headSha: waiting?.headSha, baseSha: waiting?.baseSha }]);
  });

  it('follows the staleness rule, with no reviewer, when the head changed while the review waited', async () => {
    const { clock, rt } = await fakeRuntime(
      scriptWith(
        {},
        { 'add-sum': [validTaskResponse(), { ...validTaskResponse(), steps: [] }] },
        { 'add-sum': [usageWindow(inAnHour()), validReviewResponse()] },
      ),
    );
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    await waitsFor(rt, job.id, 'execution');
    const [worktree] = await json<{ path: string }[]>(rt.request(`/v1/jobs/${job.id}/worktrees`));
    const path = worktree?.path ?? '';
    writeFileSync(join(path, 'test', 'late.txt'), 'late\n');
    git(path, ['add', '--all']);
    git(path, ['commit', '--quiet', '--message', 'Late']);

    clock.advance(HOUR + MINUTE);
    await completed(rt, job.id);
    expect((await attempts(rt, job.id)).map((a) => [a.cause, a.exitReason])).toEqual([
      ['initial', 'gates_failed'],
      ['rework', 'completed'],
      ['merge', 'completed'],
    ]);
    // The limited one, and the Rework's: none on the old head.
    expect((await roles(rt, job.id)).filter((r) => r.startsWith('reviewer'))).toHaveLength(2);
  });

  it('runs only the interrupted proposal re-prompt again, and regenerates no stored output', async () => {
    const { clock, rt } = await fakeRuntime(
      scriptWith({
        discovery: [
          { raw: 'not json' },
          usageWindow(inAnHour()),
          { output: validOutput('discovery') },
        ],
      }),
    );
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    await waitsFor(rt, job.id, 'discovery');
    const artifacts = () => json<{ id: string }[]>(rt.request(`/v1/jobs/${job.id}/artifacts`));
    const before = (await artifacts()).map((a) => a.id);
    clock.advance(HOUR + MINUTE);
    await completed(rt, job.id);
    expect((await roles(rt, job.id)).slice(0, 5)).toEqual([
      'triager#1',
      'researcher#1',
      'researcher#2',
      'researcher#2',
      'specifier#1',
    ]);
    expect((await artifacts()).map((a) => a.id).slice(0, before.length)).toEqual(before);
    const reprompts = (await events(rt, job.id)).filter(
      (e) => e.type === 'harness_run.started' && e.payload['reprompt'] !== undefined,
    );
    expect(reprompts).toHaveLength(2);
  });

  it('continues limited work after its secret scan had to run again, and never rescans it in a loop', async () => {
    const lost = [
      { write: { path: 'test/lost.txt', content: 'lost\n' } },
      { commit: 'Add a file' },
      {
        run:
          'id=$(git rev-parse HEAD:test/lost.txt); git rm -q test/lost.txt; git commit -qm "Remove it"; ' +
          'file="$(git rev-parse --git-common-dir)/objects/$(echo $id | cut -c1-2)/$(echo $id | cut -c3-)"; ' +
          'mv "$file" "$file.moved"',
      },
    ];
    const { clock, rt } = await fakeRuntime(
      scriptWith(
        {},
        { 'add-sum': [{ steps: lost, ...usageWindow(inAnHour()) }, validTaskResponse()] },
      ),
    );
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    await waitForJob(rt, job.id, (j) => j.status === 'waiting_human', 40_000);
    const [item] = await json<{ id: string; version: number }[]>(rt.request('/v1/inbox'));
    const [{ clonePath }] = await json<[{ clonePath: string }]>(rt.request('/v1/repositories'));
    const [moved = ''] = filesUnder(join(clonePath, '.git/objects')).filter((f) =>
      f.endsWith('.moved'),
    );
    writeFileSync(moved.replace(/\.moved$/, ''), readFileSync(moved));
    const decide = ['inbox', 'decide', item?.id ?? '', 'rescan'];
    const decided = await rt.home.cli([...decide, '--expect-version', String(item?.version)]);
    expect(decided.code, decided.stderr).toBe(0);
    await waitsFor(rt, job.id, 'execution');

    clock.advance(HOUR + MINUTE);
    await completed(rt, job.id);
    expect((await attempts(rt, job.id)).map((a) => [a.cause, a.exitReason])).toEqual([
      ['initial', 'secret_scan_failed'],
      ['rescan', 'usage_limited'],
      ['continue', 'completed'],
      ['merge', 'completed'],
    ]);
  });
});

describe(
  'a limit with no reset time, and limits that are not a Usage Window',
  { timeout: 150_000 },
  () => {
    it('tries one queued Harness Run after 15 minutes, then after 30, then lets the others start', async () => {
      const { clock, rt } = await fakeRuntime(
        scriptWith({
          triage: [usageWindow(), usageWindow(), { output: validOutput('triage'), delayMs: 1_500 }],
        }),
      );
      const repo = await registeredRepo(rt);
      const one = await createJob(rt, repo.id, 'One');
      expect(await paused(rt)).toMatchObject({ estimated: true });
      const two = await createJob(rt, repo.id, 'Two');
      await waitsFor(rt, one.id, 'triage');
      await waitsFor(rt, two.id, 'triage');
      expect((await rt.home.cli(['account', 'list'])).stdout).toContain('(an estimate)');
      clock.advance(14 * MINUTE);
      await sleep(1_000);
      expect(await startedRuns(rt, [one.id, two.id])).toBe(1);

      const first = (await account(rt)).pause?.until;
      clock.advance(2 * MINUTE);
      await waitFor(
        async () => {
          const { pause } = await account(rt);
          return pause !== null && pause.until !== first;
        },
        15_000,
        `the longer wait\n${rt.output()}`,
      );
      expect(await startedRuns(rt, [one.id, two.id])).toBe(2);
      const wait = Date.parse((await account(rt)).pause?.until ?? '') - clock.now();
      expect(wait).toBeGreaterThan(28 * MINUTE);
      expect(wait).toBeLessThanOrEqual(30 * MINUTE);

      clock.advance(31 * MINUTE);
      // Either Job may be the one tried, and its next limited answer comes first: let each wait pass.
      for (const id of [one.id, two.id]) {
        await waitFor(
          async () => {
            if ((await account(rt)).pause !== null) clock.advance(2 * HOUR);
            await sleep(300);
            const job = await json<{ status: string }>(rt.request(`/v1/jobs/${id}`));
            return job.status === 'completed';
          },
          60_000,
          `${id} to complete\n${rt.output()}`,
        );
      }
      expect((await account(rt)).pause).toBeNull();
    });

    for (const [error, status, kind] of [
      ['rate_limit', 429, 'rate_limited'],
      ['overloaded', 529, 'overloaded'],
    ] as const) {
      it(`pauses for ${error} without calling it a Usage Window, and goes on by itself`, async () => {
        const home = await initializedHome();
        const triage = validResponses()['triager'] ?? [];
        const stub = claudeStub({
          responses: { triager: [{ apiError: { error, status } }, ...triage] },
        });
        useClaudeCode(home, stub.command);
        const clock = testClock(home);
        const rt = await start(home, clock);
        const repo = await registeredRepo(rt);
        const job = await createJob(rt, repo.id);
        expect(await paused(rt, kind)).toMatchObject({ estimated: true });
        expect((await home.cli(['account', 'list'])).stdout).toContain('not a Usage Window');
        await waitsFor(rt, job.id, 'triage');
        clock.advance(2 * MINUTE);
        await completed(rt, job.id);
        expect((await account(rt)).pause).toBeNull();
      });
    }

    for (const [error, status, kind] of [
      ['authentication_failed', 401, 'login'],
      ['billing_error', 402, 'credit'],
    ] as const) {
      it(`waits for the human after ${error}, and never retries on its own`, async () => {
        const home = await initializedHome();
        const triage = validResponses()['triager'] ?? [];
        const stub = claudeStub({
          responses: { triager: [{ apiError: { error, status } }, ...triage] },
        });
        useClaudeCode(home, stub.command);
        const clock = testClock(home);
        const rt = await start(home, clock);
        const repo = await registeredRepo(rt);
        const job = await createJob(rt, repo.id);
        expect(await paused(rt, kind)).toMatchObject({ until: null, estimated: false });
        await waitsFor(rt, job.id, 'triage');
        clock.advance(30 * 24 * HOUR);
        await sleep(1_500);
        expect(await startedRuns(rt, [job.id])).toBe(1);

        const { id } = await account(rt);
        // The pause is a newer version than the one before it.
        const stale = await home.cli(['account', 'resume', id, '--expect-version', '1']);
        expect(stale.code, 'a stale version').not.toBe(0);
        const resumed = await home.cli(['account', 'resume', id]);
        expect(resumed.code, resumed.stderr).toBe(0);
        await completed(rt, job.id);
        const audit = await json<{ actor: string; action: string }[]>(
          rt.request(`/v1/harness-accounts/${id}/audit`),
        );
        expect(audit.at(-1)).toMatchObject({
          actor: 'user:local',
          action: 'harness_account.resumed',
        });
      });
    }
  },
);
