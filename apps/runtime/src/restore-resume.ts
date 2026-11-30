/**
 * Resuming one restored Job (ADR-0083, ADR-0100). Its records, commits and
 * what it published are checked again first. Any problem is kept as the Job's
 * recovery Blocker, and it stays paused: newer remote commits are never adopted.
 * Then each lost Worktree its work goes on in is made again, only from a commit
 * the factory itself recorded. Nothing else starts here, and no other Job changes.
 */
import { appendEvent, schema, type FactoryDb } from '@factory/db';
import {
  AttemptCauseSchema,
  type RestoreBlocker,
  type ResumedWorktree,
  type ResumeJobInput,
} from '@factory/domain';
import { recreateWorktree } from '@factory/git';
import { and, desc, eq, isNotNull, ne, notInArray } from 'drizzle-orm';
import { FACTORY_MADE, latestAttempt } from './attempt-plan.js';
import { recordAudit } from './audit.js';
import { changeJob, readJobState, stepWorktree } from './engine.js';
import { ApiFailure } from './errors.js';
import { passedAttemptOf } from './base-change.js';
import { checkRestoredJob, type RestoreCheckDeps } from './restore-checks.js';
import { endPause, pausedByRestore } from './restore-hold.js';
import { requireWorktree, type WorktreeRow } from './worktree.js';

type TaskRow = typeof schema.tasks.$inferSelect;

/** What the Integration Task's next Attempt redoes, when the factory's own was cut short. */
type Redo = Partial<Pick<TaskRow, 'baseMergeRequested' | 'foreignHeadSha'>>;

interface LostWorktree {
  task: TaskRow;
  worktree: WorktreeRow;
  clonePath: string;
  /** The newest commit the factory recorded in it, or else its base. */
  commit: string;
  redo: Redo;
}

export class RestoredJobs {
  private readonly resuming = new Set<string>();

  constructor(private readonly deps: RestoreCheckDeps & { onCommit: () => void }) {}

  isPaused(jobId: string): boolean {
    return pausedByRestore(this.deps.db, jobId) !== null;
  }

  /** Resumes a paused Job. Returns the Worktrees it made again. */
  async resume(jobId: string, input: ResumeJobInput, actor: string): Promise<ResumedWorktree[]> {
    if (this.resuming.has(jobId)) {
      throw new ApiFailure(409, 'resume_running', `Job ${jobId} is already being resumed`);
    }
    this.resuming.add(jobId);
    try {
      return await this.resumeOnce(jobId, input, actor);
    } finally {
      this.resuming.delete(jobId);
    }
  }

  private async resumeOnce(
    jobId: string,
    { expectedVersion }: ResumeJobInput,
    actor: string,
  ): Promise<ResumedWorktree[]> {
    const { db } = this.deps;
    const { job } = readJobState(db, jobId);
    const paused = pausedByRestore(db, jobId);
    if (paused === null) {
      throw new ApiFailure(409, 'job_not_held', `Job ${jobId} is not paused`);
    }
    if (job.version !== expectedVersion) {
      throw new ApiFailure(
        409,
        'version_conflict',
        `Job ${jobId} is at version ${String(job.version)}, not ${String(expectedVersion)}`,
      );
    }
    const op = { jobId, expectedVersion, actor, whilePaused: true } as const;
    const { problems } = await checkRestoredJob(this.deps, jobId);
    if (problems.length > 0) {
      this.block(op, problems);
      throw new ApiFailure(
        409,
        'restore_blocked',
        `Job ${jobId} stays paused: ${problems.join('; ')}. Fix it and resume again, or cancel the Job`,
      );
    }

    const made: (LostWorktree & Pick<ResumedWorktree, 'kept'>)[] = [];
    for (const lost of lostWorktrees(db, jobId)) {
      const { worktree, clonePath, commit } = lost;
      // One for each restore: a Worktree can be lost again, with other commits.
      const keptRef = `refs/factory/unrecorded/${paused.restoreId}/${worktree.id}`;
      const kept = await recreateWorktree({
        ...{ repo: clonePath, path: worktree.path, branch: worktree.branch, sha: commit, keptRef },
      });
      made.push({ ...lost, kept: kept === undefined ? null : { ref: keptRef, commit: kept } });
    }

    const resumed: ResumedWorktree[] = made.map(({ worktree, commit, kept }) => ({
      ...{ path: worktree.path, commit, kept },
    }));
    changeJob(db, op, (tx) => {
      if (pausedByRestore(tx, jobId) === null) {
        throw new ApiFailure(409, 'job_not_held', `Job ${jobId} is not paused`);
      }
      for (const { task, worktree, commit, redo, kept } of made) {
        const row = requireWorktree(tx, worktree.id);
        stepWorktree(tx, { jobId, actor }, row, 'lost', 'preserved', { commit, kept });
        tx.update(schema.worktrees)
          .set({ recreatedAt: new Date().toISOString() })
          .where(eq(schema.worktrees.id, worktree.id))
          .run();
        if (Object.keys(redo).length > 0) {
          tx.update(schema.tasks).set(redo).where(eq(schema.tasks.id, task.id)).run();
        }
      }
      endPause(tx, jobId, 'resumed');
      const auditId = recordAudit(tx, {
        ...{ actor, action: 'job.resumed_after_restore', target: `job:${jobId}`, jobId },
        ...{ before: { paused: true }, after: { paused: false, worktrees: resumed } },
      });
      appendEvent(tx, {
        ...{ entityKind: 'job', entityId: jobId, jobId, type: 'job.resumed_after_restore' },
        ...{ actor, payload: { auditId, worktrees: resumed } },
      });
    });
    this.deps.onCommit();
    return resumed;
  }

