/**
 * GitHub closing keywords in text an agent or an issue wrote (ADR-0072): they
 * would close an unrelated issue when a pull request merges, so every form
 * GitHub reads is broken, in the PR body, its title and commit messages, and
 * only the factory's own `Closes #N` line works. Pure; tested through
 * `@factory/domain`.
 */
import {
  createRedactor,
  neutraliseClosingKeywords,
  pullRequestTitle,
  renderPullRequestBody,
  type PullRequestBodyInput,
} from '@factory/domain';
import { describe, expect, it } from 'vitest';

/** GitHub's documented syntax: a keyword, an optional colon, then a reference. */
const CLOSES =
  /(close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:[\w.-]+\/[\w.-]+)?(?:#\d+|https?:\/\/\S+\/issues\/\d+)/gi;

const KEYWORDS = 'close closes closed fix fixes fixed resolve resolves resolved'.split(' ');
const REFERENCES = ['#12', 'acme/other#12', 'https://github.com/acme/other/issues/12'];

/** The text as a reader sees it: the break is invisible. */
const visible = (text: string) => text.replaceAll('​', '');

describe('neutralising closing keywords', () => {
  it.each(KEYWORDS)('breaks every form of %s, in any case, with or without a colon', (keyword) => {
    const capital = keyword.charAt(0).toUpperCase() + keyword.slice(1);
    for (const word of [keyword, capital, keyword.toUpperCase()]) {
      for (const reference of REFERENCES) {
        for (const text of [
          `${word} ${reference}`,
          `${word}: ${reference}`,
          `${word}  \n ${reference}`,
        ]) {
          expect(text.match(CLOSES), text).toHaveLength(1);
          const safe = neutraliseClosingKeywords(`Note: ${text}.`);
          expect(safe.match(CLOSES), text).toBeNull();
          expect(visible(safe)).toBe(`Note: ${text}.`);
        }
      }
    }
  });

  it.each([
    '**Fixes** #12',
    '_fixes #12_',
    'fixes [#12](https://example.com)',
    'fixes \\#12',
    'Closes GH-12',
    'resolves github.com/acme/other/issues/12',
    'closes https://github.com/acme/other/pull/12',
    '(closes #1, fixes #2)',
  ])('breaks the Markdown form %s', (text) => {
    const safe = neutraliseClosingKeywords(text);
    expect(safe).not.toBe(text);
    expect(safe).not.toMatch(/(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=[^\p{L}\p{N}#]*\S*12)/iu);
    expect(visible(safe)).toBe(text);
  });

  it('breaks character references, which GitHub decodes before it reads keywords', () => {
    const text = 'fixes &#35;12, fixes&nbsp;now';
    const safe = neutraliseClosingKeywords(text);
    expect(safe).not.toMatch(/&#35;|&nbsp;/);
    expect(visible(safe)).toBe(text);
  });

  it.each([
    'This fixes the rounding bug (see #12).',
    'Refs acme/other#12',
    'prefixes #12',
    'The fix is in src/math.ts',
    'Fish & chips; closed on Mondays',
  ])('leaves other text as it is: %s', (text) => {
    expect(neutraliseClosingKeywords(text)).toBe(text);
  });
});

describe('the pull request', () => {
  const hostile = (n: number) => `Fixes #${String(n)}`;
  const input: PullRequestBodyInput = {
    jobId: 'job_01',
    title: hostile(101),
    spec: { problem: hostile(102), objective: hostile(103) },
    branch: 'factory/job_01/integration',
    headSha: '1'.repeat(40),
    baseSha: '2'.repeat(40),
    merged: [{ key: 'add-sum', branch: 'factory/job_01/tsk_1-add-sum' }],
    criteria: [
      {
        code: 'AC-01',
        text: hostile(104),
        mandatory: true,
        verdict: 'pass',
        detail: hostile(105),
      },
    ],
    commands: [
      {
        key: 'test',
        name: 'test',
        args: [hostile(106)],
        command: `echo '${hostile(107)}'`,
        exitCode: 0,
        verdict: 'pass',
      },
    ],
    risks: {
      overall: 'low',
      tasks: [{ key: 'add-sum', risk: 'low' }],
      securityConsiderations: [hostile(108)],
    },
    findings: [{ task: 'add-sum', severity: 'low', location: hostile(109), problem: hostile(110) }],
    questions: [{ task: 'add-sum', text: hostile(111) }],
    rollback: hostile(112),
    ci: {
      status: 'pass',
      reason: hostile(113),
      checks: [{ name: `\`\`${hostile(114)}`, outcome: 'success', url: null }],
    },
    foreignCommits: [{ sha: '3'.repeat(40), author: hostile(115), subject: hostile(116) }],
    droppedCommits: [{ sha: '4'.repeat(40), author: 'x', subject: hostile(117) }],
    changedFiles: 1,
    multiRepository: {
      repository: 'api',
      order: [
        { repository: 'api', after: [], pullRequest: null },
        { repository: hostile(118), after: [hostile(119)], pullRequest: null },
      ],
    },
    issue: { line: 'Closes #7', closes: true, label: 'acme/api#7' },
  };

  it("closes only the Job's own issue, whatever the agents wrote in any field", () => {
    const body = renderPullRequestBody(input, createRedactor([]));
    expect(body.match(CLOSES)).toEqual(['Closes #7']);
    expect(body).toContain('## Issue\n\nCloses #7. ');
    for (let n = 101; n <= 119; n++) expect(visible(body)).toContain(`Fixes #${String(n)}`);
  });

  it('closes nothing without an issue', () => {
    const body = renderPullRequestBody({ ...input, issue: null }, createRedactor([]));
    expect(body.match(CLOSES)).toBeNull();
  });

  it('has a title that closes nothing', () => {
    expect(pullRequestTitle('Crash on start, fixes acme/other#12').match(CLOSES)).toBeNull();
    expect(pullRequestTitle('Add sum()')).toBe('Add sum()');
    expect(pullRequestTitle(`${'x'.repeat(241)} closes #12`).length).toBeLessThanOrEqual(250);
  });
});
