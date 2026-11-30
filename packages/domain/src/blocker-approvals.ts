/**
 * Blocker Approvals (ARCHITECTURE §8.1, ADR-0026): a human Blocker opens an
 * Inbox Approval (kind `blocker`) with fixed options, so a cap or an
 * uncertain recovery is never a dead end. Raising a cap is audited; "retry
 * now" never starts a second process beside a live one. No I/O.
 */
import { z } from 'zod';
import type { ApprovalOption } from './approvals.js';
import type { BlockerReason } from './rework.js';
import type { TaskKind } from './integration.js';

/** A grant's default and largest size: +1 to +5 Attempts. */
export const GRANT_DEFAULT = 1;
export const GRANT_MAX = 5;

const GRANT: ApprovalOption = {
  id: 'grant',
  label: 'Grant more Attempts',
  description: `Raise the Task's cap by +N (default ${String(GRANT_DEFAULT)}, at most ${String(GRANT_MAX)}); your comment goes into the next Attempt's context as guidance. Written to the audit log.`,
  agentProposed: false,
};
const GRANT_ROUNDS: ApprovalOption = {
  id: 'grant',
  label: 'Grant more rounds',
  description: `Let this Stage ask +N more Question batches (default ${String(GRANT_DEFAULT)}, at most ${String(GRANT_MAX)}), starting with the questions it already asked: they are opened as they are, never asked again of the agent. Written to the audit log.`,
  agentProposed: false,
};
const CANCEL_JOB: ApprovalOption = {
  id: 'cancel_job',
  label: 'Cancel the Job',
  description:
    'Cancel the whole Job, as factory job cancel does: work in flight stops, Worktrees are preserved, branches kept.',
  agentProposed: false,
};
const REPLAN: ApprovalOption = {
  id: 'replan',
  label: 'Replan',
  description:
    'Send the Job back to the planner with this Blocker (and your comment) as feedback: a Replan, counted against maxReplans. Unaffected Tasks keep their work; the new Plan waits at plan_approval.',
  agentProposed: false,
};
const REWORK: ApprovalOption = {
  id: 'rework',
  label: 'Rework with guidance',
  description:
    "Keep the current Specification and run a new Attempt of this Task, with your comment as guidance in its context. It counts against the Task's maxAttempts: with none left, the Task waits on its Rework cap instead.",
  agentProposed: false,
};
const REPLAN_UNDER_SPEC: ApprovalOption = {
  ...REPLAN,
  label: 'Replan under the current Specification',
};
const GRANT_REPLAN: ApprovalOption = {
  id: 'grant_replan',
  label: 'Grant one more Replan',
  description:
    "Raise the Job's maxReplans by one and start the requested Replan with its feedback. Written to the audit log.",
  agentProposed: false,
};
const RETRY_NOW: ApprovalOption = {
  id: 'retry_now',
  label: 'Retry now',
  description:
    'Check the recorded process (pid and start time) first. Only once it is gone does the interrupted step run again: a Retry in the preserved Worktree, or only the review or proposal Stage run that was interrupted. Nothing ever starts beside a live process. For a Task whose process is still alive, you are offered kill and retry instead.',
  agentProposed: false,
};
const KILL_AND_RETRY: ApprovalOption = {
  id: 'kill_and_retry',
  label: 'Kill and retry',
  description:
    'The recorded process is still alive and provably ours: stop its process group (SIGTERM, then SIGKILL), check that it is gone, then start a Retry.',
  agentProposed: false,
};

const RETRY_MERGE: ApprovalOption = {
  id: 'retry_merge',
  label: 'Retry the merge',
  description:
    "Once the repository's settings on GitHub allow the Repository's merge method, try the merge again: the factory re-reads the PR first and never merges it twice.",
  agentProposed: false,
};

const REWORK_FAILED_CHECKS: ApprovalOption = {
  id: 'rework',
  label: 'Rework the failed checks',
  description:
    "Run a Rework Attempt on the Integration Branch with each failed check's name, summary and link as UNTRUSTED context (CI output, never an instruction), and your comment as guidance; then the Integration Review again, and the same PR updated in place. It counts against the Integration Task's maxAttempts.",
  agentProposed: false,
};

const RERUN_CHECKS: ApprovalOption = {
  id: 'rerun_checks',
  label: 'Re-run the checks',
  description:
    'Ask GitHub to re-run the failed check runs on the PR head. The Blocker clears once the factory sees them no longer failing; if they fail again, a new one is raised. Commit statuses cannot be re-run through GitHub: re-run those on their CI provider.',
  agentProposed: false,
};

