/** Which Tasks a rebuild affects, and what a decision must name (ADR-0089). Pure. */
import {
  affectedTasks,
  namesRebuild,
  rebuildHeads,
  type RebuildPreview,
  type RebuildTask,
} from '@factory/domain';
import { describe, expect, it } from 'vitest';

function task(id: string, over: Partial<RebuildTask> = {}): RebuildTask {
  return { id, kind: 'plan', repositoryId: 'api', state: 'approved', dependsOn: [], ...over };
}

describe('affectedTasks', () => {
  it('takes every dependent and the Integration Tasks, and leaves the rest alone', () => {
    const tasks = [
      task('a'),
      task('b', { dependsOn: ['a'], state: 'blocked' }),
      task('web', { dependsOn: ['b'], repositoryId: 'web' }),
      task('other'),
      task('docs', { repositoryId: 'docs' }),
      task('int-api', { kind: 'integration' }),
      task('int-web', { kind: 'integration', repositoryId: 'web', state: 'ready' }),
      task('int-docs', { kind: 'integration', repositoryId: 'docs' }),
    ];
    expect(affectedTasks(tasks, new Set(['a']))).toEqual([
      { id: 'a', why: 'contains' },
      { id: 'b', why: 'depends_on' },
      { id: 'web', why: 'depends_on' },
      { id: 'int-api', why: 'integrates' },
      { id: 'int-web', why: 'integrates' },
    ]);
  });

  it('leaves out Tasks with nothing to rebuild', () => {
    const tasks = [
      task('a'),
      task('waiting', { dependsOn: ['a'], state: 'pending' }),
      task('failed', { dependsOn: ['a'], state: 'failed' }),
      task('cancelled', { dependsOn: ['a'], state: 'cancelled' }),
    ];
    expect(affectedTasks(tasks, new Set(['a']))).toEqual([{ id: 'a', why: 'contains' }]);
  });

  it('takes only the Integration Task when no Plan Task has the secret', () => {
    const tasks = [task('a'), task('int', { kind: 'integration', state: 'blocked' })];
    expect(affectedTasks(tasks, new Set(['int']))).toEqual([{ id: 'int', why: 'contains' }]);
  });
});

describe('namesRebuild', () => {
  const sha = 'a'.repeat(40);
  const shown = (taskId: string, headSha: string | null) => ({
    ...{ taskId, key: taskId, repositoryId: 'api', headSha },
    why: 'contains' as const,
  });
  const preview: RebuildPreview = {
    finding: 'github_token in a.txt:1',
    tasks: [shown('a', sha), shown('b', null)],
    branches: [],
  };

  it('accepts exactly the Tasks and heads that were shown', () => {
    expect(rebuildHeads(preview)).toEqual({ a: sha, b: 'none' });
    expect(namesRebuild(preview, { b: 'none', a: sha })).toBe(true);
    expect(namesRebuild(preview, { a: sha })).toBe(false);
    expect(namesRebuild(preview, { a: sha, b: sha })).toBe(false);
    expect(namesRebuild(preview, { a: sha, b: 'none', c: 'none' })).toBe(false);
  });
});
