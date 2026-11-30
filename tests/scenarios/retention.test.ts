/**
 * Retention (#145; ROADMAP exit test E10; ADR-0083, ADR-0101). Nothing is
 * deleted until a human previews a period and turns exactly that one on. Then
 * only non-essential logs and Artifacts of finished Jobs go, at each start and
 * once a day. A crash during a deletion is resumed. A deleted file is shown as
 * removed by retention.
 */
import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createJob,
  json,
  post,
  registeredRepo,
  waitForJob,
  type EventBody,
  type JobBody,
} from '../support/api.js';
import { testClock, type TestClock } from '../support/clock.js';
import { startDashboard } from '../support/dashboard.js';
import {
  git,
  initializedHome,
  startRuntime,
  tempDir,
  useFakeHarness,
  type RunningRuntime,
  type TestHome,
} from '../support/factory.js';
import { filesUnder } from '../support/files.js';
import { killGroupsOnFinish, waitFor } from '../support/processes.js';
import { makeBackup, restoreInto } from '../support/restore.js';
import { scriptWith, validTaskResponse } from '../support/scripts.js';

const DAY = 86_400_000;
const PROTECTED = ['spec', 'plan', 'review', 'report', 'triage'];

interface ArtifactBody {
  id: string;
  kind: string;
  contentHash: string;
  removedAt: string | null;
}
interface RetentionBody {
  enabledDays: number | null;
  enabledBy: string | null;
  version: number;
  preview: { id: string; days: number } | null;
  lastRun: { state: string; files: number; days: number } | null;
}
interface PreviewBody {
  id: string;
  days: number;
  files: number;
  bytes: number;
  jobs: { jobId: string; files: number; bytes: number }[];
}

const retention = (rt: RunningRuntime) => json<RetentionBody>(rt.request('/v1/retention'));
const artifacts = (rt: RunningRuntime, jobId: string) =>
  json<ArtifactBody[]>(rt.request(`/v1/jobs/${jobId}/artifacts`));
const contents = (home: TestHome) => filesUnder(join(home.dir, 'artifacts')).sort();
const pathOf = (home: TestHome, a: ArtifactBody) => {
  const hex = a.contentHash.replace('sha256:', '');
  return join(home.dir, 'artifacts', 'sha256', hex.slice(0, 2), `${hex}.json`);
};
const allEvents = (rt: RunningRuntime) => json<EventBody[]>(rt.request('/v1/events?limit=1000'));

