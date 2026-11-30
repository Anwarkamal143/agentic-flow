/**
 * `factory backup` (#141; ADR-0083, ADR-0097): a backup of a running factory
 * with everything its database needs, or a failed one. `backup verify` is
 * read-only and never claims that a restore was tested.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createJob, json, registeredRepo, waitForJob } from '../support/api.js';
import { startDashboard } from '../support/dashboard.js';
import {
  git,
  initializedHome,
  startRuntime,
  tempDir,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import { filesUnder } from '../support/files.js';
import { factoryGroups, killGroup, killGroupsOnFinish, waitFor } from '../support/processes.js';
import { scriptWith, VALID_SCRIPT, validTaskResponse } from '../support/scripts.js';

interface BackupBody {
  id: string;
  directory: string;
  state: string;
  error: string | null;
}
interface BackupsBody {
  running: BackupBody | null;
  lastSucceeded: BackupBody | null;
  lastFailed: BackupBody | null;
}
interface AttemptBody {
  state: string;
  headSha: string | null;
}

const backups = (rt: RunningRuntime) => json<BackupsBody>(rt.request('/v1/backups'));

/** The one Factory Clone of this runtime. */
async function cloneOf(rt: RunningRuntime): Promise<string> {
  const [repo] = await json<[{ clonePath: string }]>(rt.request('/v1/repositories'));
  return repo.clonePath;
}

/** Deletes every ref that reaches `sha`, and detaches a Worktree that has it checked out. */
function dropRefsTo(clone: string, sha: string): void {
  const refs = git(clone, ['for-each-ref', '--contains', sha, '--format=%(refname)']);
  for (const ref of refs.split('\n').filter((r) => r !== '')) {
    git(clone, ['update-ref', '-d', ref]);
  }
}

/** Takes the only copy of unreachable objects out of the clone. */
function pruneUnreachable(clone: string): void {
  git(clone, ['reflog', 'expire', '--expire=now', '--all']);
  git(clone, ['-c', 'gc.pruneExpire=now', 'gc', '--quiet', '--prune=now']);
}

/** A runtime with one finished Job. Returns the commit its Task's approval stands on. */
async function withDeliveredJob() {
  const home = await initializedHome();
  useFakeHarness(home, VALID_SCRIPT);
  const rt = await startRuntime(home);
  const repo = await registeredRepo(rt);
  const job = await createJob(rt, repo.id);
  expect((await waitForJob(rt, job.id, (j) => j.status !== 'active', 20_000)).status).toBe(
    'completed',
  );
  const attempts = await json<AttemptBody[]>(rt.request(`/v1/jobs/${job.id}/attempts`));
  const sha = attempts[0]?.headSha ?? '';
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  return { home, rt, repo, job, sha, clone: await cloneOf(rt) };
}

