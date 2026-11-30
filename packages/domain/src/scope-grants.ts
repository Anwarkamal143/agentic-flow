/**
 * Scope Grants (ADR-0081, ADR-0102): an agent's scope request opens a
 * `scope_change` Approval, and only a human can grant its Task some of those
 * paths. Nothing here changes the Plan, and a grant is never wider than the
 * request. Everything a request says is agent output. No I/O.
 */
import picomatch from 'picomatch';
import { z } from 'zod';
import type { ApprovalOption } from './approvals.js';
import type { TaskState } from './execution.js';
import { globProblem, globsOverlap } from './proposals.js';

/** A scope request as it is stored: the agent's own words, and the Plan it was made under. */
export const ScopeRequestSchema = z.object({
  planArtifactId: z.string(),
  paths: z.array(z.string()),
  reason: z.string(),
});
export type ScopeRequest = z.infer<typeof ScopeRequestSchema>;

/** What a human's decision grants. A Sensitive Path is always one exact path. */
export const GrantedPathsSchema = z.object({
  paths: z.array(z.string()),
  sensitivePaths: z.array(z.string()),
});
export type GrantedPaths = z.infer<typeof GrantedPathsSchema>;

/** `sensitive`: only by its own choice. `refused`: never, and `note` says why. */
export const ScopePathKindSchema = z.enum(['ordinary', 'sensitive', 'refused']);

export const ScopeConflictSchema = z.object({
  /** The granted or requested path. */
  path: z.string(),
  /** The unfinished Task that may write it too. */
  taskKey: z.string(),
  /** That Task's own path that overlaps. */
  writable: z.string(),
});
export type ScopeConflict = z.infer<typeof ScopeConflictSchema>;

export const ScopeRequestPathSchema = z.object({
  path: z.string(),
  kind: ScopePathKindSchema,
  /** What the human must know: a warning, or why it can't be granted. */
  note: z.string().nullable(),
});
export type ScopeRequestPath = z.infer<typeof ScopeRequestPathSchema>;

/** A `scope_change` item's request, as people see it. */
export const ScopeRequestViewSchema = z.object({
  planArtifactId: z.string(),
  reason: z.string(),
  paths: z.array(
    ScopeRequestPathSchema.extend({
      /** Tasks that could write it in parallel, as of now. Checked again in the decision. */
      conflicts: z.array(ScopeConflictSchema),
    }),
  ),
});
export type ScopeRequestView = z.infer<typeof ScopeRequestViewSchema>;

/** One Scope Grant. Permanent: it is never edited or deleted. */
export const ScopeGrantSchema = GrantedPathsSchema.extend({
  id: z.string(),
  taskId: z.string(),
  /** The Plan it was granted under. */
  planArtifactId: z.string(),
  /** The Attempt whose request it answers. */
  attemptId: z.string(),
  approvalId: z.string(),
  grantedBy: z.string(),
  createdAt: z.string(),
});
export type ScopeGrant = z.infer<typeof ScopeGrantSchema>;

/** A decided scope request, as a later Attempt's Task Packet carries it. */
export const ScopeDecisionSchema = z.object({
  /** The Attempt that asked. */
  attemptN: z.number().int().positive(),
  requested: z.array(z.string()),
  reason: z.string(),
  /** `null` when the request was rejected. */
  granted: GrantedPathsSchema.nullable(),
  /** The human's comment. It never grants anything. */
  guidance: z.string().nullable(),
  approvalId: z.string(),
});
export type ScopeDecision = z.infer<typeof ScopeDecisionSchema>;

/** A Sensitive Path the path Gate let through, and the grant that allowed it. */
export const ScopeExceptionSchema = z.object({
  path: z.string(),
  /** The glob that forbids it to every other Task. */
  forbiddenBy: z.string(),
  grantId: z.string(),
});
export type ScopeException = z.infer<typeof ScopeExceptionSchema>;

export const SENSITIVE_PATH_WARNING =
  'A Sensitive Path: no Task may write it unless you choose it here by itself. Files like these can hold secrets or run code outside the Task, such as in CI. Grant it only if you would make this change yourself.';

/** The limits on what can be granted. */
export interface ScopeLimits {
  /** The Repository's Sensitive Paths, frozen on the Job. */
  sensitive: readonly string[];
  /** The Plan's own forbidden globs for the Task, without the Sensitive Paths. */
  planForbidden: readonly string[];
}

/** Whether `path` names one path and has no glob syntax. */
export function isExactPath(path: string): boolean {
  return !/[*?[\]{}()!|\\]/.test(path);
}

/** Git's own directories and the factory's: an Immutable Invariant, never granted. */
export function isInvariantPath(path: string): boolean {
  const segments = path.toLowerCase().split('/');
  return segments.includes('.git') || segments[0] === '.factory';
}

