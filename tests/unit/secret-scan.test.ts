/**
 * The secret-scan Gate's pure rules (ADR-0080, ADR-0088): what counts as a
 * secret in text a commit adds. Every secret here is fake and generated.
 */
import {
  addedSecrets,
  matchedCommits,
  MAX_STORED_MATCHES,
  SECRET_SCAN_RULES,
  secretScanVersion,
  staysMatched,
  type SecretMatch,
} from '@factory/domain';
import { describe, expect, it } from 'vitest';
import {
  fakeAwsKeyId,
  fakeAwsSecretKey,
  fakeFineGrainedToken,
  fakeGitHubToken,
  fakePlainValue,
  fakePrivateKey,
} from '../support/secrets.js';

describe('addedSecrets', () => {
  const marked = fakePlainValue();
  const known = [{ name: 'PAYMENTS_DSN', value: marked }];

  it.each([
    ['aws_access_key_id', fakeAwsKeyId()],
    ['aws_secret_access_key', `aws_secret_access_key = "${fakeAwsSecretKey()}"`],
    ['github_token', fakeGitHubToken()],
    ['github_token', fakeFineGrainedToken()],
    ['private_key', fakePrivateKey().pem],
    ['private_key', JSON.stringify({ key: fakePrivateKey().pem })],
    ['known_secret:PAYMENTS_DSN', `dsn=${marked}`],
  ])('finds %s and gives its rule and line, never its value', (rule, secret) => {
    const hits = addedSecrets(`first\nsecond\n${secret}\nlast\n`, [], known);
    expect(hits).toEqual([{ rule, line: 3 }]);
  });

  it('reports each place a secret is added', () => {
    const token = fakeGitHubToken();
    expect(addedSecrets(`${token}\n\n${fakeAwsKeyId()} ${token}`, [], [])).toEqual([
      { rule: 'github_token', line: 1 },
      { rule: 'aws_access_key_id', line: 3 },
      { rule: 'github_token', line: 3 },
    ]);
  });

  it('leaves out a secret a parent already had in the file, but not a new one beside it', () => {
    const old = fakeGitHubToken();
    expect(addedSecrets(`changed\n${old}\n`, [`${old}\n`], [])).toEqual([]);
    expect(addedSecrets(`changed\n${old}\n${fakeGitHubToken()}\n`, [`${old}\n`], [])).toEqual([
      { rule: 'github_token', line: 3 },
    ]);
    // A merge: either parent may already have it.
    expect(addedSecrets(`${old}\n`, ['nothing', old], [])).toEqual([]);
  });

  it('finds nothing in ordinary text, public keys or short known values', () => {
    const text = [
      'ghp_short and AKIA and sk-ant-',
      '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----',
      "const marker = '-----BEGIN RSA PRIVATE KEY-----';",
      'aws_secret_access_key = process.env.AWS_SECRET_ACCESS_KEY',
      'fbaf071c0ffee00112233445566778899aabbccd',
      'host: localhost, password: postgres',
    ].join('\n');
    expect(addedSecrets(text, [], [{ name: 'DB_PASSWORD', value: 'postgres' }])).toEqual([]);
  });
});

describe('matchedCommits', () => {
  const match = (commit: string, rule = 'github_token'): SecretMatch => ({
    ...{ rule, commit, where: 'file', path: 'a.txt', line: 1 },
  });

  it('keeps every matched commit once, past the number of matches that are stored', () => {
    const many = Array.from({ length: MAX_STORED_MATCHES + 5 }, (_, i) => match(`c${String(i)}`));
    expect(matchedCommits([...many, match('c0')])).toHaveLength(MAX_STORED_MATCHES + 5);
  });

  it('keeps counting a commit that held a known value, which may be rotated, but not a pattern', () => {
    const commits = matchedCommits([
      match('both'),
      match('both', 'known_secret:PAYMENTS_DSN'),
      match('pattern'),
    ]);
    expect(commits.filter(staysMatched)).toEqual([
      { sha: 'both', rule: 'known_secret:PAYMENTS_DSN' },
    ]);
  });
});

describe('secretScanVersion', () => {
  it('changes with the rules and with the names of the known secrets, never with a value', () => {
    const named = (name: string, value = fakePlainValue()) => [{ name, value }];
    expect(secretScanVersion(named('A'))).toBe(secretScanVersion(named('A')));
    expect(secretScanVersion(named('A'))).not.toBe(secretScanVersion(named('B')));
    // Too short to scan for, so it changes nothing.
    expect(secretScanVersion(named('A', 'short'))).toBe(secretScanVersion([]));
    expect(secretScanVersion([])).toBe('1');
    expect(secretScanVersion([...named('B'), ...named('A')])).toBe('1+A,B');
    expect(SECRET_SCAN_RULES.map((r) => r.id)).toEqual([
      'private_key',
      'aws_access_key_id',
      'aws_secret_access_key',
      'github_token',
      'anthropic_key',
    ]);
  });
});
