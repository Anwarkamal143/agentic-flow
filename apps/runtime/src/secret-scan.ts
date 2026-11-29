/**
 * The secret-scan Gate (ADR-0080, ADR-0088): reads every commit a Job adds
 * (`@factory/git`), applies the pure rules (`@factory/domain`) and records the
 * result with its event. A scan never changes a commit, a ref or a Worktree.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  addedSecrets,
  MAX_STORED_MATCHES,
  SecretMatchSchema,
  SecretScanPurposeSchema,
  secretScanVersion,
  SecretScanStatusSchema,
  type Secret,
  type SecretMatch,
  type SecretScan,
  type SecretScanPurpose,
  type SecretStage,
} from '@factory/domain';
import { fetchRemote, isAncestor, readAddedCommits, resolveCommit } from '@factory/git';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { newId } from './ids.js';
import { latestArtifact } from './plan-approval.js';

type RepositoryRow = typeof schema.repositories.$inferSelect;

export interface SecretScanDeps {
  db: FactoryDb;
  /** The secret values redaction knows. They are matched, and never stored. */
  knownSecrets: () => readonly Secret[];
  onCommit: () => void;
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
  if (sha !== undefined) {
    db.update(schema.repositories)
      .set({ fetchedBaseSha: sha })
      .where(eq(schema.repositories.id, repo.id))
      .run();
  }
  return sha;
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
    matchCount: matches.length,
    error,
    createdAt: new Date().toISOString(),
  };
  deps.db.transaction(
    (tx) => {
      const { matches: stored, ...row } = scan;
      tx.insert(schema.secretScans)
        .values({ ...row, matchesJson: JSON.stringify(stored) })
        .run();
      appendEvent(tx, {
        entityKind: 'task',
        entityId: scan.taskId,
        jobId: scan.jobId,
        type: 'secret_scan.recorded',
        actor: 'system:secret-scan',
        payload: { ...scan },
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
  deps: Omit<SecretScanDeps, 'onCommit'>,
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
    remoteBaseSha = repo.fetchedBaseSha ?? (await fetchBase(deps.db, repo)) ?? null;
    if (remoteBaseSha === null) {
      throw new Error(`the Factory Clone has no ${repo.defaultBranch} to leave out`);
    }
    for await (const commit of readAddedCommits(repo.clonePath, headSha, remoteBaseSha)) {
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
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return { matches, remoteBaseSha, rulesVersion: secretScanVersion(known), error };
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
    .map(({ matchesJson, ...row }) => ({
      ...row,
      purpose: SecretScanPurposeSchema.parse(row.purpose),
      status: SecretScanStatusSchema.parse(row.status),
      matches: z.array(SecretMatchSchema).parse(JSON.parse(matchesJson)),
    }));
}

/**
 * How far the commits `scan` matched got (it decides the Blocker's options):
 * `pushed` when a head the factory knows to be on the remote holds one of
 * them, `approved` when an approved Task's head does, else `unapproved`.
 */
export async function secretStageOf(
  db: FactoryDb,
  scan: Pick<SecretScan, 'jobId' | 'matches'>,
  repositoryId: string,
  /** A head known to be on the remote that no pull request row names yet (a foreign push). */
  published: readonly string[] = [],
): Promise<SecretStage> {
  const repo = db
    .select({ clonePath: schema.repositories.clonePath })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, repositoryId))
    .get();
  if (repo === undefined) throw new Error(`no Repository ${repositoryId}`);
  const commits = [...new Set(scan.matches.map((m) => m.commit))];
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