/** The first glob that matches `path` (dotfiles included). */
export function matchingGlob(globs: readonly string[], path: string): string | undefined {
  return globs.find((glob) => picomatch(glob, { dot: true })(path));
}

/** The first glob that covers all of `path`, which may itself be a glob. */
function coveringGlob(globs: readonly string[], path: string): string | undefined {
  if (isExactPath(path)) return matchingGlob(globs, path);
  return globs.find(
    (glob) =>
      glob === path ||
      (glob.endsWith('/**') &&
        isExactPath(glob.slice(0, -3)) &&
        path.startsWith(glob.slice(0, -2))),
  );
}

/**
 * Each requested path once, with what a human can do about it. A glob is never
 * a Sensitive Path: each one needs its exact path. Pure.
 */
export function scopeRequestPaths(
  requested: readonly string[],
  limits: ScopeLimits,
): ScopeRequestPath[] {
  return [...new Set(requested)].map((path) => classify(path, limits));
}

function classify(path: string, limits: ScopeLimits): ScopeRequestPath {
  const refused = (note: string): ScopeRequestPath => ({ path, kind: 'refused', note });
  // Redaction changed the request. As a glob, its marker would match other paths.
  if (path.includes('[REDACTED')) {
    return refused('It held something that looks like a secret, so it was redacted.');
  }
  const problem = globProblem(path);
  if (problem !== undefined) return refused(`The path ${problem}.`);
  if (isInvariantPath(path)) {
    return refused("An Immutable Invariant: git's and the factory's own files are never granted.");
  }
  const forbidden = coveringGlob(limits.planForbidden, path);
  if (forbidden !== undefined) {
    return refused(`The Plan itself forbids it (${forbidden}). Only a Replan can change that.`);
  }
  const sensitive = coveringGlob(limits.sensitive, path);
  if (isExactPath(path)) {
    return sensitive === undefined
      ? { path, kind: 'ordinary', note: null }
      : { path, kind: 'sensitive', note: `${SENSITIVE_PATH_WARNING} (matches ${sensitive})` };
  }
  if (sensitive !== undefined) {
    return refused(
      `It covers only Sensitive Paths (${sensitive}). Each needs its own choice, so it must be requested by its exact path.`,
    );
  }
  return {
    path,
    kind: 'ordinary',
    note: 'A glob: it never includes a Sensitive Path, or a path the Plan forbids.',
  };
}

export const SCOPE_CHANGE_OPTIONS = {
  approve: {
    id: 'approve',
    label: 'Grant the ordinary paths',
    description:
      'Grant this Task every ordinary path it asked for, and no others. Never a Sensitive Path or a refused one. The Plan does not change, and the grant is permanent and written to the audit log.',
    agentProposed: false,
  },
  approve_selected: {
    id: 'approve_selected',
    label: 'Grant only the paths I choose',
    description:
      'Grant this Task only the paths you choose: requested paths, or exact paths inside a requested glob. Each Sensitive Path must be chosen by itself. Nothing wider than the request can be granted. Permanent and written to the audit log.',
    agentProposed: false,
  },
  reject: {
    id: 'reject',
    label: 'Reject with guidance',
    description:
      'Grant nothing. Your comment (required) is guidance for the next Attempt, which still can not write these paths.',
    agentProposed: false,
  },
} as const satisfies Record<string, ApprovalOption>;

export interface ScopeDecisionInput {
  option: string;
  comment?: string | undefined;
  paths?: readonly string[] | undefined;
  sensitivePaths?: readonly string[] | undefined;
}

export interface ScopeDecisionRefusal {
  ok: false;
  code:
    | 'paths_not_taken'
    | 'guidance_required'
    | 'nothing_selected'
    | 'sensitive_path'
    | 'path_not_grantable'
    | 'wider_than_requested';
  message: string;
}

/**
 * What a decision (`approve`, `approve_selected` or `reject`) grants, or why it
 * is refused. An ordinary choice is a requested path, or an exact path inside
 * a requested glob: a narrower glob can't be proven narrower. Pure.
 */