  /** Keeps the problems as the Job's recovery Blocker, until it is resumed or cancelled. */
  private block(op: Parameters<typeof changeJob>[1], problems: string[]): void {
    const blocker: RestoreBlocker = {
      kind: 'recovery',
      problems,
      checkedAt: new Date().toISOString(),
    };
    changeJob(this.deps.db, op, (tx) => {
      const { restoredJobs } = schema;
      tx.update(restoredJobs)
        .set({ blockerJson: JSON.stringify(blocker) })
        .where(and(eq(restoredJobs.jobId, op.jobId), eq(restoredJobs.state, 'paused')))
        .run();
      appendEvent(tx, {
        ...{ entityKind: 'job', entityId: op.jobId, jobId: op.jobId, actor: op.actor },
        ...{ type: 'job.restore_blocked', payload: { blocker } },
      });
    });
    this.deps.onCommit();
  }
}

/**
 * The lost Worktrees the Job's next Attempts go on in. Left out are those of
 * finished Tasks, of approved Plan Tasks (their work is done), of a Task being
 * rebuilt (it never goes on from its old work, ADR-0089), and of an interrupted
 * first merge, which is made again in a new one.
 */
function lostWorktrees(db: FactoryDb, jobId: string): LostWorktree[] {
  const tasks = db
    .select({ task: schema.tasks, clonePath: schema.repositories.clonePath })
    .from(schema.tasks)
    .innerJoin(schema.repositories, eq(schema.repositories.id, schema.tasks.repositoryId))
    .where(
      and(
        eq(schema.tasks.jobId, jobId),
        notInArray(schema.tasks.state, ['cancelled', 'failed', 'integrated']),
      ),
    )
    .all()
    .filter(({ task: t }) => t.rebuildApprovalId === null)
    .filter(({ task: t }) => t.kind === 'integration' || t.state !== 'approved');
  return tasks.flatMap(({ task, clonePath }): LostWorktree[] => {
    const latest = latestAttempt(db, task.id);
    if (latest === undefined || mergesAgain(db, latest)) return [];
    const worktree = requireWorktree(db, latest.worktreeId);
    if (worktree.state !== 'lost') return [];
    const recorded = db
      .select({ headSha: schema.attempts.headSha })
      .from(schema.attempts)
      .where(
        and(
          eq(schema.attempts.worktreeId, worktree.id),
          isNotNull(schema.attempts.headSha),
          ne(schema.attempts.state, 'invalidated'),
        ),
      )
      .orderBy(desc(schema.attempts.n))
      .get()?.headSha;
    const commit = recorded ?? worktree.baseSha;
    return [{ task, worktree, clonePath, commit, redo: redoOf(db, task, latest) }];
  });
}

type AttemptRow = NonNullable<ReturnType<typeof latestAttempt>>;

/** The factory's own Attempt, cut short before it recorded its head: that head isn't known. */
function unrecorded(attempt: AttemptRow): boolean {
  return (
    attempt.state === 'interrupted' &&
    attempt.headSha === null &&
    FACTORY_MADE.has(AttemptCauseSchema.parse(attempt.cause))
  );
}

/**
 * Whether the next Attempt must merge the Task Branches again: the interrupted
 * one recorded no head and its Worktree is lost. Verifying its base instead
 * would pass without any of their work.
 */
export function mergesAgain(db: FactoryDb, previous: AttemptRow): boolean {
  return (
    unrecorded(previous) &&
    (previous.cause === 'merge' || previous.cause === 'rebuild_merge') &&
    requireWorktree(db, previous.worktreeId).state === 'lost'
  );
}

/** A base merge-in or foreign push that recorded no head starts again from the approved one. */
function redoOf(db: FactoryDb, task: TaskRow, latest: AttemptRow): Redo {
  if (!unrecorded(latest)) return {};
  if (latest.cause === 'base_merge') return { baseMergeRequested: true };
  const approved = passedAttemptOf(db, task.id);
  // The branch on GitHub was just checked to be at the last pushed head: it is read again.
  return latest.cause === 'foreign_push' && approved !== undefined
    ? { foreignHeadSha: approved.headSha }
    : {};
}
