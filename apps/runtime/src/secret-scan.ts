/**
 * The secret-scan Gate (ADR-0080, ADR-0088): reads every commit a Job adds
 * (`@factory/git`), applies the pure rules (`@factory/domain`) and records the
 * result with its event. A scan never changes a commit, a ref or a Worktree.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  addedSecrets,
  matchedCommits,
  SecretCommitSchema,
  staysMatched,
  MAX_STORED_MATCHES,
  SecretMatchSchema,
  SecretScanPurposeSchema,
  secretScanVersion,
  SecretScanStatusSchema,
  type Secret,
  type SecretMatch,
  type SecretScan,
  type SecretScanPurpose,
  type SecretReach,
} from '@factory/domain';
import { fetchRemote, isAncestor, readAddedCommits, resolveCommit } from '@factory/git';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { withCloneLock } from './clone-lock.js';
import { newId } from './ids.js';
import { latestArtifact } from './plan-approval.js';

const ACTOR = 'system:secret-scan';

type RepositoryRow = typeof schema.repositories.$inferSelect;

export interface SecretScanDeps {
  db: FactoryDb;
  /** The secret values redaction knows. They are matched, and never stored. */
  knownSecrets: () => readonly Secret[];
  onCommit: () => void;
  log: (message: string) => void;
}

export interface SecretScanInput {
  jobId: string;
  taskId: string;
  attemptId: string | null;
  purpose: SecretScanPurpose;
  repositoryId: string;
  headSha: string;
  baseSha: string;
}

/**
 * Fetches the Repository's default branch and records its head, which the
 * secret scan leaves out from then on. Returns it; `undefined` when the clone
 * has no such branch. Call under the clone's setup lock.
 */
export async function fetchBase(
  db: FactoryDb,
  repo: Pick<RepositoryRow, 'id' | 'clonePath' | 'defaultBranch'>,
): Promise<string | undefined> {
  await fetchRemote(repo.clonePath);
  const sha =
    (await resolveCommit(repo.clonePath, `refs/remotes/origin/${repo.defaultBranch}`)) ??
    (await resolveCommit(repo.clonePath, `refs/heads/${repo.defaultBranch}`));
  if (sha !== undefined) recordBase(db, repo.id, sha);
  return sha;
}

/** {@link fetchBase} under the clone's setup lock, for a caller that doesn't hold it. */
export function refreshBase(
  db: FactoryDb,
  repo: Pick<RepositoryRow, 'id' | 'clonePath' | 'defaultBranch'>,
): Promise<string | undefined> {
  return withCloneLock(repo.clonePath, () => fetchBase(db, repo));
}

/** Records a new fetched base with its event: it decides what the Gate leaves out. */
function recordBase(db: FactoryDb, repositoryId: string, sha: string): void {
  const { repositories } = schema;
  db.transaction(
    (tx) => {
      const before = tx
        .select({ sha: repositories.fetchedBaseSha })
        .from(repositories)
        .where(eq(repositories.id, repositoryId))
        .get();
      if (before === undefined || before.sha === sha) return;
      tx.update(repositories)
        .set({ fetchedBaseSha: sha })
        .where(eq(repositories.id, repositoryId))
        .run();
      appendEvent(tx, {
        entityKind: 'repository',
        entityId: repositoryId,
        type: 'repository.base_fetched',
        actor: ACTOR,
        payload: { from: before.sha, to: sha },
      });
    },
    { behavior: 'immediate' },
  );
}

/**
 * Scans every commit in `headSha` that is not in the fetched base, and records
 * the result. A scan that can't read everything is `failed`, never `passed`.
 */
