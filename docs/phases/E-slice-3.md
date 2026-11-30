# Phase E, slice 3: Backup, Restore Hold and retention

**Status:** merged on 2026-11-30 (PR #187), and #146 is closed. The rest of this report is as written before the merge. The go-ahead is for slice 3 only. The agent took it from the user's `/implement #123` on 2026-11-30, after slice 2 was merged; no separate question was asked (PROGRESS, "Human decisions"). PR #187 was pushed and opened with the user's approval (2026-11-30).

## What was built

- **Backup (#141, ADR-0097).** `factory backup create` backs up a running factory: the database (redacted again), the Artifacts it needs, the configuration, and a git bundle for each Factory Clone, with needed commits that no ref reaches. Anything missing fails it, and the manifest is written last. Ref deletion waits meanwhile. `factory backup verify` is read-only and needs no runtime.
- **Restore Hold (#142, ADR-0098).** `factory restore` makes a new home from a checked backup, with a new token and paths. Its first start takes the database over in one transaction. A few low-level switches then stop every worker, process, GitHub request, API change, and git command that isn't a known read.
- **Releasing the hold (#143, ADR-0099).** A human confirms that the original is stopped, and read-only checks report what differs. The human then releases the hold on exactly that report. Every unfinished Job is still paused.
- **Resuming a Job (#144, ADR-0100).** Old Approvals of external actions are cancelled and asked again. Each Job is checked again before it resumes, and newer remote commits are never adopted. A lost Worktree is made again only from a commit the factory recorded.
- **Retention (#145, ADR-0101).** Off until a human previews a period and turns on exactly that one. Only three kinds of Artifact content can be deleted, and only if nothing points at them.

Migrations 0047 to 0051 only add tables, columns and indexes. The new commands are in CLAUDE.md §6: `backup …`, `restore`, `hold …` and `retention …`. The dashboard has a new Backups page, and every page shows Restore Hold. `@factory/backup` is a new package.

## Exit tests

| Test | Result | Where |
|---|---|---|
| **E3** (now complete) | Passes | `redaction-corpus` scenarios, including a backup's database, Artifacts, configuration and manifest (not its git bundles) |
| **E6** | Passes | `restore`, `restore-hold` and `restore-resume` scenarios; `restore-hold` and `restore-approvals` integration tests |
| **E10** | Passes | `retention` scenarios and unit tests; `retention-race` integration test |

## Tests run

On `f1f62bf`, with a clean working tree: `pnpm test` (the full suite, with the build) **passed 1191, failed 0, skipped 0, in 150 files** (523 s; 1-minute load average 19 at the end). `pnpm typecheck` and `pnpm lint` pass on the same commit. Only docs changed after it.

**Three full runs before that had failures:**

- **`a862f1a` (#142): 7 of 1156 failed.** Six timed out and one failed an assertion. **One real bug:** every CLI command loaded the backup package, so each started about three times slower (970 ms instead of about 300 ms). After the fix, the six affected files passed (33 tests). `cli-start` now counts the modules loaded. How much the machine's load added wasn't measured.
- **`be51acc` (#145): 2 of 1177 failed,** both new tests. One made too many CLI calls for its time limit. The other didn't script a run that a restart causes. Both were fixed.
- **`311ec09` (review fixes): 1 of 1191 failed,** in `pr-closed`, an existing test that counts polls after a cancel. The likely cause is a poll already running when the Job was cancelled. The code on `main` has the same order, but the failure wasn't reproduced. Run alone, its file passed 5 times out of 5 on this commit, and 3 out of 3 on `main` before the comparison was stopped. The test wasn't changed.

**Which tests failed first.** The first scenarios of #141 to #144 failed before their code, and some then needed their own mistakes fixed. The retention tests and the integration tests were written before or alongside the code, but weren't seen to fail first, except `cli-start` and 9 of the 10 in `restore-approvals`. Turning off a protection made the tests fail for: redacting a backup's database, redacting its Artifacts, pausing ref deletion, merging again, setting up again, and retention's check for a backup. The direct test of the hold's switches has controls, but they weren't each turned off. For the review findings, 13 tests failed before the fixes.

**Existing tests:** none was weakened. `redaction-corpus` gained the backup checks. Two of this slice's own tests changed after they were first committed. The `verify` test now checks once, not after each file, that a repaired backup passes, and has a longer time limit. The E10 test now lists the refs right before retention runs, because a restart pins an interrupted head.

## Code review

Two agents reviewed `e1086c0...be51acc` by reading the code, one against the standards and one against the spec. **They haven't reviewed the fixes.**

**Spec: 7 findings, all fixed:**

1. An account change while a restored Job was paused stopped every later start.
2. An old decision could still force-push, or open a new pull request, after a restore.
3. A second restore left the first one's replacement Approvals usable.
4. A second restore could overwrite the ref that keeps unrecorded commits. **No test covers this case.**
5. A file that couldn't be deleted left retention running, which refused every backup. A later start could delete it even after retention was turned off.
6. A push retry decided before the backup was still carried out. This was listed as a limitation.
7. An interrupted Attempt's head wasn't pinned, so every later backup could start to fail. This was listed as a limitation too. Attempts ended by an expired lease or a cancel had the same problem, and are fixed too, but only the crash case has a test.

**Standards:**

- **Fixed:** state changes without an event, and updates that didn't check the state again; a git check that two runners skipped; a Budget time that didn't use the test clock; and the missing ARCHITECTURE updates. Of several restores into one home at once, a loser could also delete the winner's database. That home then started empty and **without a hold**. Directories are now claimed, and the runtime refuses such a home. The claim has a test; the refusal doesn't have one of its own.
- **Didn't apply:** "Nothing in progress" in PROGRESS is about file ownership, and is right.
- **Not done (judgement calls):** sharing the "not removed by retention" filter and the git runners, types for retention's states, moving the crash points out of `closure.ts`, and removing or using retention's `version`, which nothing checks.

## What wasn't tested

- **Nothing in this slice is `[real]`.** No real Harness, GitHub, key or token was used: only the Fake Harness, the stand-in `claude` CLI, the fake GitHub and generated fake secrets.
- A restore on another computer, operating system or factory version, and an upgrade of a real older database.
- Large databases, Artifact stores and repositories, and a full disk.
- A second restore from start to finish. Its replacement Approvals are tested on seeded rows.
- An approved rewrite that wasn't adopted, and redoing an interrupted base merge-in or foreign push.
- Turning off each of the hold's switches alone, and a crash between making a Worktree again and recording the resume.

## Known limitations

- Backups aren't encrypted and have no uncommitted work, and their git bundles may hold secrets. Checksums show damage, not who made a backup.
- The factory can't verify that the original is stopped.
- The runtime doesn't answer while SQLite copies the database. Fetches wait until a backup ends.
- A Harness can delete commits itself (Tier 0). So can git, for a head recorded unpinned before this version. A backup that needs one fails and names it.
- A Job with a pull request the backup doesn't have can only be cancelled.
- An Artifact redacted in a backup has another hash there than the events that name it.
- On one computer, a copy needs another port than the original.
- A retention preview shows what would go now. Later runs also delete what becomes old enough.

The ADRs have the rest.

## Decisions and spec issues

ADR-0097 to ADR-0101. Two choices go a little further than the spec's wording. The release takes effect only at the next start, so nothing can begin in a half-released runtime. Retention can delete only listed kinds of Artifact, so a new kind is always kept. There are no new spec issues.
