# Phase D follow-ups: crash-safe Attempt inspection, an approved merge that could wait for ever, polling during a re-check

**Status:** accepted (2026-11-29, asked for by the human: fix what the Phase D report left open). The choices below are routine and reversible. Amends ADR-0012 (a resumed verification), ADR-0038 (when `merge` starts), ADR-0068 (polling while a held Repository is checked again) and ADR-0072 (the rewording event). ADR-0075 (the test suite's speed) was made on its own branch and merged into this one.

## Context

The Phase D gate left these open (`docs/phases/D.md`, "Follow-ups"):

- **Two crash windows in an Attempt's inspection.** A crash after the Task Branch moved and before the database was written lost the `attempt.commits_reworded` event for good, and (older than Phase D) the `attempts.wip_commit` flag. The resumed verification found a clean Worktree and nothing to reword.
- **A `human_approval` Job that waits for ever.** One PR is approved, then a human merges the last unapproved one on GitHub. Only an approval started `merge`, and none was left to give. It had only been found by reading the code; a scenario now reproduces it.
- **Open PRs weren't polled** while a held Repository was checked again, and the report of a failed re-check was untested.
- Three large pieces of code, and "runtime did not become ready within 10s" failures with no known cause.

## Decision

- **Inspecting an Attempt again gives the same answer.** git is changed before the database, and no transaction covers both, so what a resumed verification needs is in refs written before the branch moves.
  - **The WIP commit** is made with `commit-tree` and pinned at `refs/factory/wip/<attempt-id>`; then the branch moves. `wip_commit` is read from that ref, never from the commit's message, which an agent could write itself.
  - **Reworded commits.** Making them again from the same head gives the same SHAs (same trees, authors, dates and parents). When nothing at HEAD needs a change but `refs/factory/reworded/<attempt-id>` exists, `rewordCommits` works the result out again from that ref. It returns it only if HEAD contains the new commits, and moves nothing. The event is written only if the Attempt has none, checked in the same transaction.
  - A test-only crash point, `attempt.after_inspect`, kills the runtime after the branch moved and before any database write.
- **The approved merge starts without another approval.** In a poll's transaction, `merge` is queued when every PR is merged, or approved at its current SHAs. That is the rule `approveMerge` already had, so no permission is added: each PR the factory merges was approved by a human. Time may have passed since, so this path also needs each unmerged PR open with its stored Merge Gate passing, and `merge_approval` waiting on the merge itself (not `ci_failed` or `pr_closed`). Such a state is never a quiet poll, so a Job already waiting goes on by itself. The merger still reads each PR again before merging it.
- **Open PRs are polled, to record only, while a held Repository is checked again** (`rechecking`), until the new `pull_request` Stage Run starts (it updates a PR at the version it read). This is checked again in the poll's transaction. Recorded: a merge, or news (checks, reviews, mergeability) of the same open head and base. Not recorded: a closed PR, a moved base or a push. Each needs a decision or a new verification, so the next `merge_approval` handles it. Feedback, base merge-ins, foreign pushes and body updates don't start here either. `rerun_checks` makes a poll in progress stale in this phase too.
- **The code is split, with no behaviour change.** `inbox.ts` keeps the service. `inbox-items.ts` has one item's reads, refusals and writes, `blocker-decisions.ts` one method per Blocker option, `blocker-effects.ts` what an option does to the Task, and `check-reruns.ts` the plan, request and record steps of `rerun_checks`. `packages/domain/src/index.ts` only re-exports; its code is in `project-contracts`, `workflow`, `effective-config`, `job-api`, `artifacts` and `events`. The package's runtime exports and the moved types are the same as before. It has no runtime import cycle: one the split had introduced passed typecheck and lint and failed only when the built package was loaded.

## The late runtime starts: not proven

*Update, 2026-11-29: reproduced and fixed in the shipped runtime, see ADR-0077. That this caused the 6 failures is still not proven. The rest of this section is as it was written.*

- **Measured on this machine:** a start takes about 1.0 to 1.3 s. In one CPU profile, about 45% of it was Node reading `package.json` files. ADR-0075 found that they are drizzle-orm's, and its preload for test runtimes cut the start to about 0.5 s here. It is merged into this branch, for test runtimes only: a runtime started by `factory start` still takes about 1 s.
- **Ruled out:** sleep. The Mac's power log has no sleep or wake between 14:08 and 14:21, when the run with the 6 failures ran (2026-11-29). A later run that did overlap sleeps passed.
- **Consistent with load, not proof of it:** ADR-0075 got the same error with too many workers. Another project's tests were running just before the failed run started, and the 5-minute load average just after it was 10.3 (the highest 1-minute average in the later green run on `109f7ff` was 9.5). No load was logged during the failed run itself.
- **Now:** the timeout error also gives the process's state, its CPU time and the load average, to tell a process that waited from one that was busy. The 10 s limit is unchanged, and the cause is still open.

## Consequences

- Each inspection that makes a WIP commit adds one ref to the Factory Clone, and nothing removes it, as with `refs/factory/attempts/*` and `refs/factory/reworded/*`.
- Verification cut short by a crash may leave files behind. As before, the resumed inspection commits them as a WIP commit; `wip_commit` then names that one.
- Tests: scenario `recovery` (+1: the WIP flag and one rewording event after a crash); `multi-repo-delivery` (+2: the approved PR is merged; it waits while its check fails); `repository-not-writable` (+3: the report of a failed re-check, with the earlier one unchanged; a merge recorded during a re-check; a PR closed during one still asks). The crash, both stuck-merge and the merge-during-a-re-check tests failed before their fixes. The failed report and the closed PR already worked, and were untested. Fake Harness and fake GitHub only.

## Not done

- Trying commit rewriting on the real GitHub. It needs the sandbox repository and a `[real]` run.
- H1's designed limits stay: each still-not-writable check after `closure` adds a report, and a `merge` or `pull_request` that had already failed still ends the Job `failed`.