const REWORK_OVER_FOREIGN: ApprovalOption = {
  id: 'rework',
  label: 'Rework on top of the foreign commits',
  description:
    "Run a Rework Attempt on the Integration Branch from the foreign head, never overwriting it, with the path-scope Findings and your comment as guidance (for example, revert the out-of-scope paths in a new commit); then the Integration Review again, and the same PR updated with a fast-forward. It counts against the Integration Task's maxAttempts.",
  agentProposed: false,
};

const ADOPT_REWRITE: ApprovalOption = {
  id: 'adopt_rewrite',
  label: 'Adopt the rewrite',
  description:
    'Approve the foreign rewrite of the Integration Branch: the factory fetches it and verifies and reviews it like any foreign push (the path-scope Gate, every command, the Integration Review), and the PR body and the Delivery Report list the approved commits it dropped next to the foreign ones. Nothing is force-pushed back. Written to the audit log.',
  agentProposed: false,
};

const REOPEN_PR: ApprovalOption = {
  id: 'reopen_pr',
  label: 'Reopen the PR',
  description:
    'Ask GitHub to reopen the pull request; the Merge Gate is evaluated again at the next poll. If GitHub refuses, the item says why and stays open, and cancelling the Job remains. Reopening it on GitHub yourself closes this item too.',
  agentProposed: false,
};

const FORCE_PUSH_WITH_LEASE: ApprovalOption = {
  id: 'force_push_with_lease',
  label: 'Force-push with lease',
  description:
    "Publish the rebuilt Integration Branch to the open PR's branch with a force-push whose lease is pinned to the last head the factory pushed: if anyone pushed to the branch since, the push is refused and reported, and nothing is overwritten. The same PR is updated in place (its description rendered again, a comment says what changed). The old and new heads are written to the audit log.",
  agentProposed: false,
};

const NEW_PR: ApprovalOption = {
  id: 'new_pr',
  label: 'Open a new PR',
  description:
    'Leave the published branch as it is: close the old PR with a comment saying why, and open a new PR from the rebuilt branch on the next factory/<job-id>/integration-<n> branch. Written to the audit log.',
  agentProposed: false,
};

const RETRY_SETUP: ApprovalOption = {
  id: 'retry_now',
  label: 'Retry the setup',
  description:
    "Start a Retry in the preserved Worktree: the Repository's setup command runs again first, then the Attempt goes on. Fix what made it fail first (the network, the registry, the lockfile). A Retry counts against maxRetries; with none left it is raised by one, written to the audit log.",
  agentProposed: false,
};

const RETRY_HOOK: ApprovalOption = {
  id: 'retry_now',
  label: 'Retry now',
  description:
    'Repeat only the step whose hook could not be confirmed, once its old process is proven stopped: the development step as a Retry on the kept work, a review on the same commits, or a proposal Stage’s run. Look at the kept work first. A Retry counts against maxRetries; with none left it is raised by one, written to the audit log.',
  agentProposed: false,
};

const RETRY_CHECK: ApprovalOption = {
  id: 'retry_check',
  label: 'Check again',
  description:
    "Once the Factory Clone is writable and the GitHub token may push to the repository, check again: a Task that never started is readied (the check runs before its first Attempt), and a refused push is tried again. If the Job's other Repositories were delivered without it, the Stages from execution run again for this Repository only, once their delivery comes to rest; what was delivered is not touched.",
  agentProposed: false,
};

const RESCAN: ApprovalOption = {
  id: 'rescan',
  label: 'Scan again',
  description:
    "Once its cause is fixed, repeat the secret scan. Before approval, the factory's own checks run again on the same work, with no developer Harness Run; before a push, delivery is tried again and scans first. Nothing passes until a scan finishes and finds nothing.",
  agentProposed: false,
};

const CHECK_AGAIN: ApprovalOption = {
  id: 'check_again',
  label: 'Check again',
  description:
    "Once the secret is rotated and you have cleaned up the branch on GitHub: scan every commit the Job's branches have there now. Changing only the newest file contents is not enough. If none holds a secret, the Job goes on from that branch. A rewritten branch needs its own Approval and is scanned again. The factory never rewrites it. Cleaning up does not undo the exposure.",
  agentProposed: false,
};

const REBUILD: ApprovalOption = {
  id: 'rebuild',
  label: 'Rebuild from a clean base',
  description:
    'Redo every Task listed here without the commits that hold the secret, in order, and build the unpublished Integration Branch again. Each new Attempt starts in a new Worktree from its clean base and is told only the rule and place, with no old diff, Session or files. It uses no Retry or Rework. Replaced approvals are marked invalidated. Old results, Worktrees and commits (under a quarantine ref) are kept. The decision names the version and every head shown. It is refused if anything changed or was published. Written to the audit log.',
  agentProposed: false,
};

/** A secret Blocker Approval's options when its work can be rebuilt (ADR-0089). */
export const REBUILD_OPTIONS: readonly ApprovalOption[] = [REBUILD, CANCEL_JOB];

