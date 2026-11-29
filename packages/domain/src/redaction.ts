/**
 * Redaction (ARCHITECTURE §17): secret values never reach history. A
 * Redactor replaces the values of secret environment variables, and text that
 * matches a known secret pattern, with `[REDACTED:<name>]`. The runtime
 * applies it before anything is stored or streamed (ADR-0011). Pure.
 */

/** A secret value, named for the replacement (an environment variable's name). */
export interface Secret {
  readonly name: string;
  readonly value: string;
}

/** Replaces every secret in `text`. Idempotent. */
export type Redactor = (text: string) => string;

/** Shorter values are not redacted: replacing them would mangle ordinary text. */
export const MIN_SECRET_LENGTH = 8;

/** A variable is marked secret when its name ends in one of these words. */
const SECRET_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)$/i;

/**
 * Where a token may start: not inside a word. In stored JSON the character
 * before it can be the `n` of an escaped line break, which is no word.
 */
const START = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrtbf])|(?<=\\u[0-9a-fA-F]{4}))`;

/** A line break as written or JSON-escaped (at any depth), and the indentation after it. */
const BREAK = String.raw`(?:(?:\r?\n|(?:\\{1,8}r)?\\{1,8}n)[ \t]{0,64})?`;

/** Whole secrets, by name, as they are written. */
const PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  {
    name: 'private_key',
    // Also a block cut off by output truncation: BEGIN and the key body after it
    // (base64 and line breaks, also JSON-escaped), so the JSON around it stays valid.
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|(?:[A-Za-z0-9+/=\s]|\\+[nr/])*)/g,
  },
  { name: 'aws_access_key_id', pattern: new RegExp(`${START}(?:AKIA|ASIA)[0-9A-Z]{16}\\b`, 'g') },
  { name: 'github_token', pattern: new RegExp(`${START}gh[pousr]_[A-Za-z0-9]{36,255}\\b`, 'g') },
  {
    name: 'github_token',
    pattern: new RegExp(`${START}github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}`, 'g'),
  },
  { name: 'anthropic_key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
];

/**
 * The same tokens broken over lines (their length says where they end), then
 * what truncation leaves of one: its prefix and enough after it to matter.
 */
const BROKEN_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  {
    name: 'aws_access_key_id',
    pattern: new RegExp(`${START}${broken('AKIA', '[0-9A-Z]', 16)}`, 'g'),
  },
  {
    name: 'aws_access_key_id',
    pattern: new RegExp(`${START}${broken('ASIA', '[0-9A-Z]', 16)}`, 'g'),
  },
  ...['p', 'o', 'u', 's', 'r'].map((kind) => ({
    name: 'github_token',
    pattern: new RegExp(`${START}${broken(`gh${kind}_`, '[A-Za-z0-9]', 36)}`, 'g'),
  })),
  {
    name: 'github_token',
    pattern: new RegExp(`${START}${broken('github_pat_', '[A-Za-z0-9_]', 82)}`, 'g'),
  },
  {
    name: 'aws_access_key_id',
    pattern: new RegExp(`${START}(?:AKIA|ASIA)[0-9A-Z]{10,15}(?![0-9A-Za-z])`, 'g'),
  },
  { name: 'github_token', pattern: new RegExp(`${START}gh[pousr]_[A-Za-z0-9]{10,255}`, 'g') },
  { name: 'github_token', pattern: new RegExp(`${START}github_pat_[A-Za-z0-9_]{10,255}`, 'g') },
];

/** `prefix` and exactly `length` characters of `chars`, with a line break allowed between any two. */
function broken(prefix: string, chars: string, length: number): string {
  return `${prefix.split('').join(BREAK)}(?:${BREAK}${chars}){${String(length)}}`;
}

/**
 * An AWS secret access key has no shape of its own (40 base64 characters), so
 * it is known by the name beside it, which is kept. The second form is one cut
 * short: it must hold a digit, so a function's name is not taken for a key.
 */
const AWS_SECRET_KEY = new RegExp(
  String.raw`((?:secret_?access_?key)[\\"'\s]{0,16}(?:=>|:=|[=:])[\\"'\s]{0,16})` +
    String.raw`(?:(?:${BREAK}(?:[A-Za-z0-9+]|\\{0,8}/)){40}|(?=[A-Za-z+/\\]{0,40}[0-9])(?:[A-Za-z0-9+]|\\{0,8}/){16,39})`,
  'gi',
);

/**
 * The variables of `env` marked secret by their name (`*_TOKEN`, `*_SECRET`,
 * `*_PASSWORD`, `*_API_KEY`, …) whose values are long enough to redact.
 */
export function secretsFromEnv(env: Readonly<Record<string, string | undefined>>): Secret[] {
  const secrets: Secret[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.length < MIN_SECRET_LENGTH) continue;
    if (SECRET_NAME.test(name)) secrets.push({ name, value });
  }
  return secrets;
}

