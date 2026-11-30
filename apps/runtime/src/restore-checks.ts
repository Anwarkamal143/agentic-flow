/**
 * The read-only checks of restored Jobs (ADR-0099): for the report a human
 * reviews before the hold is released, and again before each Job is resumed.
 * They compare the records with the Artifact files, the Factory Clones and
 * GitHub. Nothing is fetched, adopted or written. A `change` is something the
 * Job can go on from by its own rules. A `problem` stops its resume, and so
 * does anything that can't be read: the factory never guesses.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { neededCommits } from '@factory/backup';
import { schema, type FactoryDb } from '@factory/db';
import {
  integrationBranch,
  JobStatusSchema,
  TERMINAL_JOB_STATUSES,
  type RestoredJobCheck,
  type RestoreReport,
} from '@factory/domain';
import { missingCommits, remoteBranches } from '@factory/git';
import { describeGitHubFailure, type GitHubPort } from '@factory/github';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { sha256 } from './artifacts.js';
import { coordinatesOf, label } from './merge-approval.js';
import { githubRemoteUrl } from './pull-request.js';
import { readJobState } from './engine.js';
import { latestStageRun } from './replan.js';
import { repositoriesOf } from './plans.js';
import { pausedByRestore } from './restore-hold.js';

export interface RestoreCheckDeps {
  db: FactoryDb;
  github: Pick<GitHubPort, 'getPullRequest' | 'findPullRequestByHead'>;
  homeRoot: string;
}

type JobRow = typeof schema.jobs.$inferSelect;
type RepositoryRow = typeof schema.repositories.$inferSelect;
type PullRequestRow = typeof schema.pullRequests.$inferSelect;

/** The factory's branches on a Repository's remote, or why they can't be read. */
type Remote =
  | { kind: 'none' }
  | { kind: 'read'; branches: Map<string, string> }
  | { kind: 'failed'; why: string };

/** Checks every Job and Repository. */
export async function checkRestored(
  deps: RestoreCheckDeps,
): Promise<Pick<RestoreReport, 'jobs' | 'repositories'>> {
  const { db } = deps;
  const remotes = new Map<string, Remote>();
  const repositories: RestoreReport['repositories'] = [];
  const rows = db.select().from(schema.jobs).orderBy(asc(schema.jobs.createdAt)).all();
  const known = new Set(rows.map((j) => j.id));
  for (const repo of db.select().from(schema.repositories).all()) {
    const remote = await readRemote(repo);
    remotes.set(repo.id, remote);
    const unknown =
      remote.kind === 'read'
        ? [...remote.branches].filter(([branch]) => !known.has(branch.split('/')[1] ?? ''))
        : [];
    repositories.push({
      repositoryId: repo.id,
      name: repo.name,
      changes: unknown.map(
        ([branch, sha]) => `${branch} (${sha}) belongs to a Job that isn't in the backup`,
      ),
      problems: remote.kind === 'failed' ? [remote.why] : [],
    });
  }
  const jobs: RestoredJobCheck[] = [];
  for (const job of rows) {
    const checked = await checkWith(deps, job, remotes);
    // A finished Job is listed only when there is something to say about it.
    const quiet =
      checked.changes.length + checked.problems.length + checked.lostWorktrees.length === 0;
    if (!isFinished(job) || !quiet) jobs.push(checked);
  }
  return { jobs, repositories };
}

/** Checks one Job again, right before it is resumed. */
export async function checkRestoredJob(
  deps: RestoreCheckDeps,
  jobId: string,
): Promise<RestoredJobCheck> {
  const { job } = readJobState(deps.db, jobId);
  const remotes = new Map<string, Remote>();
  for (const repo of repositoriesOfJob(deps.db, job)) {
    remotes.set(repo.id, await readRemote(repo));
  }
  return checkWith(deps, job, remotes);
}

