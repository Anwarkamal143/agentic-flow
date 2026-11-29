/**
 * Harness Accounts and usage (#133, ADR-0082, ADR-0092). The current Harness
 * settings become one Harness Account, with a permanent id and a name the human
 * can change. Every Harness Run saves its usage once, with its account: the
 * proposal Stages', the developer's, the reviewer's, re-prompts and failures.
 * Usage a Harness doesn't report is unknown, never zero, and a recovery never
 * adds a second record.
 */
import { describe, expect, it } from 'vitest';
import {
  createJob,
  json,
  post,
  registeredRepo,
  waitForJob,
  type EventBody,
} from '../support/api.js';
import { claudeStub, useClaudeCode } from '../support/claude.js';
import { startDashboard } from '../support/dashboard.js';
import {
  initializedHome,
  startRuntime,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import { groupAlive, killGroupsOnFinish, killGroup, waitFor } from '../support/processes.js';
import {
  scriptWith,
  validOutput,
  validReviewResponse,
  validTaskResponse,
} from '../support/scripts.js';

interface AccountBody {
  id: string;
  name: string;
  harnessId: string;
  billing: string | null;
  active: boolean;
  version: number;
  usage: TotalsBody;
}
interface TotalsBody {
  runs: number;
  tokens: number;
  unknownTokenRuns: number;
  costUsd: number;
  unknownCostRuns: number;
}
interface RunBody {
  id: string;
  accountId: string;
  role: string;
  stageId: string;
  n: number;
  state: string;
  exit: { kind: string; code?: number } | null;
  usage: {
    tag: string;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    costUsd: number | null;
    costTag: string;
  };
}
interface JobUsageBody {
  runs: RunBody[];
  totals: TotalsBody;
}

const accounts = (rt: RunningRuntime) => json<AccountBody[]>(rt.request('/v1/harness-accounts'));
const jobUsage = (rt: RunningRuntime, jobId: string) =>
  json<JobUsageBody>(rt.request(`/v1/jobs/${jobId}/usage`));
const events = (rt: RunningRuntime, jobId: string) =>
  json<EventBody[]>(rt.request(`/v1/jobs/${jobId}/events`));
const roles = (usage: JobUsageBody) => usage.runs.map((r) => `${r.role}#${String(r.n)}`);

async function started(rt: RunningRuntime, jobId: string, role: string): Promise<EventBody> {
  let found: EventBody | undefined;
  await waitFor(
    async () => {
      found = (await events(rt, jobId)).find(
        (e) => e.type === 'harness_run.started' && e.payload['role'] === role,
      );
      return found !== undefined;
    },
    30_000,
    `the ${role} Harness Run`,
  );
  if (found === undefined) throw new Error('unreachable');
  return found;
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('Harness Accounts and usage', { timeout: 120_000 }, () => {
  it('makes one account from the settings, audited, with a permanent id and a name the human can change', async () => {
    const home = await initializedHome();
    useFakeHarness(home, scriptWith({}));
    let rt = await startRuntime(home);
    const [account, ...others] = await accounts(rt);
    expect(others).toEqual([]);
    expect(account).toMatchObject({ harnessId: 'fake', billing: null, active: true, version: 1 });
    if (account === undefined) throw new Error('no account');
    const audit = await json<{ actor: string; action: string }[]>(
      rt.request(`/v1/harness-accounts/${account.id}/audit`),
    );
    expect(audit).toMatchObject([{ actor: 'system:migration', action: 'harness_account.created' }]);

    const renamed = await home.cli(['account', 'set', account.id, 'name', 'My account']);
    expect(renamed.code, renamed.stderr).toBe(0);
    const stale = await post(rt, `/v1/harness-accounts/${account.id}/set`, {
      key: 'name',
      value: 'Other',
      expectedVersion: 1,
    });
    expect(stale.status).toBe(409);

    await rt.stop();
    rt = await startRuntime(home);
    expect(await accounts(rt)).toMatchObject([{ id: account.id, name: 'My account', version: 2 }]);
    const listed = await home.cli(['account', 'list']);
    expect(listed.stdout).toContain('My account');
    expect(listed.stdout).toContain(account.id);
  });

  it('saves one record for every Harness Run, and shows what is unknown', async () => {
    const home = await initializedHome();
    const usage = (inputTokens: number, outputTokens: number, costUsd?: number) => ({
      inputTokens,
      outputTokens,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      ...(costUsd === undefined ? {} : { costUsd, costTag: 'estimated' }),
    });
    useFakeHarness(
      home,
      scriptWith(
        {
          triage: [
            { raw: 'not json', usage: usage(10, 1, 0.25) },
            { output: validOutput('triage'), usage: usage(20, 2, 0.5) },
          ],
        },
        {
          'add-sum': [
            { ...validTaskResponse(), result: undefined, usage: usage(100, 10) },
            { ...validTaskResponse(), steps: [], usage: usage(200, 20) },
          ],
        },
        // The reviewer's usage is not scripted: unknown.
        { 'add-sum': [validReviewResponse()] },
      ),
    );
    const rt = await startRuntime(home);
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    const done = await waitForJob(rt, job.id, (j) => j.status !== 'active', 60_000);
    expect(done.status, rt.output()).toBe('completed');

    const [account] = await accounts(rt);
    const used = await jobUsage(rt, job.id);
    expect(roles(used)).toEqual([
      'triager#1',
      'triager#2',
      'researcher#1',
      'specifier#1',
      'planner#1',
      'developer#1',
      'developer#2',
      'reviewer#1',
    ]);
    for (const run of used.runs) {
      expect(run).toMatchObject({ accountId: account?.id, state: 'finished' });
    }
    expect(used.runs[0]?.usage).toEqual({
      tag: 'actual',
      inputTokens: 10,
      outputTokens: 1,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      costUsd: 0.25,
      costTag: 'estimated',
    });
    expect(used.runs.at(-1)?.usage).toMatchObject({
      tag: 'unknown',
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      costTag: 'unknown',
    });
    // 10+1 + 20+2 + 100+10 + 200+20; discovery, specification, planning and the review are unknown.
    const totals = {
      runs: 8,
      tokens: 363,
      unknownTokenRuns: 4,
      costUsd: 0.75,
      unknownCostRuns: 6,
    };
    expect(used.totals).toEqual(totals);
    expect(account?.usage).toEqual(totals);

    const shown = await home.cli(['job', 'show', job.id]);
    expect(shown.stdout).toContain('363 tokens known, 4 of 8 Harness Runs unknown');
    const dash = await startDashboard(home);
    expect(text(await dash.html(`/jobs/${job.id}`))).toContain(
      '363 tokens known, 4 of 8 Harness Runs unknown',
    );
    const page = text(await dash.html('/account'));
    expect(page).toContain(account?.name);
    expect(page).toContain('363 tokens known, 4 of 8 Harness Runs unknown');
    expect(page).toContain("can't reliably detect a login changed outside it");
  });

  it('saves a failed Harness Run, with its exit and unknown usage', async () => {
    const home = await initializedHome();
    useFakeHarness(home, scriptWith({ triage: [{ exitCode: 3 }] }));
    const rt = await startRuntime(home);
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    await waitForJob(rt, job.id, (j) => j.status === 'failed');
    const used = await jobUsage(rt, job.id);
    expect(used.runs).toMatchObject([
      { role: 'triager', state: 'finished', exit: { kind: 'exited', code: 3 } },
    ]);
    expect(used.totals).toMatchObject({ runs: 1, tokens: 0, unknownTokenRuns: 1 });
  });

  it('saves a re-attached Harness Run once, and one that died as unknown', async () => {
    const home = await initializedHome();
    const response = {
      ...validTaskResponse(),
      delayMs: 4_000,
      usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
    useFakeHarness(home, scriptWith({}, { 'add-sum': [response, response] }));
    let rt = await startRuntime(home);
    killGroupsOnFinish(rt);
    const repo = await registeredRepo(rt);
    const first = await createJob(rt, repo.id);
    const surviving = await started(rt, first.id, 'developer');
    await rt.kill();
    expect(groupAlive(surviving.payload['pid'] as number)).toBe(true);

    rt = await startRuntime(home);
    killGroupsOnFinish(rt);
    expect((await waitForJob(rt, first.id, (j) => j.status !== 'active', 60_000)).status).toBe(
      'completed',
    );
    const developers = (await jobUsage(rt, first.id)).runs.filter((r) => r.role === 'developer');
    expect(developers).toMatchObject([{ state: 'finished', usage: { inputTokens: 7 } }]);

    // This one dies with the runtime before it changes anything: its record says unknown, and
    // the Retry's is another.
    const second = await createJob(rt, repo.id, 'Add sum() again');
    const dying = await started(rt, second.id, 'developer');
    await rt.kill();
    killGroup(dying.payload['pid'] as number);
    rt = await startRuntime(home);
    killGroupsOnFinish(rt);
    await waitForJob(rt, second.id, (j) => j.status !== 'active', 60_000);
    const runs = (await jobUsage(rt, second.id)).runs.filter((r) => r.role === 'developer');
    expect(runs[0]).toMatchObject({ state: 'lost', exit: null, usage: { inputTokens: null } });
    expect(runs.filter((r) => r.state === 'lost')).toHaveLength(1);
  });

  it('saves a proposal Harness Run cut short by a crash as unknown, then its new one', async () => {
    const home = await initializedHome();
    useFakeHarness(
      home,
      scriptWith({
        triage: [
          { output: validOutput('triage'), delayMs: 60_000 },
          { output: validOutput('triage') },
        ],
      }),
    );
    let rt = await startRuntime(home);
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    await started(rt, job.id, 'triager');
    await rt.kill();
    rt = await startRuntime(home);
    expect((await waitForJob(rt, job.id, (j) => j.status !== 'active', 60_000)).status).toBe(
      'completed',
    );
    const runs = (await jobUsage(rt, job.id)).runs.filter((r) => r.role === 'triager');
    expect(runs.map((r) => r.state)).toEqual(['lost', 'finished']);
  });

  it('reads cache tokens from Claude Code, and keeps a subscription cost unknown', async () => {
    const home = await initializedHome();
    useClaudeCode(home, claudeStub().command);
    const rt = await startRuntime(home);
    killGroupsOnFinish(rt);
    const repo = await registeredRepo(rt);
    const job = await createJob(rt, repo.id);
    await waitForJob(rt, job.id, (j) => j.status !== 'active', 60_000);
    expect(await accounts(rt)).toMatchObject([
      { harnessId: 'claude-code', billing: 'subscription' },
    ]);
    const used = await jobUsage(rt, job.id);
    expect(used.runs.length).toBeGreaterThan(4);
    for (const run of used.runs) {
      expect(run.usage).toEqual({
        tag: 'actual',
        inputTokens: 15,
        outputTokens: 3,
        cacheReadTokens: 5,
        cacheWriteTokens: 0,
        costUsd: null,
        costTag: 'unknown/subscription',
      });
    }
    expect(used.totals).toMatchObject({
      tokens: 18 * used.runs.length,
      unknownTokenRuns: 0,
      unknownCostRuns: used.runs.length,
    });
  });
});
