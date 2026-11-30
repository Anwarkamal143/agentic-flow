# Waiting for a Harness Run

**Status:** accepted (#134, Phase E slice 2; implements part of ADR-0082). The choices below are routine and reversible. Usage Windows and Budgets (#135 to #138) wait the same way.

## Decision

- **One rule decides whether a Harness Run may start** (`harness-admission.ts`). It returns every reason it can't. Both claims ask it before they take anything, and `HarnessRuns.start` asks it again in the transaction that writes the run's row. Waiting is capacity: never a failure, a Blocker, a Retry or Rework.
- **The account's limit** is `maxConcurrentRuns` (1 to 64; unlimited by default), set with `factory account set <account> maxConcurrentRuns <n|unlimited>` and audited. It is read live. It counts open Harness Runs (`running` and `uncertain`, ADR-0092) and reserved places.
- **A claim that will start a Harness Run reserves a place:** a `capacity.account` lease, in the claim's `BEGIN IMMEDIATE` transaction. The place becomes the run's row when the run starts, and is given back if it can't start. It also goes when a Task's claim ends. At startup, all places are removed, as no claim of an earlier runtime will use them. A run's place is free once it ends, so verification holds none.
- **Work without a Harness never waits for one.** The claim works out what the next Attempt does (`attempt-plan.ts`, which the Attempt itself also uses): merges, base merge-ins, foreign pushes and rescans reserve nothing.
- **A review or re-prompt that can't start waits without its claim.** Its Attempt saves the one Harness Run it needs next in `wait_json` (Role, number and, for a re-prompt, what was wrong). It then gives back its Lease, capacity tokens and ports, with `attempt.waiting`. Its state and Worktree don't change. A later claim goes on with the same Attempt (`attempt.resumed`) at exactly that run. A waiting Attempt is in flight, so it goes on even if a Replan was requested, and the Replan waits for it. Recovery leaves it waiting, and cancelling its Job cancels it.
- **A proposal Stage's re-prompt waits the same way:** its Stage Run goes back from `running` to `queued` with its `wait_json`.
- **A review that waited uses the same SHAs.** If its Worktree changed meanwhile, no reviewer runs, and the usual staleness rule sends the Task back for Rework.
- **No second process starts beside one not proven stopped.** A Task or Stage Run waits (`process_unconfirmed`) while any of its earlier Harness Runs is open. Each start first checks whether those have stopped. The process group's id is now saved with the run, because a crash can come before the process writes its pid to the spool. If the group is gone, the process has stopped. If it exists, that proves nothing, because its id may have been reused.
- **Why work waits is worked out when it is read,** never stored: `waits` in `GET /v1/jobs/:id/usage`, `job show` and the dashboard's Job page. `account list` and the Account page show the places in use.

Migration 0042 adds `harness_accounts.max_concurrent_runs`, `harness_runs.pid`, and `wait_json` on Attempts and Stage Runs.

## Tests

Scenarios `account-limit`, with a control run that has no limit; integration `claim-race`. With the admission rule turned off, the race test and every `account-limit` scenario written by then failed, except the one for invalid limits. The scenario for a process group that is gone was written after a full-suite failure, and failed before its fix.
