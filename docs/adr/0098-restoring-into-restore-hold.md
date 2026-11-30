# Restoring a backup into Restore Hold

**Status:** accepted (#142, Phase E slice 3, 2026-11-30). Routine and reversible choices within ADR-0083. Checking and releasing the hold is in ADR-0099.

## Decision

- **`factory restore <backup> [--workspace-root <dir>]`** makes the factory home at `FACTORY_HOME`. It needs no runtime. It first runs every check of `backup verify`, and refuses a backup with more migrations than it knows. The home and the workspace root must be empty or not exist, and apart from the backup. It copies the Artifact contents and the database, and makes each Factory Clone from its bundle. `origin` comes from the database, never from the old clone's configuration, which an agent can change. Then it writes `restore.json` (the new paths), `config.json` with the new workspace root, and last a new token. It claims both directories first (ADR-0097), so of several restores into one home, exactly one goes on. If it fails, only what it made is removed, and only from directories it claimed. If it is cut short, there is no token, so the home can't start.
- **The restore command changes nothing in the database.** Every backup's database is already marked `snapshot` (ADR-0097). The runtime refuses one unless `restore.json` names the same backup, so copying `factory.db` by hand can't start work. It also refuses a home whose `restore.json` names a backup its database wasn't made from. Such a home would otherwise start empty and without a hold.
- **The first start takes it over in one transaction** (`restore-takeover.ts`), so a crash leaves it undone or done:
  - Clones and Worktrees get paths in the new workspace root. Every Worktree that wasn't removed becomes `lost`, a new state.
  - Every lease and recorded process is dropped. Harness Runs lose their pid and get a spool path in the new home. Open ones become `lost`, with unknown usage.
  - An Attempt in progress is `interrupted`. Its Task is `blocked` with `recovery_uncertain`, which says that its uncommitted work is lost, and its Blocker Approval opens, marked as this restore's. It never becomes a Retry by itself. A claimed Task whose Attempt never started is `ready` again. If its Job was being cancelled, both end as `cancelled`. A running proposal Stage, `pull_request`, `merge` or `closure` goes back to `queued`.
  - Each unfinished Job is `paused` (`restored_jobs`), and the restore is `held`.
- **The hold is in the database, and a few switches enforce it.** At startup, before anything else is made, `enterRestoreHold` turns off what everything goes through: every worker's loop, every process, every GitHub request, and every git command that isn't a known local read. Every API change is refused with 409 `restore_hold`, except shutdown, and so are `doctor` and the onboarding checks, because they can run `gh auth status`, which calls GitHub. Claims and the start of a Harness Run also ask the database. No Harness is made or probed, no account change is applied, and no recovery, sweeper, period or alarm runs. The switches can't be turned back on: that takes a restart.
- **Budgets.** Usage since the backup is unknown, so it counts like one more Harness Run with unknown usage (ADR-0095), and a soft or hard limit stops new work until a human authorizes more. It applies to a Job's Budget if the Job was unfinished in the backup, and to a Project's or account's months from the backup onward (ADR-0099 says until when). `restoredFrom` says why. Usage Windows are kept as they were, and shown.
- `status` and every dashboard page show the hold. `GET /v1/restore` returns it.

## Known limitations

- `gh auth token` still runs at startup, so the token can be redacted. It reads the local login and calls nothing.
- The configured port is kept, so a copy on the same computer can't start while the original uses that port. Set another one in `config.json`, or `FACTORY_PORT`.
- A Fake Harness script, checkouts and credentials are outside the home, so they aren't in the backup.
- Events, Task Packets and old backup records still name the original's paths. They are history, and nothing uses them.

## Tests

The E6 scenario restores beside a running original and checks the copy's history byte for byte, the original's processes, Worktree and backup, and a restart and a crash. Another has a pull request waiting to merge, a decided cleanup that isn't carried out yet, and a labelled issue. The copy makes no request, and as a control the original, started again, does. `restore-hold` (integration) checks each switch alone, because they overlap in a running factory.