async function preview(home: TestHome, days: number): Promise<PreviewBody> {
  const res = await home.cli(['retention', 'preview', '--days', String(days), '--json']);
  expect(res.code, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as PreviewBody;
}

const enable = (home: TestHome, id: string, days: number) =>
  home.cli(['retention', 'enable', '--preview', id, '--days', String(days)]);

async function turnOn(home: TestHome, days: number): Promise<PreviewBody> {
  const shown = await preview(home, days);
  const enabled = await enable(home, shown.id, days);
  expect(enabled.code, enabled.stderr).toBe(0);
  return shown;
}

const removed = (rt: RunningRuntime) =>
  waitFor(
    async () => {
      const { lastRun } = await retention(rt);
      return lastRun?.state === 'finished' && lastRun.files > 0;
    },
    15_000,
    `retention to delete something\n${rt.output()}`,
  );

/** A factory with a finished Job, and one whose developer waits until `hold` is gone. */
async function twoJobs(): Promise<{
  home: TestHome;
  rt: RunningRuntime;
  clock: TestClock;
  hold: string;
  done: JobBody;
  running: JobBody;
}> {
  const home = await initializedHome();
  const clock = testClock(home);
  const hold = join(tempDir(), 'hold');
  const task = validTaskResponse();
  task.steps.unshift({ run: `echo "in $PWD"; while [ -f ${hold} ]; do sleep 0.1; done` });
  // A restart interrupts the second Job's developer, whose Retry waits too.
  useFakeHarness(home, scriptWith({}, { 'add-sum': [task, task] }));
  const rt = await startRuntime(home, { env: clock.env });
  killGroupsOnFinish(rt);
  const repo = await registeredRepo(rt);
  const done = await createJob(rt, repo.id, 'Finished');
  await waitForJob(rt, done.id, (j) => j.status === 'completed', 20_000);
  writeFileSync(hold, '');
  const running = await createJob(rt, repo.id, 'Running');
  await waitFor(
    async () => (await artifacts(rt, running.id)).some((a) => a.kind === 'plan'),
    20_000,
    'the second Job to be planned',
  );
  return { home, rt, clock, hold, done, running };
}

describe('retention', () => {
  it('E10: deletes nothing until a period is previewed and turned on, then keeps every protected record', async () => {
    const { home, rt: first, clock, hold, done, running } = await twoJobs();
    const before = contents(home);
    const backup = await makeBackup(home);
    const backedUp = filesUnder(backup);
    const [{ clonePath }] = await json<[{ clonePath: string }]>(first.request('/v1/repositories'));

    // Never on by default, however old, also after a restart.
    expect(await retention(first)).toMatchObject({ enabledDays: null, lastRun: null });
    clock.advance(60 * DAY);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await first.stop()).toBe(0);
    const rt = await startRuntime(home, { env: clock.env });
    killGroupsOnFinish(rt);
    expect(contents(home)).toEqual(expect.arrayContaining(before));
    expect((await home.cli(['status'])).stdout).toMatch(/retention: +off/);

    // Turning it on takes the preview of exactly that period.
    expect((await enable(home, 'none', 30)).code).toBe(1);
    const at30 = await preview(home, 30);
    expect(at30.days).toBe(30);
    expect(at30.files).toBeGreaterThan(0);
    expect(at30.bytes).toBeGreaterThan(0);
    expect(at30.jobs).toMatchObject([{ jobId: done.id, files: at30.files }]);
    expect((await enable(home, at30.id, 10)).code).toBe(1);
    const at90 = await preview(home, 90);
    expect(at90).toMatchObject({ files: 0, bytes: 0, jobs: [] });
    expect((await enable(home, at30.id, 30)).code).toBe(1); // a newer preview replaced it
    const text = (await home.cli(['retention', 'preview'])).stdout; // the 30-day default
    expect(text).toMatch(/30 days/);
    expect(text).toContain(done.id);
    expect((await retention(rt)).enabledDays).toBeNull();
    expect(contents(home)).toEqual(expect.arrayContaining(before));
    const shown = await turnOn(home, 30);
    expect(await retention(rt)).toMatchObject({ enabledDays: 30, enabledBy: 'user:local' });
    expect(contents(home)).toEqual(expect.arrayContaining(before)); // not before its time

    // After the restart, which pins the interrupted Attempt's head.
    const refs = git(clonePath, ['for-each-ref']);
    clock.advance(DAY);
    await removed(rt);
    expect((await retention(rt)).lastRun).toMatchObject({ files: shown.files, days: 30 });

    // Only what the preview counted went. Every protected record is whole.
    const kept = await artifacts(rt, done.id);
    const gone = kept.filter((a) => a.removedAt !== null);
    expect(gone.length).toBeGreaterThan(0);
    expect([...new Set(gone.map((a) => a.kind))].sort()).toEqual(['log', 'task_result']);
    // Both Jobs have the same discovery content, and the unfinished one still needs it.
    const discoveries = [...kept, ...(await artifacts(rt, running.id))].filter(
      (a) => a.kind === 'discovery',
    );
    expect(discoveries).toHaveLength(2);
    expect(new Set(discoveries.map((a) => a.contentHash)).size).toBe(1);
    expect(discoveries.every((a) => a.removedAt === null)).toBe(true);
    for (const kind of PROTECTED) {
      const those = kept.filter((a) => a.kind === kind);
      expect(those.length, kind).toBeGreaterThan(0);
      expect(
        those.every((a) => a.removedAt === null),
        kind,
      ).toBe(true);
    }
    for (const a of kept) {
      expect(existsSync(pathOf(home, a)), a.kind).toBe(a.removedAt === null);
      const status = (await rt.request(`/v1/artifacts/${a.id}/content`)).status;
      expect(status, a.kind).toBe(a.removedAt === null ? 200 : 410);
    }
    // Evidence, and the output of the command it stands on.
    const attempts = await json<
      { evidence: unknown[]; verificationRuns: { outputArtifactId: string }[] }[]
    >(rt.request(`/v1/jobs/${done.id}/attempts`));
    const outputs = attempts.flatMap((a) => a.verificationRuns.map((r) => r.outputArtifactId));
    expect(attempts.flatMap((a) => a.evidence).length).toBeGreaterThan(0);
    expect(outputs.length).toBeGreaterThan(0);
    for (const id of outputs) expect(gone.map((a) => a.id)).not.toContain(id);
    // The unfinished Job, Worktrees, refs and backups.
    expect((await artifacts(rt, running.id)).every((a) => a.removedAt === null)).toBe(true);
    const [worktree] = await json<[{ path: string }]>(
      rt.request(`/v1/jobs/${running.id}/worktrees`),
    );
    expect(existsSync(worktree.path)).toBe(true);
    expect(git(clonePath, ['for-each-ref'])).toBe(refs);
    expect(filesUnder(backup)).toEqual(backedUp);

    // Shown as removed, with its hash and date, and audited.
    const [log] = gone.filter((a) => a.kind === 'log');
    const refused = await json<{ error: string; message: string }>(
      rt.request(`/v1/artifacts/${log?.id ?? ''}/content`),
    );
    expect(refused.error).toBe('removed_by_retention');
    for (const part of [log?.contentHash ?? '', log?.removedAt ?? '']) {
      expect(refused.message).toContain(part);
      expect((await home.cli(['logs', done.id])).stdout).toContain(part);
    }
    const dash = await startDashboard(home);
    const page = await dash.html(`/artifacts/${log?.id ?? ''}`);
    expect(page).toContain('Removed by retention');
    expect(page).toContain(log?.contentHash);
    expect(await dash.html('/backups')).toContain('30 days');
    const audit = await json<{ action: string; actor: string; after: { artifacts?: unknown[] } }[]>(
      rt.request('/v1/retention/audit'),
    );
    expect(audit.map((a) => [a.action, a.actor])).toEqual([
      ['retention.enabled', 'user:local'],
      ['retention.deleted', 'system:retention'],
    ]);
    expect(audit[1]?.after.artifacts).toHaveLength(gone.length);

    // A backup doesn't need what is gone. A restored factory has retention off.
    rmSync(hold);
    const later = await makeBackup(home);
    expect((await home.cli(['backup', 'verify', later])).code).toBe(0);
    const restored = await restoreInto(later);
    const copy = await startRuntime(restored, { env: clock.env });
    expect(await retention(copy)).toMatchObject({ enabledDays: null, preview: null });
    const there = contents(restored);
    const held = await post(copy, '/v1/retention/preview', { days: 1 });
    expect(held.status).toBe(409);
    clock.advance(5 * DAY);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(contents(restored)).toEqual(there);
    expect((await artifacts(copy, done.id)).filter((a) => a.removedAt !== null)).toEqual(gone);
  }, 120_000);

  it('runs once at each start and once a day, never catches up, and can be turned off', async () => {
    const { home, rt: first, clock, hold, running } = await twoJobs();
    rmSync(hold);
    // A restart would interrupt it.
    await waitForJob(first, running.id, (j) => j.status === 'completed', 30_000);
    await turnOn(home, 365);
    const runs = async (rt: RunningRuntime) =>
      (await allEvents(rt)).filter((e) => e.type === 'retention.run_finished').length;
    expect(await runs(first)).toBe(0);
    clock.advance(5 * DAY); // five days missed: one run
    await waitFor(async () => (await runs(first)) === 1, 10_000, 'the daily run');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await runs(first)).toBe(1);
    clock.advance(DAY);
    await waitFor(async () => (await runs(first)) === 2, 10_000, 'the next daily run');
    expect(await first.stop()).toBe(0);

    const rt = await startRuntime(home, { env: clock.env });
    await waitFor(async () => (await runs(rt)) === 3, 10_000, 'the run at the start');
    const off = await home.cli(['retention', 'disable']);
    expect(off.code, off.stderr).toBe(0);
    expect(await retention(rt)).toMatchObject({ enabledDays: null, preview: null });
    clock.advance(400 * DAY);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await runs(rt)).toBe(3);
  }, 90_000);

  it('a file that can not be deleted is kept, recorded as kept, and never blocks a backup or a start', async () => {
    const { home, rt, clock, hold, done, running } = await twoJobs();
    rmSync(hold);
    await waitForJob(rt, running.id, (j) => j.status === 'completed', 30_000);
    clock.advance(60 * DAY);
    await turnOn(home, 30);
    const stored = contents(home);
    const dirs = [...new Set(stored.map((f) => dirname(f)))];
    const writable = (mode: number) => {
      for (const dir of dirs) chmodSync(dir, mode);
    };
    writable(0o500);
    try {
      clock.advance(DAY);
      await waitFor(
        async () => (await retention(rt)).lastRun?.state === 'finished',
        15_000,
        `the run to finish\n${rt.output()}`,
      );
    } finally {
      writable(0o700);
    }
    expect((await retention(rt)).lastRun).toMatchObject({ files: 0 });
    expect(contents(home)).toEqual(stored);
    expect((await artifacts(rt, done.id)).every((a) => a.removedAt === null)).toBe(true);
    const kept = (await allEvents(rt)).filter((e) => e.type === 'artifact.kept');
    expect(kept.length).toBeGreaterThan(0);
    const backup = await makeBackup(home);
    expect((await home.cli(['backup', 'verify', backup])).code).toBe(0);

    // Off means off, also for what could not be deleted before.
    expect((await home.cli(['retention', 'disable'])).code).toBe(0);
    expect(await rt.stop()).toBe(0);
    const again = await startRuntime(home, { env: clock.env });
    await new Promise((r) => setTimeout(r, 1_000));
    expect(contents(home)).toEqual(stored);
    expect((await retention(again)).enabledDays).toBeNull();
  }, 90_000);

  it.each(['retention.after_marked', 'retention.after_unlinked'])(
    'resumes after a crash at %s, and its record matches what happened',
    async (point) => {
      const { home, rt: first, clock, hold, done, running } = await twoJobs();
      rmSync(hold);
      await waitForJob(first, running.id, (j) => j.status === 'completed', 30_000);
      clock.advance(60 * DAY);
      const shown = await turnOn(home, 30);
      expect(await first.stop()).toBe(0);
      const crashing = startRuntime(home, {
        env: { ...clock.env, FACTORY_TEST_CRASH_AT: point },
      });
      await crashing.then(
        (rt) => rt.exited,
        () => undefined, // it crashed before it was ready
      );

      const rt = await startRuntime(home, { env: clock.env });
      await removed(rt);
      const all = [...(await artifacts(rt, done.id)), ...(await artifacts(rt, running.id))];
      const gone = all.filter((a) => a.removedAt !== null);
      for (const a of all) {
        expect(existsSync(pathOf(home, a)), a.kind).toBe(a.removedAt === null);
      }
      expect(new Set(gone.map((a) => a.contentHash)).size).toBe(shown.files);
      const events = (await allEvents(rt)).filter((e) => e.type === 'artifact.removed');
      expect(events.map((e) => e.entityId).sort()).toEqual(gone.map((a) => a.id).sort());
      const audit = await json<{ action: string; after: { artifacts?: string[] } }[]>(
        rt.request('/v1/retention/audit'),
      );
      const deleted = audit.filter((a) => a.action === 'retention.deleted');
      expect(deleted.flatMap((a) => a.after.artifacts ?? []).sort()).toEqual(
        gone.map((a) => a.id).sort(),
      );
    },
    60_000,
  );
});
