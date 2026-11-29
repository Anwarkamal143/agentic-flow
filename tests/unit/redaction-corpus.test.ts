/**
 * The redaction corpus (E3, #125): fake AWS keys, GitHub tokens, private keys
 * and marked values, as written, JSON-escaped, split over lines and truncated.
 * Each form has a control: without redaction the search finds the secret.
 */
import { createLearningRedactor, createRedactor } from '@factory/domain';
import { describe, expect, it } from 'vitest';
import {
  fakeAwsKeyId,
  fakeAwsSecretKey,
  fakeFineGrainedToken,
  fakeGitHubToken,
  fakeMarkedValue,
  fakePlainValue,
  fakePrivateKey,
} from '../support/secrets.js';

const marked = fakeMarkedValue();
const plain = fakePlainValue();
const redact = createRedactor([
  { name: 'MARKED', value: marked },
  { name: 'PLAIN', value: plain },
]);

/** Nested `levels` deep in JSON strings. */
function nested(text: string, levels: number): string {
  let out = text;
  for (let i = 0; i < levels; i += 1) out = JSON.stringify({ v: out });
  return out;
}

function unnested(text: string, levels: number): string {
  let out = text;
  for (let i = 0; i < levels; i += 1) out = (JSON.parse(out) as { v: string }).v;
  return out;
}

describe('the corpus as written and JSON-escaped', () => {
  const awsSecret = fakeAwsSecretKey();
  const key = fakePrivateKey();
  const cases: [string, string, string][] = [
    ['an AWS access key id', fakeAwsKeyId(), '[REDACTED:aws_access_key_id]'],
    ['a GitHub token', fakeGitHubToken(), '[REDACTED:github_token]'],
    ['a fine-grained GitHub token', fakeFineGrainedToken(), '[REDACTED:github_token]'],
    ['a private key', key.pem, '[REDACTED:private_key]'],
    ['a marked value', marked, '[REDACTED:MARKED]'],
  ];
  it.each(cases)('%s, up to three JSON strings deep', (_what, secret, replacement) => {
    for (const levels of [0, 1, 2, 3]) {
      const text = nested(`before ${secret} after`, levels);
      expect(unnested(text, levels)).toContain(secret); // control
      // The JSON around it stays valid.
      expect(unnested(redact(text), levels)).toBe(`before ${replacement} after`);
    }
  });

  it('a token right after a line break that JSON escaped', () => {
    for (const secret of [fakeAwsKeyId(), fakeGitHubToken(), fakeFineGrainedToken()]) {
      const json = JSON.stringify({ v: `first\n${secret}` });
      expect(json).toContain(secret); // control
      expect((JSON.parse(redact(json)) as { v: string }).v).toMatch(/^first\n\[REDACTED:\w+\]$/);
    }
  });

  it('an AWS secret access key, by the name beside it', () => {
    for (const text of [
      `aws_secret_access_key = ${awsSecret}`,
      `AWS_SECRET_ACCESS_KEY="${awsSecret}"`,
      JSON.stringify({ SecretAccessKey: awsSecret }),
      nested(JSON.stringify({ secretAccessKey: awsSecret }), 2),
    ]) {
      expect(text).toContain(awsSecret); // control
      expect(redact(text)).not.toContain(awsSecret);
      expect(redact(text)).toContain('[REDACTED:aws_secret_access_key]');
    }
  });

  it('a marked value as encoders that escape slashes and non-ASCII characters write it', () => {
    const escaped = JSON.stringify(marked)
      .slice(1, -1)
      .replaceAll('/', '\\/')
      .replaceAll('é', '\\u00e9');
    expect(JSON.parse(`"${escaped}"`)).toBe(marked); // control
    expect(redact(`{"v":"${escaped}"}`)).toBe('{"v":"[REDACTED:MARKED]"}');
  });
});

describe('the corpus split over lines', () => {
  it.each([
    ['a marked value', plain, '[REDACTED:PLAIN]'],
    ['a GitHub token', fakeGitHubToken(), '[REDACTED:github_token]'],
    ['an AWS access key id', fakeAwsKeyId(), '[REDACTED:aws_access_key_id]'],
  ])('%s', (_what, secret, replacement) => {
    for (const at of [5, 12, secret.length - 3]) {
      for (const br of ['\n', '\r\n', '\n    ']) {
        const text = `x ${secret.slice(0, at)}${br}${secret.slice(at)} y`;
        expect(text.replace(br, '')).toContain(secret); // control
        expect(redact(text)).toBe(`x ${replacement} y`);
        const json = JSON.stringify({ v: text });
        expect(JSON.parse(redact(json))).toEqual({ v: `x ${replacement} y` });
      }
    }
  });
});

describe('the corpus truncated', () => {
  it.each([
    ['a GitHub token', fakeGitHubToken().slice(0, 24)],
    ['a fine-grained GitHub token', fakeFineGrainedToken().slice(0, 30)],
    ['an AWS access key id', fakeAwsKeyId().slice(0, 16)],
    ['the start of a marked value', plain.slice(0, 24)],
    ['the end of a marked value', plain.slice(-24)],
  ])('%s', (_what, fragment) => {
    const text = `x ${fragment}... y`;
    expect(text).toContain(fragment); // control
    expect(redact(text)).not.toContain(fragment);
    expect(redact(text)).toMatch(/^x \[REDACTED:\w+\]\.\.\. y$/);
  });

  it('a private key block that lost its start or its end', () => {
    const { pem, body } = fakePrivateKey();
    for (const cut of [pem.slice(0, pem.length - 60), pem.slice(60)]) {
      for (const text of [`x\n${cut}`, JSON.stringify({ v: cut })]) {
        expect(body.some((l) => text.includes(l))).toBe(true); // control
        for (const line of body) expect(redact(text)).not.toContain(line);
      }
    }
  });
});

describe('ordinary text', () => {
  it('is left alone, and long text is redacted quickly', () => {
    const text = [
      'a ghp_prefix, the word AKIA, sk-ant, and -----BEGIN CERTIFICATE-----',
      'fbaf071c0ffee00112233445566778899aabbccd',
      'aws_secret_access_key is read from the environment',
      'plain-text',
    ].join('\n');
    expect(redact(text)).toBe(text);
    const long = `${'A'.repeat(500_000)}\n${' \n'.repeat(250_000)}${'\\n'.repeat(250_000)}`;
    const started = performance.now();
    expect(redact(long)).toBe(long);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('text still being written', () => {
  const { redactUnfinished } = createLearningRedactor([{ name: 'PLAIN', value: plain }]);
  it.each([
    ['a marked value', plain.slice(0, 5), '[REDACTED:PLAIN]'],
    ['a GitHub token', fakeGitHubToken().slice(0, 6), '[REDACTED:github_token]'],
    ['an AWS access key id', fakeAwsKeyId().slice(0, 6), '[REDACTED:aws_access_key_id]'],
    [
      'an AWS secret access key',
      `aws_secret_access_key=${fakeAwsSecretKey().slice(0, 6)}`,
      'aws_secret_access_key=[REDACTED:aws_secret_access_key]',
    ],
  ])('redacts the start of %s at its end', (_what, start, expected) => {
    expect(redact(`x ${start}`)).toBe(`x ${start}`); // control: too short for `redact`
    expect(redactUnfinished(`x ${start}`)).toBe(`x ${expected}`);
    // Only at the end: text after it shows the value was not completed.
    expect(redactUnfinished(`x ${start} y`)).toBe(`x ${start} y`);
  });
});
