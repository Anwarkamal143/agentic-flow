/**
 * The fake-secret corpus (E3, E7). Every value is generated when a test runs:
 * none is real, and none is in this repository for a scanner to find.
 */
import { randomBytes, randomInt } from 'node:crypto';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function pick(alphabet: string, length: number): string {
  return Array.from({ length }, () => alphabet.charAt(randomInt(alphabet.length))).join('');
}

/** An AWS access key id. */
export const fakeAwsKeyId = () => `AKIA${pick(UPPER, 16)}`;

/** An AWS secret access key: 40 characters, always with a `/` and a `+`. */
export const fakeAwsSecretKey = () => `${pick(ALNUM, 18)}/${pick(ALNUM, 10)}+${pick(ALNUM, 10)}`;

/** A classic GitHub token. */
export const fakeGitHubToken = () => `ghp_${pick(ALNUM, 36)}`;

/** A fine-grained GitHub token. */
export const fakeFineGrainedToken = () => `github_pat_${pick(ALNUM, 22)}_${pick(ALNUM, 59)}`;

/** A private key block. Its body is random bytes, not a key. */
export function fakePrivateKey(): { pem: string; body: string[] } {
  const body = Array.from({ length: 6 }, () => randomBytes(48).toString('base64'));
  const label = ['RSA', 'PRIVATE', 'KEY'].join(' ');
  return { pem: [`-----BEGIN ${label}-----`, ...body, `-----END ${label}-----`].join('\n'), body };
}

/** A value with no known pattern: only marking its variable secret redacts it. */
export const fakeMarkedValue = () => `mk "${pick(ALNUM, 14)}\\${pick(ALNUM, 14)}/é`;

/** A value with no known pattern and nothing JSON escapes. */
export const fakePlainValue = () => `plain-${pick(ALNUM, 32)}`;
