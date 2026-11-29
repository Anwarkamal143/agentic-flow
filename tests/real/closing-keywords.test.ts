/**
 * Closing keywords `[real]` (story 99, ADR-0072): on the real GitHub, merging
 * a PR whose commit message, title and body said "Fixes #N" before the factory
 * broke the keyword doesn't close issue N. Not part of `pnpm test` or CI:
 *
 *   pnpm test:real tests/real/closing-keywords.test.ts
 *
 * The Harness is the fake one (no Claude usage). Everything GitHub does is
 * real, in the sandbox `Anwarkamal143/factory-sandbox` only: the issue, the
 * push, the PR, Actions CI and the merge. The issue, and merging this PR into
 * the sandbox's `main`, were allowed by the human on 2026-11-29 (ADR-0046).
 *
 * The merge is **the human's** decision, as in C7: the command is printed and
 * written to `tests/real/results/closing-keywords-waiting.txt`, and nothing
 * merges before it (30 minutes at most).
 *
 * "Still open" alone could only mean that GitHub hadn't looked yet. So the
 * test first waits for the issue's timeline to show that GitHub read the
 * merge commit. Its message has the broken keyword too (the PR's title), and
 * the same merge puts the agent's commit on `main`. The issue must then stay
 * open, with no `closed` event, for two more minutes. GitHub's timeline
 * didn't list the agent's own commit (2026-11-29), so that GitHub read that
 * one is not shown. There is no control with a whole keyword either: that
 * GitHub closes on one is its documented behaviour, not tested here.
 *
 * Preconditions as C7's, without `claude`. The test closes its own issue at
 * the end, whatever happened. The merged file stays on `main`; a PR that was
 * never merged is closed by the next run's cleanup. Each run writes its
 * outcome to `tests/real/results/` (gitignored).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  json,
  post,
  skipPlanApproval,
  type EventBody,
  type JobBody,
  createProject,
  declareCommands,
} from '../support/api.js';
import {
  initializedHome,
  patchFactoryConfig,
  startRuntime,
  tempDir,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import { repoRoot } from '../support/paths.js';
import { killGroupsOnFinish } from '../support/processes.js';
import {
  GH_CREDENTIALS,
  GITHUB_API,
  ghToken,
  openSandboxIssue,
  requireSandboxLogin,
  sandboxGet,
} from '../support/real-github.js';
import { prepareSandbox, SANDBOX, SANDBOX_CHECK } from '../support/sandbox.js';
import { scriptWith, validOutput } from '../support/scripts.js';

const MINUTE = 60_000;
const RESULTS = join(repoRoot, 'tests/real/results');
/** As C7: the factory's own verification of `tiny-ts` needs its dependencies (ADR-0047). */
const SANDBOX_SETUP = 'npm install --no-package-lock --ignore-scripts --no-audit --no-fund';
const BREAK = '\u200b';
/** A whole keyword before a reference, written apart from the factory's own rule. */
const WHOLE_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[^a-z0-9]{0,10}#\d+/i;

interface RepoBody {
  id: string;
  projectId: string;
  name: string;
}
interface PullRequestBody {
  number: number;
  url: string;
  headSha: string;
  state: string;
}
interface ItemBody {
  id: string;
  jobId: string;
  kind: string;
  state: string;
  version: number;
  why: string;
  options: { id: string }[];
  decidedBy: string | null;
  decision: { option: string } | null;
}
interface GitHubPull {
  title: string;
  body: string | null;
  merged: boolean;
  merge_commit_sha: string | null;
}
interface GitHubCommit {
  sha: string;
  commit: { message: string };
}
interface TimelineEvent {
  event: string;
  commit_id?: string | null;
  created_at?: string;
}

const APPROVE = {
  output: {
    outcome: 'approved',
    summary: 'Looks right.',
    findings: [],
    criteria: [{ code: 'AC-01', verdict: 'pass', detail: 'the file is there' }],
  },
};