export async function scanForSecrets(
  deps: SecretScanDeps,
  input: SecretScanInput,
): Promise<SecretScan> {
  const { matches, remoteBaseSha, rulesVersion, error } = await findSecrets(
    deps,
    input.repositoryId,
    input.headSha,
  );
  const scan: SecretScan = {
    id: newId('scan'),
    ...{ jobId: input.jobId, taskId: input.taskId, attemptId: input.attemptId },
    purpose: input.purpose,
    headSha: input.headSha,
    baseSha: input.baseSha,
    remoteBaseSha,
    rulesVersion,
    // A match is certain even when the rest couldn't be read.
    status: matches.length > 0 ? 'found' : error === null ? 'passed' : 'failed',
    matches: matches.slice(0, MAX_STORED_MATCHES),
    commits: matchedCommits(matches),
    matchCount: matches.length,
    error,
    createdAt: new Date().toISOString(),
  };
  deps.db.transaction(
    (tx) => {
      const { matches: stored, commits, ...row } = scan;
      // The commits stay in the row: there can be any number of them.
      const event = { ...row, matches: stored };
      tx.insert(schema.secretScans)
        .values({
          ...row,
          matchesJson: JSON.stringify(stored),
          commitsJson: JSON.stringify(commits),
        })
        .run();
      appendEvent(tx, {
        entityKind: 'task',
        entityId: scan.taskId,
        jobId: scan.jobId,
        type: 'secret_scan.recorded',
        actor: ACTOR,
        payload: { ...event },
      });
    },
    { behavior: 'immediate' },
  );
  deps.onCommit();
  return scan;
}

/**
 * Every secret in the commits `headSha` adds to the fetched base, and why the
 * search stopped, if it did. Records nothing.
 */
