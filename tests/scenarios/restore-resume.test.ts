/**
 * Resuming a restored Job (#144; ROADMAP exit test E6, complete; ADR-0083,
 * ADR-0100). Old Approvals of external actions can't be used. Newer remote
 * commits are never adopted. A Worktree is made again only from a commit the
 * factory recorded. Resuming or cancelling one Job changes no other.
 *
 * GitHub is the fake one only.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  type JobBody,
} from '../support/api.js';
import { testClock } from '../support/clock.js';
import {
  git,
  initializedHome,
  startRuntime,
  tempDir,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import { fakeGitHub, type FakeGitHub } from '../support/github.js';
import { killGroupsOnFinish, waitFor } from '../support/processes.js';
import { githubFactory, makeBackup, releasedCopy } from '../support/restore.js';
import {
  FIXTURE_COMMANDS,
  scriptWith,
  VALID_SCRIPT,
  validOutput,
  validReviewResponse,
  validTaskResponse,
} from '../support/scripts.js';

const FULL_NAME = 'acme/tiny-ts';

interface ItemBody {
  id: string;
  jobId: string;
  kind: string;
  version: number;
  subjectRef: string;
  state: string;
  decidedBy: string | null;
  decision: { option: string } | null;
  options: { id: string }[];
}
interface AttemptBody {
  id: string;
  cause: string;
  state: string;
  headSha: string | null;
  baseSha: string;
  setupRuns: { passed: boolean }[];
}
interface WorktreeBody {
  path: string;
  branch: string;
  state: string;
}
interface PausedJob extends JobBody {
  pausedByRestore: { blocker: { problems: string[] } | null } | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const of = <T>(rt: RunningRuntime, jobId: string, what: string) =>
  json<T>(rt.request(`/v1/jobs/${jobId}/${what}`));
const jobOf = (rt: RunningRuntime, id: string) => json<PausedJob>(rt.request(`/v1/jobs/${id}`));
const waitsForHuman = (j: JobBody) => j.status === 'waiting_human';

const itemsOf = async (rt: RunningRuntime, jobId: string, kind: string) =>
  (await json<ItemBody[]>(rt.request('/v1/inbox?all=true'))).filter(
    (i) => i.jobId === jobId && i.kind === kind,
  );

async function openItem(rt: RunningRuntime, jobId: string, kind: string): Promise<ItemBody> {
  const open = (await itemsOf(rt, jobId, kind)).filter((i) => i.state === 'open');
  expect(open, `one open ${kind} item of ${jobId}`).toHaveLength(1);
  return open[0] as ItemBody;
}

const decide = (rt: RunningRuntime, item: ItemBody, option: string) =>
  post(rt, `/v1/inbox/${item.id}/decide`, {
    ...{ expectedVersion: item.version, subjectRef: item.subjectRef, option },
  });

async function resume(rt: RunningRuntime, jobId: string): Promise<string> {
  const res = await rt.home.cli(['job', 'resume', jobId]);
  expect(res.code, res.stderr).toBe(0);
  return res.stdout;
}

const writes = (gh: FakeGitHub, from: number) =>
  gh.requests.slice(from).filter((r) => r.method !== 'GET');

/** Makes the Job's required check green, and waits until its item offers the merge. */
async function offered(rt: RunningRuntime, gh: FakeGitHub, jobId: string): Promise<ItemBody> {
  const head = gh.branchHead(FULL_NAME, `factory/${jobId}/integration`) ?? '';
  gh.setCheckRun(FULL_NAME, head, { name: 'ci', status: 'completed', conclusion: 'success' });
  await waitFor(
    async () =>
      (await itemsOf(rt, jobId, 'merge')).some(
        (i) => i.state === 'open' && i.options.some((o) => o.id === 'merge'),
      ),
    20_000,
    `the merge of ${jobId} to be offered\n${rt.output()}`,
  );
  return openItem(rt, jobId, 'merge');
}