/** One Plan Task adding `file`; its commit and the Specification say "Fixes #<issue>". */
function script(repository: string, file: string, issue: number) {
  const fixes = `Fixes #${String(issue)}`;
  const [base] = (validOutput('planning') as { tasks: Record<string, unknown>[] }).tasks;
  const task = {
    ...structuredClone(base),
    key: 'probe',
    repository,
    title: `Add ${file}`,
    scope: { writable: [file], forbidden: [] },
    dependsOn: [],
    acceptance: ['AC-01'],
    verification: [{ key: 'probe', command: 'exists', args: [file], criteria: ['AC-01'] }],
  };
  const specification = {
    ...validOutput('specification'),
    problem: `There is no ${file}. ${fixes}.`,
  };
  return scriptWith(
    {
      specification: [{ output: specification }],
      planning: [{ output: { tasks: [task] } }],
    },
    {
      probe: [
        {
          steps: [
            { write: { path: file, content: 'Closing keywords [real] test (ADR-0072).\n' } },
            { commit: `Add ${file}\n\n${fixes}` },
          ],
          result: {
            status: 'done',
            summary: `Add ${file}`,
            commits: [],
            criteria: [{ code: 'AC-01', claim: 'met', how: 'the file is there' }],
          },
        },
      ],
    },
    { probe: [APPROVE], integration: [APPROVE] },
  );
}

/** The newest events kept in a run's results file: the ones that say why it stopped. */
const EVENT_TAIL = 200;

/**
 * Why the Job stopped, for the results file: its stage runs (with failures and
 * Blockers), its newest events and its logs. Each part is read on its own and
 * records its own error, so a dead runtime never hides the test's own failure.
 */
async function diagnostics(rt: RunningRuntime, jobId: string): Promise<Record<string, unknown>> {
  const allEvents = async () => {
    const events: EventBody[] = [];
    for (;;) {
      const after = events.at(-1)?.seq ?? 0;
      const page = await json<EventBody[]>(
        rt.request(`/v1/jobs/${jobId}/events?after=${String(after)}&limit=1000`),
      );
      events.push(...page);
      if (page.length < 1000) return events;
    }
  };
  const [stageRuns, events, logs] = await Promise.allSettled([
    json<JobBody>(rt.request(`/v1/jobs/${jobId}`)).then((j) => j.stageRuns),
    allEvents().then((all) =>
      all.slice(-EVENT_TAIL).map((e) => ({ seq: e.seq, type: e.type, payload: e.payload })),
    ),
    rt.home.cli(['logs', jobId]).then((r) => r.stdout),
  ]);
  const value = (r: PromiseSettledResult<unknown>) =>
    r.status === 'fulfilled' ? r.value : { unavailable: String(r.reason) };
  return { stageRuns: value(stageRuns), events: value(events), logs: value(logs) };
}

