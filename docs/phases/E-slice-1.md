# Phase E, slice 1: redaction and secret scanning

**Status:** built, waiting for the human's review and merge (#130). Slice 2 doesn't start before that. Go-ahead for slice 1 only: 2026-11-29 (#124).

## What was built

- **Redaction (#125, ADR-0087).** More variables can be marked secret by name (`redaction.secretVariables`). Redaction also catches secrets that are JSON-escaped, broken over lines or cut short, and covers the live tail, errors, exports, and every response and SSE message.
- **The secret-scan Gate (#126, ADR-0088).** Every commit a Job adds is scanned before approval and before every factory push, including force-pushes a human approved. It reads git's own objects and leaves out the base recorded at the last fetch. There is no ignore option, and a scan that can't finish never passes.
- **Rebuilds (#127 and #128, ADR-0089).** For work that was never pushed, a human sees every affected Task, head and Integration Branch, and can have them rebuilt from a clean base. Old results, Worktrees and commits are kept.
- **Secrets already pushed (#129, ADR-0090).** The human is told to rotate the secret. Approval, factory pushes and factory merges are held. The only options are to check again or cancel the Job, and the factory never rewrites the branch.

Migrations 0038, 0039 and 0040 add tables and columns, and make one index non-unique. New: `GET /v1/jobs/:id/secret-scans`, secret-scan sections in `job show` and on the dashboard's Job page, and `inbox decide <id> rebuild --head <task>=<sha|none>`.

## Exit tests

| Test | Result | Where |
|---|---|---|
| **E7** | Passes | `secret-scan`, `integration-rewrite`, `secret-rebuild` and `secret-exposed` scenarios; `added-commits` integration test |
| **E3**, except backups | Passes | `redaction-corpus` and `redaction` scenarios; `redaction-corpus` unit and `guarded-output` integration tests |
| **E3**, backups | **Still to come, in slice 3** | — |

## Tests run

On `1b3891e`, with a clean working tree: `pnpm test` (the full suite, with the build) **passed 1050, failed 0, skipped 0, in 130 files** (378 s; 1-minute load average 18.6 at the end). `pnpm typecheck` and `pnpm lint` passed on the same code before it was committed. Only docs changed after that.

Not every test was seen to fail first. The redaction scenarios were run only after their code was written. Turning off response redaction, the live tail's rule, or the learning of marked variables each made them fail. The Gate, rebuild and exposure scenarios were written before their code, except the later push-path tests, the Dependency Base scenario and the dashboard check, which passed the first time they were run as they are now. The regression tests for all six spec defects from the code review failed first.

One existing test changed. The `redaction` scenario committed a 31-character known secret and expected approval, which the Gate must now block. Its value is now 15 characters: still redacted, but too short for the Gate to look for (ADR-0088).

## Code review

Two agents reviewed `73f91a4...56eaff4` by reading the code, one against the standards and one against the spec. All six spec defects were reproduced by a failing scenario and fixed. So were the standards findings, except three refactoring suggestions: splitting `secret-rebuild.ts`, sharing some repeated steps, and one value for how an Attempt starts. The fixes were not reviewed again by those agents. The details are in PROGRESS (2026-11-30).

## What wasn't tested

- **Nothing in this slice is `[real]`.** No real Harness, GitHub or token was used: only the Fake Harness, the stand-in `claude` CLI, the fake GitHub and generated fake secrets.
- **A Job created before this slice** and upgraded partway through. The code fetches a missing base, but no scenario upgrades an old database that has work in progress.
- **Rebuilds across several Repositories.** Which Tasks are affected has unit tests, but no scenario rebuilds one.
- **Speed** on a very large history or very large files.

## Known limitations

- **No ignore option:** a fake key in a test fixture or a documentation example blocks the Job. Generate such values when the tests run.
- **What is missed:** encoded or otherwise transformed secrets, UTF-16 files, archives, kinds of secret without a rule, and known values under 16 characters (redaction starts at 8).
- **An open pull request rules out a rebuild,** even for a secret only in unpushed Rework: the only option is to cancel the Job. This is a gap in the spec, not only a limitation: spec #123 and ADR-0080 promise a rebuild for unpushed work (**spec issue 54**, open). Cancel-only is accepted for slice 1. That answer was relayed from session s-factory-9a, which chose it under the user's delegation. **The user hasn't reviewed it and can change it in this review.** E7 is unaffected, because it doesn't cover rebuilding.
- **A Plan Task can stay blocked** after GitHub is cleaned up, if its own commits hold the secret. The only way out is to cancel the Job.
- **After a Replan,** a Task that shared another Task's item can be left blocked with no item (ADR-0089).
- **GitHub can keep removed commits reachable,** and a human can still merge there. Only rotating the secret protects it.
- **Tier 0 is a guardrail:** a Harness that rewrites git's object files isn't stopped.

## Decisions and spec issues

ADR-0087 to ADR-0090. Two choices go beyond ADR-0080's wording: the Gate also scans for the values redaction knows, and the factory scans right before it merges. One spec issue is open: **54**, the rebuild limit above. Its proposed follow-up is in PROGRESS and isn't approved to build.