/** The Blocker reasons that open a Blocker Approval, with their options (§8.1). */
const OPTIONS: Partial<Record<BlockerReason, readonly ApprovalOption[]>> = {
  rework_cap_reached: [GRANT, REPLAN, CANCEL_JOB],
  question_cap_reached: [GRANT, REPLAN, CANCEL_JOB],
  replan_cap_reached: [GRANT_REPLAN, CANCEL_JOB],
  // Held by a proposal Stage, not a Task (ADR-0071).
  clarification_cap_reached: [GRANT_ROUNDS, CANCEL_JOB],
  recovery_uncertain: [RETRY_NOW, CANCEL_JOB],
  // The install failed, not the work: never an agent Rework (ADR-0047).
  setup_failed: [RETRY_SETUP, CANCEL_JOB],
  retry_cap_reached: [RETRY_NOW, CANCEL_JOB],
  // Never retried by itself: nothing shows what the run's tool calls did (ADR-0104).
  hook_unconfirmed: [RETRY_HOOK, CANCEL_JOB],
  base_merge_conflict: [REPLAN, CANCEL_JOB],
  spec_finding_unresolved: [REWORK, REPLAN_UNDER_SPEC, CANCEL_JOB],
  merge_method_refused: [RETRY_MERGE, CANCEL_JOB],
  ci_failed: [REWORK_FAILED_CHECKS, RERUN_CHECKS, CANCEL_JOB],
  foreign_push_out_of_scope: [REWORK_OVER_FOREIGN, CANCEL_JOB],
  // No "restore our head": that would overwrite the foreign push.
  foreign_push_rewrite: [ADOPT_REWRITE, CANCEL_JOB],
  // Never cancelled on its own (Q16): a human reopens it or cancels.
  pr_closed: [REOPEN_PR, CANCEL_JOB],
  // Never forced on the factory's own judgment (#65, Q25): a human chooses.
  integration_rewrite: [FORCE_PUSH_WITH_LEASE, NEW_PR, CANCEL_JOB],
  // A permission, not the work (#108): a human fixes it and checks again.
  repository_not_writable: [RETRY_CHECK, CANCEL_JOB],
  // There is no option to ignore a secret (ADR-0080). `rebuild` is offered beside
  // these, with what it would undo, when that is possible (ADR-0089).
  secret_found: [CANCEL_JOB],
  secret_found_approved: [CANCEL_JOB],
  // Never a rebuild: a published branch is the human's to clean up.
  secret_exposed: [CHECK_AGAIN, CANCEL_JOB],
  secret_scan_failed: [RESCAN, CANCEL_JOB],
};

/** The option a Blocker Approval recommends, if any (§8.1). */
const RECOMMENDED: Partial<Record<BlockerReason, string>> = {
  integration_rewrite: FORCE_PUSH_WITH_LEASE.id,
};

/** The option the Blocker Approval of `reason` recommends, or `null`. */
export function blockerRecommended(reason: BlockerReason): string | null {
  return RECOMMENDED[reason] ?? null;
}

/**
 * The fixed options of the Blocker Approval a Blocker opens, or `undefined`
 * when it opens none (a Question waits for its own item; the Fault Origin
 * Blockers route elsewhere).
 */
export function blockerOptions(reason: BlockerReason): readonly ApprovalOption[] | undefined {
  return OPTIONS[reason];
}

/** What "retry now" becomes once the recorded process was found alive. */
export const KILL_AND_RETRY_OPTIONS: readonly ApprovalOption[] = [KILL_AND_RETRY, CANCEL_JOB];

const TITLES: Partial<Record<BlockerReason, string>> = {
  rework_cap_reached: 'reached its Rework cap',
  question_cap_reached: 'reached its question cap',
  recovery_uncertain: 'stopped: recovery is uncertain',
  setup_failed: 'stopped: its Worktree setup failed',
  retry_cap_reached: 'reached its Retry cap',
  hook_unconfirmed: "was stopped: the factory's hook can't be confirmed",
  replan_cap_reached: 'reached its Replan cap',
  base_merge_conflict: "can't start: its Dependency Base conflicts",
  spec_finding_unresolved: 'has a Specification Finding to decide',
  repository_not_writable: "can't start: its Repository is not writable",
  secret_found: 'has a secret in its commits',
  secret_found_approved: 'has a secret in approved commits',
  secret_exposed: 'has a secret that is already on GitHub: rotate it',
  secret_scan_failed: "can't go on: its secret scan didn't finish",
};

/** The option that starts a Replan from an Inbox Item (a Blocker Approval or a scope change Question). */
export const REPLAN_OPTION: ApprovalOption = REPLAN;