/** Polls `read` every `everyMs` until `done` holds, or fails after `ms` naming `what`. */
async function until<T>(
  read: () => Promise<T>,
  done: (v: T) => boolean,
  ms: number,
  what: string,
  everyMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline)
      throw new Error(`timed out after ${String(ms / MINUTE)} min waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

describe('closing keywords [real] on GitHub', () => {
  it(
    'merging a PR whose commit, title and body said "Fixes #N" leaves issue N open',
    async () => {
      const outcome: Record<string, unknown> = { at: new Date().toISOString(), sandbox: SANDBOX };
      const record = () => {
        mkdirSync(RESULTS, { recursive: true });
        const at = String(outcome['at']).replace(/[:.]/g, '-');
        writeFileSync(
          join(RESULTS, `closing-keywords-${at}.json`),
          JSON.stringify(outcome, null, 2),
        );
      };

      await requireSandboxLogin();
      const sandbox = await prepareSandbox({
        fullName: SANDBOX,
        apiBaseUrl: GITHUB_API,
        token: ghToken,
        gitEnv: GH_CREDENTIALS,
        workDir: tempDir('keywords-sandbox-'),
      });
      outcome['setup'] = {
        seeded: sandbox.seeded,
        workflowUpdated: sandbox.workflowUpdated,
        cleaned: sandbox.cleaned,
      };

      const issue = await openSandboxIssue(
        'Closing keywords [real] test',
        'Opened by tests/real/closing-keywords.test.ts. Merging its pull request must not close this issue; the test closes it when it ends.',
      );
      const n = String(issue.number);
      outcome['issue'] = issue.number;
      const file = `keyword-probe-${n}.txt`;
      let diagnose: (() => Promise<Record<string, unknown>>) | undefined;
      try {
        const home = await initializedHome();
        useFakeHarness(home, script(basename(sandbox.checkout), file, issue.number));
        patchFactoryConfig(home, { github: { token: 'gh', pollIntervalMs: 10_000 } });
        const rt = await startRuntime(home, {
          env: { HOME: homedir(), USER: userInfo().username, ...GH_CREDENTIALS },
        });
        killGroupsOnFinish(rt);
        await createProject(rt, 'sandbox');
        const added = await rt.home.cli([
          'repo',
          'add',
          sandbox.checkout,
          '--project',
          'sandbox',
          '--yes',
          '--merge-policy',
          'human_approval',
          '--required-check',
          SANDBOX_CHECK,
          '--setup',
          SANDBOX_SETUP,
        ]);
        expect(added.code, added.stderr).toBe(0);
        const [repo] = await json<RepoBody[]>(rt.request('/v1/repositories'));
        if (repo === undefined) throw new Error('no Repository');
        expect(repo.name, 'the Repository name the plan uses').toBe(basename(sandbox.checkout));
        await declareCommands(rt, repo.id);
        await skipPlanApproval(rt, repo.projectId);
        const res = await post(rt, '/v1/jobs', {
          repositoryId: repo.id,
          title: `Add ${file}, fixes #${n}`,
        });
        expect(res.status).toBe(201);
        const jobId = ((await res.json()) as JobBody).id;
        outcome['job'] = jobId;
        diagnose = () => diagnostics(rt, jobId);
        const jobOf = () => json<JobBody>(rt.request(`/v1/jobs/${jobId}`));

        // ---- CI passes and the merge is offered ----
        const item = await until(
          async () => {
            const job = await jobOf();
            if (job.status !== 'active' && job.status !== 'waiting_human')
              throw new Error(`the Job ended ${job.status} before its merge was offered`);
            const items = (await json<ItemBody[]>(rt.request('/v1/inbox'))).filter(
              (i) => i.jobId === jobId,
            );
            // A failed check, or any other Blocker, waits for a human: the merge won't be offered.
            const blocker = items.find((i) => i.kind === 'blocker');
            if (blocker !== undefined)
              throw new Error(`blocked before its merge was offered: ${blocker.why}`);
            return items.find((i) => i.options.some((o) => o.id === 'merge'));
          },
          (i) => i !== undefined,
          30 * MINUTE,
          'the merge item to offer merge',
        );
        if (item === undefined) throw new Error('unreachable');

        // ---- what GitHub has: the reference, never a whole keyword ----
        const [pr] = await json<PullRequestBody[]>(rt.request(`/v1/jobs/${jobId}/pull-requests`));
        if (pr === undefined) throw new Error('no PR');
        outcome['pr'] = pr.url;
        const pullOf = () => sandboxGet<GitHubPull>(`/pulls/${String(pr.number)}`);
        const live = await pullOf();
        const commits = await sandboxGet<GitHubCommit[]>(
          `/pulls/${String(pr.number)}/commits?per_page=100`,
        );
        const messages = commits.map((c) => c.commit.message);
        outcome['title'] = JSON.stringify(live.title);
        outcome['messages'] = messages.map((m) => JSON.stringify(m));
        for (const text of [live.title, live.body ?? '', ...messages])
          expect(text).not.toMatch(WHOLE_KEYWORD);
        expect(live.title).toContain(`f${BREAK}ixes #${n}`);
        expect(live.body).toContain(`F${BREAK}ixes #${n}`);
        const probe = commits.find((c) => c.commit.message.includes(`F${BREAK}ixes #${n}`));
        if (probe === undefined) throw new Error('no commit on the PR mentions the issue');
        outcome['commit'] = probe.sha;

        // ---- the human's merge decision ----
        const command = `FACTORY_HOME=${home.dir} pnpm -C ${repoRoot} factory inbox decide ${item.id} merge --expect-version ${String(item.version)}`;
        const message = [
          `The closing-keywords test waits for your merge decision on ${pr.url} (head ${pr.headSha}).`,
          `Look at the PR, then approve it with:`,
          `  ${command}`,
          `(or decline: replace 'merge' with 'cancel_job'). Waiting up to 30 minutes.`,
        ].join('\n');
        mkdirSync(RESULTS, { recursive: true });
        writeFileSync(join(RESULTS, 'closing-keywords-waiting.txt'), `${message}\n`);
        process.stderr.write(`\n${message}\n`);
        const decided = await until(
          async () => {
            // As C7: merged is only right once the item, read after the PR, was decided by the human.
            const { merged } = await pullOf();
            const now = await json<ItemBody>(rt.request(`/v1/inbox/${item.id}`));
            if (merged)
              expect(now).toMatchObject({ decidedBy: 'user:local', decision: { option: 'merge' } });
            return now;
          },
          (i) => i.state !== 'open',
          30 * MINUTE,
          'the human to decide the merge item',
        );
        outcome['decision'] = decided.decision;
        expect(decided).toMatchObject({
          state: 'decided',
          decidedBy: 'user:local',
          decision: { option: 'merge' },
        });
        const done = await until(
          jobOf,
          (j) => ['completed', 'failed', 'cancelled', 'blocked'].includes(j.status),
          5 * MINUTE,
          'the merge',
          5_000,
        );
        expect(done.status).toBe('completed');
        const merged = await pullOf();
        expect(merged.merged).toBe(true);
        const mergeSha = merged.merge_commit_sha ?? '';
        outcome['mergeSha'] = mergeSha;
        const mergeCommit = await sandboxGet<GitHubCommit>(`/commits/${mergeSha}`);
        expect(mergeCommit.commit.message).not.toMatch(WHOLE_KEYWORD);
        expect(mergeCommit.commit.message).toContain(`f${BREAK}ixes #${n}`);
        const onMain = await sandboxGet<{ status: string }>(`/compare/${probe.sha}...main`);
        expect(['ahead', 'identical'], 'the probe commit is on main').toContain(onMain.status);

        // ---- GitHub read the mention, and the issue stays open ----
        const timeline = () =>
          sandboxGet<TimelineEvent[]>(`/issues/${n}/timeline?per_page=100`).then((events) => {
            outcome['timeline'] = events.map((e) => ({
              event: e.event,
              commit: e.commit_id ?? null,
              at: e.created_at ?? null,
            }));
            return events;
          });
        await until(
          timeline,
          (events) => events.some((e) => e.event === 'referenced' && e.commit_id === mergeSha),
          10 * MINUTE,
          `GitHub to show the merge commit ${mergeSha} mentioning issue #${n} (inconclusive: not a pass)`,
        );
        const watchUntil = Date.now() + 2 * MINUTE;
        do {
          await new Promise((r) => setTimeout(r, 10_000));
          const { state } = await sandboxGet<{ state: string }>(`/issues/${n}`);
          outcome['issueState'] = state;
          expect(state, 'the issue is still open').toBe('open');
          expect((await timeline()).map((e) => e.event)).not.toContain('closed');
        } while (Date.now() < watchUntil);
        outcome['result'] = 'passed';
      } catch (err) {
        outcome['result'] = 'failed';
        outcome['error'] = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        try {
          await issue.close();
          outcome['issueClosedByTest'] = true;
        } catch (err) {
          outcome['issueClosedByTest'] = String(err);
          process.stderr.write(`\ncould not close sandbox issue #${n}: close it by hand\n`);
        }
        if (diagnose !== undefined) Object.assign(outcome, await diagnose());
        record();
      }
    },
    90 * MINUTE,
  );
});
