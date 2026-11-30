/**
 * Old Approvals of external actions after a restore (#144, ADR-0100), through
 * the built `supersedeExternalApprovals`, for states a scenario can't reach
 * reliably. The rows are fixtures seeded straight into the database
 * (ADR-0025), not evidence that the factory made them.
 */
import { join } from 'node:path';
import { openDatabase, schema, type DatabaseHandle } from '@factory/db';
import {
  blockerOptions,
  deriveJobStatus,
  FEATURE_RECIPE,
  ProjectConfigSchema,
  RepositoryProfileSchema,
  resolveEffectiveConfig,
  type BlockerReason,
  type StageId,
  type StageRunState,
} from '@factory/domain';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decidedRewrite } from '../../apps/runtime/dist/pull-request.js';
import { supersedeExternalApprovals } from '../../apps/runtime/dist/restore-approvals.js';
import { tempDir } from '../support/factory.js';

const NOW = '2026-11-30T00:00:00.000Z';
const JOB = 'job_seeded';
const OLD_TASK = 'tsk_published';
const TASK = 'tsk_rebuilt';
const ATTEMPT = 'att_seeded';

let handle: DatabaseHandle;
beforeEach(() => {
  handle = openDatabase(join(tempDir('factory-approvals-'), 'factory.db'));
});
afterEach(() => {
  handle.close();
});

const stageRunId = (stage: StageId) => `stg_${stage}`;
const items = () => handle.db.select().from(schema.approvals).all();
const item = (id: string) => items().find((i) => i.id === id);
const stage = (id: StageId) =>
  handle.db
    .select()
    .from(schema.stageRuns)
    .where(eq(schema.stageRuns.id, stageRunId(id)))
    .get();

/**
 * A Job whose rebuilt Integration Branch isn't published: its open pull request
 * is still the replaced Task's. `pull_request` is in `state`, on `reason` if given.
 */
function seed(state: StageRunState, reason?: BlockerReason): void {
  const { db } = handle;
  const profile = RepositoryProfileSchema.parse({
    ...{ version: 1, packageManager: null, commands: { test: null, typecheck: null } },
    ...{ confirmedBy: 'user:local', confirmedAt: NOW },
  });
  const project = ProjectConfigSchema.parse({});
  db.insert(schema.projects)
    .values({ id: 'prj', name: 'seeded', configJson: JSON.stringify(project), createdAt: NOW })
    .run();
  db.insert(schema.repositories)
    .values({
      ...{ id: 'rep', projectId: 'prj', name: 'seeded', source: '/none', clonePath: '/none/c' },
      ...{ defaultBranch: 'main', profileJson: JSON.stringify(profile), createdAt: NOW },
    })
    .run();
  const config = resolveEffectiveConfig({ project, job: {} });
  if (!config.ok) throw new Error(config.message);
  const at = FEATURE_RECIPE.stages.findIndex((s) => s.id === 'pull_request');
  const runs = FEATURE_RECIPE.stages.map((s, position) => ({
    stageId: s.id satisfies StageId,
    state: (position < at
      ? 'succeeded'
      : position === at
        ? state
        : 'pending') satisfies StageRunState,
  }));
  db.insert(schema.jobs)
    .values({
      ...{ id: JOB, projectId: 'prj', title: 'seeded', description: '', type: 'feature' },
      ...{ priority: 'normal', status: deriveJobStatus(runs), createdBy: 'user:local' },
      workflowSnapshotJson: JSON.stringify(FEATURE_RECIPE),
      configSnapshotJson: JSON.stringify(config.config),
      ...{ createdAt: NOW, version: 0 },
    })
    .run();
  db.insert(schema.jobRepositories).values({ jobId: JOB, repositoryId: 'rep' }).run();
  const blocker =
    reason === undefined
      ? null
      : JSON.stringify({
          ...{ kind: 'human', reason, detail: 'seeded', requiredAction: 'decide' },
          ...{ taskId: TASK, attemptId: ATTEMPT, createdAt: NOW },
        });
  db.insert(schema.stageRuns)
    .values(
      runs.map((r, position) => ({
        ...{ id: stageRunId(r.stageId), jobId: JOB, stageId: r.stageId, position },
        ...{ state: r.state, attempt: 1, version: 0 },
        blockerJson: r.stageId === 'pull_request' ? blocker : null,
      })),
    )
    .run();
  db.insert(schema.artifacts)
    .values(
      [1, 2].map((n) => ({
        ...{ id: `art_${String(n)}`, jobId: JOB, kind: 'plan', contentHash: 'x', path: 'x' },
        ...{ schemaVersion: 1, createdAt: NOW },
      })),
    )
    .run();
  [OLD_TASK, TASK].forEach((id, n) => {
    db.insert(schema.tasks)
      .values({
        ...{ id, jobId: JOB, repositoryId: 'rep', planArtifactId: `art_${String(n + 1)}` },
        ...{ kind: 'integration', key: 'integration', title: 'Integrate', definitionJson: '{}' },
        ...{ state: id === TASK ? 'approved' : 'cancelled', priority: 0, maxAttempts: 3 },
        version: 0,
      })
      .run();
  });
  db.insert(schema.pullRequests)
    .values({
      ...{ id: 'pr_seeded', jobId: JOB, repositoryId: 'rep', taskId: OLD_TASK },
      ...{ owner: 'acme', name: 'seeded', number: 1, url: 'https://example.invalid/1' },
      ...{ state: 'open', headBranch: `factory/${JOB}/integration`, baseBranch: 'main' },
      ...{ headSha: 'a', baseSha: 'b', pushedSha: 'a', adopted: false, createdAt: NOW },
      ...{ gateJson: '{}', gateEvaluatedAt: NOW, version: 4 },
    })
    .run();
  pausedBy('bak_1');
}

