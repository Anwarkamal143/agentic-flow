# Usage Windows and other account limits

**Status:** accepted (#135, #136, Phase E slice 2; implements part of ADR-0082). The choices below are routine and reversible. Both tickets share one pause, so they are one change.

## Decision

- **A limit is part of how a Harness Run ended** (`HarnessExit.limit`: its kind and its reset time, if reported). The kinds are `usage_window`; `rate_limited` and `overloaded`, which are temporary and never called a Usage Window; and `login` and `credit`. Only a failed Harness Run has one.
- **For Claude Code, it comes only from structured events,** never from text. The names were read from the installed CLI (2.1.332) without running it. The adapter uses the last top-level assistant event's `error` name, or else the result's `api_error_status`. A later one without an error means that the run recovered. A subagent's error doesn't count. A rate limit is the Usage Window's only if the last `rate_limit_event` was `rejected`; its `resetsAt` is in seconds. `rejected` alone isn't a limit, since the run may still succeed. **No real limit has been seen,** so this mapping isn't `[real]`.
- **The limit pauses the Harness Account** (`harness_accounts.pause_json`, migration 0043), in the transaction that records the run's end. The admission rule (ADR-0093) then refuses both claims and every start, with the reason `account_paused`. The pause survives restarts and stays with its account. Each change to it raises the account's version, so `account resume --expect-version` can't end a newer pause.
- **With a known reset,** the pause ends then, by the clock of ADR-0091, and everything goes on. The later of two resets counts. A reset that has passed, or that isn't a valid time, is unknown.
- **With no reset,** the time is an estimate and labelled as one: 15 minutes for a Usage Window, doubling up to 2 hours. A temporary limit starts at 1 minute and doubles up to 15. These last two numbers aren't in ADR-0082. Then exactly one Harness Run is tried: the claim that reserves its place (in its `BEGIN IMMEDIATE` transaction) has the try. A clean exit ends the pause, and another limit doubles the wait. Anything else proves nothing, so the next one is tried alone. Limits met by runs that were already running don't double it. Usage Windows and temporary limits each have their own wait. A Usage Window takes over from a temporary limit at once and starts at 15 minutes.
- **`login` and `credit` wait for the human.** Nothing is retried until `factory account resume <account>` (`POST /v1/harness-accounts/:id/resume`, audited). It can end any pause early; if the limit still holds, the next Harness Run pauses the account again.
- **An interrupted implementation** still goes through the factory's inspection and secret scan, so its work is kept (as a WIP commit) and a secret still blocks it. If the scan passes, its Attempt ends `interrupted` as `usage_limited`, `rate_limited` or `account_unavailable`, and the Task goes back to `ready`. The next Attempt has the cause `continue`: it has the same Worktree and Findings, and counts as neither a Retry nor Rework.
- **An interrupted review or proposal Stage repeats only that Harness Run,** with its re-prompt's problems, in a fresh Session. It waits as in ADR-0093, so stored outputs are never made again.
- **The limit and what happens next are saved with the run's end,** so a crash right after it doesn't turn it into a Retry. An unconfirmed process is never repeated (ADR-0092, ADR-0093).
- **A rescan whose developer had met a limit is not scanned again:** its next Attempt is `continue`. Otherwise it would be rescanned forever.
- **Work never moves to API billing.** Nothing in a pause changes the billing or the environment.

`factory status`, `account list`, `job show`, and the dashboard's Jobs, Job and Account pages show the pause.

## Consequences

- A Usage Window that the CLI reports only in text isn't recognised: that Harness Run fails as before.
- A Claude subscription can have extra usage turned on outside the factory. The factory can't control that.

## Tests

Scenarios `usage-window` (E2; Fake Harness and stand-in CLI); integration `claim-race` (one try); unit `account-pause`. Not `[real]`.
