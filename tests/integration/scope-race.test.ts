/**
 * Scope decisions against a real database (#148, #149; ADR-0081, ADR-0102):
 * two processes deciding conflicting requests at once, and scope requests from
 * before Scope Grants, which the runtime can no longer make. Both use the
 * built `InboxService`. The rows are fixtures seeded straight into the
 * database (ADR-0025).
 */
import { fork, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, schema, type DatabaseHandle } from '@factory/db';
import {
  deriveJobStatus,
  FEATURE_RECIPE,
  ProjectConfigSchema,
  RepositoryProfileSchema,
  resolveEffectiveConfig,
  type Blocker,
  type InboxQuestion,
  type StageId,
  type StageRunState,
} from '@factory/domain';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArtifactStore } from '../../apps/runtime/dist/artifacts.js';
import { InboxService } from '../../apps/runtime/dist/inbox.js';
import { tempDir } from '../support/factory.js';

const NOW = '2026-11-30T00:00:00.000Z';
const ROUNDS = 25;
const decider = fileURLToPath(new URL('./scope-decider.mjs', import.meta.url));

let home: string;
let dbPath: string;
let handle: DatabaseHandle;
let artifacts: ArtifactStore;

beforeEach(() => {
  home = tempDir('factory-scope-race-');
  dbPath = join(home, 'factory.db');
  handle = openDatabase(dbPath);
  artifacts = new ArtifactStore(handle.db, home, (text) => text);
  const project = ProjectConfigSchema.parse({});
  const profile = RepositoryProfileSchema.parse({
    ...{ version: 1, packageManager: null, commands: { test: null, typecheck: null } },
    ...{ confirmedBy: 'user:local', confirmedAt: NOW },
  });
  handle.db
    .insert(schema.projects)
    .values({ id: 'prj', name: 'seeded', configJson: JSON.stringify(project), createdAt: NOW })
    .run();
  handle.db
    .insert(schema.repositories)
    .values({
      ...{ id: 'rep', projectId: 'prj', name: 'seeded', source: '/none', clonePath: '/none/c' },
      ...{ defaultBranch: 'main', profileJson: JSON.stringify(profile), createdAt: NOW },
    })
    .run();
});
afterEach(() => {
  handle.close();
});

/** An executing Job whose Tasks `a` and `b` (no dependency orders them) both wait for a human. */
function seedJob(n: number) {
  const { db } = handle;
  const jobId = `job_${String(n)}`;
  const project = ProjectConfigSchema.parse({});
  const config = resolveEffectiveConfig({ project, job: {} });
  if (!config.ok) throw new Error(config.message);
  const at = FEATURE_RECIPE.stages.findIndex((s) => s.id === 'execution');
  const stateAt = (position: number): StageRunState =>
    position < at ? 'succeeded' : position === at ? 'waiting_human' : 'pending';
  const runs = FEATURE_RECIPE.stages.map((s, position) => ({
    stageId: s.id satisfies StageId,
    state: stateAt(position),
  }));
  db.insert(schema.jobs)
    .values({
      ...{ id: jobId, projectId: 'prj', title: 'seeded', description: '', type: 'feature' },
      ...{ priority: 'normal', status: deriveJobStatus(runs), createdBy: 'user:local' },
      workflowSnapshotJson: JSON.stringify(FEATURE_RECIPE),
      configSnapshotJson: JSON.stringify(config.config),
      ...{ createdAt: NOW, version: 0 },
    })
    .run();
  db.insert(schema.jobRepositories).values({ jobId, repositoryId: 'rep' }).run();
  db.insert(schema.stageRuns)
    .values(
      runs.map((r, position) => ({
        ...{ id: `${jobId}_${r.stageId}`, jobId, stageId: r.stageId, position },
        ...{ state: r.state, attempt: 1, version: 0 },
      })),
    )
    .run();
  const entry = (key: string) => ({
    ...{ key, title: key, objective: key, repository: 'rep', role: 'developer', risk: 'low' },
    verification: [{ key: 'test', command: 'true', required: true, criteria: [] }],
    scope: { writable: [`docs/${key}.md`], forbidden: [], readHints: [] },
    ...{ dependsOn: [], acceptance: [], priority: 'normal', deferred: false },
  });
  const plan = db.transaction((tx) =>
    artifacts.record(
      tx,
      {
        ...{ jobId, kind: 'plan' },
        content: artifacts.writeContent({ tasks: [entry('a'), entry('b')] }),
      },
      'test',
    ),
  );
  const tasks = ['a', 'b'].map((key) => {
    const taskId = `${jobId}_${key}`;
    const attemptId = `att_${taskId}`;
    const blocker: Blocker = {
      ...{ kind: 'human', reason: 'awaiting_human', detail: 'seeded', requiredAction: 'decide' },
      ...{ taskId, attemptId, createdAt: NOW },
    };
    const { objective, role, risk, scope, dependsOn, acceptance, verification } = entry(key);
    db.insert(schema.tasks)
      .values({
        ...{ id: taskId, jobId, repositoryId: 'rep', planArtifactId: plan.id, key, title: key },
        definitionJson: JSON.stringify({
          ...{ objective, role, risk, scope, dependsOn, acceptance, verification },
        }),
        ...{ state: 'blocked', priority: 0, maxAttempts: 3, version: 0 },
        blockerJson: JSON.stringify(blocker),
      })
      .run();
    db.insert(schema.worktrees)
      .values({
        ...{ id: `wt_${taskId}`, jobId, taskId, repositoryId: 'rep', path: `/none/${taskId}` },
        ...{ branch: taskId, baseSha: 'b', state: 'preserved', portBase: 1, createdAt: NOW },
      })
      .run();
    db.insert(schema.attempts)
      .values({
        ...{ id: attemptId, taskId, n: 1, state: 'needs_decision', harnessId: 'fake' },
        ...{ promptTemplateId: 't', promptTemplateHash: 'h', packetJson: '{}' },
        ...{ worktreeId: `wt_${taskId}`, baseSha: 'b', commitsJson: '[]' },
        ...{ protocolViolationsJson: '[]', startedAt: NOW, version: 0 },
      })
      .run();
    return { taskId, attemptId, itemId: `apr_${taskId}` };
  });
  return { jobId, planArtifactId: plan.id, tasks };
}

