/**
 * The upgrade to Harness Accounts (#133, ADR-0092). The first start makes the
 * account. A Harness Run that a runtime from before accounts left in progress
 * gets one record; finished ones get none, and their Attempt's usage stays
 * readable.
 *
 * This tier is test-only: the test takes the records out of the database while
 * the runtime is stopped, standing in for a database from before accounts. In
 * production only the runtime writes the database.
 */
import { join } from 'node:path';
import { openDatabase, schema } from '@factory/db';
import { eq, isNotNull } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createJob, json, registeredRepo, waitForJob, type EventBody } from '../support/api.js';
import { initializedHome, startRuntime, useFakeHarness } from '../support/factory.js';
import { killGroupsOnFinish, waitFor } from '../support/processes.js';
import { scriptWith, validTaskResponse } from '../support/scripts.js';

describe('the upgrade to Harness Accounts', { timeout: 90_000 }, () => {
  it('records a Harness Run left in progress once, and invents nothing for older ones', async () => {
    const home = await initializedHome();
    const usage = { inputTokens: 7, outputTokens: 3 };
    const response = { ...validTaskResponse(), delayMs: 4_000, usage };
    useFakeHarness(home, scriptWith({}, { 'add-sum': [response] }));
    const before = await startRuntime(home);
    killGroupsOnFinish(before);
    const repo = await registeredRepo(before);
    const job = await createJob(before, repo.id);
    await waitFor(
      async () =>
        (await json<EventBody[]>(before.request(`/v1/jobs/${job.id}/events`))).some(
          (e) => e.type === 'harness_run.started' && e.payload['role'] === 'developer',
        ),
      30_000,
      'the developer Harness Run',
    );
    await before.kill();

    const handle = openDatabase(join(home.dir, 'factory.db'));
    handle.db.delete(schema.harnessRuns).run();
    handle.db.delete(schema.harnessAccounts).run();
    const [left] = handle.db
      .select()
      .from(schema.attempts)
      .where(isNotNull(schema.attempts.processJson))
      .all();
    // Events from before accounts name no record either.
    for (const event of handle.db.select().from(schema.events).all()) {
      const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
      if (!event.type.startsWith('harness_run.')) continue;
      delete payload['harnessRunId'];
      handle.db
        .update(schema.events)
        .set({ payloadJson: JSON.stringify(payload) })
        .where(eq(schema.events.seq, event.seq))
        .run();
    }
    const recorded = JSON.parse(left?.processJson ?? '{}') as Record<string, unknown>;
    expect(recorded['harnessRunId']).toBeDefined();
    delete recorded['harnessRunId'];
    handle.db
      .update(schema.attempts)
      .set({ processJson: JSON.stringify(recorded) })
      .where(eq(schema.attempts.id, left?.id ?? ''))
      .run();
    handle.close();

    const after = await startRuntime(home);
    killGroupsOnFinish(after);
    expect((await waitForJob(after, job.id, (j) => j.status !== 'active', 60_000)).status).toBe(
      'completed',
    );
    const [account, ...others] = await json<{ id: string }[]>(
      after.request('/v1/harness-accounts'),
    );
    expect(others).toEqual([]);
    const used = await json<{ runs: unknown[] }>(after.request(`/v1/jobs/${job.id}/usage`));
    expect(used.runs).toMatchObject([
      { role: 'developer', accountId: account?.id, state: 'finished', usage },
      { role: 'reviewer', accountId: account?.id, state: 'finished' },
    ]);
    // The four proposal Stages ran before accounts: their usage is unknown, never zero.
    for (const scope of [
      ['job', job.id],
      ['project', 'demo'],
      ['account', account?.id ?? ''],
    ] as const) {
      const set = await home.cli(['budget', 'set', ...scope, 'tokens', '--soft', '1000000']);
      expect(set.code, set.stderr).toBe(0);
    }
    const budgets = await json<{ used: unknown; incomplete: boolean }[]>(
      after.request('/v1/budgets'),
    );
    // The developer's 10 are known; the reviewer's usage isn't scripted.
    const expected = { used: { known: 10, unknownRuns: 5 }, incomplete: true };
    expect(budgets).toMatchObject([expected, expected, expected]);
    const attempts = await json<{ usage: unknown }[]>(after.request(`/v1/jobs/${job.id}/attempts`));
    expect(attempts[0]).toMatchObject({ usage });
  });
});
