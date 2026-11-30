/**
 * Changing the Harness Account (#139, ADR-0082, ADR-0096). A human previews and
 * confirms the change through the running runtime, and it takes effect at the
 * next restart, after another check. Until then nothing starts, and it can be
 * withdrawn. Unfinished Jobs then wait until each is resumed or cancelled. A
 * hand edit of `config.json` is never adopted silently.
 *
 * Claude Code here is the stand-in CLI; the API key is a generated fake.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createJob,
  json,
  registeredRepo,
  waitForJob,
  type EventBody,
  type JobBody,
} from '../support/api.js';
import { claudeStub, useClaudeCode, validResponses } from '../support/claude.js';
import { startDashboard } from '../support/dashboard.js';
import {
  initializedHome,
  patchFactoryConfig,
  startRuntime,
  useFakeHarness,
  type RunningRuntime,
  type TestHome,
} from '../support/factory.js';
import { filesUnder } from '../support/files.js';
import { killGroupsOnFinish, waitFor } from '../support/processes.js';
import { scriptWith, validOutput, validTaskResponse } from '../support/scripts.js';

/** Shaped like a key, never a real one. */
const API_KEY = 'sk-ant-api03-account-change-fake-000000000000';

interface AccountBody {
  id: string;
  name: string;
  billing: string | null;
  active: boolean;
  maxConcurrentRuns: number | null;
  pause: { kind: string } | null;
  usage: { runs: number };
}
interface PreviewBody {
  preview: string;
  from: { id: string };
  to: { id: string | null; name: string };
  jobs: { id: string }[];
  budgets: { id: string; unenforceable: boolean }[];
}
interface UsageBody {
  runs: { accountId: string; role: string }[];
  waits: { reasons: { reason: string; detail: string }[] }[];
}

const accounts = (rt: RunningRuntime) => json<AccountBody[]>(rt.request('/v1/harness-accounts'));
const active = async (rt: RunningRuntime) => (await accounts(rt)).find((a) => a.active);
const usage = (rt: RunningRuntime, jobId: string) =>
  json<UsageBody>(rt.request(`/v1/jobs/${jobId}/usage`));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const harnessOf = (home: TestHome) =>
  (
    JSON.parse(readFileSync(join(home.dir, 'config.json'), 'utf8')) as {
      harness: Record<string, unknown>;
    }
  ).harness;

async function start(home: TestHome, env: NodeJS.ProcessEnv = {}) {
  const rt = await startRuntime(home, { env });
  killGroupsOnFinish(rt);
  return rt;
}

const waitsFor = (rt: RunningRuntime, jobId: string, reason: string) =>
  waitFor(
    async () =>
      (await usage(rt, jobId)).waits.some((w) => w.reasons.some((r) => r.reason === reason)),
    30_000,
    `${jobId} to wait for ${reason}\n${rt.output()}`,
  );

async function preview(rt: RunningRuntime, ...target: string[]): Promise<PreviewBody> {
  const shown = await rt.home.cli(['account', 'change', ...target, '--json']);
  expect(shown.code, shown.stderr).toBe(0);
  return JSON.parse(shown.stdout) as PreviewBody;
}

/** Previews the change, then confirms exactly that preview. */
async function confirm(rt: RunningRuntime, ...target: string[]): Promise<PreviewBody> {
  const seen = await preview(rt, ...target);
  const done = await rt.home.cli(['account', 'change', ...target, '--confirm', seen.preview]);
  expect(done.code, done.stderr).toBe(0);
  return seen;
}

async function resume(rt: RunningRuntime, jobId: string): Promise<void> {
  const done = await rt.home.cli(['job', 'resume', jobId]);
  expect(done.code, done.stderr).toBe(0);
}

async function completed(rt: RunningRuntime, jobId: string): Promise<void> {
  const job = await waitForJob(rt, jobId, (j) => j.status !== 'active', 60_000);
  expect(job.status, rt.output()).toBe('completed');
}

/** A Job that waits for its Plan's approval: unfinished, with nothing running. */
async function plannedJob(rt: RunningRuntime, repoId: string, title: string): Promise<JobBody> {
  const job = await createJob(rt, repoId, title);
  return waitForJob(rt, job.id, (j) => j.status === 'waiting_human', 30_000);
}

async function approvePlan(rt: RunningRuntime, jobId: string): Promise<void> {
  const items = await json<{ id: string; jobId: string; kind: string; version: number }[]>(
    rt.request('/v1/inbox'),
  );
  const item = items.find((i) => i.jobId === jobId && i.kind === 'plan');
  const decide = ['inbox', 'decide', item?.id ?? '', 'approve'];
  const decided = await rt.home.cli([...decide, '--expect-version', String(item?.version)]);
  expect(decided.code, decided.stderr).toBe(0);
}

