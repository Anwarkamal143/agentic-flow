# Phase E, slice 4: Scope Grants and hooks

**Status:** built, waiting for the human's review and merge (#152). Slice 5 doesn't start before that. The go-ahead is for slice 4 only. The agent took it from the user's `/implement #123` on 2026-11-30, after slice 3 was merged; no separate question was asked (PROGRESS, "Human decisions"). Nothing is pushed, no PR is open, and no ticket is closed.

**The hooks haven't been tested with the real Claude Code.** The stand-in CLI follows Claude Code's published hooks reference, as read on 2026-11-30. That doesn't show that the real CLI runs these hooks. They are a guardrail, not isolation. A missing record may be found only after a tool has run, and in Tier 0 the records can be forged.

## Questions for the human

1. **Does a full run with 5 workers meet #152's "`pnpm test` passes"?** The normal `pnpm test` uses 12 workers here and **hasn't passed on this branch** (see "Tests run"). Otherwise, it has to pass at its normal setting before the PR.
2. **Someone else's push to the Integration Branch is checked against every Task's grants.** ADR-0081 says a grant is for one Task. Such a push isn't the agent's, and a human still reviews and merges it. A narrower check could also block a push that only merges the default branch. Is that all right?
3. **A secret rebuild (ADR-0089) reopens finished Tasks without checking their grants for overlaps again.** User story 114 forbids such overlaps. A real one shows later as a merge conflict. Is that all right as a limitation, or should it be fixed?
4. **`chmod +x` on named files stays allowed** (not recursive). ARCHITECTURE §11 denies "permission or credential changes", and every other `chmod` is denied. Is that the right reading?

## What was built

