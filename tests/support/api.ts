/** Typed helpers over the runtime HTTP API for the Job scenarios. */
import { expect } from 'vitest';
import { tinyTsRepo, type RunningRuntime } from './factory.js';
import { FIXTURE_COMMANDS, type ProfileCommand } from './scripts.js';

export interface StageRunBody {
  id: string;
  stageId: string;
  state: string;
  version: number;
  failure: { reason: string; message: string; issues: { rule: string; message: string }[] } | null;
  blocker?: { kind: string; reason: string } | null;
}

export interface JobBody {
  id: string;
  projectId: string;
  repositories: { id: string; name: string }[];
  title: string;
  description: string;
  type: string;
  status: string;
  currentStage: string;
  version: number;
  createdBy: string;
  workflowSnapshot: { recipeId: string; recipeVersion: number; stages: { id: string }[] };
  effectiveConfig: { maxAttempts: { value: number; source: string } };
  stageRuns: StageRunBody[];
}

export interface EventBody {
  seq: number;
  type: string;
  entityKind: string;
  entityId: string;
  jobId: string | null;
  actor: string;
  payload: Record<string, unknown>;
}

/** The Stages of the `feature` Recipe built so far (version 3, with `integration`). */
export const FEATURE_STAGES = [
  'intake',
  'triage',
  'discovery',
  'specification',
  'planning',
  'plan_approval',
  'execution',
  'integration',
  'integration_review',
  'pull_request',
  'merge_approval',
  'merge',
  'closure',
];

/**
 * The Project config the Phase A scenarios run under: `planApproval: skip`, so
 * a Plan goes straight to execution as it did before `plan_approval` existed.
 * The config endpoint replaces the whole config, so pass the rest in `extra`.
 */
export function phaseAConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { planApproval: 'skip', ...extra };
}

/**
 * Registers the `tiny-ts` fixture. Its Project skips plan approval (the Phase A
 * scenarios), unless `planApproval: 'required'` is asked for.
 */
export async function registeredRepo(
  rt: RunningRuntime,
  opts: { planApproval?: 'required' | 'skip' } = {},
): Promise<{ id: string; projectId: string }> {
  await createProject(rt, 'demo');
  await addRepository(rt, tinyTsRepo());
  const [repo] = (await (await rt.request('/v1/repositories')).json()) as [
    { id: string; projectId: string },
  ];
  await declareCommands(rt, repo.id);
  if ((opts.planApproval ?? 'skip') === 'skip') await skipPlanApproval(rt, repo.projectId);
  return repo;
}

/**
 * Declares named commands in a Repository's profile (`POST
 * /v1/repositories/:ref/profile/set`, as `repo profile set` does), by default
 * the fixture's {@link FIXTURE_COMMANDS}. Call before creating the Job: it
 * freezes the profile's commands at creation (ADR-0060).
 */
export async function declareCommands(
  rt: RunningRuntime,
  ref: string,
  commands: Record<string, ProfileCommand> = FIXTURE_COMMANDS,
): Promise<void> {
  const set = async (key: string, value: string) => {
    const res = await post(rt, `/v1/repositories/${encodeURIComponent(ref)}/profile/set`, {
      key,
      value,
    });
    if (!res.ok)
      throw new Error(`profile set ${key} failed: ${String(res.status)} ${await res.text()}`);
  };
  for (const [name, command] of Object.entries(commands)) {
    await set(`commands.${name}`, command.run);
    if (command.acceptsArgs === true) await set(`commands.${name}.acceptsArgs`, 'true');
  }
}

/**
 * Registers the checkout at `path` with the requests `factory repo add <path>
 * --project demo --yes` makes: inspect it, then register it with the detected
 * profile. For setup only: the scenarios about the command or its flags
 * (`repo-add.test.ts` and others) run it.
 */
