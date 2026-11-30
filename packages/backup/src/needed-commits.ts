/**
 * Which commits a database needs (ADR-0097). Its work, approvals, Reviews and
 * Evidence stand on the required ones, so a backup without one fails. The
 * optional ones may exist only on GitHub, or were only looked at: the Factory
 * Clone may never have had them.
 */
import { schema, type FactoryDb } from '@factory/db';
import { eq, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';

export interface NeededCommits {
  required: Set<string>;
  optional: Set<string>;
}

const Shas = z.array(z.string());
const Commits = z.array(z.looseObject({ sha: z.string() }));

/**
 * The commits a database needs, or only those one Job's records need, by
 * Repository id. Every Repository has an entry.
 */
export function neededCommits(db: FactoryDb, jobId?: string): Map<string, NeededCommits> {
  const needed = new Map<string, NeededCommits>();
  const add = (
    kind: keyof NeededCommits,
    repositoryId: string,
    ...shas: readonly (string | null)[]
  ) => {
    for (const sha of shas)
      if (sha !== null && sha !== '') needed.get(repositoryId)?.[kind].add(sha);
  };
  // Only the columns used are named, so a backup from before a later migration can be read.
  const { repositories } = schema;
  for (const repo of db
    .select({ id: repositories.id, fetchedBaseSha: repositories.fetchedBaseSha })
    .from(repositories)
    .all()) {
    needed.set(repo.id, { required: new Set(), optional: new Set() });
    add('required', repo.id, repo.fetchedBaseSha);
  }

  const { attempts, evidence, reviews, setupRuns, tasks, verificationRuns } = schema;
  const ofJob = (column: SQLWrapper) => (jobId === undefined ? undefined : eq(column, jobId));
  const repositoryId = tasks.repositoryId;
  for (const a of db
    .select({
      repositoryId,
      baseSha: attempts.baseSha,
      headSha: attempts.headSha,
      wipCommit: attempts.wipCommit,
      commitsJson: attempts.commitsJson,
      foreignCommitsJson: attempts.foreignCommitsJson,
      droppedCommitsJson: attempts.droppedCommitsJson,
    })
    .from(attempts)
    .innerJoin(tasks, eq(tasks.id, attempts.taskId))
    .where(ofJob(tasks.jobId))
    .all()) {
    add('required', a.repositoryId, a.baseSha, a.headSha, a.wipCommit);
    add('required', a.repositoryId, ...parsed(Shas, a.commitsJson));
    add('optional', a.repositoryId, ...parsed(Commits, a.foreignCommitsJson).map((c) => c.sha));
    add('optional', a.repositoryId, ...parsed(Commits, a.droppedCommitsJson).map((c) => c.sha));
  }
  for (const table of [evidence, reviews, setupRuns, verificationRuns]) {
    for (const row of db
      .select({ headSha: table.headSha, baseSha: table.baseSha, repositoryId })
      .from(table)
      .innerJoin(attempts, eq(attempts.id, table.attemptId))
      .innerJoin(tasks, eq(tasks.id, attempts.taskId))
      .where(ofJob(tasks.jobId))
      .all()) {
      add('required', row.repositoryId, row.headSha, row.baseSha);
    }
  }
  const { worktrees, pullRequests: prs, secretScans: scans } = schema;
  for (const w of db
    .select({ repositoryId: worktrees.repositoryId, baseSha: worktrees.baseSha })
    .from(worktrees)
    .where(ofJob(worktrees.jobId))
    .all()) {
    add('required', w.repositoryId, w.baseSha);
  }
  for (const pr of db
    .select({
      repositoryId: prs.repositoryId,
      pushedSha: prs.pushedSha,
      headSha: prs.headSha,
      baseSha: prs.baseSha,
      mergeSha: prs.mergeSha,
    })
    .from(prs)
    .where(ofJob(prs.jobId))
    .all()) {
    add('required', pr.repositoryId, pr.pushedSha);
    add('optional', pr.repositoryId, pr.headSha, pr.baseSha, pr.mergeSha);
  }
  for (const t of db
    .select({
      repositoryId,
      foreignHeadSha: tasks.foreignHeadSha,
      rewriteSha: tasks.foreignRewriteApprovedSha,
    })
    .from(tasks)
    .where(ofJob(tasks.jobId))
    .all()) {
    add('optional', t.repositoryId, t.foreignHeadSha, t.rewriteSha);
  }
  for (const s of db
    .select({
      repositoryId,
      headSha: scans.headSha,
      baseSha: scans.baseSha,
      remoteBaseSha: scans.remoteBaseSha,
      commitsJson: scans.commitsJson,
    })
    .from(scans)
    .innerJoin(tasks, eq(tasks.id, scans.taskId))
    .where(ofJob(scans.jobId))
    .all()) {
    add('optional', s.repositoryId, s.headSha, s.baseSha, s.remoteBaseSha);
    add('optional', s.repositoryId, ...parsed(Commits, s.commitsJson).map((c) => c.sha));
  }
  return needed;
}

function parsed<T>(list: z.ZodType<T[]>, json: string | null): T[] {
  return json === null ? [] : list.parse(JSON.parse(json));
}