/**
 * A Redactor for `secrets` and the known patterns. A value is matched as is,
 * as it appears inside JSON strings however deeply nested, broken over lines,
 * and as a long fragment left by truncation. Encoded or otherwise transformed
 * values (base64, URL encoding, hashes) are not matched.
 */
export function createRedactor(secrets: readonly Secret[]): Redactor {
  return createLearningRedactor(secrets).redact;
}

/**
 * A Redactor that can be taught further secrets after it was made, such as a
 * token resolved at run time (ADR-0033). `redact` is the same function before
 * and after: everything already holding it redacts what is learned. A value
 * already known, or too short to redact, is ignored.
 */
export function createLearningRedactor(initial: readonly Secret[]): {
  redact: Redactor;
  /** Like `redact`, for text still being written: its end may be the start of a secret. */
  redactUnfinished: Redactor;
  learn: (secret: Secret) => void;
  /** Every secret learned so far, for the secret-scan Gate. Never store or show a value. */
  known: () => readonly Secret[];
} {
  const literals: { text: string; replacement: string }[] = [];
  const plains: PlainSecret[] = [];
  const secrets: Secret[] = [];
  const learn = (s: Secret): void => {
    if (s.value.length < MIN_SECRET_LENGTH) return;
    if (literals.some((l) => l.text === s.value)) return;
    secrets.push(s);
    const replacement = `[REDACTED:${s.name}]`;
    literals.push({ text: s.value, replacement });
    const escaped = JSON.stringify(s.value).slice(1, -1);
    if (escaped !== s.value) literals.push({ text: escaped, replacement });
    literals.sort((a, b) => b.text.length - a.text.length);
    const { text } = plainText(s.value);
    if (text.length >= MIN_SECRET_LENGTH) plains.push({ text, replacement });
    plains.sort((a, b) => b.text.length - a.text.length);
  };
  for (const s of initial) learn(s);
  const redact: Redactor = (text) => {
    let out = text;
    // Exact matches first: they keep the JSON around a value exactly as it was.
    for (const l of literals) if (out.includes(l.text)) out = out.split(l.text).join(l.replacement);
    out = redactPlain(out, plains);
    for (const p of PATTERNS) out = out.replace(p.pattern, `[REDACTED:${p.name}]`);
    out = out.replace(AWS_SECRET_KEY, '$1[REDACTED:aws_secret_access_key]');
    for (const p of BROKEN_PATTERNS) out = out.replace(p.pattern, `[REDACTED:${p.name}]`);
    return redactKeyEnds(out);
  };
  const redactUnfinished: Redactor = (text) => redactStart(redact(text), plains);
  return { redact, redactUnfinished, learn, known: () => secrets };
}

/** Text that ends with this much of a value is taken for the start of it. */
const MIN_START_LENGTH = 4;

/** The end of the text, when it may be a token or key that is not complete yet. */
const UNFINISHED: readonly { name: string; pattern: RegExp }[] = [
  { name: 'private_key', pattern: /-----BEGIN [A-Z0-9 ]{0,40}-{0,4}$/ },
  { name: 'aws_access_key_id', pattern: new RegExp(`${START}(?:AKIA|ASIA)[0-9A-Z]*$`) },
  {
    name: 'github_token',
    pattern: new RegExp(`${START}(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]*$`),
  },
  { name: 'anthropic_key', pattern: new RegExp(`${START}sk-ant-[A-Za-z0-9_-]*$`) },
];
const UNFINISHED_AWS_SECRET = new RegExp(
  String.raw`(secret_?access_?key[\\"'\s]{0,16}(?:=>|:=|[=:])[\\"'\s]{0,16})[A-Za-z0-9+/]+$`,
  'i',
);

/** Replaces the start of a secret at the very end of `text` (already redacted). */
function redactStart(text: string, secrets: readonly PlainSecret[]): string {
  const plain = plainText(text);
  let best: { length: number; replacement: string } | undefined;
  for (const { text: secret, replacement } of secrets) {
    const longest = Math.min(secret.length - 1, plain.text.length);
    for (let n = longest; n >= MIN_START_LENGTH && n > (best?.length ?? 0); n -= 1) {
      if (plain.text.endsWith(secret.slice(0, n))) best = { length: n, replacement };
    }
  }
  if (best !== undefined) {
    const { start } = original(plain.runs, plain.text.length - best.length);
    return text.slice(0, start) + best.replacement;
  }
  let out = text.replace(UNFINISHED_AWS_SECRET, '$1[REDACTED:aws_secret_access_key]');
  for (const p of UNFINISHED) out = out.replace(p.pattern, `[REDACTED:${p.name}]`);
  return out;
}

/** `value` (JSON data) with every string in it redacted, so the JSON around them stays valid. */
export function redactJson(value: unknown, redact: Redactor): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactJson(v, redact));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [redact(k), redactJson(v, redact)]),
    );
  }
  return value;
}