describe('resuming a restored Job', () => {
  it('E6: a merge approved before the backup is never carried out, and needs a new Approval', async () => {
    const gh = await fakeGitHub();
    const original = await githubFactory(gh, VALID_SCRIPT, ['--merge-policy', 'human_approval']);
    const approved = await createJob(original.rt, original.repo.id, 'Approved');
    await waitForJob(original.rt, approved.id, waitsForHuman, 25_000);
    const other = await createJob(original.rt, original.repo.id, 'Only open');
    await waitForJob(original.rt, other.id, waitsForHuman, 25_000);
    const stillOpen = await offered(original.rt, gh, other.id);
    const old = await offered(original.rt, gh, approved.id);
    // GitHub fails the merge, so it is approved but not carried out.
    for (let i = 0; i < 40; i++) {
      gh.simulate({ kind: 'server_error', status: 503 }, { path: /\/pulls\/1\/merge$/ });
    }
    expect((await decide(original.rt, old, 'merge')).status).toBe(200);
    await waitFor(
      () => gh.requests.some((r) => r.path.endsWith('/pulls/1/merge')),
      10_000,
      'the merge to be tried',
    );
    const backup = await makeBackup(original.home);
    expect(await original.rt.stop()).toBe(0);
    const tried = gh.requests.length;

    const rt = await releasedCopy(backup, original.env);
    // Never approved or rejected: cancelled, with its history kept.
    const [was] = (await itemsOf(rt, approved.id, 'merge')).filter((i) => i.id === old.id);
    expect(was).toMatchObject({
      ...{ state: 'cancelled', decidedBy: 'user:local', decision: { option: 'merge' } },
    });
    const history = await of<EventBody[]>(rt, approved.id, 'events');
    const ended = history.find((e) => e.entityId === old.id && e.type === 'approval.cancelled');
    expect(ended?.payload).toMatchObject({ reason: 'superseded_by_restore' });

    // Its replacement, and the open one's, share no id, version or subject with the old ones.
    for (const before of [old, stillOpen]) {
      const item = await openItem(rt, before.jobId, 'merge');
      expect(item.id).not.toBe(before.id);
      expect(item.version).toBeGreaterThan(before.version);
      expect(item.subjectRef).not.toBe(before.subjectRef);
      // No old Merge Gate result counts: merging isn't offered until GitHub is read again.
      expect(item.options.map((o) => o.id)).not.toContain('merge');
      expect(item.decision).toBeNull();
    }
    await sleep(1_500);
    expect(writes(gh, tried)).toEqual([]);

    // One Job is resumed. The other doesn't change, and its old decision stays refused.
    const untouched = await of<EventBody[]>(rt, other.id, 'events');
    await resume(rt, approved.id);
    const fresh = await offered(rt, gh, approved.id);
    expect(fresh.state).toBe('open');
    for (const stale of [
      old,
      { ...fresh, version: old.version },
      { ...fresh, subjectRef: old.subjectRef },
    ]) {
      expect((await decide(rt, stale, 'merge')).status).toBe(409);
    }
    expect(gh.pullRequests(FULL_NAME).map((p) => p.merged)).toEqual([false, false]);
    expect((await decide(rt, stillOpen, 'merge')).status).toBe(409);
    expect((await decide(rt, fresh, 'merge')).status).toBe(200);
    const done = await waitForJob(rt, approved.id, (j) => j.status === 'completed', 30_000);
    expect(done.status).toBe('completed');
    expect(gh.pullRequests(FULL_NAME).map((p) => p.merged)).toEqual([true, false]);
    expect(await of<EventBody[]>(rt, other.id, 'events')).toEqual(untouched);
    expect((await jobOf(rt, other.id)).pausedByRestore).not.toBeNull();
  }, 120_000);

  it('newer remote commits block only their own Job, and are never adopted, until a human deals with them', async () => {
    const gh = await fakeGitHub();
    const original = await githubFactory(gh, VALID_SCRIPT);
    const jobs: JobBody[] = [];
    for (const title of ['Pushed to', 'Base moved', 'To cancel']) {
      const job = await createJob(original.rt, original.repo.id, title);
      jobs.push(await waitForJob(original.rt, job.id, waitsForHuman, 25_000));
    }
    const [pushed, moved, cancelled] = jobs as [JobBody, JobBody, JobBody];
    const backup = await makeBackup(original.home);
    expect(await original.rt.stop()).toBe(0);
    const branch = `factory/${pushed.id}/integration`;
    const recorded = gh.branchHead(FULL_NAME, branch) ?? '';
    const newer = gh.pushForeignCommit(FULL_NAME, branch, { 'src/math.ts': 'export {};\n' });
    gh.pushForeignCommit(FULL_NAME, `factory/${cancelled.id}/integration`, { 'b.txt': 'b\n' });
    const base = gh.moveBase(FULL_NAME, { 'docs/since.md': 'since\n' });

    const rt = await releasedCopy(backup, original.env);
    const from = gh.requests.length;
    const refused = await rt.home.cli(['job', 'resume', pushed.id]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(newer);
    const paused = await jobOf(rt, pushed.id);
    expect(paused.pausedByRestore?.blocker?.problems.join()).toContain(newer);
    expect((await rt.home.cli(['job', 'show', pushed.id])).stdout).toContain(newer);

    // What can't be checked is refused too.
    for (let i = 0; i < 3; i++) gh.simulate({ kind: 'server_error', status: 503 });
    const unread = await rt.home.cli(['job', 'resume', moved.id]);
    expect(unread.code).toBe(1);
    expect(unread.stderr).toMatch(/can't be checked/);
    for (let i = 0; i < 3; i++) await fetch(`${gh.url}/drain`).catch(() => undefined);

    // Cancelling one works without resuming it, and changes no other.
    const before = await of<EventBody[]>(rt, pushed.id, 'events');
    const cancel = await rt.home.cli(['job', 'cancel', cancelled.id]);
    expect(cancel.code, cancel.stderr).toBe(0);
    expect((await jobOf(rt, cancelled.id)).status).toBe('cancelled');
    expect(writes(gh, from)).toEqual([]);

    // Another is resumed. Its base moved since, so its stale Gates run again on the new one.
    await resume(rt, moved.id);
    await waitFor(
      async () =>
        (await of<AttemptBody[]>(rt, moved.id, 'attempts')).some(
          (a) => a.cause === 'base_merge' && a.state === 'passed' && a.baseSha === base,
        ),
      30_000,
      `the moved base to be merged in\n${rt.output()}`,
    );
    expect(await of<EventBody[]>(rt, pushed.id, 'events')).toEqual(before);
    expect(gh.branchHead(FULL_NAME, branch)).toBe(newer);
    const [repo] = await json<[{ clonePath: string }]>(rt.request('/v1/repositories'));
    // The other Job's fetch may download it, but nothing of this Job takes it over.
    const adopted = git(repo.clonePath, [
      ...['for-each-ref', '--contains', recorded, '--format=%(objectname)', 'refs/heads/'],
    ]);
    expect(adopted).toContain(recorded);
    expect(adopted).not.toContain(newer);
    expect(JSON.stringify(await of(rt, pushed.id, 'pull-requests'))).not.toContain(newer);
    expect(JSON.stringify(await of(rt, pushed.id, 'attempts'))).not.toContain(newer);

    // A human puts the branch back, so there is nothing newer to adopt.
    git(original.remote.bareDir, ['update-ref', `refs/heads/${branch}`, recorded]);
    await resume(rt, pushed.id);
    expect((await jobOf(rt, pushed.id)).pausedByRestore).toBeNull();
    expect((await rt.home.cli(['job', 'resume', pushed.id])).code).toBe(1);
  }, 150_000);

  it('goes on from the last recorded commit in a new Worktree, sets it up again, and says what is lost', async () => {
    const home = await initializedHome();
    const hold = join(tempDir(), 'hold');
    writeFileSync(hold, '');
    const second = validTaskResponse();
    second.steps = [
      { write: { path: 'test/unrecorded.txt', content: 'committed, never recorded\n' } },
      { commit: 'Never recorded by the factory' },
      { write: { path: 'test/uncommitted.txt', content: 'never committed\n' } },
      { run: `while [ -f ${hold} ]; do sleep 0.1; done` },
    ];
    const third = validTaskResponse();
    third.steps = [{ write: { path: 'test/third.txt', content: 'x\n' } }, { commit: 'Third' }];
    const rejected = validReviewResponse();
    rejected.output.outcome = 'changes_requested';
    rejected.output.findings = [
      { ...rejected.output.findings[0], severity: 'high', blocking: true },
    ];
    useFakeHarness(
      home,
      scriptWith(
        {},
        { 'add-sum': [validTaskResponse(), second, third] },
        { 'add-sum': [rejected, validReviewResponse()] },
      ),
    );
    const original = await startRuntime(home);
    killGroupsOnFinish(original);
    const repo = await registeredRepo(original);
    const set = await home.cli([
      ...['repo', 'profile', 'set', repo.id, 'setup'],
      'mkdir -p node_modules && touch node_modules/ready',
    ]);
    expect(set.code, set.stderr).toBe(0);
    const job = await createJob(original, repo.id);
    let live = '';
    await waitFor(
      async () => {
        live = (await of<WorktreeBody[]>(original, job.id, 'worktrees'))[0]?.path ?? '';
        return existsSync(join(live, 'test', 'uncommitted.txt'));
      },
      30_000,
      `the second Attempt\n${original.output()}`,
    );
    const unrecorded = git(live, ['rev-parse', 'HEAD']).trim();
    const backup = await makeBackup(home);
    expect(await original.stop()).toBe(0);

    const rt = await releasedCopy(backup);
    const [first] = await of<AttemptBody[]>(rt, job.id, 'attempts');
    expect(first?.headSha).not.toBe(unrecorded);
    const told = await resume(rt, job.id);
    expect(told).toMatch(/uncommitted work .*lost/i);
    expect(told).toContain(first?.headSha);
    const [worktree] = await of<WorktreeBody[]>(rt, job.id, 'worktrees');
    expect(worktree?.state).toBe('preserved');
    const path = worktree?.path ?? '';
    expect(git(path, ['rev-parse', 'HEAD']).trim()).toBe(first?.headSha);
    expect(git(path, ['status', '--porcelain'])).toBe('');
    expect(existsSync(join(path, 'test', 'unrecorded.txt'))).toBe(false);
    // The commit the factory never recorded isn't used, but it is kept.
    const [{ clonePath }] = await json<[{ clonePath: string }]>(rt.request('/v1/repositories'));
    expect(told).toContain(unrecorded);
    expect(git(clonePath, ['for-each-ref', '--points-at', unrecorded])).toContain('refs/factory/');

    // It waits for the human's decision, then goes on and is set up again.
    expect((await jobOf(rt, job.id)).status).not.toBe('completed');
    expect((await decide(rt, await openItem(rt, job.id, 'blocker'), 'retry_now')).status).toBe(200);
    const done = await waitForJob(rt, job.id, (j) => j.status !== 'active', 40_000);
    expect(done.status, rt.output()).toBe('completed');
    const attempts = await of<AttemptBody[]>(rt, job.id, 'attempts');
    expect(attempts.map((a) => [a.cause, a.state])).toEqual([
      ['initial', 'failed'],
      ['rework', 'interrupted'],
      ['retry', 'passed'],
      ['merge', 'passed'],
    ]);
    expect(attempts[2]?.setupRuns.map((r) => r.passed)).toEqual([true]);
    const result = git(clonePath, ['ls-tree', '-r', '--name-only', attempts[2]?.headSha ?? '']);
    expect(result).toContain('test/third.txt');
    expect(result).not.toContain('unrecorded.txt');
  }, 120_000);

  it('makes an interrupted merge of the Task Branches again, never verifying a base without it', async () => {
    const home = await initializedHome();
    const hold = join(tempDir(), 'hold');
    const reached = join(tempDir(), 'reached');
    writeFileSync(hold, '');
    const planning = validOutput('planning') as { tasks: { verification: unknown[] }[] };
    planning.tasks[0]?.verification.push({ key: 'slow', command: 'slow', required: true });
    useFakeHarness(home, scriptWith({ planning: [{ output: planning }] }));
    const original = await startRuntime(home);
    killGroupsOnFinish(original);
    const repo = await registeredRepo(original);
    await declareCommands(original, repo.id, {
      ...FIXTURE_COMMANDS,
      // Only in the Integration Branch's Worktree.
      slow: {
        run: `case "$PWD" in *-integration-*) touch ${reached}; while [ -f ${hold} ]; do sleep 0.1; done;; esac`,
      },
    });
    const job = await createJob(original, repo.id);
    await waitFor(() => existsSync(reached), 30_000, `the merge\n${original.output()}`);
    const backup = await makeBackup(home);
    expect(await original.stop()).toBe(0);
    rmSync(hold);

    const rt = await releasedCopy(backup);
    const before = await of<AttemptBody[]>(rt, job.id, 'attempts');
    expect(before.map((a) => [a.cause, a.state, a.headSha === null])).toEqual([
      ['initial', 'passed', false],
      ['merge', 'interrupted', true],
    ]);
    await resume(rt, job.id);
    expect((await decide(rt, await openItem(rt, job.id, 'blocker'), 'retry_now')).status).toBe(200);
    const done = await waitForJob(rt, job.id, (j) => j.status !== 'active', 40_000);
    expect(done.status, rt.output()).toBe('completed');
    const merged = (await of<AttemptBody[]>(rt, job.id, 'attempts')).at(-1);
    expect(merged).toMatchObject({ cause: 'merge', state: 'passed' });
    const [{ clonePath }] = await json<[{ clonePath: string }]>(rt.request('/v1/repositories'));
    expect(git(clonePath, ['show', `${merged?.headSha ?? ''}:src/math.ts`])).toContain(
      'export function sum',
    );
    const branch = `factory/${job.id}/integration`;
    expect(git(clonePath, ['rev-parse', branch]).trim()).toBe(merged?.headSha);
  }, 120_000);

  it('waits for an incomplete Budget to be authorized, and for a saved Usage Window to end', async () => {
    const home = await initializedHome();
    const clock = testClock(home);
    const until = new Date(clock.now() + 3_600_000).toISOString();
    useFakeHarness(
      home,
      scriptWith({
        discovery: [
          { limit: { kind: 'usage_window', resetAt: until }, exitCode: 1 },
          { output: validOutput('discovery') },
        ],
      }),
    );
    const original = await startRuntime(home, { env: clock.env });
    const repo = await registeredRepo(original);
    const job = await createJob(original, repo.id);
    const reasons = async (rt: RunningRuntime) =>
      (await of<{ waits: { reasons: { reason: string }[] }[] }>(rt, job.id, 'usage')).waits.flatMap(
        (w) => w.reasons.map((r) => r.reason),
      );
    await waitFor(
      async () => (await reasons(original)).includes('account_paused'),
      20_000,
      'the Usage Window',
    );
    // Its Budget accepted the unknown usage so far, so only the restore can stop it.
    const set = ['budget', 'set', 'job', job.id, 'tokens', '--soft', '1000000'];
    expect((await home.cli(set)).code).toBe(0);
    const authorize = async (rt: RunningRuntime) => {
      const item = await openItem(rt, job.id, 'budget');
      const decided = await rt.home.cli([
        ...['inbox', 'decide', item.id, 'authorize'],
        ...['--expect-version', String(item.version), '--amount', '1'],
      ]);
      expect(decided.code, decided.stderr).toBe(0);
    };
    await authorize(original);
    expect(await reasons(original)).toEqual(['account_paused']);
    const backup = await makeBackup(home);
    expect(await original.stop()).toBe(0);

    const rt = await releasedCopy(backup, clock.env);
    expect(await reasons(rt)).toContain('job_paused');
    await resume(rt, job.id);
    expect((await reasons(rt)).sort()).toEqual(['account_paused', 'budget']);
    clock.advance(3_600_000);
    await waitFor(
      async () => !(await reasons(rt)).includes('account_paused'),
      10_000,
      'the Usage Window to end',
    );
    await sleep(1_500);
    expect(await reasons(rt)).toEqual(['budget']);
    // Every run so far has unknown usage, so a limit that counts them stops it again: lift it.
    await authorize(rt);
    await waitFor(
      async () =>
        (await of<EventBody[]>(rt, job.id, 'events')).filter(
          (e) => e.type === 'harness_run.started' && e.payload['role'] !== 'triager',
        ).length > 1,
      20_000,
      `discovery to run again\n${rt.output()}`,
    );
    expect(readFileSync(clock.path, 'utf8')).toBe('3600000\n');
  }, 90_000);

  it('an account change still applies while a restored Job is paused, and the factory starts', async () => {
    const home = await initializedHome();
    useFakeHarness(home, VALID_SCRIPT);
    const original = await startRuntime(home);
    const repo = await registeredRepo(original, { planApproval: 'required' });
    const job = await createJob(original, repo.id);
    await waitForJob(original, job.id, waitsForHuman, 20_000);
    const backup = await makeBackup(home);
    expect(await original.stop()).toBe(0);

    const rt = await releasedCopy(backup);
    const change = ['account', 'change', '--new', 'Second login'];
    const seen = await rt.home.cli([...change, '--json']);
    const { preview } = JSON.parse(seen.stdout) as { preview: string };
    const confirmed = await rt.home.cli([...change, '--confirm', preview]);
    expect(confirmed.code, confirmed.stderr).toBe(0);
    expect(await rt.stop()).toBe(0);

    const after = await startRuntime(rt.home);
    const accounts = await json<{ name: string; active: boolean }[]>(
      after.request('/v1/harness-accounts'),
    );
    expect(accounts.find((a) => a.active)?.name).toBe('Second login');
    expect((await jobOf(after, job.id)).pausedByRestore).not.toBeNull();
    // Each is a decision of its own: the restore's pause first, then the change's hold.
    await resume(after, job.id);
    expect((await jobOf(after, job.id)).pausedByRestore).toBeNull();
    expect(await resume(after, job.id)).toMatch(/Harness Account active now/);
  }, 60_000);

  it('never carries out a cleanup decided before the backup, and asks again', async () => {
    const gh = await fakeGitHub();
    const original = await githubFactory(gh, VALID_SCRIPT);
    const job = await createJob(original.rt, original.repo.id);
    await waitForJob(original.rt, job.id, waitsForHuman, 25_000);
    await waitFor(
      async () => (await original.home.cli(['job', 'cancel', job.id])).code === 0,
      10_000,
      'the cancel',
    );
    const old = await openItem(original.rt, job.id, 'cleanup');
    for (let i = 0; i < 20; i++) {
      gh.simulate({ kind: 'server_error', status: 503 }, { path: /\/pulls\/1$/ });
    }
    const answers = ['worktrees=discard', 'pull_request=close', 'remote_branch=delete'];
    const answer = (rt: RunningRuntime, id: string, chosen: string[]) =>
      rt.home.cli(['inbox', 'answer', id, ...chosen.flatMap((a) => ['--answer', a])]);
    const decided = await answer(original.rt, old.id, answers);
    expect(decided.code, decided.stderr).toBe(0);
    await sleep(300);
    const backup = await makeBackup(original.home);
    expect(await original.rt.stop()).toBe(0);
    const branch = `factory/${job.id}/integration`;
    const head = gh.branchHead(FULL_NAME, branch);
    const pull = () => fetch(`${gh.url}/repos/${FULL_NAME}/pulls/1`);
    while ((await pull()).status === 503);

    const from = gh.requests.length;
    const rt = await releasedCopy(backup, original.env);
    await sleep(6_000); // longer than the cleanup worker's poll
    expect(writes(gh, from)).toEqual([]);
    expect(gh.branchHead(FULL_NAME, branch)).toBe(head);
    const items = await itemsOf(rt, job.id, 'cleanup');
    expect(items.find((i) => i.id === old.id)).toMatchObject({
      ...{ state: 'cancelled', decidedBy: 'user:local' },
    });
    const fresh = await openItem(rt, job.id, 'cleanup');
    expect(fresh.subjectRef).not.toBe(old.subjectRef);
    expect(fresh.version).toBeGreaterThan(old.version);
    expect((await answer(rt, old.id, answers)).code).toBe(1);

    const again = await answer(rt, fresh.id, answers.slice(1));
    expect(again.code, again.stderr).toBe(0);
    await waitFor(
      () => gh.branchHead(FULL_NAME, branch) === undefined,
      20_000,
      `the new cleanup\n${rt.output()}`,
    );
  }, 90_000);
});
