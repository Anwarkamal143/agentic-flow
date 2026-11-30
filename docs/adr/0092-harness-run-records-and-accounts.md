# Harness Run records and Harness Accounts

**Status:** accepted (#131, #133, Phase E slice 2; implements part of ADR-0082). The choices below are routine and reversible.

## Decision

- **One place starts and finishes every Harness Run:** `HarnessRuns` (`apps/runtime/src/harness-runs.ts`), shared by the Task scheduler and the proposal-Stage scheduler. Each caller's own records are written in the same transaction as the event.
- **One `harness_runs` row for each Harness Run** (migration 0041), with its account, Job, owner (an Attempt or a proposal Stage Run), Role, number, spool and usage. It is written before the process starts and ends once: an ended row never changes, so a re-attached run's usage is counted once. A Harness that didn't start had no Harness Run, so its row is removed. Every change to a row has its event in the same transaction. `harness_run_record.*` (`created`, `adopted`, `removed`, `uncertain` and `lost`) is about the record, under the row's id. `harness_run.*` (`started`, `finished` and so on) is still about the Harness Run itself, under its execution id.
- **States:** `running`, `uncertain`, `finished`, and `lost` (the process stopped with nothing watching, so its usage is unknown). `running` and `uncertain` are open: the process may still be running.
- **An open row is ended only on proof.** After recovery and on each heartbeat, each open row that nothing is waiting on is checked through its spool (ADR-0012). It is `lost` if the process has exited or is gone, if there is no spool (it never started, or it ran inside a runtime that is gone), or if the computer has restarted since. Otherwise it is `uncertain`. Recovery reads the spools before it removes any, and keeps those of open rows. Each proposal Harness Run now has its own spool, so a new one never removes the old one's proof.
- **Usage:** `inputTokens` still includes cache reads and writes, which are now also recorded separately. A total is input plus output. A count the Harness doesn't report is unknown, never zero: totals add up only what is known, and say how many Harness Runs are unknown. A cache count missing from Claude Code's `usage` is taken from `modelUsage` if every model reports it. A running Harness Run isn't in the totals yet. The row's times use the clock of ADR-0091, since monthly periods will read them.
- **Attempts keep their own usage** (the developer's), so older usage stays readable. Older Harness Runs get no `harness_runs` row. The upgrade lists each in `unrecorded_harness_runs` (migration 0046), so Budgets count its usage as unknown, never zero, and nothing about it is invented.
- **One Harness Account is created** on the first start with a Harness, from its id and billing only, never from a credential. It gets a permanent id, a default name, and a `harness_account.created` audit entry by `system:migration`. Nothing is paused. In the same transaction, a Harness Run still in progress from before accounts gets its row. At most one account can be active (a unique index).
- **API and CLI:** `GET /v1/harness-accounts`, `POST /v1/harness-accounts/:id/set` (a key, its value and an optional `expectedVersion`; audited), `GET /v1/harness-accounts/:id/audit` and `GET /v1/jobs/:id/usage`; `factory account list` and `factory account set`. `job show` and the dashboard's Job page list each Harness Run's usage. The dashboard's new Account page shows the accounts. The full Usage and Budgets page is #182.

## Consequences

- The factory can't reliably detect a login changed outside it. `account list` and the Account page say so.
- A process that leaves its group can outlive the one the spool names (ADR-0012), so "stopped" means the group leader stopped.
- If a spool has no readable pid, its row stays `uncertain` until the process writes its exit status or the computer restarts.

## Tests

Scenarios `harness-accounts`; integration `harness-account-migration`; unit `usage`.