export function checkScopeDecision(
  requested: readonly ScopeRequestPath[],
  limits: ScopeLimits,
  input: ScopeDecisionInput,
): { ok: true; granted: GrantedPaths | null } | ScopeDecisionRefusal {
  const refuse = (code: ScopeDecisionRefusal['code'], message: string): ScopeDecisionRefusal => ({
    ok: false,
    code,
    message,
  });
  if (
    input.option !== 'approve_selected' &&
    (input.paths !== undefined || input.sensitivePaths !== undefined)
  ) {
    return refuse('paths_not_taken', `only approve_selected takes paths, not ${input.option}`);
  }
  if (input.option === 'reject') {
    return (input.comment ?? '').trim() === ''
      ? refuse('guidance_required', 'a rejection needs guidance for the next Attempt (the comment)')
      : { ok: true, granted: null };
  }
  const ordinary = requested.filter((p) => p.kind === 'ordinary').map((p) => p.path);
  if (input.option === 'approve') {
    return ordinary.length === 0
      ? refuse('nothing_selected', 'the request has no ordinary path to grant')
      : { ok: true, granted: { paths: ordinary, sensitivePaths: [] } };
  }
  const paths = [...new Set(input.paths ?? [])];
  const sensitivePaths = [...new Set(input.sensitivePaths ?? [])];
  if (paths.length + sensitivePaths.length === 0) {
    return refuse('nothing_selected', 'choose at least one path, or reject the request');
  }
  for (const path of paths) {
    const exact = requested.find((p) => p.path === path);
    const { kind, note } = exact ?? classify(path, limits);
    const inside =
      isExactPath(path) && ordinary.some((p) => !isExactPath(p) && matchingGlob([p], path));
    if (exact === undefined && !inside) {
      return refuse('wider_than_requested', `'${path}' is not inside what was requested`);
    }
    if (kind === 'sensitive') {
      return refuse(
        'sensitive_path',
        `'${path}' is a Sensitive Path: it needs its own choice, and its exact path must have been requested`,
      );
    }
    if (kind === 'refused') {
      return refuse('path_not_grantable', `'${path}' can't be granted. ${note ?? ''}`.trim());
    }
  }
  for (const path of sensitivePaths) {
    if (!requested.some((p) => p.path === path && p.kind === 'sensitive')) {
      return refuse('wider_than_requested', `'${path}' is not a Sensitive Path that was requested`);
    }
  }
  return { ok: true, granted: { paths, sensitivePaths } };
}

/** A Task as the overlap rule sees it. */
export interface ScopeTask {
  id: string;
  key: string;
  repositoryId: string;
  state: TaskState;
  /** Everything it may write: the Plan's paths and its grants. */
  writable: readonly string[];
  /** The ids of the Tasks it depends on directly. */
  dependsOn: readonly string[];
}

const FINISHED: readonly TaskState[] = ['approved', 'integrated', 'failed', 'cancelled'];

/**
 * Where granting `paths` to Task `taskId` would let it write the same path as
 * an unfinished Task of its Repository that no dependency orders, directly or
 * through other Tasks. Pure.
 */
export function scopeConflicts(
  taskId: string,
  paths: readonly string[],
  tasks: readonly ScopeTask[],
): ScopeConflict[] {
  const self = tasks.find((t) => t.id === taskId);
  if (self === undefined) throw new Error(`no Task ${taskId}`);
  const dependsOn = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      for (const dep of tasks.find((t) => t.id === id)?.dependsOn ?? []) {
        if (dep === to) return true;
        if (!seen.has(dep)) stack.push(dep);
        seen.add(dep);
      }
    }
    return false;
  };
  return tasks
    .filter(
      (t) =>
        t.id !== taskId &&
        t.repositoryId === self.repositoryId &&
        !FINISHED.includes(t.state) &&
        !dependsOn(t.id, taskId) &&
        !dependsOn(taskId, t.id),
    )
    .flatMap((t) =>
      paths.flatMap((path) => {
        const writable = t.writable.find((w) => pathsOverlap(path, w));
        return writable === undefined ? [] : [{ path, taskKey: t.key, writable }];
      }),
    );
}

/**
 * Whether two paths or globs may name the same file. An exact path is compared
 * exactly; two globs by their static prefixes, as plan validation does.
 */
export function pathsOverlap(a: string, b: string): boolean {
  if (isExactPath(a) && isExactPath(b)) {
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }
  if (isExactPath(a)) return matchingGlob([b], a) !== undefined;
  if (isExactPath(b)) return matchingGlob([a], b) !== undefined;
  return globsOverlap(a, b);
}

/** A grant as the path Gate applies it, with its own Task's Plan limits. */
export interface ScopeGrantRule extends GrantedPaths {
  id: string;
  planForbidden: readonly string[];
}

/** The grants the path Gate applies, and the Repository's frozen Sensitive Paths. */
export interface ScopeGrantRules {
  grants: readonly ScopeGrantRule[];
  sensitive: readonly string[];
}

/** How `path` is granted: as an ordinary path, as a Sensitive Path exception, or not at all. */
export function grantOf(
  path: string,
  rules: ScopeGrantRules,
): { grantId: string; sensitive: string | undefined } | undefined {
  if (isInvariantPath(path)) return undefined;
  const sensitive = matchingGlob(rules.sensitive, path);
  const grant = rules.grants.find(
    (g) =>
      matchingGlob(g.planForbidden, path) === undefined &&
      (g.sensitivePaths.includes(path) ||
        (sensitive === undefined &&
          g.paths.some((p) =>
            isExactPath(p) ? p === path : matchingGlob([p], path) !== undefined,
          ))),
  );
  return grant === undefined ? undefined : { grantId: grant.id, sensitive };
}