export async function findSecrets(
  deps: Pick<SecretScanDeps, 'db' | 'knownSecrets'>,
  repositoryId: string,
  headSha: string,
): Promise<{
  matches: SecretMatch[];
  remoteBaseSha: string | null;
  rulesVersion: string;
  error: string | null;
}> {
  const known = [...deps.knownSecrets()];
  const matches: SecretMatch[] = [];
  let remoteBaseSha: string | null = null;
  let error: string | null = null;
  try {
    const repo = deps.db
      .select()
      .from(schema.repositories)
      .where(eq(schema.repositories.id, repositoryId))
      .get();
    if (repo === undefined) throw new Error(`no Repository ${repositoryId}`);
    // A Job from before this Gate may not have fetched since.
    remoteBaseSha = repo.fetchedBaseSha ?? (await refreshBase(deps.db, repo)) ?? null;
    if (remoteBaseSha === null) {
      throw new Error(`the Factory Clone has no ${repo.defaultBranch} to leave out`);
    }
    const earlier = earlierCommits(deps.db, repositoryId);
    for await (const commit of readAddedCommits(repo.clonePath, headSha, remoteBaseSha)) {
      const before = matches.length;
      const at = (rule: string, rest: Omit<SecretMatch, 'rule' | 'commit'>) =>
        matches.push({ rule, commit: commit.sha, ...rest });
      for (const { rule } of addedSecrets(commit.raw, [], known)) {
        at(rule, { where: 'message', path: null, line: null });
      }
      for (const file of commit.files) {
        const inName = file.parents.length === 0 ? addedSecrets(file.path, [], known) : [];
        for (const { rule } of inName) at(rule, { where: 'file_name', path: null, line: null });
        for (const { rule, line } of addedSecrets(file.content, file.parents, known)) {
          // A path that holds a secret itself is never shown.
          const path = addedSecrets(file.path, [], known).length === 0 ? file.path : null;
          at(rule, { where: 'file', path, line });
        }
      }
      const rule = earlier.get(commit.sha);
      if (matches.length === before && rule !== undefined) {
        at(rule, { where: 'earlier', path: null, line: null });
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return { matches, remoteBaseSha, rulesVersion: secretScanVersion(known), error };
}

/** The Repository's commits that {@link staysMatched} keeps, with their rules. */
function earlierCommits(db: FactoryDb, repositoryId: string): Map<string, string> {
  const { secretScans, tasks } = schema;
  const rows = db
    .select({ commits: secretScans.commitsJson })
    .from(secretScans)
    .innerJoin(tasks, eq(tasks.id, secretScans.taskId))
    .where(and(eq(tasks.repositoryId, repositoryId), eq(secretScans.status, 'found')))
    .all();
  const commits = rows.flatMap((r) => z.array(SecretCommitSchema).parse(JSON.parse(r.commits)));
  return new Map(commits.filter(staysMatched).map((c) => [c.sha, c.rule]));
}

/**
 * Whether `attemptId` has a passed scan of exactly `at` with the rules in
 * force now: a condition of every approval, checked in its transaction.
 */
export function hasPassedScan(
  tx: Tx | FactoryDb,
  attemptId: string,
  at: { headSha: string; baseSha: string },
  known: readonly Secret[],
): boolean {
  const { secretScans } = schema;
  const latest = tx
    .select({ status: secretScans.status, rulesVersion: secretScans.rulesVersion })
    .from(secretScans)
    .where(
      and(
        eq(secretScans.attemptId, attemptId),
        eq(secretScans.headSha, at.headSha),
        eq(secretScans.baseSha, at.baseSha),
      ),
    )
    .orderBy(sql`"secret_scans"."rowid" desc`)
    .get();
  return latest?.status === 'passed' && latest.rulesVersion === secretScanVersion(known);
}

/** The Job's scans, oldest first. */
export function secretScansOf(db: FactoryDb, jobId: string): SecretScan[] {
  return db
    .select()
    .from(schema.secretScans)
    .where(eq(schema.secretScans.jobId, jobId))
    .orderBy(asc(sql`"secret_scans"."rowid"`))
    .all()
    .map(toSecretScan);
}

/** The newest scan of `headSha` made for `taskId`, if any. */
export function latestScanOf(
  db: FactoryDb,
  taskId: string,
  headSha: string,
): SecretScan | undefined {
  const { secretScans } = schema;
  const row = db
    .select()
    .from(secretScans)
    .where(and(eq(secretScans.taskId, taskId), eq(secretScans.headSha, headSha)))
    .orderBy(sql`"secret_scans"."rowid" desc`)
    .get();
  return row === undefined ? undefined : toSecretScan(row);
}

function toSecretScan(stored: typeof schema.secretScans.$inferSelect): SecretScan {
  const { matchesJson, commitsJson, ...row } = stored;
  return {
    ...row,
    purpose: SecretScanPurposeSchema.parse(row.purpose),
    status: SecretScanStatusSchema.parse(row.status),
    matches: z.array(SecretMatchSchema).parse(JSON.parse(matchesJson)),
    commits: z.array(SecretCommitSchema).parse(JSON.parse(commitsJson)),
  };
}

/**
 * How far the commits `scan` matched got (it decides the Blocker's options):
 * `pushed` when a head the factory knows to be on the remote holds one of
 * them, `approved` when an approved Task's head does, else `unapproved`.
 */
export async function secretReachOf(
  db: FactoryDb,
  scan: Pick<SecretScan, 'jobId' | 'commits'>,
  repositoryId: string,
  /** A head known to be on the remote that no pull request row names yet (a foreign push). */
  published: readonly string[] = [],
): Promise<SecretReach> {
  const repo = db
    .select({ clonePath: schema.repositories.clonePath })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, repositoryId))
    .get();
  if (repo === undefined) throw new Error(`no Repository ${repositoryId}`);
  const commits = scan.commits.map((c) => c.sha);
  const holds = async (head: string) => {
    if ((await resolveCommit(repo.clonePath, head)) === undefined) return false;
    for (const commit of commits) {
      if (await isAncestor(repo.clonePath, commit, head)) return true;
    }
    return false;
  };
  const prs = db
    .select({ pushed: schema.pullRequests.pushedSha, head: schema.pullRequests.headSha })
    .from(schema.pullRequests)
    .where(
      and(
        eq(schema.pullRequests.jobId, scan.jobId),
        eq(schema.pullRequests.repositoryId, repositoryId),
      ),
    )
    .all();
  for (const head of new Set([...published, ...prs.flatMap((p) => [p.pushed, p.head])])) {
    if (await holds(head)) return 'pushed';
  }
  const plan = latestArtifact(db, scan.jobId, 'plan');
  const approved = db
    .select({ headSha: schema.attempts.headSha })
    .from(schema.attempts)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.attempts.taskId))
    .where(
      and(
        eq(schema.tasks.jobId, scan.jobId),
        eq(schema.tasks.repositoryId, repositoryId),
        eq(schema.tasks.planArtifactId, plan?.id ?? ''),
        eq(schema.tasks.state, 'approved'),
        eq(schema.attempts.state, 'passed'),
      ),
    )
    .all();
  for (const { headSha } of approved) {
    if (headSha !== null && (await holds(headSha))) return 'approved';
  }
  return 'unapproved';
}