function addItem(
  job: ReturnType<typeof seedJob>,
  task: { taskId: string; attemptId: string; itemId: string },
  values: Pick<
    typeof schema.approvals.$inferInsert,
    'kind' | 'optionsJson' | 'scopeRequestJson' | 'questionsJson'
  >,
): void {
  handle.db
    .insert(schema.approvals)
    .values({
      ...{ id: task.itemId, jobId: job.jobId, taskId: task.taskId },
      ...{ stageRunId: `${job.jobId}_execution`, subjectRef: task.attemptId },
      ...{ question: 'seeded', why: 'seeded', evidenceJson: '[]', state: 'open' },
      ...{ deferred: false, requestedBy: 'agent:fake/seeded', createdAt: NOW, version: 0 },
      expiresPolicy: 'remain_pending',
      ...values,
    })
    .run();
}

const option = (id: string) => ({ id, label: id, description: id, agentProposed: false });

const taskStates = (ids: string[]) =>
  handle.db
    .select({ state: schema.tasks.state })
    .from(schema.tasks)
    .where(inArray(schema.tasks.id, ids))
    .all()
    .map((t) => t.state)
    .sort();

describe('two processes deciding scope requests at once', () => {
  let children: ChildProcess[] = [];
  const next = (child: ChildProcess) =>
    new Promise<{ ready?: true; result?: string }>((resolve, reject) => {
      const exited = (code: number | null) => {
        reject(new Error(`a decider exited (${String(code)})`));
      };
      child.once('exit', exited);
      child.once('message', (msg) => {
        child.off('exit', exited);
        resolve(msg as { result?: string });
      });
    });

  beforeEach(async () => {
    children = [0, 1].map(() =>
      fork(decider, [home, dbPath], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }),
    );
    await Promise.all(children.map(next));
  });
  afterEach(() => {
    for (const child of children) child.kill();
  });

  /** Both items of a new Job, approved at the same moment by different processes. */
  async function race(n: number, pathOf: (key: number) => string) {
    const job = seedJob(n);
    job.tasks.forEach((task, i) => {
      addItem(job, task, {
        kind: 'scope_change',
        optionsJson: JSON.stringify([option('approve'), option('reject')]),
        scopeRequestJson: JSON.stringify({
          ...{ planArtifactId: job.planArtifactId, paths: [pathOf(i)], reason: 'seeded' },
        }),
      });
    });
    const at = Date.now() + 10;
    const results = await Promise.all(
      children.map((child, i) => {
        const task = job.tasks[i];
        if (task === undefined) throw new Error('two Tasks');
        const reply = next(child);
        child.send({ itemId: task.itemId, subjectRef: task.attemptId, at });
        return reply;
      }),
    );
    const grants = handle.db
      .select()
      .from(schema.scopeGrants)
      .where(eq(schema.scopeGrants.jobId, job.jobId))
      .all();
    return { results: results.map((r) => r.result), grants, job };
  }

  it(`grants the same path to one Task at most, ${String(ROUNDS)} rounds`, async () => {
    const winners = new Set<number>();
    for (let round = 0; round < ROUNDS; round++) {
      const { results, grants, job } = await race(round, () => 'shared/**');
      expect([...results].sort()).toEqual(['granted', 'scope_overlap']);
      expect(grants).toHaveLength(1);
      expect(taskStates(job.tasks.map((t) => t.taskId))).toEqual(['blocked', 'ready']);
      winners.add(results.indexOf('granted'));
    }
    // The race is real: each process won some rounds.
    expect([...winners].sort()).toEqual([0, 1]);
  });

  it('grants different paths to both (control)', async () => {
    const { results, grants } = await race(0, (i) => `own-${String(i)}/**`);
    expect(results).toEqual(['granted', 'granted']);
    expect(grants).toHaveLength(2);
  });
});