/** The Job's Repositories; every one of its Project's while triage has yet to choose (ADR-0067). */
function repositoriesOfJob(db: FactoryDb, job: JobRow): RepositoryRow[] {
  const ids = repositoriesOf(db, job.id).map((r) => r.id);
  return db
    .select()
    .from(schema.repositories)
    .where(
      ids.length === 0
        ? eq(schema.repositories.projectId, job.projectId)
        : inArray(schema.repositories.id, ids),
    )
    .all();
}

async function readRemote(repo: RepositoryRow): Promise<Remote> {
  if (repo.githubOwner === null || repo.githubName === null) return { kind: 'none' };
  const url = githubRemoteUrl({ owner: repo.githubOwner, name: repo.githubName });
  try {
    return { kind: 'read', branches: await remoteBranches(repo.clonePath, url, 'factory/*') };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { kind: 'failed', why: `the branches of ${repo.name} can't be checked: ${why}` };
  }
}

async function checkWith(
  deps: RestoreCheckDeps,
  job: JobRow,
  remotes: ReadonlyMap<string, Remote>,
): Promise<RestoredJobCheck> {
  const { db } = deps;
  const result: RestoredJobCheck = {
    jobId: job.id,
    title: job.title,
    status: job.status,
    paused: pausedByRestore(db, job.id) !== null,
    changes: [],
    problems: [...artifactProblems(deps, job.id), ...(await commitProblems(db, job.id))],
    lostWorktrees: db
      .select({ path: schema.worktrees.path })
      .from(schema.worktrees)
      .where(and(eq(schema.worktrees.jobId, job.id), eq(schema.worktrees.state, 'lost')))
      .all()
      .map((w) => w.path),
    unknownUsageRuns: db
      .select({ id: schema.harnessRuns.id })
      .from(schema.harnessRuns)
      .where(and(eq(schema.harnessRuns.jobId, job.id), eq(schema.harnessRuns.usageTag, 'unknown')))
      .all().length,
  };
  for (const repo of repositoriesOfJob(db, job)) {
    await checkRemote(
      deps,
      { job, repo, remote: remotes.get(repo.id) ?? { kind: 'none' } },
      result,
    );
  }
  return result;
}

function artifactProblems(deps: RestoreCheckDeps, jobId: string): string[] {
  return (
    deps.db
      .select({ artifact: schema.artifacts })
      .from(schema.artifacts)
      .leftJoin(
        schema.artifactRemovals,
        eq(schema.artifactRemovals.artifactId, schema.artifacts.id),
      )
      // What retention deleted is explained already.
      .where(and(eq(schema.artifacts.jobId, jobId), isNull(schema.artifactRemovals.artifactId)))
      .all()
      .flatMap(({ artifact }) => {
        const named = `Artifact ${artifact.id} (${artifact.kind})`;
        try {
          const bytes = readFileSync(join(deps.homeRoot, artifact.path));
          return `sha256:${sha256(bytes)}` === artifact.contentHash
            ? []
            : [`${named} does not match its hash`];
        } catch {
          return [`${named} has no readable content`];
        }
      })
  );
}

async function commitProblems(db: FactoryDb, jobId: string): Promise<string[]> {
  const problems: string[] = [];
  const needed = neededCommits(db, jobId);
  for (const { id, name, clonePath } of db.select().from(schema.repositories).all()) {
    try {
      const missing = await missingCommits(clonePath, [...(needed.get(id)?.required ?? [])]);
      problems.push(...missing.map((sha) => `commit ${sha} is missing from ${name}`));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      problems.push(`the commits of ${name} can't be checked: ${why}`);
    }
  }
  return problems;
}

