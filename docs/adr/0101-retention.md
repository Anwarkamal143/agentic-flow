# Retention

**Status:** accepted (#145, Phase E slice 3, 2026-11-30). Routine and reversible choices within ADR-0083.

## Decision

- **Off until a human turns on exactly what they previewed.** `factory retention preview [--days <n>]` (30 unless named) shows the files, sizes and Jobs that period would affect now, and deletes nothing. `retention enable --preview <id> --days <n>` takes only the newest preview and its own period. Another period needs a new preview; until it is turned on, the old one stays in force. `retention disable` turns it off and drops the preview. Turning it on or off is audited. Existing factories start with it off, and it isn't part of `config export`.
- **What can go is an allowlist:** the contents of `log`, `discovery` and `task_result` Artifacts. Every other kind is always kept, and so is any kind added later. All of these must also hold:
  - its Job finished at least that many days ago, by its last status event;
  - nothing about its Job still waits: no open Inbox Item, Harness Run that isn't ended, or cleanup still to be carried out. An open item can send a finished Job's held Repository back to work (ADR-0068);
  - nothing points at it: Evidence, a verification run, a Review, a criterion, a Task or an Inbox Item. So every verification output is kept, because Evidence stands on it;
  - **every** Artifact with the same content may go too, because contents are shared by hash;
  - it isn't written but not recorded yet (`ArtifactStore.isUnrecorded`);
  - it is a regular file at an Artifact content's path.
- **Only those files are deleted.** Rows, events and audit entries always stay. Worktrees, branches, refs and backups are never touched: only a path of the form `artifacts/sha256/…` can be deleted.
- **It runs at each start and a day after each run.** It never catches up. If a backup is running then, it logs that and waits for the next day or start. Turning it on doesn't run it at once.
- **Never beside a backup or in Restore Hold.** Each starts in a transaction that checks for the other (`beginRetentionRun`, `beginBackup`). A backup asked for during a run is refused, with the reason. A restored factory has retention off and no preview, and needs its own.
- **Each deletion has three steps.** One transaction checks all of the above again and marks the Artifacts `removing` (`artifact_removals`). The file is deleted. Then they are `removed`, each with an `artifact.removed` event. Nothing else runs between the check and the deletion. At the next start, what a crash left `removing` is settled before anything reads an Artifact: the file is deleted, or, if another Artifact has the same content by then, the marks are removed (`artifact.kept`). The run then goes on, and its one audit entry names everything it deleted. If the period changed meanwhile, the run just ends.
- **Deleted contents are explained.** The Artifact's row and hash stay, with `removedAt`. Its content answers 410 `removed_by_retention` with the hash and date, and `factory logs` and the dashboard show both. Backups don't need them, and the checks of a restored factory don't report them.

## Known limitations

- The preview shows what would go now. Later runs also delete what becomes old enough by then.
- A full preview or run looks at every stored Artifact. With a very long history, the runtime can be slow to answer meanwhile.
- The time since a Job finished follows the computer's clock, so a clock set far ahead makes files old enough too early.
- Storage isn't limited otherwise: Worktrees, clones, the database and protected Artifacts still grow.
- No test covers an Artifact stored with the same content while a crash has left it `removing`.

## Tests

The unit tests cover the rule and its allowlist. The E10 scenario covers an upgrade-like start with it off, the preview, every protected record, content shared with an unfinished Job, a later backup and a restore. Others cover the schedule, turning it off, and a crash at each step. `retention-race` (integration) races real processes starting retention and backups: none overlap, but with retention's check turned off, hundreds do.
