/**
 * A Harness Run whose hook can't be confirmed and whose process can't be
 * proven stopped (#151, ADR-0104), which no real process here can be made to
 * do. It uses the built `HarnessRuns` with a stand-in run and seeded rows.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, schema, type DatabaseHandle } from '@factory/db';
import { ProjectConfigSchema } from '@factory/domain';
import { FakeHarness, parseFakeScript, type HarnessRun } from '@factory/harness';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allStopped, HarnessRuns, unheldHook } from '../../apps/runtime/dist/harness-runs.js';
import { tempDir } from '../support/factory.js';
import { VALID_SCRIPT } from '../support/scripts.js';

const NOW = '2026-11-30T00:00:00.000Z';
const STAGE = 'stg_seeded';
let handle: DatabaseHandle;
let spool: string;

beforeEach(() => {
  const home = tempDir('factory-unstopped-');
  spool = join(home, 'spool');
  // A spool with no pid or exit status proves nothing about its process.
  mkdirSync(spool);
  handle = openDatabase(join(home, 'factory.db'));
  const { db } = handle;
  const configJson = JSON.stringify(ProjectConfigSchema.parse({}));
  db.insert(schema.projects)
    .values({ id: 'prj', name: 'seeded', configJson, createdAt: NOW })
    .run();
  db.insert(schema.jobs)
    .values({
      ...{ id: 'job', projectId: 'prj', title: 'seeded', description: '', type: 'feature' },
      ...{ priority: 'normal', status: 'active', createdBy: 'user:local', createdAt: NOW },
      ...{ workflowSnapshotJson: '{}', configSnapshotJson: '{}', version: 0 },
    })
    .run();
  db.insert(schema.stageRuns)
    .values({
      ...{ id: STAGE, jobId: 'job', stageId: 'planning', position: 1, state: 'running' },
      ...{ attempt: 1, version: 0 },
    })
    .run();
  db.insert(schema.harnessAccounts)
    .values({
      ...{ id: 'hac', name: 'seeded', harnessId: 'fake', billing: 'subscription' },
      ...{ active: true, createdAt: NOW, version: 0 },
    })
    .run();
  db.insert(schema.harnessRuns)
    .values({
      ...{ id: 'hr', accountId: 'hac', jobId: 'job', stageRunId: STAGE, stageId: 'planning' },
      ...{ role: 'planner', n: 1, state: 'running', spool, startedAt: NOW },
    })
    .run();
});
afterEach(() => {
  handle.close();
});

const row = () =>
  handle.db.select().from(schema.harnessRuns).where(eq(schema.harnessRuns.id, 'hr')).get();
const eventsOf = (type: string) =>
  handle.db.select().from(schema.events).where(eq(schema.events.type, type)).all();

describe('an unconfirmed hook and a process that isn’t proven stopped', () => {
  it('keeps its row open and its usage, and ends once, when its process is proven stopped', async () => {
    const runs = new HarnessRuns({
      ...{ db: handle.db, onCommit: () => undefined, log: () => undefined },
      clock: { now: () => Date.parse(NOW), alarm: () => () => undefined },
    });
    const denial = {
      ...{ toolUseId: 't1', tool: 'Bash', rule: 'git.push', program: 'git' },
      ...{ reason: 'no', rulesVersion: 1 },
    };
    const run: HarnessRun = {
      executionId: 'exec',
      events: (async function* () {
        // none
      })(),
      result: Promise.resolve({
        exit: { kind: 'exited', code: 0 },
        ...{ output: '{}', durationMs: 1 },
        usage: { tag: 'actual', inputTokens: 10, outputTokens: 5, costUsd: null },
        hooks: { problem: 'a record is missing', denials: [denial] },
      }),
      cancel: () => Promise.resolve(),
    };
    const { result } = await runs.finish(new FakeHarness(parseFakeScript(VALID_SCRIPT)), {
      ...{ id: 'hr', jobId: 'job', run, spool, payload: {} },
      inFlight: () => undefined,
      judge: () => undefined,
      record: () => ({}),
    });
    expect(result.exit).toEqual({
      ...{ kind: 'hook_unconfirmed', problem: 'a record is missing', stopped: false },
    });
    expect(row()).toMatchObject({
      ...{
        state: 'uncertain',
        usageTag: 'actual',
        inputTokens: 10,
        hookProblem: expect.any(String) as string,
      },
    });
    expect(eventsOf('harness_run_record.uncertain')).toHaveLength(1);
    expect(allStopped(handle.db, { stageRunId: STAGE })).toBe(false);
    expect(unheldHook(handle.db, { stageRunId: STAGE })?.exit.stopped).toBe(false);
    runs.check();
    expect(row()?.state).toBe('uncertain');

    writeFileSync(join(spool, 'exit'), '0\n');
    expect(allStopped(handle.db, { stageRunId: STAGE })).toBe(true);
    runs.check();
    expect(row()).toMatchObject({ state: 'finished', usageTag: 'actual', inputTokens: 10 });
    expect(eventsOf('harness_run_record.finished')).toHaveLength(1);
    expect(eventsOf('harness_run.tool_denied')).toHaveLength(1);
  }, 15_000);
});