/** Compares what the Job published to one Repository with what is there now. */
async function checkRemote(
  deps: RestoreCheckDeps,
  at: { job: JobRow; repo: RepositoryRow; remote: Remote },
  result: RestoredJobCheck,
): Promise<void> {
  const { job, repo, remote } = at;
  if (remote.kind === 'none') return;
  if (remote.kind === 'failed') {
    if (!isFinished(job)) result.problems.push(remote.why);
    return;
  }
  // What differs about a finished Job stops nothing: it can't be resumed.
  const differs = isFinished(job) ? result.changes : result.problems;
  const published = deps.db
    .select()
    .from(schema.pullRequests)
    .where(
      and(eq(schema.pullRequests.jobId, job.id), eq(schema.pullRequests.repositoryId, repo.id)),
    )
    .all();
  for (const [branch, sha] of remote.branches) {
    if (!branch.startsWith(`factory/${job.id}/`)) continue;
    const pr = published.find((p) => p.headBranch === branch);
    if (pr === undefined) {
      differs.push(`${branch} is on GitHub at ${sha}, but the backup has no pull request for it`);
    } else if (sha !== pr.pushedSha) {
      differs.push(
        `${branch} is at ${sha} on GitHub, not at ${pr.pushedSha}, the last commit this factory knows it pushed. It is never adopted automatically, whoever made it`,
      );
    }
  }
  const current = published.filter((p) => p.replacedById === null);
  for (const pr of current) {
    if (pr.state !== 'merged') {
      await checkPullRequest(deps, { job, pr, branches: remote.branches }, result);
    }
  }
  if (current.length > 0 || isFinished(job)) return;
  const found = await deps.github.findPullRequestByHead(
    coordinatesOf({ owner: repo.githubOwner ?? '', name: repo.githubName ?? '' }),
    integrationBranch(job.id),
  );
  if (!found.ok) {
    result.problems.push(
      `the pull requests of ${repo.name} can't be checked: ${describeGitHubFailure(found.failure)}`,
    );
  } else if (found.value !== null) {
    result.problems.push(
      `pull request ${found.value.htmlUrl} exists, but the backup doesn't have it`,
    );
  }
}

async function checkPullRequest(
  deps: RestoreCheckDeps,
  at: { job: JobRow; pr: PullRequestRow; branches: ReadonlyMap<string, string> },
  result: RestoredJobCheck,
): Promise<void> {
  const { job, pr, branches } = at;
  const differs = isFinished(job) ? result.changes : result.problems;
  const read = await deps.github.getPullRequest(coordinatesOf(pr), pr.number);
  if (!read.ok) {
    differs.push(`${label(pr)} can't be checked: ${describeGitHubFailure(read.failure)}`);
    return;
  }
  if (read.notModified) throw new Error('a read without an ETag answered 304');
  const now = read.value;
  const state = now.merged ? 'merged' : now.state;
  const branch = branches.get(pr.headBranch);
  // The branch's own difference is reported already.
  if (now.head.sha !== pr.pushedSha && branch === pr.pushedSha) {
    differs.push(`${label(pr)} has the head ${now.head.sha}, not ${pr.pushedSha}`);
  } else if (now.merged && now.head.sha !== pr.pushedSha && branch === undefined) {
    differs.push(`${label(pr)} was merged at ${now.head.sha}, not at ${pr.pushedSha}`);
  }
  if (branch === undefined && !now.merged) {
    differs.push(`${pr.headBranch}, the branch of ${label(pr)}, is gone from GitHub`);
  }
  if (state === pr.state) return;
  const change = `${label(pr)} is ${state}; in the backup it is ${pr.state}`;
  // Only a Job that waits for its merge reads the new state before it does anything else.
  if (waitsForMerge(deps.db, job.id)) result.changes.push(change);
  else differs.push(`${change}, and the Job is at another Stage`);
}

function waitsForMerge(db: FactoryDb, jobId: string): boolean {
  const state = readJobState(db, jobId);
  return (
    latestStageRun(state, 'merge_approval')?.state === 'waiting_human' ||
    ['queued', 'running', 'waiting_human'].includes(latestStageRun(state, 'merge')?.state ?? '')
  );
}

function isFinished(job: JobRow): boolean {
  return TERMINAL_JOB_STATUSES.includes(JobStatusSchema.parse(job.status));
}
