# How the secret-scan Gate works

**Status:** accepted (#126, Phase E slice 1, 2026-11-29). Implements the scan and the blocking part of ADR-0080. Routine and reversible, except that the Gate has no off switch.

## What is scanned

- **Every commit reachable from the head but not from the fetched base**, from git's own objects (`readAddedCommits`): the commit object (so its message too), the names of new files, and each changed file's whole content. For a merge, only files that differ from every parent are read. Diff text is never parsed: attributes can hide a file from a diff, and added text can look like a diff header.
- **A match counts only if none of the file's parents already had that value**, so changing another line of a file that already held a fake key doesn't block. An unchanged file that only moved isn't read again. A secret copied into another file counts, even if the base has it.
- **The fetched base is the SHA the factory recorded when it last fetched** (`repositories.fetched_base_sha`), not the clone's ref. A Worktree shares the clone's `.git`, so a Harness could move that ref. For the same reason, the scan ignores replacement objects, grafts, the shallow file, the commit-graph, and user and system git config. A new base is recorded with its event, `repository.base_fetched`. Every fetch of it runs under the clone's lock (`clone-lock.ts`). It is fetched again before a foreign push is scanned. This is still Tier 0, a guardrail: a Harness that rewrites git's object files isn't stopped.
- **Nothing is skipped:** a missing object, or a file over 100 MiB, makes the scan `failed`.

## Rules

- The rules are versioned and stricter than redaction's patterns, because a match can't be ignored. They cover private keys with a body, AWS key ids, AWS secret keys (known by the name beside them), GitHub tokens and Anthropic keys.
- **The values redaction knows are scanned for too**, as `known_secret:<NAME>`, matched exactly, from 16 characters. Without this, the factory could push a value it knows to be secret, and redaction would hide it from the reviewer. Redaction starts at 8 characters, but a short value such as `postgres` is an ordinary word, and a match can't be ignored.
- **A commit that matched a known value keeps counting** in that Repository, shown as `an earlier scan`. The human is told to rotate the value, and after a restart the factory no longer knows the old one. A pattern can always be matched again, so a commit that matched only a pattern counts only while it still matches.
- `rules_version` is the rules' number and the names of the scanned values, never anything made from a value (`1+GH_TOKEN,PAYMENTS_DSN`).

## When

- **Before approval:** on each Attempt's head, before verification and the review, whatever else is wrong with the Attempt. It runs again after the review if the rules changed. The approving transaction also requires a `passed` scan of those exact SHAs under the current rules.
- **Before every push:** when a delivery starts, before GitHub is asked to do anything (such as closing a replaced PR), and again in `scannedPush` right before `git push`. `scannedPush` is the only place the factory pushes: first pushes, updates, new branches and force-pushes a human approved. It names one SHA and one full branch ref, with no tags, hooks or submodules. An earlier result is never reused here.

## Results

- One `secret_scans` row and its `secret_scan.recorded` event, in one transaction, tied to `(head_sha, base_sha)` and the rules. They hold each match's rule and place (at most 50, with the total), never its value. The row also keeps every matched commit: how far a secret got, and what a rebuild affects, depend on all of them. If a path holds a secret, it is left out. They are shown by `GET /v1/jobs/:id/secret-scans`, `factory job show` and the dashboard's Job page.
- **A match** ends the Attempt with `secret_found`: never Rework, which can't change git history. The Blocker names its Task. Found before a push, it is held by `pull_request` and names the Integration Task, as `integration_rewrite` does. Its reason says how far the commits got: `secret_found` (neither approved nor pushed), `secret_found_approved` or `secret_exposed` (on the remote).
- **A scan that can't finish** is `secret_scan_failed`, with "Scan again" (`rescan`) or cancel. Before approval, the new Attempt has cause `rescan`: it runs no developer Harness, uses no Retry or Rework, and repeats the factory's checks on the same work. A merge or other Attempt the factory made is verified again instead. Before a push, `pull_request` is queued again.

## Known limitations

- Unmarking a variable doesn't clear commits its value already matched.

- **There is no ignore option, so false positives block work**, such as a fake key in a test fixture or a documentation example (`AKIA...EXAMPLE`). Generate such values when the tests run.
- Encoded, split or otherwise transformed secrets can be missed, as can other kinds of secret (such as PGP keys) unless their variable is marked.
- The scan reads files as UTF-8, so secrets in UTF-16 files or archives are missed.
- A base rewritten on the remote no longer leaves out its old commits, so the Job's copies of them are scanned.
- A Job from before this Gate may not have a recorded base. Its first scan fetches one, and fails if it can't.

## Tests

Unit: the rules. Integration: what is read, with controls showing that plain git is misled by attributes, replacement objects, grafts and a shallow file. Scenarios: E7 before approval and on every push path, each with a control. `redaction.test.ts` committed a 31-character known value and expected approval, which this Gate must block. Its value is now 15 characters, so the test still covers redaction of the reviewer's diff.