export async function addRepository(
  rt: RunningRuntime,
  path: string,
  project = 'demo',
): Promise<void> {
  const inspected = await post(rt, '/v1/repositories/inspect', { path });
  if (!inspected.ok) throw new Error(`inspect failed: ${await inspected.text()}`);
  const { detected } = await json<{ detected: unknown }>(inspected);
  const res = await post(rt, '/v1/repositories', {
    path,
    project,
    profile: detected,
    mergePolicy: 'never_auto',
    mergeMethod: 'merge',
  });
  if (res.status !== 201) throw new Error(`repo add failed: ${await res.text()}`);
}

/**
 * Creates a Project with the request `factory project create` makes (the
 * `projects` scenarios run the command itself); `repo add --project` needs an
 * existing one.
 */
export async function createProject(rt: RunningRuntime, name = 'demo'): Promise<void> {
  const res = await post(rt, '/v1/projects', { name });
  if (res.status !== 201) {
    throw new Error(`project create failed: ${String(res.status)} ${await res.text()}`);
  }
}

/** Sets the Project's config to {@link phaseAConfig}. Call before creating the Job. */
export async function skipPlanApproval(
  rt: RunningRuntime,
  projectId: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const res = await post(rt, `/v1/projects/${projectId}/config`, phaseAConfig(extra));
  if (!res.ok) throw new Error(`setting the Project config failed: ${String(res.status)}`);
}

/**
 * Sets the Project's `maxAttempts` (Effective Configuration), so a scenario about one
 * Attempt's verdict ends at the Rework cap instead of starting Rework it didn't script.
 * Call before creating the Job: its configuration is frozen at creation.
 */
export async function capAttempts(
  rt: RunningRuntime,
  projectId: string,
  maxAttempts: number,
): Promise<void> {
  await skipPlanApproval(rt, projectId, { maxAttempts });
}

/**
 * The Job's one Plan Task Attempt; fails the test when there is not exactly one. The
 * Integration Task's merge Attempt (no Harness ran, ADR-0034) is left out.
 */
export async function onlyAttempt<T>(rt: RunningRuntime, jobId: string): Promise<T> {
  const attempts = (
    await json<(T & { cause: string })[]>(rt.request(`/v1/jobs/${jobId}/attempts`))
  ).filter((a) => a.cause !== 'merge');
  expect(attempts, 'exactly one Attempt').toHaveLength(1);
  return attempts[0] as T;
}

/** Asserts the Job stopped at the Rework cap: `waiting_human`, its Task blocked by a human Blocker. */
export async function expectStoppedAtCap(rt: RunningRuntime, job: JobBody): Promise<void> {
  expect(job.status).toBe('waiting_human');
  const tasks = await json<{ state: string; blocker: { kind: string; reason: string } | null }[]>(
    rt.request(`/v1/jobs/${job.id}/tasks`),
  );
  expect(tasks.map((t) => [t.state, t.blocker?.kind, t.blocker?.reason])).toEqual([
    ['blocked', 'human', 'rework_cap_reached'],
  ]);
}

export async function json<T>(res: Response | Promise<Response>): Promise<T> {
  return (await (await res).json()) as T;
}

export function post(rt: RunningRuntime, path: string, body: unknown): Promise<Response> {
  return rt.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function createJob(rt: RunningRuntime, repositoryId: string, title = 'Add sum()') {
  const res = await post(rt, '/v1/jobs', { repositoryId, title, description: 'in math.ts' });
  expect(res.status, 'create Job').toBe(201);
  return (await res.json()) as JobBody;
}

/** Polls a Job until `done` holds, failing with the last state seen after `timeoutMs`. */
export async function waitForJob(
  rt: RunningRuntime,
  id: string,
  done: (job: JobBody) => boolean,
  timeoutMs = 10_000,
): Promise<JobBody> {
  const deadline = Date.now() + timeoutMs;
  let job: JobBody | undefined;
  while (Date.now() < deadline) {
    job = await json<JobBody>(rt.request(`/v1/jobs/${id}`));
    if (done(job)) return job;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    `Job ${id} did not reach the expected state; last seen: ${JSON.stringify(job?.stageRuns.map((s) => [s.stageId, s.state]))}\n${rt.output()}`,
  );
}

/** Settled: the Job is no longer `active` (it finished, or waits on something). */
export function jobSettled(job: JobBody): boolean {
  return job.status !== 'active';
}
