/**
 * Rebuilding work whose commits hold a secret (ADR-0080, ADR-0089): which
 * Tasks a rebuild affects, what the human is shown, and what a decision must
 * name. Pure.
 */
import { z } from 'zod';
import type { TaskState } from './execution.js';

/**
 * `contains`: its head holds a matched commit. `depends_on`: it depends on an
 * affected Task. `integrates`: it integrates one.
 */
export const RebuildReasonSchema = z.enum(['contains', 'depends_on', 'integrates']);
export type RebuildReason = z.infer<typeof RebuildReasonSchema>;

/** {@link RebuildReason} in words. */
export const REBUILD_REASONS: Readonly<Record<RebuildReason, string>> = {
  contains: 'its commits hold the secret',
  depends_on: 'it depends on an affected Task',
  integrates: 'it integrates an affected Task',
};

/** What a rebuild undoes, as it was when the Inbox Item last changed. */
export const RebuildPreviewSchema = z.object({
  /** The redacted Finding: rules and places. It is all a new Attempt is told. */
  finding: z.string(),
  tasks: z.array(
    z.object({
      taskId: z.string(),
      key: z.string(),
      repositoryId: z.string(),
      /** The head that is set aside; `null` when the Task has none yet. */
      headSha: z.string().nullable(),
      why: RebuildReasonSchema,
    }),
  ),
  /** The unpublished Integration Branches that are built again. */
  branches: z.array(
    z.object({ repositoryId: z.string(), branch: z.string(), headSha: z.string().nullable() }),
  ),
});
export type RebuildPreview = z.infer<typeof RebuildPreviewSchema>;

/** A decision's heads by Task id: a SHA, or `none` for a Task without one. */
export const RebuildHeadsSchema = z.record(z.string(), z.string().regex(/^(?:none|[0-9a-f]{40})$/));
export type RebuildHeads = z.infer<typeof RebuildHeadsSchema>;

/** The heads a decision on `preview` must name. */
export function rebuildHeads(preview: RebuildPreview): RebuildHeads {
  return Object.fromEntries(preview.tasks.map((t) => [t.taskId, t.headSha ?? 'none']));
}

/** Whether `heads` names exactly what `preview` shows. */
export function namesRebuild(preview: RebuildPreview, heads: RebuildHeads): boolean {
  const shown = rebuildHeads(preview);
  const ids = Object.keys(shown);
  return ids.length === Object.keys(heads).length && ids.every((id) => heads[id] === shown[id]);
}

export interface RebuildTask {
  id: string;
  kind: 'plan' | 'integration';
  repositoryId: string;
  state: TaskState;
  dependsOn: readonly string[];
}

/** States that hold no work to rebuild. A failed or cancelled Task stays as it ended. */
const UNAFFECTED: readonly TaskState[] = ['pending', 'failed', 'cancelled'];

/**
 * The Tasks a rebuild affects, in the order given: those whose head `contains`
 * a matched commit, then every Task that depends on one (in any Repository,
 * since it was given that work as context), then the Integration Task of each
 * affected Repository. A Task that hasn't started has nothing to rebuild.
 */
export function affectedTasks(
  tasks: readonly RebuildTask[],
  contains: ReadonlySet<string>,
): { id: string; why: RebuildReason }[] {
  const live = tasks.filter((t) => !UNAFFECTED.includes(t.state));
  const why = new Map<string, RebuildReason>();
  for (const t of live) if (contains.has(t.id)) why.set(t.id, 'contains');
  // Through every Task, so a dependent of one that hasn't started is found too.
  const reached = new Set(why.keys());
  for (let grew = true; grew;) {
    grew = false;
    for (const t of tasks) {
      if (reached.has(t.id) || !t.dependsOn.some((id) => reached.has(id))) continue;
      reached.add(t.id);
      grew = true;
      if (live.includes(t)) why.set(t.id, 'depends_on');
    }
  }
  const repositories = new Set(live.filter((t) => why.has(t.id)).map((t) => t.repositoryId));
  for (const t of live) {
    if (t.kind === 'integration' && repositories.has(t.repositoryId) && !why.has(t.id)) {
      why.set(t.id, 'integrates');
    }
  }
  return tasks.flatMap((t) => {
    const reason = why.get(t.id);
    return reason === undefined ? [] : [{ id: t.id, why: reason }];
  });
}