- **Scope Grants (#147, #148, ADR-0102).** A scope request opens a `scope_change` Approval. A human grants what was requested or less, rejects it with guidance, or replans. Only that Task may write the granted paths, and the Plan doesn't change. Each Sensitive Path needs its exact path and its own choice. Overlaps are shown, and checked again in the decision's transaction. The path Gate records each Sensitive Path it lets through.
- **Questions and scope requests together (#149, ADR-0102).** They are opened together and decided separately. One new Attempt starts after the last required decision. Requests from before this version stay Questions.
- **Denying dangerous operations (#150, ADR-0103).** A factory hook checks every Claude Code tool call with versioned rules, and denies the call if the hook itself fails. Denials are recorded without the command.
- **Runs whose hook can't be confirmed (#151, ADR-0104).** They are stopped and never accepted, even at exit 0. Only a human retries, and only that step.

**Claude Code 2.1.295 or later is now required.** Before that version, a tool call goes ahead when its hook fails. With an older one, setup can't be finished, and a runtime that uses it doesn't start. The installed 2.1.332 passes `factory doctor`'s offline checks.

Migrations 0052 to 0054 only add a table, columns and indexes. `inbox decide` has new `--path` and `--sensitive-path` options (CLAUDE.md §6).

## Exit tests

| Test | Result | Where |
|---|---|---|
| **E8** | Passes | `scope-grants` scenarios and unit tests; `scope-race` integration test |
| Hooks (no exit test of their own) | Pass, with the stand-in CLI only | `hooks` scenarios; `dangerous-operations` unit tests; `hook-records` and `hook-unstopped` integration tests |

## Tests run

**On `1bbed18`, with a clean working tree: `pnpm test --maxWorkers=5` passed 1445, failed 0, skipped 0, in 157 files** (822 s; 1-minute load average 8 at the end). Only the number of workers differs from `pnpm test`: it runs every test with its normal time limits, and retries none. `pnpm typecheck` and `pnpm lint` passed on the same code before the commit. Only docs changed after it.

**The earlier full runs didn't pass:**

| Run | Workers | Result |
|---|---|---|
| `4a68345` (code from before the review) | 12 | Stopped partway: 27 failures in 9 files so far, and no error messages. 10 were this slice's hook scenarios. The review's agents were running too |
| `2951cc8` (review fixes) | 12 | **56 of 1444 failed**, in 23 files (950 s) |
| `main` (`b5ed63b`), as a control | 12 | **13 of 1191 failed**, in 8 files (666 s). Slice 3's report has the same code (only docs differ) passing 1191 of 1191 in 523 s earlier that day |
| `2951cc8` | 5 | **3 of 1444 failed** (847 s) |

- **The 3 failures were caused by this slice, not by load.** Onboarding's fake Claude Code was too old and lacked `--settings`. They had also failed in the 12-worker run. Both are fixed, and a new scenario covers 2.1.294 and 2.1.295. It was written after the version check, and wasn't seen to fail without it.
- **The other 53 failures passed with 5 workers,** with no change to the code. 34 of the 56 were 30-second time limits, and 7 were runtimes not ready within 10 seconds. Others were failed assertions, dropped connections, Jobs in an unexpected state and a script that ran out. Those 53 tests also pass in the run above.
- **The likely cause is too many tests at once on a machine that had become slower,** with this slice's extra tests adding load. **That isn't proven,** and why the machine is slower isn't known. macOS reported no thermal or CPU limit. The runtime and the CLI start about as fast as on `main`. Five shared files, run once on each version with one worker, all passed: their 35 common tests took 249 s on `main` and 245 s here. A slowdown elsewhere is still possible.

**Which tests failed first.** All 13 of the first Scope Grant scenarios, all 19 of the first hook scenarios, and the first unit tests failed before their code. Some then needed their own mistakes fixed. The `scope-race` tests were written after the code. With the overlap check in the transaction turned off, the race test failed: both decisions were granted. Reading the code again found that a tool call with a malformed id counted as confirmed. Its tests failed before the fix. `hook-unstopped`, and the scenario for a held review after a restore, were written after the code and not seen to fail. Trying hostile input by hand found a stack overflow (fixed, with a test).

**Existing tests:** the two that expected a scope request to be a Question now expect the Approval, and one scenario about answering such a Question was removed. ADR-0081 replaces that behavior, and new tests cover it and the old requests. The path Gate's unit tests call its new function with the same checks. Others only changed a version number: the Task Packet, its template, or the fake Claude Code.

## Code review

Two agents reviewed `b5ed63b...a532f37` by reading the code, one against the standards and one against the spec. The spec agent also tried commands against the built rules. **They haven't reviewed the fixes (`2951cc8`, `1bbed18`).**

**Spec: 10 findings.** Fixed:

1. After an expired lease or a shutdown, a run whose hook couldn't be confirmed could start again by itself.
2. A secret scan's Blocker could hide that an old process might still be running, so another could start beside it. The standards review found this too.
3. Common commands got past the rules, such as `bash -euo pipefail -c 'git push'`, `psql -tAc 'DROP TABLE …'` and `npx -c`. A normal commit message with an apostrophe was denied.
4. After a Replan, two Tasks could run in parallel and write the same granted path.
5. Some answers never reached the planner. **Partly fixed:** answers given after a Replan was requested still don't.
6. A successful result was accepted with no other event in the stream, and so no hook record.
7. The Integration Task's agent could change a Sensitive Path granted to another Task, if its own globs covered it. **The wider gap is older and still open** (spec issue 58).
8. A crash after a human's retry could ask them again, a run's denials could be recorded twice, and a crash with no output counted as a missing hook.

Its other two points are questions 2 and 3 above.

**Standards:**

- **Fixed:** a missing event and lost usage when a process isn't proven stopped, wrong text on a retry, SQLite's files beside the database not protected, misplaced comments, and outdated docs.
- **Not done (judgement calls):** the path Gate's record of exceptions doesn't name its SHAs (the Attempt does). Nor are some repeated checks and updates shared, or proposal Stage Blockers given their own owner type (they use the Stage Run's id in the Task and Attempt fields, as before).

**How the fixes are tested.** 21 new unit and integration test cases failed before them. So did 5 of 6 new scenarios, run against the old code. **The sixth, a review whose lease expires, passes with and without its fix,** so it doesn't reproduce that race. **No test covers the secret scan fix from start to finish.** `hook-unstopped` covers only how a process that isn't proven stopped is recorded.

## What wasn't tested

- **Nothing in this slice is `[real]`.** No real Harness Run, GitHub, key or token was used: only the Fake Harness, the stand-in `claude` CLI, the fake GitHub and generated fake secrets. `factory doctor` ran its usual offline checks on the installed CLI (version, flags, and whether it has a login).
- How the real CLI orders its events and hooks, reports a denied call, or treats managed settings that turn hooks off.
- The Blocker, and the retry, of a process that can't be stopped.
- Windows, and an upgrade of a real older database with work in progress.

## Known limitations

- **Claude Code rejects a call with invalid input before its hooks run.** Its run is then stopped and waits for a human. How often that happens isn't known (spec issue 57).
- A Harness Run that was in progress during the upgrade has no hook, so it waits for a human.
- The rules find commands that name their work, not what a script, a package script or another language does. A Bash command can still read credentials. Some harmless commands are denied, such as `curl` to a local server. Protected branches are recognized only by their usual names.
- A path with glob characters, such as `app/[id]/page.tsx`, is read as a glob, and can't be granted as a Sensitive Path.
- On the dashboard, only requested paths can be chosen. An exact path inside a requested glob needs the CLI.
- The Delivery Report and the PR don't list grants.

The ADRs have the rest.

## Decisions and spec issues

ADR-0102 to ADR-0104. New spec issues: **57**, a tool call rejected before its hook runs, and **58**, the Integration Task's Sensitive Paths.