describe('a scope request from before Scope Grants', () => {
  const question: InboxQuestion = {
    ...{ id: 'scope', source: 'scope_change_request', text: 'asks for package.json' },
    ...{ options: [], recommended: null, blocking: true, agentProposed: true },
    paths: ['package.json'],
  };
  const inbox = () =>
    new InboxService(
      handle.db,
      artifacts,
      () => undefined,
      null,
      () => Promise.reject(new Error('not cancelled here')),
      null,
      () => {
        throw new Error('creates no Job here');
      },
      {} as never,
      { now: () => Date.now(), alarm: () => () => undefined },
    );

  it('stays a Question: it is answered, can’t be granted, and gives no path', async () => {
    const job = seedJob(0);
    const [task] = job.tasks;
    if (task === undefined) throw new Error('a Task');
    addItem(job, task, {
      kind: 'question',
      optionsJson: JSON.stringify([option('answer'), option('replan')]),
      questionsJson: JSON.stringify([question]),
    });
    const at = { expectedVersion: 0, subjectRef: task.attemptId };
    expect(inbox().get(task.itemId)).toMatchObject({ kind: 'question', scopeRequest: null });
    await expect(
      inbox().decide(task.itemId, { ...at, option: 'approve' }, 'user:local'),
    ).rejects.toMatchObject({ code: 'answer_required' });
    await expect(
      inbox().decide(
        task.itemId,
        { ...at, option: 'approve_selected', paths: ['package.json'] },
        'user:local',
      ),
    ).rejects.toMatchObject({ code: 'paths_not_taken' });

    inbox().answer(
      task.itemId,
      { ...at, answers: [{ questionId: 'scope', text: 'Yes, change package.json.' }] },
      'user:local',
    );
    expect(taskStates([task.taskId])).toEqual(['ready']);
    expect(handle.db.select().from(schema.scopeGrants).all()).toEqual([]);
  });

  it('kept at the question cap, comes back as a Question too', async () => {
    const job = seedJob(0);
    const [task] = job.tasks;
    if (task === undefined) throw new Error('a Task');
    const { db } = handle;
    db.update(schema.attempts)
      .set({ questionsJson: JSON.stringify([question]) })
      .where(eq(schema.attempts.id, task.attemptId))
      .run();
    const blocked = db.select().from(schema.tasks).where(eq(schema.tasks.id, task.taskId)).get();
    const blocker = JSON.parse(blocked?.blockerJson ?? '{}') as Blocker;
    db.update(schema.tasks)
      .set({ blockerJson: JSON.stringify({ ...blocker, reason: 'question_cap_reached' }) })
      .where(eq(schema.tasks.id, task.taskId))
      .run();
    addItem(job, task, { kind: 'blocker', optionsJson: JSON.stringify([option('grant')]) });

    const at = { expectedVersion: 0, subjectRef: task.attemptId };
    await inbox().decide(task.itemId, { ...at, option: 'grant', grant: 1 }, 'user:local');
    const open = inbox().list({ all: false });
    expect(open).toMatchObject([
      { kind: 'question', questions: [{ source: 'scope_change_request' }] },
    ]);
    expect(open[0]?.options.map((o) => o.id)).toEqual(['answer', 'replan']);
    expect(db.select().from(schema.scopeGrants).all()).toEqual([]);
  });

  it('an agent can’t decide a scope request', async () => {
    const job = seedJob(0);
    const [task] = job.tasks;
    if (task === undefined) throw new Error('a Task');
    addItem(job, task, {
      kind: 'scope_change',
      optionsJson: JSON.stringify([option('approve')]),
      scopeRequestJson: JSON.stringify({
        ...{ planArtifactId: job.planArtifactId, paths: ['x.md'], reason: 'seeded' },
      }),
    });
    const input = { expectedVersion: 0, subjectRef: task.attemptId, option: 'approve' };
    await expect(
      inbox().decide(task.itemId, input, `agent:fake/${task.attemptId}`),
    ).rejects.toMatchObject({ code: 'actor_not_allowed' });
    expect(handle.db.select().from(schema.scopeGrants).all()).toEqual([]);
    // The same decision by a human is accepted (control).
    await inbox().decide(task.itemId, input, 'user:local');
    expect(handle.db.select().from(schema.scopeGrants).all()).toHaveLength(1);
  });
});
