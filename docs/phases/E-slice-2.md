# Phase E, slice 2: Harness Accounts, usage and Budgets

**Status:** merged on 2026-11-30 (PR #186), and #140 is closed. The rest of this report is as written before the merge. The go-ahead is for slice 2 only. The agent took it from the user's `/implement #123` on 2026-11-30, after slice 1 was merged; no separate question was asked (PROGRESS, "Human decisions").

## What was built

- **One place for every Harness Run (#131) and a test-only clock (#132, ADR-0091).** Leases and process timeouts keep the real time.
- **Accounts and usage (#133, ADR-0092).** The current settings become one Harness Account, and nothing is paused. Each Harness Run has one record, written before its process starts and ended once, only on proof. Unknown usage is never zero, including that of Harness Runs from before the upgrade.
- **A limit on concurrent Harness Runs (#134, ADR-0093).** One rule decides whether any Harness Run may start. A review or re-prompt that can't start waits with no Lease, capacity token or process, then goes on at exactly that run.
- **Usage Windows and other account limits (#135, #136, ADR-0094).** A structured limit pauses the account across restarts, and the interrupted work goes on afterwards, counted as neither a Retry nor Rework. Login and credit errors wait for the human.
- **Budgets (#137, #138, ADR-0095).** Token and dollar limits for a Job, a Project or the account, off by default. Going past a soft or hard limit takes a specific amount, through an Approval. A hard limit cancels running work only if that is turned on.
- **Changing accounts (#139, ADR-0096).** A change is previewed and confirmed, can be withdrawn, and applies at the next restart after another check. Each unfinished Job then waits for its resume or cancel. A hand edit of `config.json` to another Harness or billing is no longer adopted silently.

Migrations 0041 to 0046 only add tables, columns and indexes. The new commands are in CLAUDE.md §6: `account …`, `budget …`, `job resume`, and `inbox decide … authorize --amount`. The dashboard has a new Account page.

## Exit tests

| Test | Result | Where |
|---|---|---|
| **E1** | Passes | `budgets` scenarios and unit tests |
| **E2** | Passes | `usage-window` scenarios, `account-pause` unit tests, and the one-try race in `claim-race` |

## Tests run

On `002b508`, with a clean working tree: `pnpm test` (the full suite, with the build) **passed 1138, failed 0, skipped 0, in 139 files** (476 s; 1-minute load average 18 at the end). `pnpm typecheck` and `pnpm lint` passed on the same code before it was committed. Only docs changed after that.

**Four full runs before the code review had failures:**

- **#134:** one real bug. A crash before a process wrote its pid left its Task waiting forever. Fixed, with a scenario that failed first.
- **#135 and #136:** one race in a new test, whose window is now wider, and two existing tests that timed out under load. Run alone, their file passed 3 times out of 3, and took as long as on the commit before. The rerun was green.
- **#137 and #138:** a wrong edit had removed the GitHub poller's start, which the focused tests didn't cover. Restored; the rerun was green.
- **#139:** one existing startup test timed out under load (1127/1128). Run alone, it passed 5 times out of 5.

The first full run after the review fixes failed 3 existing tests, because a new event changed the history they check. The event was changed, not the tests. The next run, on `c989bfd`, passed 1137/1137. The run above adds the fix to the Budget Approval's text (below).

**Not every test was seen to fail first.** Most scenarios were, but the `account-limit` ones were not, except for the bug above. With the admission rule turned off, 5 of the other 6 failed, and so did the race test for the limit. The race test for the single try, the new unit tests and the upgrade test also weren't, except those added for the review. Some new scenarios needed their scripts or assertions corrected while the code was being written. PROGRESS has the details.

No existing test was weakened. The list of configuration keys in the `factory-level` unit test gained `budgets.timezone`. One test file and the stand-in CLI were extended (`claim-race`, `claude-stub.mjs`), and `usage` has new unit tests.

## Code review

Two agents reviewed `8c14c0a...c83a8b2` by reading the code, one against the standards and one against the spec. The fixes were not reviewed again by those agents.

**Spec: 10 findings, 9 fixed.**

- **Failing tests came first for 8 of the 9:** a hand edit could stop the runtime from starting; a Budget edit could get around the Approval, in two ways; one kind of limit could use another's wait; older usage counted as zero; a dollar limit that can't work asked again after every run; an API error the run had recovered from could pause the account; a finished Job's Approval stayed open; and a stop request could hide how a run had really ended.
- **No test reproduces the ninth:** a hard limit reached while a run is starting could miss it. The fix checks again once the run has started.
- **Not changed:** the review's base. The user decided to keep the current rule (spec issue 56).

**Standards:**

- **Fixed:** state changes saved without an event, account versions, updates that didn't check the state again, stale docs and comments, internal fields in the accounts API, and how the `subject_ref` of a Budget's Approval was built in several places. Failing tests came first for two: a second account change named the wrong change on a held Job, and an old version could end a newer pause.
- **Not done (judgement calls):** sharing the list of in-progress states, moving older audit writes to the new helper, passing "unconfirmed" into `decideRecovery`, removing two small pass-throughs, and the import cycle between the account modules.

## After the code review: the Budget Approval's text

Session s-factory-63 found, by reading the code, that the Approval's text was wrong for a dollar limit that can't be enforced. It said there was no unlimited option, but authorizing turns that limit off for the rest of the period while the account is on a subscription. This session confirmed and fixed it, with two more bugs: after an account change, a decision on the old text was accepted, and authorizing more while the limit could be enforced erased the once-per-period decision. One new `account-change` scenario covers all three, and the switch back to an API key, which nothing covered before. It failed before the fix; with only the once-per-period fix undone, it fails at that step. The two reviewers haven't reviewed this change.

## What wasn't tested

- **Nothing in this slice is `[real]`.** No real Harness, GitHub, key or token was used: only the Fake Harness, the stand-in `claude` CLI, the fake GitHub and a generated fake key.
- **No real limit has been seen.** Claude Code's event and error names come from the installed CLI (2.1.332), read without running it. Another version could differ, and a limit it reports only as text isn't recognised.
- **Account changes:** an open Harness Run at startup, or an `uncertain` one at confirmation.
- **A process that SIGKILL doesn't end,** and a month that ends while an Attempt is running.
- **An upgrade from a real older database.** The integration test takes the new records out of a current one.
- **Speed** with a very long history: Budgets read recorded usage each time.

## Known limitations

- The factory can't reliably detect a login changed outside it, or control extra usage turned on for a subscription.
- Harness Runs that run at the same time can go over a limit, and the UI says so.
- A run that can't be proven stopped keeps its place until it writes its exit status, its process group is gone, or the computer restarts. An account change waits for it.
- A hand edit made while the runtime is running is noticed only at the next start.
- With Local Delivery, the factory never checks whether the default branch moved, for any review. With a pull request, it checks before the first push, on each poll while it is open, and right before merge (spec issue 56).
- A held Job's factory steps can still go on; only its Harness Runs wait.
- Budgets aren't in `config export`. Changing `budgets.timezone` near the end of a month can change the current period.
- The full Usage and Budgets page comes in slice 9 (#182).

## Decisions and spec issues

ADR-0091 to ADR-0096. Two choices go beyond ADR-0082's wording: temporary limits wait from 1 to 15 minutes, and recovery now blocks a Task with `recovery_uncertain` whenever nothing proves that its Harness process stopped. The user answered both spec issues directly on 2026-11-30: **55** (a Budget may ask again in one period, and a dollar limit that can't be enforced asks once per period) and **56** (a review that waited adds no check of the default branch). Both are resolved.
