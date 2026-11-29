/**
 * GitHub closing keywords (ADR-0072): GitHub closes an issue when a pull
 * request or commit whose text says "fixes #12" reaches the default branch.
 * Text an agent, an issue or anyone else wrote must never do that, so the
 * keyword is broken wherever such text goes to GitHub. Only the factory's own
 * `Closes #N` line is left whole. Pure.
 */

/** Invisible, so the text reads the same; GitHub no longer sees the keyword. */
const BREAK = '​';

/**
 * A keyword followed by a reference (`#N`, `GH-N`, `owner/repo#N`, or an issue
 * or pull request URL), with only punctuation or spaces in between: more than
 * GitHub accepts (a colon and spaces), so Markdown around either can't hide
 * it. The bounds keep it linear on hostile text.
 */
const CLOSING =
  /(?<![\p{L}\p{N}])(c|f|r)(?=(?:(?<=c)lose[sd]?|(?<=f)ix(?:e[sd])?|(?<=r)esolve[sd]?)[^\p{L}\p{N}#]{0,40}(?:#\d|GH-\d|[\w.-]{1,100}\/[\w.-]{1,100}#\d|(?:https?:\/\/)?[\w.-]{1,100}\/[\w.-]{1,100}\/[\w.-]{1,100}\/(?:issues|pull)\/\d))/giu;

/** A character reference (`&#35;`, `&nbsp;`): GitHub decodes it before it reads keywords. */
const CHARACTER_REFERENCE = /&(?=#?\w{1,32};)/g;

/** `text` with every closing keyword broken; nothing else a reader sees changes. Idempotent. */
export function neutraliseClosingKeywords(text: string): string {
  return text.replace(CHARACTER_REFERENCE, `&${BREAK}`).replace(CLOSING, `$1${BREAK}`);
}