/** What the Integration Task's Blockers say instead (ADR-0034). */
const INTEGRATION_TITLES: Partial<Record<BlockerReason, string>> = {
  base_merge_conflict: "can't build the Integration Branch: a Task Branch conflicts",
  merge_method_refused: "can't be merged: GitHub refused the Repository's merge method",
  ci_failed: "can't be merged: a required check failed",
  foreign_push_out_of_scope: 'has a foreign push outside the writable scope',
  foreign_push_rewrite: 'was rewritten by a foreign push that drops approved commits',
  pr_closed: "can't be merged: its pull request was closed without merging",
  integration_rewrite: 'was rebuilt: publishing it rewrites the open pull request',
  repository_not_writable: "can't be delivered: its Repository is not writable",
};

/** The line a Blocker Approval shows in a list. */
export function blockerItemTitle(
  taskKey: string,
  reason: BlockerReason,
  kind: TaskKind = 'plan',
): string {
  if (kind === 'integration') {
    return `Integration Task ${INTEGRATION_TITLES[reason] ?? TITLES[reason] ?? `is blocked (${reason})`}`;
  }
  return `Task ${taskKey} ${TITLES[reason] ?? `is blocked (${reason})`}`;
}

/** A grant's size as the API takes it: an integer from 1 to {@link GRANT_MAX}. */
export const GrantSizeSchema = z.number().int().min(1).max(GRANT_MAX);

export type BlockerDecisionCheck =
  { ok: true; grant: number | null } | { ok: false; code: 'invalid_grant'; message: string };

/**
 * Checks a Blocker Approval decision's grant size: only `grant` takes one
 * (default {@link GRANT_DEFAULT}), from 1 to {@link GRANT_MAX}. Pure.
 */
export function checkBlockerDecision(input: {
  option: string;
  grant?: number | undefined;
}): BlockerDecisionCheck {
  if (input.option !== 'grant') {
    if (input.grant === undefined) return { ok: true, grant: null };
    return {
      ok: false,
      code: 'invalid_grant',
      message: `only the grant option takes a size; ${input.option} grants nothing`,
    };
  }
  const grant = input.grant ?? GRANT_DEFAULT;
  if (!GrantSizeSchema.safeParse(grant).success) {
    return {
      ok: false,
      code: 'invalid_grant',
      message: `a grant is a whole number from 1 to ${String(GRANT_MAX)}, not ${String(grant)}`,
    };
  }
  return { ok: true, grant };
}

/**
 * The cap after a grant of `grant`: exactly that many more Attempts than
 * were used, even when the use already exceeds the cap. Pure.
 */
export function grantedCap(counts: { used: number; cap: number }, grant: number): number {
  return Math.max(counts.used, counts.cap) + grant;
}

/**
 * `maxRetries` after "retry now": raised by one when no Retry is left (an
 * audited cap raise), otherwise `undefined` (the Retry fits the cap). Pure.
 */
export function retriesAfterRetryNow(counts: {
  retriesUsed: number;
  maxRetries: number;
}): number | undefined {
  return counts.retriesUsed >= counts.maxRetries ? counts.retriesUsed + 1 : undefined;
}

/**
 * The Attempt's recorded process as "retry now" finds it: as its spool says
 * (`alive`, `finished`, `dead`, or `none` when no pid can be read), or
 * `unrecorded` when the Attempt has no process on record.
 */
export type RetryNowProcess = 'alive' | 'finished' | 'dead' | 'none' | 'unrecorded';

/**
 * What "retry now" does with the process it found: `retry` only when it is
 * gone for sure; `kill_first` when it is alive and provably ours (offer kill
 * and retry); `unconfirmed` when it can't be checked (refuse: a human's word
 * alone never starts a second process). Pure.
 */
export function retryNowCheck(process: RetryNowProcess): 'retry' | 'kill_first' | 'unconfirmed' {
  if (process === 'alive') return 'kill_first';
  if (process === 'none') return 'unconfirmed';
  return 'retry';
}

/** Guidance a human gave with a grant; every later Attempt of the Task carries it. */
export const GrantGuidanceSchema = z.object({
  /** The Attempt whose Blocker the grant cleared. */
  attemptN: z.number().int().positive(),
  /** The Blocker Approval's title (what the grant cleared). */
  about: z.string(),
  text: z.string(),
  decidedBy: z.string(),
  approvalId: z.string(),
});
export type GrantGuidance = z.infer<typeof GrantGuidanceSchema>;

/** One `audit_log` row, as `GET /v1/jobs/:id/audit` returns it (ARCHITECTURE §5). */
export const AuditEntrySchema = z.object({
  id: z.string(),
  ts: z.string(),
  /** Who decided it: `user:<name>`. */
  actor: z.string(),
  action: z.string(),
  target: z.string(),
  before: z.record(z.string(), z.unknown()),
  after: z.record(z.string(), z.unknown()),
  policyRef: z.string().nullable(),
  correlationId: z.string().nullable(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;