/** A restore that paused the Job. */
function pausedBy(id: string): void {
  const { db } = handle;
  db.update(schema.restoredJobs).set({ state: 'ended' }).run();
  db.update(schema.restores).set({ state: 'released' }).run();
  db.insert(schema.restores).values({ id, state: 'held', backedUpAt: NOW, version: 1 }).run();
  db.insert(schema.restoredJobs).values({ restoreId: id, jobId: JOB, state: 'paused' }).run();
}

function addItem(
  id: string,
  reason: BlockerReason,
  decision?: string,
  values: Partial<typeof schema.approvals.$inferInsert> = {},
): void {
  handle.db
    .insert(schema.approvals)
    .values({
      ...{ id, jobId: JOB, taskId: TASK, stageRunId: stageRunId('pull_request') },
      ...{ kind: 'blocker', subjectRef: ATTEMPT, question: 'q', why: 'w', evidenceJson: '[]' },
      optionsJson: JSON.stringify(blockerOptions(reason) ?? []),
      ...{ state: decision === undefined ? 'open' : 'decided', deferred: false },
      ...(decision === undefined
        ? {}
        : {
            ...{ decidedBy: 'user:local', decidedAt: NOW },
            decisionJson: JSON.stringify({ option: decision, comment: null }),
          }),
      ...{ requestedBy: 'system:scheduler', expiresPolicy: 'remain_pending' },
      ...{ createdAt: NOW, version: 3, ...values },
    })
    .run();
}

function release(restoreId = 'bak_1'): void {
  handle.db.transaction((tx) => {
    supersedeExternalApprovals(tx, restoreId);
  });
}

describe('a decided rewrite that was not published', () => {
  it.each(['pending', 'queued', 'running', 'waiting_human', 'blocked'] as const)(
    'can never be carried out, with pull_request %s',
    (state) => {
      seed(state);
      for (const route of ['force_push_with_lease', 'new_pr']) {
        addItem(`apr_${route}`, 'integration_rewrite', route);
      }
      expect(decidedRewrite(handle.db, TASK)?.route).toBe('new_pr'); // control
      release();
      expect(decidedRewrite(handle.db, TASK)).toBeUndefined();
      expect(item('apr_new_pr')).toMatchObject({ state: 'cancelled', decidedBy: 'user:local' });
      expect(item('apr_force_push_with_lease')).toMatchObject({ state: 'cancelled' });
    },
  );

  it('one that was published stays as it was', () => {
    seed('pending');
    addItem('apr_done', 'integration_rewrite', 'new_pr');
    handle.db.update(schema.pullRequests).set({ taskId: TASK }).run();
    release();
    expect(item('apr_done')).toMatchObject({ state: 'decided', version: 3 });
  });
});

describe('a decided retry that leads to a push', () => {
  it.each([
    ['retry_check', 'repository_not_writable', 'blocked'],
    ['rescan', 'secret_scan_failed', 'waiting_human'],
  ] as const)('%s is asked again, and nothing is pushed until then', (option, reason, back) => {
    seed('queued', reason);
    addItem('apr_1', reason, option);
    release();
    expect(item('apr_1')).toMatchObject({ state: 'cancelled', decidedBy: 'user:local' });
    expect(stage('pull_request')?.state).toBe(back);
    const [again, ...more] = items().filter((i) => i.state === 'open');
    expect(more).toEqual([]);
    expect(again).toMatchObject({ restoreId: 'bak_1', stageRunId: stageRunId('pull_request') });
    expect(again?.decisionJson).toBeNull();
    expect(again?.version).toBeGreaterThan(3);
  });
});

describe('a second restore', () => {
  it("replaces the first one's replacements, but not its own new items", () => {
    seed('waiting_human', 'integration_rewrite');
    addItem('apr_first', 'integration_rewrite');
    release();
    const [first] = items().filter((i) => i.state === 'open');
    if (first === undefined) throw new Error('no replacement');

    pausedBy('bak_2');
    addItem('apr_own', 'recovery_uncertain', undefined, {
      ...{ requestedBy: 'system:restore', restoreId: 'bak_2' },
    });
    release('bak_2');
    expect(item(first.id)?.state).toBe('cancelled');
    expect(item('apr_own')).toMatchObject({ state: 'open', version: 3 });
    const [second] = items().filter((i) => i.state === 'open' && i.id !== 'apr_own');
    expect(second).toMatchObject({ restoreId: 'bak_2' });
    expect(second?.version).toBeGreaterThan(first.version);
  });
});

it('clears the stored Merge Gate with an event, and a new version of the pull request', () => {
  seed('pending');
  release();
  const pr = handle.db.select().from(schema.pullRequests).get();
  expect(pr).toMatchObject({ gateJson: null, gateEvaluatedAt: null, version: 5 });
  const events = handle.db.select().from(schema.events).all();
  expect(events.filter((e) => e.entityId === 'pr_seeded').map((e) => e.type)).toEqual([
    'merge_gate.cleared',
  ]);
});
