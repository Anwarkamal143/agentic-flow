/**
 * Scope Grants (#147, #148, #149, ROADMAP exit test E8; ADR-0081, ADR-0102).
 * An agent that needs more paths opens a `scope_change` Approval. A human can
 * grant what was requested or less, reject it with guidance, or Replan. Only
 * that Task may then write those paths, and the Plan never changes.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  git,
  initializedHome,
  startRuntime,
  tempDir,
  useFakeHarness,
  type RunningRuntime,
} from '../support/factory.js';
import {
  json,
  post,
  registeredRepo,
  skipPlanApproval,
  waitForJob,
  type EventBody,
  type JobBody,
} from '../support/api.js';
import { startDashboard } from '../support/dashboard.js';
import { scriptWith, validOutput } from '../support/scripts.js';

interface ScopePathBody {
  path: string;
  kind: string;
  note: string | null;
  conflicts: { path: string; taskKey: string; writable: string }[];
}

interface ItemBody {
  id: string;
  taskId: string;
  kind: string;
  subjectRef: string;
  state: string;
  options: { id: string }[];
  recommended: string | null;
  scopeRequest: { planArtifactId: string; reason: string; paths: ScopePathBody[] } | null;
  decision: {
    option: string;
    comment: string | null;
    granted?: { paths: string[]; sensitivePaths: string[] };
  } | null;
  version: number;
}

interface GrantBody {
  id: string;
  paths: string[];
  sensitivePaths: string[];
  planArtifactId: string;
  approvalId: string;
  grantedBy: string;
}

interface TaskBody {
  id: string;
  key: string;
  kind: string;
  state: string;
  planArtifactId: string;
  scope: { writable: string[]; forbidden: string[] };
  dependsOn: string[];
  scopeGrants: GrantBody[];
  blocker: { reason: string; requiredAction: string } | null;
}

interface AttemptBody {
  id: string;
  taskId: string;
  n: number;
  cause: string;
  state: string;
  exitReason: string | null;
  headSha: string | null;
  findings: { rule: string | null; paths: string[] }[];
  scopeRequest: { paths: string[] } | null;
  scopeExceptions: { path: string; forbiddenBy: string; grantId: string }[];
  packet: {
    scope: { writable: string[]; granted: { paths: string[]; sensitivePaths: string[] } };
    context: {
      answers: { questionId: string; answer: string | null }[];
      scopeDecisions: { requested: string[]; granted: unknown; guidance: string | null }[];
    };
  };
}

const APPROVE = {
  output: {
    outcome: 'approved',
    summary: 'The files are there.',
    findings: [],
    criteria: [{ code: 'AC-01', verdict: 'pass', detail: 'the test command passed' }],
  },
};
const WORKFLOW = '.github/workflows/ci.yml';

/** A Plan Task that may write `docs/<key>.md` and, unless told otherwise, nothing else. */
function docTask(key: string, over: Record<string, unknown> = {}) {
  const [base] = (validOutput('planning') as { tasks: Record<string, unknown>[] }).tasks;
  return {
    ...structuredClone(base),
    key,
    title: `Write docs/${key}.md`,
    scope: { writable: [`docs/${key}.md`], forbidden: ['package.json'] },
    dependsOn: [],
    acceptance: ['AC-01'],
    verification: [
      { key: 'test', command: 'exists', args: [`docs/${key}.md`], criteria: ['AC-01'] },
    ],
    ...over,
  };
}

/** A developer run that writes and commits these files. */
function writes(...paths: string[]) {
  return {
    steps: [
      ...paths.map((path) => ({ write: { path, content: `content of ${path}\n` } })),
      { commit: `Write ${paths.join(', ')}` },
    ],
    result: {
      status: 'done',
      summary: 'Wrote the files.',
      commits: [],
      criteria: [{ code: 'AC-01', claim: 'met', how: 'the file exists' }],
    },
  };
}

/** A `run` step that waits (at most 30 s) until the test creates `file`. */
const waitFor = (file: string) =>
  `i=0; while [ ! -f '${file}' ]; do i=$((i+1)); if [ $i -gt 300 ]; then exit 1; fi; sleep 0.1; done`;

/** A developer run that asks for paths, and any questions with them. */
function asksFor(paths: string[], questions: Record<string, unknown>[] = []) {
  return {
    steps: [],
    result: {
      status: 'needs_decision',
      summary: 'I need more paths.',
      commits: [],
      criteria: [],
      ...(questions.length === 0 ? {} : { questions }),
      scopeChangeRequest: { paths, reason: 'the change needs them' },
    },
  };
}