/** A fragment of a value is redacted from this length, if it is also half the value or more. */
export const MIN_FRAGMENT_LENGTH = 16;

/** A secret value as {@link plainText} gives it. */
interface PlainSecret {
  text: string;
  replacement: string;
}

/** A run of plain text and where it came from; the lengths differ for a `\uXXXX` escape only. */
interface Run {
  at: number;
  length: number;
  from: number;
  fromLength: number;
}

/** Escapes, line breaks (with the indentation after them) and tabs. */
const FORMATTING = /\\+u([0-9a-fA-F]{4})|(?:\\+[nr]|[\r\n])[ \t]*|\\+t|\t|\\+/g;

/**
 * `text` without what JSON escaping and line wrapping add to it, and the runs
 * that map it back. A value and any escaped or wrapped copy of it read the
 * same, because the same characters are dropped from both.
 */
function plainText(text: string): { text: string; runs: Run[] } {
  const runs: Run[] = [];
  let out = '';
  const add = (part: string, from: number, fromLength: number) => {
    if (part === '') return;
    runs.push({ at: out.length, length: part.length, from, fromLength });
    out += part;
  };
  let end = 0;
  for (const m of text.matchAll(FORMATTING)) {
    add(text.slice(end, m.index), end, m.index - end);
    end = m.index + m[0].length;
    const code = m[1] === undefined ? 0 : parseInt(m[1], 16);
    if (code > 0x1f && code !== 0x5c) add(String.fromCharCode(code), m.index, m[0].length);
  }
  add(text.slice(end), end, text.length - end);
  return { text: out, runs };
}

/** Where the plain character at `index` is in the original: its start, and its end. */
function original(runs: readonly Run[], index: number): { start: number; end: number } {
  let low = 0;
  let high = runs.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((runs[mid]?.at ?? 0) <= index) low = mid;
    else high = mid - 1;
  }
  const run = runs[low];
  if (run === undefined) throw new Error('no text to map back');
  if (run.length !== run.fromLength) return { start: run.from, end: run.from + run.fromLength };
  const start = run.from + index - run.at;
  return { start, end: start + 1 };
}

/** Replaces each plain secret in `text`, whole or a long fragment from its start or its end. */
function redactPlain(text: string, secrets: readonly PlainSecret[]): string {
  if (secrets.length === 0 || text.length < MIN_SECRET_LENGTH) return text;
  const plain = plainText(text);
  const found: { start: number; end: number; replacement: string }[] = [];
  for (const { text: secret, replacement } of secrets) {
    const n = Math.min(secret.length, Math.max(MIN_FRAGMENT_LENGTH, Math.ceil(secret.length / 2)));
    const head = secret.slice(0, n);
    for (let at = plain.text.indexOf(head); at !== -1;) {
      let end = at + n;
      while (end - at < secret.length && plain.text[end] === secret[end - at]) end += 1;
      found.push({ start: at, end, replacement });
      at = plain.text.indexOf(head, end);
    }
    if (n === secret.length) continue;
    const tail = secret.slice(-n);
    for (let at = plain.text.indexOf(tail); at !== -1;) {
      const end = at + n;
      let start = at;
      while (start > 0 && end - start < secret.length) {
        if (plain.text[start - 1] !== secret[secret.length - (end - start) - 1]) break;
        start -= 1;
      }
      found.push({ start, end, replacement });
      at = plain.text.indexOf(tail, end);
    }
  }
  if (found.length === 0) return text;
  // Overlapping matches are replaced as one, named after the one that starts first (the longest).
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let copied = 0;
  for (let i = 0; i < found.length;) {
    const first = found[i];
    if (first === undefined) break;
    let { end } = first;
    for (i += 1; i < found.length && (found[i]?.start ?? end) < end; i += 1) {
      end = Math.max(end, found[i]?.end ?? end);
    }
    let { start } = original(plain.runs, first.start);
    // The backslashes that escape the first character go with it.
    if (/["/]/.test(text.charAt(start))) while (text[start - 1] === '\\') start -= 1;
    out += text.slice(copied, start) + first.replacement;
    copied = original(plain.runs, end - 1).end;
  }
  return out + text.slice(copied);
}

const KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const KEY_BODY = /[A-Za-z0-9+/=\r\n\\]/;

/** A private key block that lost its start to truncation: its END line and the body before it. */
function redactKeyEnds(text: string): string {
  let out = '';
  let copied = 0;
  for (const m of text.matchAll(KEY_END)) {
    let start = m.index;
    while (start > copied && KEY_BODY.test(text.charAt(start - 1))) start -= 1;
    out += `${text.slice(copied, start)}[REDACTED:private_key]`;
    copied = m.index + m[0].length;
  }
  return out + text.slice(copied);
}
