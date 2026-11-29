# The redaction corpus and variables marked secret by name

**Status:** accepted (#125, Phase E slice 1, 2026-11-29). Routine and reversible. Extends ADR-0011. E3's backup checks come in slice 3 (ADR-0083).

## Decision

- **Marked by name only.** The Factory Level key `redaction.secretVariables` is a list of variable names. It adds to the names ADR-0011 already treats as secret, and can't turn any of those off. It is set with `factory config set redaction.secretVariables '["PAYMENTS_DSN"]'` or a config import, and audited like every Factory Level change. The runtime reads the values from its own environment, when it starts (before it probes the Harness) and after each change. It stores them nowhere. An entry that can't be a name, matches a known secret pattern, or equals the value of one of the runtime's variables is refused, and the refusal doesn't repeat it. The factory can't recognise any other value that happens to look like a name.
- **Nothing is unlearned.** Removing a name takes effect at the next start.
- **Forms.** A known value is matched exactly first, so the JSON around it doesn't change. It is then looked for in a copy of the text without JSON escapes (at any depth), line breaks, the indentation after them, and tabs, and each match is mapped back to the original text. That also finds a fragment from the value's start or end of at least 16 characters and at least half the value.
- **Patterns.** Tokens are also found right after an escaped line break: in stored JSON, the `n` of `\n` hid the start of the word. Added: AWS secret access keys (known by the name beside them, which is kept), GitHub tokens and AWS key ids broken over lines or cut short, and private key blocks that lost their start.
- **Cut output.** Output over the 1 MiB limit now starts at a whole word, because the end of a token can't be recognised alone. GitHub's refusal text is redacted before it is shortened, not after.
- **Live tail.** Its last line may still be being written, so `redactUnfinished` also replaces the start of a secret at the very end of the text.
- **On the way out too.** Every JSON response and SSE message is redacted as it is sent. This covers text that is never stored, such as an error naming its input, and text stored before its secret was known. A response with nothing to redact is sent unchanged, so an Artifact's bytes still match its hash. One that is redacted only on the way out doesn't match it.
- **`config import` errors** no longer quote the file's lines.

## Known limitations

- Encoded or otherwise transformed values (base64, URL encoding, hashes, reversed or concatenated text) can be missed.
- Values under 8 characters are never redacted. Neither are shorter fragments than those above, except at the end of the live tail, where 4 characters are enough. A fragment from the middle of a value is not matched, nor is the end of a pattern token without its prefix, except where the factory itself cuts the output. A value broken over lines is missed when anything but indentation, such as a log prefix, comes between its parts.
- A variable that isn't set in the runtime's environment has no value to redact.
- Marking a variable doesn't rewrite what is already on disk: older rows and Artifacts are redacted only when shown. The process spool is raw until its process's end is recorded (ADR-0012). Worktrees and git history hold the Repository's content; the secret-scan Gate covers the commits a Job adds (ADR-0080).
- Redaction prefers too much to too little: a long shared start, such as a host name in a marked URL, can be replaced elsewhere.

## Tests

`tests/support/secrets.ts` generates every value when a test runs, so none is in the repository. The unit tests cover each form, with a control that finds the secret in the unredacted text. The scenario sends the whole corpus through a Harness Run, a verification command, a Task Result and a Job description, then searches the logs, Artifacts, events, SSE, errors, the export and every file of the stopped factory's home. Turning off response redaction, the live tail's rule, or the learning of marked variables each made the scenarios fail.