/** The same Task Result, asking only its questions. */
function withoutScope(result: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'scopeChangeRequest'));
}

/** A runtime whose Plans hold these Tasks; each Task's developer runs are its responses. */
async function started(
  plans: ReturnType<typeof docTask>[][],
  developers: Record<string, unknown[]>,
  config: Record<string, unknown> = {},
) {
  const home = await initializedHome();
  const keys = Object.keys(developers);
  useFakeHarness(
    home,
    scriptWith(
      { planning: plans.map((tasks) => ({ output: { tasks } })) },
      developers,
      Object.fromEntries(keys.map((k) => [k, [APPROVE, APPROVE]])),
    ),
  );
  const rt = await startRuntime(home);
  const repo = await registeredRepo(rt);
  await skipPlanApproval(rt, repo.projectId, config);
  const res = await post(rt, '/v1/jobs', { repositoryId: repo.id, title: 'Write the docs' });
  expect(res.status).toBe(201);
  return { rt, job: (await res.json()) as JobBody };
}

const items = (rt: RunningRuntime) => json<ItemBody[]>(rt.request('/v1/inbox'));
const item = (rt: RunningRuntime, id: string) => json<ItemBody>(rt.request(`/v1/inbox/${id}`));
const tasks = (rt: RunningRuntime, id: string) =>
  json<TaskBody[]>(rt.request(`/v1/jobs/${id}/tasks`));
const attempts = (rt: RunningRuntime, id: string) =>
  json<AttemptBody[]>(rt.request(`/v1/jobs/${id}/attempts`));
const events = (rt: RunningRuntime, id: string) =>
  json<EventBody[]>(rt.request(`/v1/jobs/${id}/events?limit=1000`));
const taskOf = async (rt: RunningRuntime, jobId: string, key: string) => {
  const task = (await tasks(rt, jobId)).filter((t) => t.key === key).at(-1);
  if (task === undefined) throw new Error(`no Task ${key}`);
  return task;
};

