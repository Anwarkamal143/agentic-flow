/**
 * Scope Grants (ADR-0081, E8): what a scope request can be granted, that a
 * decision is never wider than the request, what the path Gate then lets
 * through, and which grants would let parallel Tasks write the same path.
 * Pure; tested through `@factory/domain`.
 */
import {
  checkScopeDecision,
  evaluatePathScope,
  scopeConflicts,
  scopeRequestPaths,
  type PathChange,
  type ScopeGrantRule,
  type ScopeTask,
} from '@factory/domain';
import { describe, expect, it } from 'vitest';

const SENSITIVE = ['.env*', '**/.env*', '.github/workflows/**', 'infra/**'];
const LIMITS = { sensitive: SENSITIVE, planForbidden: ['package.json', 'secret/**'] };
const kinds = (paths: string[]) => scopeRequestPaths(paths, LIMITS).map((p) => [p.path, p.kind]);
const changed = (...paths: string[]): PathChange[] =>
  paths.map((path) => ({ path, kind: 'modified' }));

describe('what a scope request can be granted', () => {
  it('tells ordinary paths, Sensitive Paths and paths that can never be granted apart', () => {
    expect(
      kinds([
        'src/util.ts',
        'src/**',
        'src/.env.local',
        '.github/workflows/ci.yml',
        'package.json',
        'secret/key.txt',
        'secret/*.txt',
        '.git/config',
        'lib/.git/hooks/**',
        '.factory/result.json',
        '../outside',
        '/etc/passwd',
      ]),
    ).toEqual([
      ['src/util.ts', 'ordinary'],
      ['src/**', 'ordinary'],
      ['src/.env.local', 'sensitive'],
      ['.github/workflows/ci.yml', 'sensitive'],
      ['package.json', 'refused'],
      ['secret/key.txt', 'refused'],
      ['secret/*.txt', 'refused'],
      ['.git/config', 'refused'],
      ['lib/.git/hooks/**', 'refused'],
      ['.factory/result.json', 'refused'],
      ['../outside', 'refused'],
      ['/etc/passwd', 'refused'],
    ]);
  });

  it('never takes a glob for a Sensitive Path: each needs its exact path', () => {
    const paths = scopeRequestPaths(['.github/workflows/**', 'infra/prod/*.tf'], LIMITS);
    expect(paths.map((p) => p.kind)).toEqual(['refused', 'refused']);
    expect(paths[0]?.note).toContain('exact path');
  });

  it('refuses a path the redactor changed: its marker would be read as a glob', () => {
    expect(kinds(['src/[REDACTED:github_token]/a.ts', '[REDACTED:env]'])).toEqual([
      ['src/[REDACTED:github_token]/a.ts', 'refused'],
      ['[REDACTED:env]', 'refused'],
    ]);
  });

  it('lists a path asked for twice once', () => {
    expect(kinds(['a.ts', 'a.ts'])).toEqual([['a.ts', 'ordinary']]);
  });
});

describe('a decision is never wider than the request', () => {
  const request = scopeRequestPaths(
    ['src/a.ts', 'lib/**', 'src/.env.local', 'package.json'],
    LIMITS,
  );
  const decide = (input: Parameters<typeof checkScopeDecision>[2]) =>
    checkScopeDecision(request, LIMITS, input);

  it('approve grants every ordinary path, and never a Sensitive or refused one', () => {
    expect(decide({ option: 'approve' })).toEqual({
      ok: true,
      granted: { paths: ['src/a.ts', 'lib/**'], sensitivePaths: [] },
    });
  });

  it('approve_selected grants less, down to one exact path under a requested glob', () => {
    expect(decide({ option: 'approve_selected', paths: ['lib/one.ts'] })).toEqual({
      ok: true,
      granted: { paths: ['lib/one.ts'], sensitivePaths: [] },
    });
    expect(decide({ option: 'approve_selected', sensitivePaths: ['src/.env.local'] })).toEqual({
      ok: true,
      granted: { paths: [], sensitivePaths: ['src/.env.local'] },
    });
  });

  it.each([
    ['a path nobody asked for', { paths: ['src/b.ts'] }, 'wider_than_requested'],
    ['a narrower glob, which may still differ', { paths: ['lib/*'] }, 'wider_than_requested'],
    ['a refused path', { paths: ['package.json'] }, 'path_not_grantable'],
    ['a Sensitive Path as an ordinary one', { paths: ['src/.env.local'] }, 'sensitive_path'],
    ['a Sensitive Path under a broad glob', { paths: ['lib/.env'] }, 'sensitive_path'],
    [
      'one under a glob, named as sensitive',
      { sensitivePaths: ['lib/.env'] },
      'wider_than_requested',
    ],
    [
      'an ordinary path as a Sensitive one',
      { sensitivePaths: ['src/a.ts'] },
      'wider_than_requested',
    ],
    ['nothing', {}, 'nothing_selected'],
  ])('refuses %s', (_, chosen, code) => {
    expect(decide({ option: 'approve_selected', ...chosen })).toMatchObject({ ok: false, code });
  });

  it('only approve_selected takes paths, and a rejection needs guidance', () => {
    expect(decide({ option: 'approve', sensitivePaths: ['src/.env.local'] })).toMatchObject({
      ok: false,
      code: 'paths_not_taken',
    });
    expect(decide({ option: 'reject', comment: ' ' })).toMatchObject({
      ok: false,
      code: 'guidance_required',
    });
    expect(decide({ option: 'reject', comment: 'Use src/ only.' })).toEqual({
      ok: true,
      granted: null,
    });
  });
});

