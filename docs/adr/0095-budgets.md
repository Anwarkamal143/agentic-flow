# Budgets

**Status:** accepted (#137, #138, Phase E slice 2; implements part of ADR-0082). The choices below are routine and reversible. Both tickets share one rule and one Approval, so they are one change.

## Decision

- **A Budget** (`budgets`, migration 0044) sets limits on one unit (`tokens` or `usd`) for a Job, a Project or a Harness Account. There is none until a human sets one. `warn`, `soft` and `hard` are each optional and must rise in that order. `cancelOnHard` is off by default and needs a hard limit. Changes are live and audited.
- **Usage is never kept twice.** It is read from `harness_runs` each time: every Harness Run but those still running, with the unrecorded older ones as unknown (ADR-0092). A run counts in the month it ended, or, while unconfirmed, the month it started.
- **Periods:** a Job's Budget covers the whole Job. Project and account Budgets follow the calendar month in `budgets.timezone` (a Factory Level key; UTC by default). At the next month, a pause lifts and its Approval is superseded. A finished Job's Approval is superseded too. `budget_periods` keeps what a human authorized in a period, and its one warning (the `budget.warned` event, also shown in `budget list` and on the Account page).
- **The pure rule** (`evaluateBudget`) stops new Harness Runs when a soft or hard limit is reached, when there is more unknown usage than a human accepted, or when the limit can't be enforced. Every Budget that applies must allow the run: it is part of the admission rule (ADR-0093). So running work and the factory's own steps finish, and a review that waits holds nothing.
- **Dollar limits are refused at every scope while the active account is a subscription** (for an account's Budget, while that account is one). One set earlier is shown as unenforceable. If it is soft or hard, it also stops new work until authorized. A human may remove it with an edit, unless it was reached while it could still be enforced.
- **The Approval** (kind `budget`) is about one Budget and period, and only one is open at a time. Only a Job's Budget has a Job. `authorize` needs an amount, added to the soft and hard limits for that period. It also accepts the unknown usage so far, and more unknown usage asks again. A dollar limit that can't be enforced asks once per period, since every run's cost is unknown then; after that it limits nothing for the rest of the period, and it is still shown as unenforceable. `keep_paused` leaves the same item open but deferred, so it can still be decided. When an authorized amount is used up in the same period, a new item opens: without one, nothing could continue.
- **An edit can't replace the Approval** (`editBypassesApproval`). Raising or removing a limit that the period has already reached is refused, whatever was authorized since, and so is any edit that would let stopped work go on. Lowering a limit is always allowed.
- **A hard limit with `cancelOnHard`** cancels the running Harness Runs it covers, based only on known usage. The request (`harness_runs.stop_requested_by`) is saved before the process is stopped, and their exit is recorded as `cancelled` with `stoppedBy: budget`. A run that exits 0, or meets a limit on its account, ended by itself. That holds even if it did so after a crash and before the stop was carried out. The work then goes on as after an account limit (ADR-0094). A developer's Attempt ends as `budget_stopped`, with its work inspected, scanned and kept, and the next one is `continue`, counted as neither a Retry nor Rework. A review or proposal Stage repeats only that run. The Job stays open. A limit reached while a run is starting stops it once it has started.
- **After a crash** during a stop, a process that is still running is re-attached and stopped, and one proven stopped ends as above.
- **An unconfirmed process is `recovery_uncertain`.** If nothing proves that a Harness process stopped, recovery blocks the Task and keeps the process record. This applies to every Attempt, not only one that a Budget stopped. Before, it queued a Retry, which only the start check of ADR-0093 held back. "Retry now" accepts the same proof as ADR-0092.

**API and CLI:** `GET /v1/budgets`, `POST /v1/budgets/set`, `GET /v1/budgets/:id/audit`; `factory budget list | set`; `amount` when deciding an Inbox Item (`inbox decide <id> authorize --amount <n>`, and a field with no default on the dashboard). Budgets are shown on the dashboard's Account page; the full page is #182. Every place that lists Budgets says that Harness Runs that run at the same time can go over a limit.

## Consequences

- Changing `budgets.timezone` near the end of a month can move now into the next or previous month. The change is audited.
- Budgets aren't part of `config export`.
- If SIGKILL doesn't end a process, its Harness Run stays open: it keeps its place and nothing starts beside it. Its Task becomes `recovery_uncertain` only when the runtime restarts.

## Tests

Scenarios `budgets` (E1); unit `budgets` (month ends, timezones and daylight-saving changes too). No scenario covers a month that ends while an Attempt is running.
