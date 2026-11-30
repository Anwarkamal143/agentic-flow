# Resuming a restored Job

**Status:** accepted (#144, Phase E slice 3, 2026-11-30). Routine and reversible choices within ADR-0083.

## Decision

- **Old Approvals of external actions end with the release,** in its transaction (`restore-approvals.ts`), so none can be used at any point after it. Covered are those still open, and those decided but not proven carried out:
  - `merge` items, and the Blocker Approvals held by `pull_request`, `merge_approval`, `merge` or an Integration Task. These include reopening a pull request, re-running checks, retrying a merge and publishing a rewrite.
  - approved merges of pull requests the backup doesn't show as merged. If `merge` had started, it is superseded, and `merge_approval` starts again.
  - an approved rewrite that `pull_request` hadn't published (it asks again by itself), and one that hadn't been adopted.
  - a cancelled Job's cleanup.

  Each becomes `cancelled`, with the event reason `superseded_by_restore`. Who decided it and how stay on it. What still needs a decision gets a new item, with another id, a version above any the old one had, and another subject: `approvals.restore_id` is part of the subject that people see and decide on, while the factory's own lookups keep using the plain one. Stored Merge Gates are cleared, so merging is offered only after GitHub is read again.
- **`factory job resume <job>`** checks the Job again (ADR-0099). Any problem, or anything that can't be read, refuses it with 409 `restore_blocked` and is kept as the Job's recovery Blocker (`restored_jobs.blocker_json`), which the CLI and dashboard show. The human fixes it, for example by putting a branch back, and resumes again, or cancels. There is no option to adopt newer commits.
- **A lost Worktree is made again only from a commit the factory recorded:** the newest head recorded in it, or else its base. Commits its branch had beyond that are kept at `refs/factory/unrecorded/<worktree>` and never used. The command says which commit was used, what was kept, and that uncommitted work is lost. Only Worktrees the next Attempts need are made. Those of approved Plan Tasks and of a Task being rebuilt stay `lost`, and closure leaves them alone. If a crash comes before the resume is recorded, the next one accepts a Worktree already made at that commit, and refuses anything else there.
- **Setup runs again in it** (`worktrees.recreated_at`), because its dependencies are gone.
- **The factory's own interrupted Attempts** record a head only once verified. With that head unknown, the next Attempt merges the Task Branches again (`mergesAgain`), merges the moved base in again, or reads the branch on GitHub again. It never verifies a base without the work: the Gates could pass without it.
- **Nothing starts by itself.** Interrupted work still waits for its `recovery_uncertain` decision (ADR-0098). Its Retry counts as usual. Gates stay tied to their SHAs, so a base that moved since is merged in and verified again by the usual rules (ADR-0041).
- **A resume or cancel changes only its own Job.** Both are audited or recorded on that Job, with its expected version. A Job an account change also held needs a second `job resume` for that.
- Budgets and Usage Windows need nothing special (ADR-0098): the lost usage stops a Budget with a soft or hard limit until it is authorized, and a Usage Window ends at its reset.

## Known limitations

- A Job with a pull request or branch the backup doesn't have can't be resumed. The factory never adopts them. Deleting an unexpected branch can clear its problem, but GitHub keeps a pull request, so that Job can only be cancelled.
- A push refused before the backup, and decided to be tried again, is tried again once the Job is resumed. It wasn't carried out, and the branches are checked first.
- The other Jobs' normal `git fetch` can download a blocked Job's newer commits as remote-tracking refs. Nothing uses them.
- Between the check and the next poll, GitHub can change again. From then on, the usual foreign push rules apply (ADR-0042).
- No scenario covers the replaced Approvals of an unpublished or unadopted rewrite, or redoing an interrupted base merge-in or foreign push.