describe('changing the Harness Account', { timeout: 150_000 }, () => {
  it('previews, can be withdrawn, applies at the next restart, and holds each unfinished Job', async () => {
    const home = await initializedHome();
    useFakeHarness(home, scriptWith({}));
    const first = await start(home);
    const repo = await registeredRepo(first, { planApproval: 'required' });
    const old = await active(first);
    if (old === undefined) throw new Error('no account');
    for (const args of [
      ['account', 'set', old.id, 'maxConcurrentRuns', '3'],
      ['budget', 'set', 'account', old.id, 'tokens', '--warn', '1000'],
      ['budget', 'set', 'project', 'demo', 'tokens', '--warn', '1000'],
    ]) {
      expect((await home.cli(args)).code).toBe(0);
    }
    const one = await plannedJob(first, repo.id, 'One');
    const before = (await active(first))?.usage.runs;

    const seen = await preview(first, '--new', 'Second login');
    expect(seen).toMatchObject({
      from: { id: old.id },
      to: { id: null, name: 'Second login' },
      jobs: [{ id: one.id }],
    });
    expect(seen.budgets).toHaveLength(2);
    const shown = (await home.cli(['account', 'change', '--new', 'Second login'])).stdout;
    for (const part of [old.name, 'Second login', one.id, 'limit 3', 'no limit', 'project demo']) {
      expect(shown).toContain(part);
    }
    const stale = ['account', 'change', '--new', 'Other name', '--confirm', seen.preview];
    expect((await home.cli(stale)).code, 'another change than the one previewed').not.toBe(0);

    // While it is pending nothing starts, whatever else allows it. Then it is withdrawn.
    await confirm(first, '--new', 'Second login');
    const two = await createJob(first, repo.id, 'Two');
    await waitsFor(first, two.id, 'account_change_pending');
    expect((await home.cli(['status'])).stdout).toContain('account change is pending');
    const dash = await startDashboard(home);
    expect(text(await dash.html('/account'))).toContain('account change is pending');
    expect((await home.cli(['account', 'withdraw'])).code).toBe(0);
    await waitForJob(first, two.id, (j) => j.status === 'waiting_human', 30_000);

    await confirm(first, '--new', 'Second login');
    await first.stop();
    const rt = await start(home);
    const now = await active(rt);
    expect(now).toMatchObject({ name: 'Second login', maxConcurrentRuns: null });
    expect(now?.usage.runs).toBe(0);
    const kept = (await accounts(rt)).find((a) => a.id === old.id);
    expect(kept).toMatchObject({ active: false, maxConcurrentRuns: 3 });
    expect(kept?.usage.runs).toBe((before ?? 0) + 4);
    const limits = await json<
      { scope: string; subjectId: string; used: { unknownRuns: number } }[]
    >(rt.request('/v1/budgets'));
    expect(limits).toMatchObject([
      { scope: 'account', subjectId: old.id },
      { scope: 'project', used: { unknownRuns: 8 } },
    ]);

    // A Job from before waits for its own resume; a new one doesn't.
    await approvePlan(rt, one.id);
    await waitsFor(rt, one.id, 'job_held');
    expect((await home.cli(['job', 'show', one.id])).stdout).toContain(
      `factory job resume ${one.id}`,
    );
    await plannedJob(rt, repo.id, 'Three');
    expect((await home.cli(['job', 'cancel', two.id])).code).toBe(0);
    await resume(rt, one.id);
    expect((await home.cli(['job', 'resume', one.id])).code, 'not held any more').not.toBe(0);
    await completed(rt, one.id);
    const used = await usage(rt, one.id);
    expect(used.runs.map((r) => r.accountId)).toEqual([
      ...Array<string>(4).fill(old.id),
      now?.id,
      now?.id,
    ]);
    const audit = await json<{ actor: string; action: string }[]>(
      rt.request('/v1/account-changes/audit'),
    );
    expect(audit.map((a) => [a.actor, a.action])).toEqual([
      ['user:local', 'account_change.confirmed'],
      ['user:local', 'account_change.withdrawn'],
      ['user:local', 'account_change.confirmed'],
      ['system:startup', 'account_change.activated'],
    ]);
  });

  it('is refused while a Harness Run is active', async () => {
    const home = await initializedHome();
    useFakeHarness(
      home,
      scriptWith({}, { 'add-sum': [{ ...validTaskResponse(), delayMs: 20_000 }] }),
    );
    const rt = await start(home);
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    await waitFor(
      async () => (await usage(rt, job.id)).runs.at(-1)?.role === 'developer',
      30_000,
      'the developer',
    );
    const seen = await preview(rt, '--new', 'Other');
    const refused = await home.cli([
      ...['account', 'change', '--new', 'Other', '--confirm', seen.preview],
    ]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('Harness Run');
    expect(await accounts(rt)).toHaveLength(1);
  });

  it("leaves a paused account's pause with it", async () => {
    const home = await initializedHome();
    const limit = { kind: 'credit', resetAt: null };
    useFakeHarness(home, scriptWith({ triage: [{ limit }, { output: validOutput('triage') }] }));
    const first = await start(home);
    const repo = await registeredRepo(first);
    const job = await createJob(first, repo.id);
    await waitsFor(first, job.id, 'account_paused');
    await confirm(first, '--new', 'Other');
    await first.stop();
    const rt = await start(home);
    expect((await accounts(rt)).map((a) => [a.active, a.pause?.kind])).toEqual([
      [true, undefined],
      [false, 'credit'],
    ]);
    await waitsFor(rt, job.id, 'job_held');

    // Another change finds the Job already held: it is held once, by the first.
    await confirm(rt, '--new', 'Third');
    await rt.stop();
    const last = await start(home);
    await waitsFor(last, job.id, 'job_held');
    await resume(last, job.id);
    await completed(last, job.id);
    const holds = (await json<EventBody[]>(last.request(`/v1/jobs/${job.id}/events`)))
      .filter((e) => e.type === 'job.held' || e.type === 'job.resumed')
      .map((e) => [e.type, e.payload['accountChangeId']]);
    expect(holds).toHaveLength(2);
    expect(holds[0]?.[1]).toBe(holds[1]?.[1]);
  });

  it('finishes an activation a crash cut short, once', async () => {
    const home = await initializedHome();
    useClaudeCode(home, claudeStub().command);
    const first = await start(home);
    const repo = await registeredRepo(first, { planApproval: 'required' });
    const job = await plannedJob(first, repo.id, 'One');
    await confirm(first, '--new', 'With a key', '--billing', 'api_key');
    await first.stop();
    const env = { ANTHROPIC_API_KEY: API_KEY };
    // Killed once the account changed, before `config.json` was written.
    const crash = { ...env, FACTORY_TEST_CRASH_AT: 'account_change.after_activate' };
    await expect(startRuntime(home, { env: crash })).rejects.toThrow('ready');
    expect(harnessOf(home)['billing']).toBeUndefined();

    const rt = await start(home, env);
    expect(await active(rt)).toMatchObject({ name: 'With a key', billing: 'api_key' });
    expect(await accounts(rt)).toHaveLength(2);
    expect(harnessOf(home)['billing']).toBe('api_key');
    const all = await json<EventBody[]>(rt.request('/v1/events?limit=1000'));
    expect(all.filter((e) => e.type === 'account_change.activated')).toHaveLength(1);
    await approvePlan(rt, job.id);
    await waitsFor(rt, job.id, 'job_held');
  });

  it('never overwrites a hand edit made after a crash cut its activation short', async () => {
    const home = await initializedHome();
    useClaudeCode(home, claudeStub().command);
    const first = await start(home);
    await confirm(first, '--new', 'With a key', '--billing', 'api_key');
    await first.stop();
    const env = { ANTHROPIC_API_KEY: API_KEY };
    const crash = { ...env, FACTORY_TEST_CRASH_AT: 'account_change.after_activate' };
    await expect(startRuntime(home, { env: crash })).rejects.toThrow('ready');
    const script = join(home.dir, '..', 'fake-harness.yaml');
    useFakeHarness(home, scriptWith({}));

    const rt = await start(home, env);
    expect(harnessOf(home)).toEqual({ id: 'fake', script });
    expect(await active(rt)).toMatchObject({ name: 'With a key', billing: 'api_key' });
    expect((await home.cli(['status'])).stdout).toContain('config.json was changed by hand');
  });

  it('stays pending, and starts nothing, when the check at startup fails; no credential is stored', async () => {
    const home = await initializedHome();
    const stub = claudeStub();
    useClaudeCode(home, stub.command);
    const first = await start(home);
    const repo = await registeredRepo(first, { planApproval: 'required' });
    const job = await plannedJob(first, repo.id, 'One');
    const old = await active(first);
    await confirm(first, '--new', 'With a key', '--billing', 'api_key');
    await first.stop();

    // No key: neither account is used.
    const failed = await start(home);
    expect((await active(failed))?.id).toBe(old?.id);
    expect((await home.cli(['status'])).stdout).toContain('ANTHROPIC_API_KEY');
    await approvePlan(failed, job.id);
    await waitsFor(failed, job.id, 'account_change_pending');
    const before = stub.invocations().length;
    await sleep(1_500);
    expect(stub.invocations()).toHaveLength(before);
    expect(harnessOf(home)['billing']).toBeUndefined();
    await failed.stop();

    const env = { ANTHROPIC_API_KEY: API_KEY };
    const keyed = await start(home, env);
    expect(await active(keyed)).toMatchObject({ billing: 'api_key' });
    await waitsFor(keyed, job.id, 'job_held');
    expect(stub.invocations(), 'nothing runs on the key before the resume').toHaveLength(before);
    const usd = ['budget', 'set', 'project', 'demo', 'usd', '--soft', '100'];
    expect((await home.cli(usd)).code).toBe(0);
    for (const file of filesUnder(home.dir)) {
      expect(readFileSync(file).includes(API_KEY), file).toBe(false);
    }

    // Back to the subscription: the dollar limit can't work now, so it says so and stops.
    const back = await confirm(keyed, '--to', old?.id ?? '');
    expect(back.budgets).toMatchObject([{ unenforceable: true }]);
    await keyed.stop();
    const rt = await start(home, env);
    expect(await active(rt)).toMatchObject({ id: old?.id, billing: 'subscription' });
    expect(harnessOf(home)['billing']).toBe('subscription');
    await resume(rt, job.id);
    await waitsFor(rt, job.id, 'budget');
    expect((await home.cli(['budget', 'list'])).stdout).toContain('unenforceable');
    expect((await json<{ kind: string }[]>(rt.request('/v1/inbox'))).map((i) => i.kind)).toContain(
      'budget',
    );
    expect((await home.cli([...usd.slice(0, -1), 'off'])).code).toBe(0);
    await completed(rt, job.id);
    for (const run of stub.invocations()) expect(run.env).not.toContain('ANTHROPIC_API_KEY');
  });

  it("keeps a dollar Budget's Approval accurate as the account changes, and asks once per period while it can't be enforced", async () => {
    const home = await initializedHome();
    useClaudeCode(home, claudeStub().command, { billing: 'api_key' });
    const env = { ANTHROPIC_API_KEY: API_KEY };
    const keyed = await start(home, env);
    const repo = await registeredRepo(keyed, { planApproval: 'required' });
    const key = await active(keyed);
    // Each Harness Run costs $0.42, so the third one reaches $1.
    const set = ['budget', 'set', 'project', 'demo', 'usd', '--soft', '1'];
    expect((await home.cli(set)).code).toBe(0);
    const job = await createJob(keyed, repo.id);
    await waitsFor(keyed, job.id, 'budget');
    const budgetItems = async (rt: RunningRuntime) =>
      (
        await json<{ id: string; kind: string; version: number; state: string }[]>(
          rt.request('/v1/inbox?all=true'),
        )
      ).filter((i) => i.kind === 'budget' && i.state === 'open');
    const shown = async (id: string) => (await home.cli(['inbox', 'show', id])).stdout;
    const authorize = (item: { id: string; version: number } | undefined, amount: string) =>
      home.cli([
        ...['inbox', 'decide', item?.id ?? '', 'authorize'],
        ...['--expect-version', String(item?.version), '--amount', amount],
      ]);
    const changeTo = async (rt: RunningRuntime, ...target: string[]) => {
      await confirm(rt, ...target);
      await rt.stop();
      return start(home, env);
    };
    const [first] = await budgetItems(keyed);
    expect(await shown(first?.id ?? '')).toContain('There is no unlimited option');

    // The limit can't be enforced now. The same item says so, and the old text can't be decided.
    const subscribed = await changeTo(keyed, '--new', 'Subscription', '--billing', 'subscription');
    const subscription = await active(subscribed);
    const [changed, ...others] = await budgetItems(subscribed);
    expect(others).toEqual([]);
    expect(changed?.id).toBe(first?.id);
    expect((await authorize(first, '0.5')).code, 'the version with the old text').not.toBe(0);
    const dash = await startDashboard(home);
    const page = text(await dash.html(`/inbox/${changed?.id ?? ''}`));
    for (const seen of [await shown(changed?.id ?? ''), page]) {
      expect(seen).not.toContain('no unlimited option');
      expect(seen).not.toContain('asks again');
      expect(seen).toContain("won't limit anything for the rest of");
      expect(seen).toContain('only matters if this limit can be enforced again');
      expect(seen).toContain('Other Budgets still apply');
      expect(seen).toContain('token Budget');
    }

    // One decision is enough, though every cost is unknown from here on.
    const decided = await authorize(changed, '0.5');
    expect(decided.code, decided.stderr).toBe(0);
    await resume(subscribed, job.id);
    await waitForJob(subscribed, job.id, (j) => j.status === 'waiting_human', 30_000);
    expect((await usage(subscribed, job.id)).runs).toHaveLength(4);
    expect(await budgetItems(subscribed)).toEqual([]);

    // Back on the key it is enforced again: the $0.5 counts, and the unknown cost since then asks.
    const again = await changeTo(subscribed, '--to', key?.id ?? '');
    expect(await json<unknown[]>(again.request('/v1/budgets'))).toMatchObject([
      { added: 0.5, stops: true, unenforceable: false, used: { unknownRuns: 1 } },
    ]);
    const [third] = await budgetItems(again);
    expect(third?.id).not.toBe(first?.id);
    expect(await shown(third?.id ?? '')).toContain('There is no unlimited option');
    const more = await authorize(third, '5');
    expect(more.code, more.stderr).toBe(0);

    // The same period on the subscription again: that was decided already.
    const last = await changeTo(again, '--to', subscription?.id ?? '');
    expect(await json<unknown[]>(last.request('/v1/budgets'))).toMatchObject([
      { added: 5.5, stops: false, unenforceable: true },
    ]);
    expect(await budgetItems(last)).toEqual([]);
  });
});

describe('a hand edit of config.json', { timeout: 120_000 }, () => {
  it('starts the runtime but no Harness Run, until it is restored or confirmed', async () => {
    const home = await initializedHome();
    const twice = Object.fromEntries(
      Object.entries(validResponses()).map(([role, list]) => [role, [...list, ...list]]),
    );
    const stub = claudeStub({ responses: twice });
    useClaudeCode(home, stub.command);
    const env = { ANTHROPIC_API_KEY: API_KEY };
    const first = await start(home, env);
    const repo = await registeredRepo(first);
    const old = await active(first);
    await first.stop();
    const harness = harnessOf(home);

    patchFactoryConfig(home, { harness: { ...harness, billing: 'api_key' } });
    const edited = await start(home, env);
    const job = await createJob(edited, repo.id);
    await waitsFor(edited, job.id, 'account_mismatch');
    expect((await active(edited))?.id).toBe(old?.id);
    expect((await home.cli(['status'])).stdout).toContain('config.json');
    const dash = await startDashboard(home);
    expect(text(await dash.html('/account'))).toContain('config.json');
    await sleep(1_500);
    expect(stub.invocations()).toEqual([]);
    await edited.stop();

    // Restored: the same account goes on, and nothing needs a resume.
    patchFactoryConfig(home, { harness });
    const restored = await start(home, env);
    await completed(restored, job.id);
    expect(await accounts(restored)).toHaveLength(1);
    await restored.stop();
    for (const run of stub.invocations()) expect(run.env).not.toContain('ANTHROPIC_API_KEY');

    // Edited again, and confirmed this time.
    patchFactoryConfig(home, { harness: { ...harness, billing: 'api_key' } });
    const again = await start(home, env);
    await confirm(again, '--from-config', '--new', 'From the file');
    await again.stop();
    const rt = await start(home, env);
    expect(await active(rt)).toMatchObject({ name: 'From the file', billing: 'api_key' });
    const last = await createJob(rt, repo.id, 'After');
    await completed(rt, last.id);
    expect(stub.invocations().at(-1)?.env).toContain('ANTHROPIC_API_KEY');
  });

  it("still starts when the active account's own Harness can't be used", async () => {
    const home = await initializedHome();
    useClaudeCode(home, claudeStub().command, { billing: 'api_key' });
    const first = await start(home, { ANTHROPIC_API_KEY: API_KEY });
    await first.stop();
    patchFactoryConfig(home, { harness: { ...harnessOf(home), billing: 'subscription' } });

    // The key is gone too, so the saved settings can't be used.
    const edited = await start(home);
    expect((await home.cli(['status'])).stdout).toContain('config.json was changed by hand');
    await confirm(edited, '--from-config', '--new', 'Subscription');
    await edited.stop();
    const rt = await start(home);
    expect(await active(rt)).toMatchObject({ name: 'Subscription', billing: 'subscription' });
  });
});