describe('the path Gate with grants', () => {
  const scope = { writable: ['src/**'], forbidden: ['package.json', 'secret/**', ...SENSITIVE] };
  const grant = (over: Partial<ScopeGrantRule>): ScopeGrantRule => ({
    id: 'sgr_1',
    paths: [],
    sensitivePaths: [],
    planForbidden: LIMITS.planForbidden,
    ...over,
  });
  const gate = (paths: string[], ...grants: ScopeGrantRule[]) => {
    const { violations, exceptions } = evaluatePathScope(changed(...paths), scope, {
      grants,
      sensitive: SENSITIVE,
    });
    return {
      violations: violations.map((v) => [v.rule, v.paths]),
      exceptions: exceptions.map((e) => [e.path, e.forbiddenBy, e.grantId]),
    };
  };

  it('opens the granted path and no other', () => {
    expect(gate(['src/a.ts', 'docs/a.md', 'docs/b.md'], grant({ paths: ['docs/a.md'] }))).toEqual({
      violations: [['scope.outside_writable', ['docs/b.md']]],
      exceptions: [],
    });
  });

  it('a broad grant opens neither a Sensitive Path, nor an invariant, nor a path the Plan forbids', () => {
    const { violations } = gate(
      ['lib/a.ts', 'lib/.env', 'infra/main.tf', 'package.json', '.factory/x', 'secret/a'],
      grant({ paths: ['**'] }),
    );
    expect(violations).toEqual([
      ['scope.forbidden', ['infra/main.tf', 'lib/.env', 'package.json', 'secret/a']],
      ['scope.outside_writable', ['.factory/x']],
    ]);
  });

  it('records each Sensitive Path exception it used, and only for that exact path', () => {
    expect(
      gate(['infra/main.tf', 'infra/other.tf'], grant({ sensitivePaths: ['infra/main.tf'] })),
    ).toEqual({
      violations: [['scope.forbidden', ['infra/other.tf']]],
      exceptions: [['infra/main.tf', 'infra/**', 'sgr_1']],
    });
  });

  it("the Plan's own forbidden globs and invariants beat even a Sensitive Path grant", () => {
    const sensitivePaths = ['infra/main.tf', '.git/config'];
    expect(
      gate(sensitivePaths, grant({ sensitivePaths, planForbidden: ['infra/**'] })).violations,
    ).toEqual([
      ['scope.forbidden', ['infra/main.tf']],
      ['scope.outside_writable', ['.git/config']],
    ]);
  });

  it('a grant still leaves out Sensitive Paths when the scope forbids nothing (Integration Task)', () => {
    const result = evaluatePathScope(
      changed('lib/.env', 'infra/main.tf'),
      { writable: ['src/**'], forbidden: [] },
      {
        grants: [grant({ paths: ['lib/**'], sensitivePaths: ['infra/main.tf'] })],
        sensitive: SENSITIVE,
      },
    );
    expect(result.violations.map((v) => v.paths)).toEqual([['lib/.env']]);
    expect(result.exceptions).toEqual([
      { path: 'infra/main.tf', forbiddenBy: 'infra/**', grantId: 'sgr_1' },
    ]);
  });
});

describe('grants that overlap a Task that could run in parallel', () => {
  const task = (id: string, over: Partial<ScopeTask> = {}): ScopeTask => ({
    id,
    key: id,
    repositoryId: 'rep',
    state: 'running',
    writable: [`${id}/**`],
    dependsOn: [],
    ...over,
  });
  const conflicts = (paths: string[], ...others: ScopeTask[]) =>
    scopeConflicts('me', paths, [task('me'), ...others]).map((c) => [
      c.taskKey,
      c.path,
      c.writable,
    ]);

  it('finds an unfinished Task that may write the path', () => {
    expect(conflicts(['b/x.ts', 'c.ts'], task('b'))).toEqual([['b', 'b/x.ts', 'b/**']]);
    expect(conflicts(['b/**'], task('b', { writable: ['b/one.ts'] }))).toEqual([
      ['b', 'b/**', 'b/one.ts'],
    ]);
  });

  it('compares an exact path exactly, so src/index.ts and src/*.css do not overlap', () => {
    expect(conflicts(['src/index.ts'], task('b', { writable: ['src/*.css'] }))).toEqual([]);
  });

  it.each(['approved', 'integrated', 'failed', 'cancelled'] as const)(
    'ignores a Task that is %s',
    (state) => {
      expect(conflicts(['b/x.ts'], task('b', { state }))).toEqual([]);
    },
  );

  it('ignores another Repository, and Tasks a dependency orders either way, even indirectly', () => {
    expect(conflicts(['b/x.ts'], task('b', { repositoryId: 'other' }))).toEqual([]);
    const before = task('b', { dependsOn: ['mid'] });
    const mid = task('mid', { repositoryId: 'other', state: 'approved', dependsOn: ['me'] });
    expect(conflicts(['b/x.ts'], before, mid)).toEqual([]);
    expect(scopeConflicts('me', ['b/x.ts'], [task('me', { dependsOn: ['b'] }), task('b')])).toEqual(
      [],
    );
  });
});
