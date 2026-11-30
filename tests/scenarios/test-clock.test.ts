/**
 * The test-only clock (#132, ADR-0091). `FACTORY_TEST_CLOCK` names a file that
 * says how far ahead of the real time the runtime's clock is, so scenarios can
 * reach a reset or a new month without waiting. It can be moved while the
 * runtime runs and across restarts. Leases and process timeouts keep the real
 * time. Nothing else can turn it on.
 *
 * The GitHub Pause (ADR-0045) is the persisted timer these scenarios watch.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addRepository,
  createJob,
  createProject,
  json,
  post,
  registeredRepo,
  waitForJob,
  type EventBody,
} from '../support/api.js';
import { testClock } from '../support/clock.js';
import {
  git,
  initializedHome,
  patchFactoryConfig,
  startRuntime,
  tinyTsRepo,
  useFakeHarness,
  type RunningRuntime,
  type TestHome,
} from '../support/factory.js';
import { fakeGitHub } from '../support/github.js';
import { killGroupsOnFinish, waitFor } from '../support/processes.js';
import { scriptWith, validTaskResponse } from '../support/scripts.js';

const HOUR = 60 * 60_000;

interface GitHubStateBody {
  pause: { pausedUntil: string } | null;
}

const pauseOf = async (rt: RunningRuntime) =>
  (await json<GitHubStateBody>(rt.request('/v1/github'))).pause;

/** A home whose fake GitHub answers with a rate limit that resets in an hour. */
async function rateLimitedHome(): Promise<{
  home: TestHome;
  env: NodeJS.ProcessEnv;
  src: string;
}> {
  const gh = await fakeGitHub();
  const src = tinyTsRepo();
  git(src, ['remote', 'add', 'origin', gh.addRepository('acme/tiny-ts', src).remoteUrl]);
  const home = await initializedHome();
  patchFactoryConfig(home, { github: { token: 'env:GH_ACCESS', apiBaseUrl: gh.url } });
  gh.simulate({ kind: 'rate_limit', status: 429, resetAt: new Date(Date.now() + HOUR) });
  return { home, src, env: { ...gh.gitEnv(), GH_ACCESS: 'fake-gh-access-0123456789' } };
}

/** Makes one GitHub call, which is rate limited, and waits for the pause. */
async function startPause(rt: RunningRuntime, src: string): Promise<void> {
  await createProject(rt);
  await addRepository(rt, src);
  await post(rt, '/v1/jobs/from-issue', { issue: 'acme/tiny-ts#1' });
  await waitFor(async () => (await pauseOf(rt)) !== null, 10_000, 'the GitHub Pause');
}

describe('the test-only clock', { timeout: 90_000 }, () => {
  it('wakes a timer when it is moved, while the runtime runs and across a restart', async () => {
    const { home, env, src } = await rateLimitedHome();
    const clock = testClock(home);
    let rt = await startRuntime(home, { env: { ...env, ...clock.env } });
    await startPause(rt, src);

    // Half-way there, then restarted: the clock keeps its place, and the pause still holds.
    clock.advance(HOUR / 2);
    await rt.stop();
    rt = await startRuntime(home, { env: { ...env, ...clock.env } });
    expect(await pauseOf(rt)).not.toBeNull();

    clock.advance(HOUR / 2 + 1_000);
    await waitFor(async () => (await pauseOf(rt)) === null, 10_000, 'the GitHub Pause to end');
  });

  it('ends a wait that passed while the runtime was stopped', async () => {
    const { home, env, src } = await rateLimitedHome();
    const clock = testClock(home);
    let rt = await startRuntime(home, { env: { ...env, ...clock.env } });
    await startPause(rt, src);
    await rt.stop();
    clock.advance(HOUR + 1_000);
    rt = await startRuntime(home, { env: { ...env, ...clock.env } });
    await waitFor(async () => (await pauseOf(rt)) === null, 10_000, 'the GitHub Pause to end');
  });

  it('never expires a live lease or times out a process', async () => {
    const home = await initializedHome();
    useFakeHarness(
      home,
      scriptWith({}, { 'add-sum': [{ ...validTaskResponse(), delayMs: 5_000 }] }),
    );
    const clock = testClock(home);
    const rt = await startRuntime(home, {
      // Short leases: the heartbeat and the sweeper tick several times while the developer runs.
      env: { ...clock.env, FACTORY_TEST_LEASE_TTL_MS: '3000' },
    });
    killGroupsOnFinish(rt);
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    const events = () => json<EventBody[]>(rt.request(`/v1/jobs/${job.id}/events`));
    await waitFor(
      async () =>
        (await events()).some(
          (e) => e.type === 'harness_run.started' && e.payload['role'] === 'developer',
        ),
      30_000,
      'the developer Harness Run',
    );
    clock.advance(30 * 24 * HOUR);

    const done = await waitForJob(rt, job.id, (j) => j.status !== 'active', 60_000);
    expect(done.status, rt.output()).toBe('completed');
    const seen = await events();
    expect(seen.map((e) => e.type)).not.toContain('attempt.interrupted');
    const started = seen.filter((e) => e.type === 'attempt.started');
    expect(started.map((e) => e.payload['cause'])).toEqual(['initial', 'merge']);
  });

  it('is off without the variable, whatever the configuration says', async () => {
    const { home, env, src } = await rateLimitedHome();
    const clock = testClock(home);
    clock.advance(2 * HOUR);
    patchFactoryConfig(home, { testClock: clock.path, FACTORY_TEST_CLOCK: clock.path });
    const rt = await startRuntime(home, { env });
    await startPause(rt, src);
    for (const key of ['testClock', 'FACTORY_TEST_CLOCK']) {
      const res = await post(rt, '/v1/factory/config/set', { key, value: clock.path });
      expect(res.status, 'the API has no such setting').toBe(400);
    }
    clock.advance(2 * HOUR);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await pauseOf(rt)).not.toBeNull();
  });

  it('refuses a clock it cannot read', async () => {
    const home = await initializedHome();
    const missing = join(home.dir, '..', 'no-clock');
    await expect(startRuntime(home, { env: { FACTORY_TEST_CLOCK: missing } })).rejects.toThrow(
      'FACTORY_TEST_CLOCK',
    );
    const bad = join(home.dir, '..', 'bad-clock');
    writeFileSync(bad, '-5\n');
    await expect(startRuntime(home, { env: { FACTORY_TEST_CLOCK: bad } })).rejects.toThrow(
      'FACTORY_TEST_CLOCK',
    );
  });
});
