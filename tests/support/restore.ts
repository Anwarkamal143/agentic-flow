/** Backing up one factory home and restoring it into another, with the commands an operator uses. */
import { join } from 'node:path';
import { expect } from 'vitest';
import { createProject, declareCommands, json, skipPlanApproval } from './api.js';
import {
  emptyHome,
  git,
  initializedHome,
  patchFactoryConfig,
  startRuntime,
  tempDir,
  tinyTsRepo,
  useFakeHarness,
  type RunningRuntime,
  type TestHome,
} from './factory.js';
import type { FakeGitHub, FakeRemote } from './github.js';
import { killGroupsOnFinish } from './processes.js';

/** `factory backup create` into a new directory, which must succeed. Returns the directory. */
export async function makeBackup(home: TestHome): Promise<string> {
  const dir = join(tempDir('factory-backup-'), 'backup');
  const made = await home.cli(['backup', 'create', dir]);
  expect(made.code, made.stderr).toBe(0);
  return dir;
}

/** `factory restore` of the backup into a new home, which must succeed. Nothing is started. */
export async function restoreInto(backup: string): Promise<TestHome> {
  const home = emptyHome();
  const restored = await home.cli(['restore', backup, '--workspace-root', home.workspaceRoot]);
  expect(restored.code, restored.stderr).toBe(0);
  return home;
}

/** `factory hold <args>`, which must succeed. Returns its output. */
export async function hold(home: TestHome, ...args: string[]): Promise<string> {
  const res = await home.cli(['hold', ...args]);
  expect(res.code, res.stderr).toBe(0);
  return res.stdout;
}

interface HoldBody {
  version: number;
  report: { id: string } | null;
}

/** A human confirms that the original is stopped, which runs the checks. */
export async function confirmStopped(rt: RunningRuntime): Promise<string> {
  const { version } = await json<HoldBody>(rt.request('/v1/restore'));
  return hold(rt.home, 'confirm-original-stopped', '--expect-version', String(version));
}

/** Releases the hold on its newest report. */
export async function release(rt: RunningRuntime): Promise<string> {
  const { version, report } = await json<HoldBody>(rt.request('/v1/restore'));
  return hold(
    rt.home,
    ...['release', '--report', report?.id ?? '', '--expect-version', String(version)],
  );
}

/** Restores the backup, checks it and releases its hold, then starts it again. Its Jobs are paused. */
export async function releasedCopy(
  backup: string,
  env: NodeJS.ProcessEnv = {},
): Promise<RunningRuntime> {
  const home = await restoreInto(backup);
  const held = await startRuntime(home, { env });
  await confirmStopped(held);
  await release(held);
  expect(await held.stop()).toBe(0);
  const rt = await startRuntime(home, { env });
  killGroupsOnFinish(rt);
  return rt;
}

/** A running factory with the `tiny-ts` fixture on the fake GitHub, as `acme/tiny-ts`. */
export async function githubFactory(
  gh: FakeGitHub,
  script: string,
  repoArgs: string[] = [],
): Promise<{
  rt: RunningRuntime;
  home: TestHome;
  env: NodeJS.ProcessEnv;
  remote: FakeRemote;
  repo: { id: string; projectId: string };
}> {
  const src = tinyTsRepo();
  const remote = gh.addRepository('acme/tiny-ts', src);
  git(src, ['remote', 'add', 'origin', remote.remoteUrl]);
  const home = await initializedHome();
  useFakeHarness(home, script);
  patchFactoryConfig(home, {
    github: {
      ...{ token: 'env:GH_ACCESS', apiBaseUrl: gh.url },
      ...{ pollIntervalMs: 250, checksGraceMs: 600_000 },
    },
  });
  const env = { ...gh.gitEnv(), GH_ACCESS: 'fake-gh-access-0123456789' };
  const rt = await startRuntime(home, { env });
  killGroupsOnFinish(rt);
  await createProject(rt, 'demo');
  const added = await home.cli(['repo', 'add', src, '--project', 'demo', '--yes', ...repoArgs]);
  expect(added.code, added.stderr).toBe(0);
  const [repo] = await json<[{ id: string; projectId: string }]>(rt.request('/v1/repositories'));
  await declareCommands(rt, repo.id);
  await skipPlanApproval(rt, repo.projectId);
  return { rt, home, env, remote, repo };
}