describe('factory backup create', () => {
  it('backs up a factory while a Job runs, with a needed commit that no ref reaches', async () => {
    const home = await initializedHome();
    const hold = join(tempDir(), 'hold');
    const held = validTaskResponse();
    held.steps.unshift({ run: `while [ -f ${hold} ]; do sleep 0.1; done` });
    useFakeHarness(home, scriptWith({}, { 'add-sum': [held] }));
    const rt = await startRuntime(home);
    killGroupsOnFinish(rt);
    const repo = await registeredRepo(rt);
    const done = await createJob(rt, repo.id, 'Finished');
    await waitForJob(rt, done.id, (j) => j.status === 'completed', 20_000);
    writeFileSync(hold, '');
    const running = await createJob(rt, repo.id, 'Still running');
    await waitFor(
      async () =>
        (await json<AttemptBody[]>(rt.request(`/v1/jobs/${running.id}/attempts`))).some(
          (a) => a.state === 'running',
        ),
      20_000,
      'the second Job to run',
    );
    const [first] = await json<AttemptBody[]>(rt.request(`/v1/jobs/${done.id}/attempts`));
    const sha = first?.headSha ?? '';
    const clone = await cloneOf(rt);
    dropRefsTo(clone, sha);
    expect(git(clone, ['for-each-ref', '--contains', sha])).toBe(''); // control: no ref reaches it

    const dir = join(tempDir(), 'backup');
    const made = await home.cli(['backup', 'create', dir]);
    expect(made.code, made.stderr).toBe(0);
    for (const warning of [/not encrypted/i, /secrets.*git history/i, /uncommitted work/i]) {
      expect(made.stdout).toMatch(warning);
    }
    expect((await backups(rt)).lastSucceeded).toMatchObject({ directory: dir, state: 'succeeded' });
    const listed = await home.cli(['backup', 'list']);
    expect(listed.stdout).toContain(dir);
    expect((await home.cli(['status'])).stdout).toMatch(/backup: +last succeeded/);
    // The work went on.
    expect((await json<{ status: string }>(rt.request(`/v1/jobs/${running.id}`))).status).toBe(
      'active',
    );

    // Private to the user, and nothing it leaves out is there.
    for (const file of filesUnder(dir)) expect(statSync(file).mode & 0o077, file).toBe(0);
    expect(statSync(dir).mode & 0o077).toBe(0);
    expect(readdirSync(dir).sort()).toEqual([
      'artifacts',
      'config.json',
      'factory.db',
      'git',
      'manifest.json',
    ]);
    for (const file of filesUnder(dir)) {
      expect(readFileSync(file).includes(home.token()), file).toBe(false);
    }

    // The unreachable commit is in the bundle, with its files.
    const copy = join(tempDir(), 'copy.git');
    git('/', ['clone', '--quiet', '--mirror', join(dir, 'git', `${repo.id}.bundle`), copy]);
    expect(git(copy, ['show', `${sha}:src/math.ts`])).toContain('export function sum');

    const before = filesUnder(dir).map((f) => [f, statSync(f).mtimeMs]);
    const verified = await home.cli(['backup', 'verify', dir]);
    expect(verified.code, verified.stderr).toBe(0);
    expect(verified.stdout).toMatch(/doesn't test a restore/i);
    expect(filesUnder(dir).map((f) => [f, statSync(f).mtimeMs])).toEqual(before);
    rmSync(hold);
    await waitForJob(rt, running.id, (j) => j.status === 'completed', 20_000);
  });

  it('fails when a commit it needs is missing, and is never shown as successful', async () => {
    const { home, rt, sha, clone } = await withDeliveredJob();
    dropRefsTo(clone, sha);
    pruneUnreachable(clone);

    const dir = join(tempDir(), 'backup');
    const made = await home.cli(['backup', 'create', dir]);
    expect(made.code).toBe(1);
    expect(made.stderr).toContain(sha);
    const state = await backups(rt);
    expect(state.lastSucceeded).toBeNull();
    expect(state.lastFailed).toMatchObject({ directory: dir, state: 'failed' });
    expect(state.lastFailed?.error).toContain(sha);
    expect((await home.cli(['status'])).stdout).toMatch(/backup: +never succeeded.*last failed/);
    expect(existsSync(join(dir, 'manifest.json'))).toBe(false);
    expect((await home.cli(['backup', 'verify', dir])).code).toBe(1);
    const page = await (await startDashboard(home)).html('/backups');
    expect(page).toContain('No backup has succeeded');
    expect(page).toContain('data-testid="backup-failed"');
    expect(page).toContain(sha);
  });

  it('keeps the commit of an Attempt a crash interrupted, even once its Retry rewrote the work', async () => {
    const home = await initializedHome();
    const started = join(tempDir(), 'started');
    const interrupted = validTaskResponse();
    interrupted.steps.push({ run: `git rev-parse HEAD > ${started}; sleep 60` });
    const rewrite = validTaskResponse();
    rewrite.steps.unshift({ run: 'git reset -q --hard HEAD~1' });
    useFakeHarness(home, scriptWith({}, { 'add-sum': [interrupted, rewrite] }));
    const first = await startRuntime(home);
    killGroupsOnFinish(first);
    const repo = await registeredRepo(first);
    const job = await createJob(first, repo.id);
    await waitFor(
      () => existsSync(started) && readFileSync(started, 'utf8').length > 40,
      20_000,
      'the first Attempt',
    );
    const sha = readFileSync(started, 'utf8').trim();
    await first.kill();
    for (const group of factoryGroups(home.dir)) killGroup(group);

    const rt = await startRuntime(home);
    killGroupsOnFinish(rt);
    await waitForJob(rt, job.id, (j) => j.status === 'completed', 30_000);
    const attempts = await json<AttemptBody[]>(rt.request(`/v1/jobs/${job.id}/attempts`));
    expect(attempts[0]).toMatchObject({ state: 'interrupted', headSha: sha });
    pruneUnreachable(await cloneOf(rt));
    const made = await home.cli(['backup', 'create', join(tempDir(), 'backup')]);
    expect(made.code, made.stderr).toBe(0);
  });

  it('fails when an Artifact it needs is missing or changed', async () => {
    const { home, rt } = await withDeliveredJob();
    const [artifact, other] = filesUnder(join(home.dir, 'artifacts'));
    if (artifact === undefined || other === undefined) throw new Error('no Artifacts');
    const content = readFileSync(artifact);
    chmodSync(artifact, 0o600);
    writeFileSync(artifact, '{}\n');
    const changed = await home.cli(['backup', 'create', join(tempDir(), 'changed')]);
    expect(changed.code).toBe(1);
    expect(changed.stderr).toMatch(/does not match its hash/);
    writeFileSync(artifact, content);
    rmSync(other);
    const missing = await home.cli(['backup', 'create', join(tempDir(), 'missing')]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/missing/);
    expect((await backups(rt)).lastSucceeded).toBeNull();
  });

  it('refuses a directory that is not empty, or that the factory or a checkout uses', async () => {
    const { home, rt, clone } = await withDeliveredJob();
    const full = tempDir();
    writeFileSync(join(full, 'mine.txt'), 'keep');
    const [source] = await json<[{ source: string }]>(rt.request('/v1/repositories'));
    for (const dir of [
      full,
      join(home.dir, 'backup'),
      join(home.workspaceRoot, 'backup'),
      join(clone, 'backup'),
      join(source.source, 'backup'),
    ]) {
      const refused = await home.cli(['backup', 'create', dir]);
      expect(refused.code, dir).toBe(1);
    }
    expect(readdirSync(full)).toEqual(['mine.txt']);
    expect(await backups(rt)).toEqual({ running: null, lastSucceeded: null, lastFailed: null });
  });

  it('records a backup a crash cut short as failed, and it never verifies', async () => {
    const { home, rt } = await withDeliveredJob();
    expect(await rt.stop()).toBe(0);
    const crashing = await startRuntime(home, {
      env: { FACTORY_TEST_CRASH_AT: 'backup.before_manifest' },
    });
    const dir = join(tempDir(), 'backup');
    expect((await home.cli(['backup', 'create', dir])).code).toBe(1);
    await crashing.exited;
    expect((await home.cli(['backup', 'verify', dir])).code).toBe(1);

    const again = await startRuntime(home);
    const state = await backups(again);
    expect(state.running).toBeNull();
    expect(state.lastSucceeded).toBeNull();
    expect(state.lastFailed).toMatchObject({ directory: dir, state: 'failed' });
    const second = await home.cli(['backup', 'create', join(tempDir(), 'second')]);
    expect(second.code, second.stderr).toBe(0);
    expect((await backups(again)).lastSucceeded).not.toBeNull();
  });
});

describe('factory backup verify', () => {
  it('fails on a changed, missing, damaged or added file, without a runtime', async () => {
    const { home, rt } = await withDeliveredJob();
    const dir = join(tempDir(), 'backup');
    expect((await home.cli(['backup', 'create', dir])).code).toBe(0);
    expect(await rt.stop()).toBe(0);
    const verify = () => home.cli(['backup', 'verify', dir]);
    expect((await verify()).code).toBe(0); // control

    for (const name of ['factory.db', 'config.json', 'manifest.json', 'git', 'artifacts']) {
      const path = join(dir, name);
      const file = statSync(path).isDirectory() ? filesUnder(path)[0] : path;
      if (file === undefined) throw new Error(`no file in ${name}`);
      const content = readFileSync(file);
      const damaged = Buffer.from(content);
      const middle = Math.floor(damaged.length / 2);
      damaged[middle] = (damaged[middle] ?? 0) ^ 1;
      writeFileSync(file, damaged);
      expect((await verify()).code, `${name} damaged`).toBe(1);
      rmSync(file);
      const gone = await verify();
      expect(gone.code, `${name} missing`).toBe(1);
      expect(gone.stderr).toContain(name);
      writeFileSync(file, content, { mode: 0o600 });
    }
    expect((await verify()).code, 'everything put back').toBe(0);
    mkdirSync(join(dir, 'git', 'extra'));
    writeFileSync(join(dir, 'git', 'extra', 'file'), '');
    expect((await verify()).code, 'a file added').toBe(1);
    // Each check is a CLI process of its own, with git processes under it.
  }, 90_000);
});