/** Waits until this many open items of this kind exist (at most 30 s). */
async function openItems(rt: RunningRuntime, kind: string, count = 1): Promise<ItemBody[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = (await items(rt)).filter((i) => i.kind === kind);
    if (found.length >= count) return found;
    if (Date.now() > deadline) {
      throw new Error(`${String(found.length)} open ${kind} items\n${rt.output()}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function scopeItem(rt: RunningRuntime): Promise<ItemBody> {
  const [found] = await openItems(rt, 'scope_change');
  if (found === undefined) throw new Error('unreachable');
  return found;
}

const decide = (rt: RunningRuntime, i: ItemBody, body: Record<string, unknown>) =>
  post(rt, `/v1/inbox/${i.id}/decide`, {
    expectedVersion: i.version,
    subjectRef: i.subjectRef,
    ...body,
  });

async function decided(rt: RunningRuntime, i: ItemBody, body: Record<string, unknown>) {
  const res = await decide(rt, i, body);
  expect(res.status, await res.clone().text()).toBe(200);
}

/** A refused decision: its code. Nothing changed, so the item is still open at its version. */
async function refusal(rt: RunningRuntime, i: ItemBody, body: Record<string, unknown>) {
  const res = await decide(rt, i, body);
  expect(res.ok).toBe(false);
  expect(await item(rt, i.id)).toMatchObject({ state: 'open', version: i.version });
  return ((await res.json()) as { error: string }).error;
}

const finished = (job: JobBody) => ['completed', 'failed'].includes(job.status);
const settled = (job: JobBody) => job.status !== 'active';

describe('E8: a Scope Grant opens the requested paths for one Task', () => {
  it('opens the exact path and no other; the Plan stays, and the grant is audited and shown with the Task', async () => {
    const { rt, job } = await started([[docTask('a')]], {
      a: [
        asksFor(['notes/a.md']),
        // Beside the granted path: still outside, so the Gate fails it and Rework removes it.
        writes('docs/a.md', 'notes/a.md', 'notes/b.md'),
        {
          ...writes('docs/a.md'),
          steps: [{ run: 'git rm -q notes/b.md' }, { commit: 'Remove notes/b.md' }],
        },
      ],
    });
    const request = await scopeItem(rt);
    const before = await taskOf(rt, job.id, 'a');
    expect(request).toMatchObject({
      taskId: before.id,
      recommended: null,
      scopeRequest: {
        planArtifactId: before.planArtifactId,
        reason: 'the change needs them',
        paths: [{ path: 'notes/a.md', kind: 'ordinary', conflicts: [] }],
      },
    });
    expect(request.options.map((o) => o.id)).toEqual([
      'approve',
      'approve_selected',
      'reject',
      'replan',
    ]);

    // From the CLI: the item says what is asked for, and the decision names its version.
    const shown = await rt.home.cli(['inbox', 'show', request.id]);
    expect(shown.stdout).toContain('notes/a.md');
    const approved = await rt.home.cli([
      ...['inbox', 'decide', request.id, 'approve_selected', '--path', 'notes/a.md'],
      ...['--expect-version', String(request.version)],
    ]);
    expect(approved.code, approved.stderr).toBe(0);

    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');
    const all = (await attempts(rt, job.id)).filter((a) => a.taskId === before.id);
    expect(all.map((a) => [a.cause, a.exitReason])).toEqual([
      ['initial', 'needs_decision'],
      ['answer', 'gates_failed'],
      ['rework', 'completed'],
    ]);
    expect(all[1]?.findings).toMatchObject([
      { rule: 'scope.outside_writable', paths: ['notes/b.md'] },
    ]);
    expect(all[1]?.packet.scope).toMatchObject({
      writable: ['docs/a.md'],
      granted: { paths: ['notes/a.md'], sensitivePaths: [] },
    });
    expect(all[1]?.packet.context.scopeDecisions).toMatchObject([
      { requested: ['notes/a.md'], granted: { paths: ['notes/a.md'] } },
    ]);

    // The Plan and the Task's own scope are as they were; the grant is beside them.
    const after = await taskOf(rt, job.id, 'a');
    expect(after.scope).toEqual(before.scope);
    expect(after.planArtifactId).toBe(before.planArtifactId);
    expect(after.scopeGrants).toMatchObject([
      {
        paths: ['notes/a.md'],
        sensitivePaths: [],
        planArtifactId: before.planArtifactId,
        approvalId: request.id,
        grantedBy: 'user:local',
      },
    ]);
    const audit = await json<{ action: string; actor: string; target: string }[]>(
      rt.request(`/v1/jobs/${job.id}/audit`),
    );
    expect(audit).toMatchObject([
      { action: 'scope.granted', actor: 'user:local', target: `task:${before.id}` },
    ]);
    const jobShown = await rt.home.cli(['job', 'show', job.id]);
    expect(jobShown.stdout).toContain('granted:');
    const dashboard = await startDashboard(rt.home);
    expect(await dashboard.html(`/jobs/${job.id}`)).toContain('notes/a.md');
  });

  it("the Integration Branch keeps a Task's granted path, but its own agent can't change that path", async () => {
    const reworkOf = (fix: string) => ({
      output: {
        ...APPROVE.output,
        outcome: 'changes_requested',
        findings: [
          {
            severity: 'high',
            faultOrigin: 'implementation',
            location: 'notes/a.md:1',
            problem: fix,
            why: 'it is wrong',
            recommendation: fix,
            blocking: true,
          },
        ],
      },
    });
    const home = await initializedHome();
    useFakeHarness(
      home,
      scriptWith(
        { planning: [{ output: { tasks: [docTask('a'), docTask('b')] } }] },
        {
          a: [asksFor(['notes/a.md']), writes('docs/a.md', 'notes/a.md')],
          b: [writes('docs/b.md')],
          integration: [
            { ...writes('x'), steps: [{ run: 'echo more >> notes/a.md' }, { commit: 'More' }] },
          ],
        },
        { a: [APPROVE], b: [APPROVE], integration: [reworkOf('extend the note')] },
      ),
    );
    const rt = await startRuntime(home);
    const repo = await registeredRepo(rt);
    await skipPlanApproval(rt, repo.projectId, { maxAttempts: 2 });
    const job = (await (
      await post(rt, '/v1/jobs', { repositoryId: repo.id, title: 'Write the docs' })
    ).json()) as JobBody;
    const request = await scopeItem(rt);
    await decided(rt, request, { option: 'approve' });

    await openItems(rt, 'blocker');
    const integration = await taskOf(rt, job.id, 'integration');
    const all = (await attempts(rt, job.id)).filter((a) => a.taskId === integration.id);
    // The merge of a's granted path passed its Gates and was reviewed; the agent's edit didn't.
    expect(all.map((a) => [a.cause, a.exitReason])).toEqual([
      ['merge', 'changes_requested'],
      ['rework', 'gates_failed'],
    ]);
    expect(all[1]?.findings).toMatchObject([
      { rule: 'scope.outside_writable', paths: ['notes/a.md'] },
    ]);
  });

  it("the Integration Task's agent can't change a Task's granted Sensitive Path, even inside its globs", async () => {
    const wide = docTask('a', { scope: { writable: ['**'], forbidden: [] } });
    const finding = {
      ...{ severity: 'high', faultOrigin: 'implementation', location: `${WORKFLOW}:1` },
      ...{ problem: 'wrong', why: 'wrong', recommendation: 'fix it', blocking: true },
    };
    const home = await initializedHome();
    useFakeHarness(
      home,
      scriptWith(
        { planning: [{ output: { tasks: [wide, docTask('b', { dependsOn: ['a'] })] } }] },
        {
          a: [asksFor([WORKFLOW]), writes('docs/a.md', WORKFLOW)],
          b: [writes('docs/b.md')],
          integration: [
            { ...writes('x'), steps: [{ run: `echo more >> ${WORKFLOW}` }, { commit: 'More' }] },
          ],
        },
        {
          a: [APPROVE],
          b: [APPROVE],
          integration: [
            {
              output: { ...APPROVE.output, outcome: 'changes_requested', findings: [finding] },
            },
          ],
        },
      ),
    );
    const rt = await startRuntime(home);
    const repo = await registeredRepo(rt);
    await skipPlanApproval(rt, repo.projectId, { maxAttempts: 2 });
    const res = await post(rt, '/v1/jobs', { repositoryId: repo.id, title: 'Write the docs' });
    const job = (await res.json()) as JobBody;
    await decided(rt, await scopeItem(rt), {
      ...{ option: 'approve_selected', sensitivePaths: [WORKFLOW] },
    });
    await openItems(rt, 'blocker');
    const integration = await taskOf(rt, job.id, 'integration');
    const all = (await attempts(rt, job.id)).filter((a) => a.taskId === integration.id);
    expect(all.map((a) => [a.cause, a.exitReason])).toEqual([
      ['merge', 'changes_requested'],
      ['rework', 'gates_failed'],
    ]);
    expect(all[1]?.findings).toMatchObject([{ rule: 'scope.outside_writable', paths: [WORKFLOW] }]);
  });

  it('refuses what a human may not decide, and stale versions; a rejection sends its guidance on', async () => {
    const { rt, job } = await started(
      [[docTask('a')]],
      {
        a: [asksFor(['notes/a.md', 'lib/**', 'package.json', '.git/config']), writes('docs/a.md')],
      },
      { maxAttempts: 1, maxQuestions: 1, maxRetries: 0 },
    );
    const request = await scopeItem(rt);
    expect(request.scopeRequest?.paths.map((p) => [p.path, p.kind])).toEqual([
      ['notes/a.md', 'ordinary'],
      ['lib/**', 'ordinary'],
      ['package.json', 'refused'],
      ['.git/config', 'refused'],
    ]);
    const selected = (paths: string[]) => ({ option: 'approve_selected', paths });
    expect(await refusal(rt, request, selected(['notes/**']))).toBe('wider_than_requested');
    expect(await refusal(rt, request, selected(['package.json']))).toBe('path_not_grantable');
    expect(await refusal(rt, request, selected(['.git/config']))).toBe('path_not_grantable');
    expect(await refusal(rt, request, selected([]))).toBe('nothing_selected');
    expect(await refusal(rt, request, { option: 'reject' })).toBe('guidance_required');
    expect(await refusal(rt, request, { option: 'approve', subjectRef: 'att_other' })).toBe(
      'subject_mismatch',
    );
    expect(
      await refusal(rt, request, { option: 'approve', expectedVersion: request.version + 1 }),
    ).toBe('version_conflict');
    expect((await taskOf(rt, job.id, 'a')).scopeGrants).toEqual([]);

    await decided(rt, request, { option: 'reject', comment: 'Keep it in docs/a.md.' });
    // No Rework, Retry or second question round is allowed here: it used its one round only.
    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');
    const [, second] = await attempts(rt, job.id);
    expect(second?.cause).toBe('answer');
    expect(second?.packet.scope.granted).toEqual({ paths: [], sensitivePaths: [] });
    expect(second?.packet.context.scopeDecisions).toMatchObject([
      { granted: null, guidance: 'Keep it in docs/a.md.' },
    ]);
    expect((await taskOf(rt, job.id, 'a')).scopeGrants).toEqual([]);
  });

  it('after a Replan, an unchanged Task keeps its result and grant, and a changed one loses its grant', async () => {
    const plan1 = [docTask('a'), docTask('b'), docTask('c', { dependsOn: ['a', 'b'] })];
    const plan2 = [docTask('a'), docTask('b', { title: 'Write docs/b.md again' })];
    const { rt, job } = await started([plan1, plan2], {
      a: [asksFor(['notes/a.md']), writes('docs/a.md', 'notes/a.md')],
      b: [asksFor(['notes/b.md']), writes('docs/b.md', 'notes/b.md'), writes('docs/b.md')],
      c: [asksFor(['notes/c.md'])],
    });
    for (const request of await openItems(rt, 'scope_change', 2)) {
      await decided(rt, request, { option: 'approve' });
    }
    const deadline = Date.now() + 30_000;
    while ((await taskOf(rt, job.id, 'c')).state !== 'blocked' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const a = await taskOf(rt, job.id, 'a');
    const b = await taskOf(rt, job.id, 'b');
    expect([a, b].map((t) => [t.state, t.scopeGrants.length])).toEqual([
      ['approved', 1],
      ['approved', 1],
    ]);

    const asked = await scopeItem(rt);
    await decided(rt, asked, { option: 'replan', comment: 'Drop c.' });
    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');

    expect(await taskOf(rt, job.id, 'a')).toMatchObject({ id: a.id, state: 'approved' });
    expect((await taskOf(rt, job.id, 'a')).scopeGrants).toEqual(a.scopeGrants);
    const changed = await taskOf(rt, job.id, 'b');
    expect(changed.id).not.toBe(b.id);
    expect(changed.scopeGrants).toEqual([]);
    const integration = await taskOf(rt, job.id, 'integration');
    const head = (await attempts(rt, job.id))
      .filter((x) => x.taskId === integration.id)
      .at(-1)?.headSha;
    const [repo] = await json<{ clonePath: string }[]>(rt.request('/v1/repositories'));
    const files = git(repo?.clonePath ?? '', ['ls-tree', '-r', '--name-only', String(head)]);
    expect(files.split('\n')).toContain('notes/a.md');
    expect(files.split('\n')).not.toContain('notes/b.md');
    const planning = (await events(rt, job.id)).filter(
      (e) => e.type === 'harness_run.started' && e.payload['stageId'] === 'planning',
    );
    const { feedback } = planning[1]?.payload['replan'] as { feedback: string };
    expect(feedback).toContain('Drop c.');
    expect(feedback).toContain('notes/c.md');
  });

  it('a waiting request moves to the new Plan with an unchanged Task, so a decision on the old one is refused', async () => {
    const { rt, job } = await started([[docTask('a')], [docTask('a'), docTask('b')]], {
      a: [asksFor(['notes/a.md']), writes('docs/a.md', 'notes/a.md')],
      b: [writes('docs/b.md')],
    });
    const old = await scopeItem(rt);
    const waiting = await waitForJob(rt, job.id, settled, 30_000);
    const res = await post(rt, `/v1/jobs/${job.id}/replan`, {
      expectedVersion: waiting.version,
      feedback: 'Also write docs/b.md.',
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const deadline = Date.now() + 30_000;
    while ((await item(rt, old.id)).version === old.version && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const moved = await item(rt, old.id);
    expect(moved.scopeRequest?.planArtifactId).not.toBe(old.scopeRequest?.planArtifactId);
    expect(moved.scopeRequest?.planArtifactId).toBe((await taskOf(rt, job.id, 'a')).planArtifactId);
    const stale = await decide(rt, old, { option: 'approve' });
    expect([stale.status, ((await stale.json()) as { error: string }).error]).toEqual([
      409,
      'version_conflict',
    ]);
    await decided(rt, moved, { option: 'approve' });
    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');
    expect((await taskOf(rt, job.id, 'a')).scopeGrants).toMatchObject([
      { planArtifactId: moved.scopeRequest?.planArtifactId },
    ]);
  });
});

describe('E8: Sensitive Paths and overlapping Tasks', () => {
  it('grants a Sensitive Path only by its own choice, and the path Gate records the exception', async () => {
    const { rt, job } = await started([[docTask('a')]], {
      a: [
        asksFor(['.github/**', WORKFLOW, '.github/workflows/**']),
        // A general grant: the Sensitive Path stays forbidden.
        writes('docs/a.md', WORKFLOW),
        asksFor([WORKFLOW]),
        // The earlier commit still holds the workflow; this run adds to it.
        {
          ...writes(WORKFLOW),
          steps: [{ run: `echo more >> ${WORKFLOW}` }, { commit: 'Add to the workflow' }],
        },
      ],
    });
    const general = await scopeItem(rt);
    expect(general.recommended).toBeNull();
    expect(general.scopeRequest?.paths).toMatchObject([
      { path: '.github/**', kind: 'ordinary' },
      { path: WORKFLOW, kind: 'sensitive' },
      { path: '.github/workflows/**', kind: 'refused' },
    ]);
    expect(general.scopeRequest?.paths[1]?.note).toMatch(/Sensitive Path/);
    const choose = (body: Record<string, unknown>) => ({ option: 'approve_selected', ...body });
    expect(await refusal(rt, general, choose({ paths: [WORKFLOW] }))).toBe('sensitive_path');
    expect(
      await refusal(rt, general, choose({ sensitivePaths: ['.github/workflows/other.yml'] })),
    ).toBe('wider_than_requested');
    expect(await refusal(rt, general, { option: 'approve', sensitivePaths: [WORKFLOW] })).toBe(
      'paths_not_taken',
    );
    await decided(rt, general, { option: 'approve' });

    // The next request, decided on the dashboard: the Sensitive Path has its own unchecked box.
    const asked = async () => {
      const found = await scopeItem(rt);
      if (found.id === general.id) throw new Error('still the first request');
      return found;
    };
    const own = await asked();
    expect(
      (await attempts(rt, job.id)).filter((a) => a.exitReason === 'gates_failed')[0]?.findings,
    ).toMatchObject([{ rule: 'scope.forbidden', paths: [WORKFLOW] }]);
    expect(own.options.map((o) => o.id)).toEqual(['approve_selected', 'reject', 'replan']);
    const dashboard = await startDashboard(rt.home);
    const page = await dashboard.html(`/inbox/${own.id}`);
    expect(page).toContain(`name="sensitive.0"`);
    expect(page).not.toMatch(/name="sensitive\.0"[^>]*checked/);
    expect(page).toContain('Sensitive Path');
    const sent = await dashboard.postForm(`/api/inbox/${own.id}/decide`, {
      ...{ expectedVersion: String(own.version), subjectRef: own.subjectRef },
      ...{ option: 'approve_selected', 'sensitive.0': WORKFLOW },
    });
    expect(sent.status, sent.body).toBe(303);

    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');
    const task = await taskOf(rt, job.id, 'a');
    expect(task.scopeGrants.map((g) => [g.paths, g.sensitivePaths])).toEqual([
      [['.github/**'], []],
      [[], [WORKFLOW]],
    ]);
    const last = (await attempts(rt, job.id)).filter((a) => a.taskId === task.id).at(-1);
    const exception = {
      path: WORKFLOW,
      forbiddenBy: '.github/workflows/**',
      grantId: task.scopeGrants[1]?.id,
    };
    expect(last?.scopeExceptions).toEqual([exception]);
    expect(
      (await events(rt, job.id)).filter(
        (e) => e.type === 'attempt.scope_exceptions' && e.entityId === last?.id,
      ),
    ).toMatchObject([{ payload: { exceptions: [exception] } }]);
    // Neither the profile nor the Job's frozen configuration changed.
    expect(task.scope.forbidden).toContain('.github/workflows/**');
    const [repo] = await json<{ profile: { sensitivePaths: string[] } }[]>(
      rt.request('/v1/repositories'),
    );
    expect(repo?.profile.sensitivePaths).toContain('.github/workflows/**');
  });

  it('shows and refuses a grant that overlaps an unfinished Task, unless a dependency orders them', async () => {
    const gate = join(tempDir('scope-grants-'), 'b');
    const { rt, job } = await started(
      [[docTask('a'), docTask('b'), docTask('later', { dependsOn: ['a'] })]],
      {
        a: [asksFor(['docs/b.md', 'docs/later.md', 'notes/x.md']), writes('docs/a.md')],
        // b stays unfinished until the test creates the file.
        b: [
          asksFor(['notes/x.md']),
          {
            ...writes('docs/b.md', 'notes/x.md'),
            steps: [{ run: waitFor(gate) }, ...writes('docs/b.md', 'notes/x.md').steps],
          },
        ],
        later: [writes('docs/later.md')],
      },
    );
    const both = await openItems(rt, 'scope_change', 2);
    const a = await taskOf(rt, job.id, 'a');
    const ofA = both.find((i) => i.taskId === a.id);
    const ofB = both.find((i) => i.taskId !== a.id);
    if (ofA === undefined || ofB === undefined) throw new Error('both items');
    // b may write docs/b.md at the same time; `later` depends on a, so it can't.
    expect(ofA.scopeRequest?.paths.map((p) => [p.path, p.conflicts.map((c) => c.taskKey)])).toEqual(
      [
        ['docs/b.md', ['b']],
        ['docs/later.md', []],
        ['notes/x.md', []],
      ],
    );
    expect(ofA.options.map((o) => o.id)).toContain('replan');
    const shown = await rt.home.cli(['inbox', 'show', ofA.id]);
    expect(shown.stdout).toContain('Task b');
    expect(await refusal(rt, ofA, { option: 'approve' })).toBe('scope_overlap');

    // b's grant comes first, so the same path conflicts for a from now on, though its item is unchanged.
    await decided(rt, ofB, { option: 'approve' });
    const again = await item(rt, ofA.id);
    expect(again.version).toBe(ofA.version);
    expect(again.scopeRequest?.paths[2]?.conflicts).toEqual([
      { path: 'notes/x.md', taskKey: 'b', writable: 'notes/x.md' },
    ]);
    expect(await refusal(rt, ofA, { option: 'approve_selected', paths: ['notes/x.md'] })).toBe(
      'scope_overlap',
    );
    expect((await taskOf(rt, job.id, 'b')).state).not.toBe('approved');
    await decided(rt, again, { option: 'approve_selected', paths: ['docs/later.md'] });
    expect((await taskOf(rt, job.id, 'a')).scopeGrants).toMatchObject([
      { paths: ['docs/later.md'] },
    ]);
    // No hidden dependency was added, and the Job goes on.
    const edges = async (key: string) => (await taskOf(rt, job.id, key)).dependsOn;
    expect([await edges('a'), await edges('b'), await edges('later')]).toEqual([[], [], ['a']]);
    writeFileSync(gate, '');
    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');
  });
});

describe('Questions and scope requests together', () => {
  const QUESTION = { text: 'Which heading?', options: ['one', 'two'], blocking: true };
  const answer = (rt: RunningRuntime, q: ItemBody) =>
    post(rt, `/v1/inbox/${q.id}/answer`, {
      ...{ expectedVersion: q.version, subjectRef: q.subjectRef },
      answers: [{ questionId: 'q1', option: 'one' }],
    });

  it.each(['question first', 'scope first'] as const)(
    'one new Attempt starts after both are decided, across a crash between them (%s)',
    async (order) => {
      const { rt, job } = await started(
        [[docTask('a')]],
        { a: [asksFor(['notes/a.md'], [QUESTION]), writes('docs/a.md', 'notes/a.md')] },
        { maxAttempts: 1, maxQuestions: 1, maxRetries: 0 },
      );
      const scope = await scopeItem(rt);
      const [question] = await openItems(rt, 'question');
      if (question === undefined) throw new Error('unreachable');
      expect(question.subjectRef).toBe(scope.subjectRef);
      expect(question.options.map((o) => o.id)).toEqual(['answer']);
      // Opened together: no event of anything else between them.
      const opened = (await events(rt, job.id)).filter((e) => e.type === 'approval.opened');
      expect(Math.abs(Number(opened[0]?.seq) - Number(opened[1]?.seq))).toBe(1);

      const steps = [
        async (on: RunningRuntime) => {
          const res = await answer(on, question);
          expect(res.status, await res.clone().text()).toBe(200);
        },
        (on: RunningRuntime) => decided(on, scope, { option: 'approve' }),
      ];
      if (order === 'scope first') steps.reverse();
      await steps[0]?.(rt);
      const left = order === 'question first' ? scope : question;
      const waiting = await taskOf(rt, job.id, 'a');
      expect(waiting).toMatchObject({ state: 'blocked', blocker: { reason: 'awaiting_human' } });
      expect(waiting.blocker?.requiredAction).toContain(left.id);
      expect(await attempts(rt, job.id)).toHaveLength(1);

      await rt.kill();
      const again = await startRuntime(rt.home);
      expect((await taskOf(again, job.id, 'a')).state).toBe('blocked');
      await steps[1]?.(again);
      expect((await waitForJob(again, job.id, finished, 30_000)).status).toBe('completed');
      const all = (await attempts(again, job.id)).filter((a) => a.taskId === scope.taskId);
      expect(all.map((a) => a.cause)).toEqual(['initial', 'answer']);
      expect(all[1]?.packet.context.answers).toMatchObject([{ questionId: 'q1', answer: 'one' }]);
      expect(all[1]?.packet.scope.granted.paths).toEqual(['notes/a.md']);
    },
  );

  it('an answer never grants a path, and an optional Question does not hold the Task', async () => {
    const { rt, job } = await started([[docTask('a')]], {
      a: [asksFor(['notes/a.md'], [{ ...QUESTION, blocking: false }]), writes('docs/a.md')],
    });
    const scope = await scopeItem(rt);
    const [question] = await openItems(rt, 'question');
    if (question === undefined) throw new Error('unreachable');
    await decided(rt, scope, { option: 'reject', comment: 'No.' });
    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');
    expect((await item(rt, question.id)).state).toBe('superseded');
    expect((await answer(rt, question)).status).toBe(409);
    expect((await taskOf(rt, job.id, 'a')).scopeGrants).toEqual([]);
    const [, second] = await attempts(rt, job.id);
    expect(second?.packet.context.answers).toMatchObject([{ questionId: 'q1', answer: null }]);
  });

  it('at the question cap the request is kept as it was; more Attempts grant no path', async () => {
    const { rt, job } = await started(
      [[docTask('a')]],
      { a: [asksFor(['notes/a.md'], [QUESTION]), writes('docs/a.md', 'notes/a.md')] },
      { maxQuestions: 0 },
    );
    const [cap] = await openItems(rt, 'blocker');
    if (cap === undefined) throw new Error('unreachable');
    expect(cap.options.map((o) => o.id)).toEqual(['grant', 'replan', 'cancel_job']);
    expect((await items(rt)).map((i) => i.kind)).toEqual(['blocker']);
    expect((await attempts(rt, job.id))[0]?.scopeRequest?.paths).toEqual(['notes/a.md']);

    await decided(rt, cap, { option: 'grant', grant: 1 });
    const scope = await scopeItem(rt);
    const [question] = await openItems(rt, 'question');
    if (question === undefined) throw new Error('unreachable');
    expect(scope.scopeRequest?.paths.map((p) => p.path)).toEqual(['notes/a.md']);
    expect((await taskOf(rt, job.id, 'a')).scopeGrants).toEqual([]);
    const developerRuns = (await events(rt, job.id)).filter(
      (e) => e.type === 'harness_run.started' && e.payload['role'] === 'developer',
    );
    expect(developerRuns).toHaveLength(1);
    await decided(rt, scope, { option: 'approve' });
    expect((await answer(rt, question)).status).toBe(200);
    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');
  });

  it('a Replan is told the answers of a Task whose next Attempt has not started', async () => {
    const gate = join(tempDir('scope-answers-'), 'b');
    const changed = docTask('a', { title: 'Write docs/a.md again' });
    const { rt, job } = await started(
      [
        [docTask('a'), docTask('b')],
        [changed, docTask('b')],
      ],
      {
        a: [
          { ...asksFor([], [QUESTION]), result: withoutScope(asksFor([], [QUESTION]).result) },
          writes('docs/a.md'),
        ],
        b: [
          {
            ...writes('docs/b.md'),
            steps: [{ run: waitFor(gate) }, ...writes('docs/b.md').steps],
          },
        ],
      },
      // Only one Task runs at a time, so an answered a waits for b.
      { concurrency: { perJob: 1 } },
    );
    const [question] = await openItems(rt, 'question');
    if (question === undefined) throw new Error('unreachable');
    const deadline = Date.now() + 20_000;
    while ((await taskOf(rt, job.id, 'b')).state !== 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await answer(rt, question)).status).toBe(200);
    expect((await taskOf(rt, job.id, 'a')).state).toBe('ready');
    const { version } = await json<JobBody>(rt.request(`/v1/jobs/${job.id}`));
    const res = await post(rt, `/v1/jobs/${job.id}/replan`, {
      ...{ expectedVersion: version, feedback: 'Again.' },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    writeFileSync(gate, '');
    expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');
    const planning = (await events(rt, job.id)).filter(
      (e) => e.type === 'harness_run.started' && e.payload['stageId'] === 'planning',
    );
    const { feedback } = planning[1]?.payload['replan'] as { feedback: string };
    expect(feedback).toMatch(/Which heading\?.*one/s);
  });

  it.each([false, true])(
    'a Replan supersedes an open Question, or sends its answers on (answered: %s)',
    async (answered) => {
      const { rt, job } = await started([[docTask('a')], [docTask('a')]], {
        a: [asksFor(['notes/a.md'], [QUESTION]), writes('docs/a.md')],
      });
      const scope = await scopeItem(rt);
      const [question] = await openItems(rt, 'question');
      if (question === undefined) throw new Error('unreachable');
      if (answered) expect((await answer(rt, question)).status).toBe(200);
      await decided(rt, scope, { option: 'replan' });
      expect((await waitForJob(rt, job.id, finished, 30_000)).status).toBe('completed');

      expect((await item(rt, question.id)).state).toBe(answered ? 'decided' : 'superseded');
      const planning = (await events(rt, job.id)).filter(
        (e) => e.type === 'harness_run.started' && e.payload['stageId'] === 'planning',
      );
      const { feedback } = planning[1]?.payload['replan'] as { feedback: string };
      expect(feedback).toContain('notes/a.md');
      if (answered) expect(feedback).toMatch(/Which heading\?.*one/s);
      else expect(feedback).not.toContain('Which heading?');
    },
  );
});
