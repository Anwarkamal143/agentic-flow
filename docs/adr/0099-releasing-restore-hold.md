# Checking a restored factory and releasing its hold

**Status:** accepted (#143, Phase E slice 3, 2026-11-30). Routine and reversible choices within ADR-0083. Resuming a Job is in ADR-0100.

## Decision

- **Two audited decisions, both against the version shown.** `factory hold confirm-original-stopped` says that the original is stopped. The factory says each time that it can't verify this. Only then do the checks run, and `factory hold check` runs them again. `factory hold release --report <id>` releases the hold on exactly the report that was reviewed. Without the confirmation, nothing outside the factory is read and nothing can be released: it stays read-only. The confirmation is kept across a restart.
- **A report counts only for the runtime that made it.** After a restart it is still shown, as from before the restart, but the checks must run again and the new report be named.
- **The checks only read** (`restore-checks.ts`): each Artifact against its hash, each commit a Job needs, the factory's branches on each remote (`git ls-remote`, nothing fetched) and each unmerged pull request. During them the port sends only `GET`, and git may run `ls-remote`. Everything else stays off, also if a check fails.
- **Changes and problems.** A *change* is something a Job goes on from by its own rules: its pull request was merged, closed or reopened at the head the factory pushed, while the Job waits for its merge. A *problem* blocks the Job's resume: any other difference, such as a branch at another commit (whoever made it), a branch or pull request the backup doesn't have, a branch that is gone, a damaged Artifact, a missing commit, or **anything that can't be read**. A finished Job can't be resumed, so its remote differences are only changes. The report also lists lost Worktrees, Harness Runs with unknown usage, and branches of Jobs the backup doesn't have.
- **A release with problems is allowed.** They block only their own Jobs, which stay paused.
- **The release starts nothing.** This runtime's switches stay off, and the hold ends at the next start, which says so everywhere. Like an account change (ADR-0096), everything is then built the normal way.
- **Every Job that was unfinished is still paused** (`restored_jobs`) until a human resumes or cancels it. Whatever picks work leaves it out (claims, closures, pull requests, polling, merges), and `changeJob` refuses every change to it with 409 `job_paused`, except the restore, its resume, its cancel, and the hold an account change adds at a start (refusing that would stop every start). The Inbox refuses before anything else, because some decisions (`reopen_pr`, `rerun_checks`) act on GitHub before they are saved. A Budget's Approval can still be decided, since it only adds to a limit. `job cancel` works at once.
- **The Budgets' gap** (ADR-0098) lasts until the original is confirmed stopped. Until then, it may still be using some.

## Known limitations

- The factory can't verify that the original is stopped. If it isn't, both could act once Jobs are resumed.
- What changes on GitHub after the checks is seen only when a Job is resumed, which checks again.
- A Job the original created after the backup is noticed only by its branches on GitHub. Nothing else of it is known.
- The checks don't cover issues, comments or CI results. Those are read normally once a Job goes on.
