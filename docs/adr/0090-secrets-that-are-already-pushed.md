# Secrets that are already pushed

**Status:** accepted (#129, Phase E slice 1, 2026-11-29). Implements the "already pushed" part of ADR-0080. Routine and reversible.

## Decision

- **How one is noticed.**
  - **A foreign push:** its head is fetched and scanned like any Attempt's. It came from the remote, so a match is `secret_exposed`.
  - **An open pull request:** the poller scans the pushed head again when its newest scan used other rules or another base, for example after a variable is marked. A recorded scan that didn't pass holds the merge without another scan, so a crash between recording it and the hold loses nothing (crash point `secret_scan.after_published`).
  - **An approved merge:** the merger scans the approved head again right before it merges.
  - **A push or a rebuild:** if a match is found before a push, or the remote turns out to have the Job's branch when a human chooses a rebuild, the remote's `factory/<job-id>/*` branches are fetched and checked. This catches a push that was never recorded. A rebuild is then refused, and its Blocker becomes `secret_exposed`.
- **What the human is told:** the secret is already exposed and must be rotated, and cleaning up the branch doesn't undo that. Nothing claims the push was prevented.
- **What stops:** the Task isn't approved, nothing is pushed, and the factory doesn't merge. While `merge_approval` is held, its merge items are superseded. The poller still records facts and follows a push to the branch, but starts no Rework, base merge-in or approved merge, and leaves new feedback unread until later. If `merge` was running, it is superseded, and a new `merge_approval` holds it. A human can still merge on GitHub: the factory can't stop that.
- **Options: check again, or cancel the Job.** There is no rebuild, and the factory never rewrites the branch.
- **"Check again" reads the remote now.** It fetches the base, so a newer one merged into the branch doesn't count, then every `factory/<job-id>/*` branch (writing no ref) and scans all the commits each one adds. If any still holds a secret, the item stays open with a note and a new version (`still_exposed`). If the remote can't be read, nothing is decided.
- **Rotating the secret doesn't make a branch clean:** commits that matched the old value still count after a restart (ADR-0088).
- **Once the branches are clean,** a head the factory doesn't have takes the foreign push route: a rewrite that drops approved commits needs `foreign_push_rewrite`, and the adopted head is scanned, verified and reviewed. If the Integration Task is blocked, its next Attempt fetches the remote's head the same way. Otherwise the Stage that was held goes on. A rewrite the poller sees takes the same route without "check again".
- `rescan` on a scan that `merge_approval` holds is the same check, because what didn't finish was a scan of what is on the remote.

## Known limitations

- GitHub can keep a removed commit reachable, for example through the pull request's own refs, forks and caches. Only branches are checked, so rotating the secret is what protects it.
- A different value for a variable that was already marked, after a restart, doesn't change the rule version, so the poller doesn't notice it. The scans before a push and before a merge do.
- A Plan Task blocked because its commits are already on GitHub can't go on even once GitHub is clean: its own commits still hold the secret, and a Job with a pull request can't be rebuilt. The only way out is to cancel the Job.
- If the human merges on GitHub while the merge is held, the Job completes and the item closes. The scans still show the exposure.
