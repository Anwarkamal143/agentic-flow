/**
 * The secret-scan Gate (ADR-0080, ADR-0088): the versioned rules that decide
 * whether text a commit adds holds a secret, and what a scan records. A match
 * is a rule and a place, never the value. Pure.
 */
import { z } from 'zod';
import type { Secret } from './redaction.js';
import type { Blocker, BlockerReason } from './rework.js';

/** Bump whenever a rule below changes: results of other versions no longer count. */
const RULES_VERSION = 1;

/** A token doesn't start inside a word; in JSON text an escaped line break may come before it. */
const START = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))`;

/**
 * What counts as a secret. Stricter than redaction's patterns, which may
 * replace too much: there is no ignore option, so a match here stops work.
 */
export const SECRET_SCAN_RULES: readonly { id: string; pattern: RegExp }[] = [
  {
    // BEGIN, any PEM headers, then the key's body: the marker alone is no key.
    id: 'private_key',
    pattern:
      /-----BEGIN (?:[A-Z0-9]{1,20} ){0,3}PRIVATE KEY-----(?:\s|\\[nr]){0,8}(?:[A-Za-z-]{1,40}: [^\n\\]{1,200}(?:\s|\\[nr]){1,8}){0,5}[A-Za-z0-9+/=]{16,}(?:[A-Za-z0-9+/=]|\s|\\[nr])*/g,
  },
  {
    id: 'aws_access_key_id',
    pattern: new RegExp(`${START}(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])`, 'g'),
  },
  {
    // No shape of its own (40 base64 characters), so it is known by the name beside it.
    id: 'aws_secret_access_key',
    pattern:
      /secret_?access_?key[\\"'\s]{0,16}(?:=>|:=|[=:])[\\"'\s]{0,16}[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/gi,
  },
  {
    id: 'github_token',
    pattern: new RegExp(
      `${START}(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})(?![A-Za-z0-9_])`,
      'g',
    ),
  },
  { id: 'anthropic_key', pattern: new RegExp(`${START}sk-ant-[A-Za-z0-9_-]{32,}`, 'g') },
];

/**
 * A known secret value is scanned for from this length. Redaction starts at 8,
 * but a short value such as `postgres` is an ordinary word in a Repository,
 * and a match can't be ignored.
 */
export const MIN_SCANNED_SECRET_LENGTH = 16;

function scanned(known: readonly Secret[]): Secret[] {
  return known.filter((s) => s.value.length >= MIN_SCANNED_SECRET_LENGTH);
}

/**
 * Names the rules a scan used: their version and the known secrets' names
 * (`1+GH_TOKEN,PAYMENTS_DSN`). A value never goes into it, so every push
 * scans again whatever the version says.
 */
export function secretScanVersion(known: readonly Secret[]): string {
  const names = [...new Set(scanned(known).map((s) => s.name))].sort();
  return [String(RULES_VERSION), ...(names.length === 0 ? [] : [names.join(',')])].join('+');
}

/** Where in a text a rule matched: 1-based. */
export interface AddedSecret {
  rule: string;
  line: number;
}

/**
 * The secrets in `text` that none of `parents` (the same file before the
 * commit, one per parent) already had, in order. `known`: values the factory
 * knows to be secret, matched exactly.
 */
export function addedSecrets(
  text: string,
  parents: readonly string[],
  known: readonly Secret[],
): AddedSecret[] {
  const found: { rule: string; index: number }[] = [];
  const isNew = (value: string) => !parents.some((p) => p.includes(value));
  for (const { id, pattern } of SECRET_SCAN_RULES) {
    for (const m of text.matchAll(pattern)) {
      if (isNew(m[0])) found.push({ rule: id, index: m.index });
    }
  }
  for (const { name, value } of scanned(known)) {
    if (!text.includes(value) || !isNew(value)) continue;
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) {
      found.push({ rule: `known_secret:${name}`, index: at });
    }
  }
  found.sort((a, b) => a.index - b.index);
  let line = 1;
  let counted = 0;
  return found.map(({ rule, index }) => {
    for (; counted < index; counted += 1) if (text.charCodeAt(counted) === 10) line += 1;
    return { rule, line };
  });
}

// ---- what a scan records ------------------------------------------------------------------

/** One secret in one added commit: its rule and its place, never its value. */
export const SecretMatchSchema = z.object({
  rule: z.string(),
  commit: z.string(),
  /** `file_name`: the path itself holds the secret, so `path` is left out. */
  /** `earlier`: an earlier scan matched a marked variable's value here, which may have changed since. */
  where: z.enum(['file', 'file_name', 'message', 'earlier']),
  path: z.string().nullable(),
  line: z.number().int().positive().nullable(),
});
export type SecretMatch = z.infer<typeof SecretMatchSchema>;

/** A matched commit and its rule: the one for a known value, if any (`known_secret:…`). */
export const SecretCommitSchema = z.object({ sha: z.string(), rule: z.string() });
export type SecretCommit = z.infer<typeof SecretCommitSchema>;

const KNOWN = 'known_secret:';

/** Every matched commit once. */
export function matchedCommits(matches: readonly SecretMatch[]): SecretCommit[] {
  const rules = new Map<string, string>();
  for (const { commit, rule } of matches) {
    if (!rules.has(commit) || rule.startsWith(KNOWN)) rules.set(commit, rule);
  }
  return [...rules].map(([sha, rule]) => ({ sha, rule }));
}

/**
 * Whether a commit an earlier scan matched still counts when this scan doesn't
 * match it. A value the factory knew may have been rotated since, and then it
 * can't be matched again. A pattern can always be.
 */
export function staysMatched(commit: SecretCommit): boolean {
  return commit.rule.startsWith(KNOWN);
}

/** Only `passed` lets anything through: `failed` is a scan that couldn't finish. */
export const SecretScanStatusSchema = z.enum(['passed', 'found', 'failed']);
export type SecretScanStatus = z.infer<typeof SecretScanStatusSchema>;

/** `approval`: before a Task can be approved. `push`: before a factory push. `published`: what is on GitHub. */
export const SecretScanPurposeSchema = z.enum(['approval', 'push', 'published']);
export type SecretScanPurpose = z.infer<typeof SecretScanPurposeSchema>;

/** One scan, as `GET /v1/jobs/:id/secret-scans` returns it. */
export const SecretScanSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  taskId: z.string(),
  attemptId: z.string().nullable(),
  purpose: SecretScanPurposeSchema,
  headSha: z.string(),
  baseSha: z.string(),
  /** The fetched default branch whose history was left out; `null` when the scan couldn't start. */
  remoteBaseSha: z.string().nullable(),
  rulesVersion: z.string(),
  status: SecretScanStatusSchema,
  matches: z.array(SecretMatchSchema),
  /** Every matched commit, however many matches are stored. */
  commits: z.array(SecretCommitSchema),
  /** How many matches there were; `matches` holds at most {@link MAX_STORED_MATCHES}. */
  matchCount: z.number().int().nonnegative(),
  /** Why the scan couldn't finish; `null` unless `failed`. */
  error: z.string().nullable(),
  createdAt: z.string(),
});
export type SecretScan = z.infer<typeof SecretScanSchema>;

export const MAX_STORED_MATCHES = 50;

/** One line about a scan, for people: what it checked and what it found. */
export function describeSecretScan(scan: SecretScan): string {
  const result = {
    passed: 'no secret found',
    found: `${String(scan.matchCount)} found`,
    failed: `did not finish (${scan.error ?? 'no reason recorded'}), so it never passes`,
  }[scan.status];
  const when = {
    approval: 'before approval',
    push: 'before a push',
    published: 'what is on GitHub',
  }[scan.purpose];
  return `${when}: ${result}, head ${scan.headSha.slice(0, 12)}, base ${scan.baseSha.slice(0, 12)}, rules ${scan.rulesVersion}`;
}

/** `github_token in src/config.ts:12 (commit 1a2b3c4d5e6f)`. */
export function describeSecretMatch(match: SecretMatch): string {
  const place =
    match.where === 'earlier'
      ? 'an earlier scan'
      : match.where === 'message'
        ? 'the commit message'
        : match.where === 'file_name'
          ? 'a file name'
          : `${match.path ?? 'a file'}:${String(match.line ?? 1)}`;
  return `${match.rule} in ${place} (commit ${match.commit.slice(0, 12)})`;
}

/** Matches, at most five, then how many more there are. */
export function describeSecretMatches(matches: readonly SecretMatch[], count: number): string {
  const shown = matches.slice(0, 5).map(describeSecretMatch);
  const more = count - shown.length;
  return shown.join('; ') + (more > 0 ? `; and ${String(more)} more` : '');
}

/** How far commits with a secret got: it decides what can be done about them. */
export type SecretReach = 'unapproved' | 'approved' | 'pushed';

const REACH_REASONS = {
  unapproved: 'secret_found',
  approved: 'secret_found_approved',
  pushed: 'secret_exposed',
} as const satisfies Record<SecretReach, BlockerReason>;

/** The reasons the secret-scan Gate blocks with. */
export const SECRET_REASONS: readonly BlockerReason[] = [
  ...Object.values(REACH_REASONS),
  'secret_scan_failed',
];

/** The human Blocker of a scan that did not pass. `stage`: only for one that found a secret. */
export function secretBlocker(
  scan: Pick<SecretScan, 'status' | 'matches' | 'matchCount' | 'error'>,
  stage: SecretReach,
): Pick<Blocker, 'kind' | 'reason' | 'detail' | 'requiredAction'> {
  if (scan.status !== 'found') {
    return {
      kind: 'human',
      reason: 'secret_scan_failed',
      detail: `the secret scan didn't finish, so nothing passes it: ${scan.error ?? 'no reason was recorded'}`,
      requiredAction:
        'fix the cause, then decide the Blocker Approval in the Inbox: scan again or cancel the Job',
    };
  }
  const found = describeSecretMatches(scan.matches, scan.matchCount);
  return {
    kind: 'human',
    reason: REACH_REASONS[stage],
    detail: {
      unapproved: `a commit holds a secret: ${found}. Nothing was changed. Rework can't remove it, because it stays in git history`,
      approved: `approved commits that were not pushed hold a secret: ${found}. Nothing was changed, and nothing that includes them goes on`,
      pushed: `commits on GitHub hold a secret: ${found}. It is already exposed`,
    }[stage],
    requiredAction: {
      unapproved: 'decide the Blocker Approval in the Inbox',
      approved: 'decide the Blocker Approval in the Inbox',
      pushed:
        'rotate the secret now: cleaning up the branch does not undo the exposure. Then decide the Blocker Approval in the Inbox',
    }[stage],
  };
}
