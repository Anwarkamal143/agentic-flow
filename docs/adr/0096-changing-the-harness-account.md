# Changing the Harness Account

**Status:** accepted (#139, Phase E slice 2; implements part of ADR-0082). The choices below are routine and reversible.

## Decision

- **Which account the settings name** depends on the Harness id and the billing only. The model, command, prices and script can be edited freely. Each account keeps its last Harness settings (`harness_json`, migration 0045), which hold no credential.
- **A change goes to** an account the factory knows (`--to`) or a new one (`--new`), which keeps the Harness settings, with another billing if given. `--from-config` takes the settings `config.json` has now, to confirm a hand edit. A new account with the same settings is how the operator records another login.
- **Previewed, then confirmed:** the preview shows both accounts with their limits, every unfinished Job, every Budget (and whether it would become unenforceable), and how many Harness Runs are open. Its id is a hash of all of that except usage, Job status and the open runs. Confirming another preview, or one whose facts have changed, is refused. So is confirming while a Harness Run is open (`running` or `uncertain`), or while another change is pending.
- **Pending:** the change (`account_changes`; only one can be pending) and its audit entry are saved in one transaction. The admission rule (ADR-0093) then starts no Harness Run (`account_change_pending`). `account withdraw` ends it and is audited. `config.json` isn't touched while a change is pending, so there is nothing to undo.
- **At the next start, before recovery,** the factory checks again that no Harness Run is open, that `config.json` matches the active account or the change, and that the new settings' Harness can be used (installed, its options supported, and an API key set if it needs one). If the check fails, the change stays pending with the reason, and the runtime keeps the active account's settings, so it can re-attach a Harness Run but starts none. If those settings can't be used either, it starts with no Harness, so the human can still settle the change. The same holds for a hand edit.
- **Activation:** one transaction switches the account and saves its settings, ends the change, and holds every unfinished Job. Then `config.json` gets the new Harness settings (only that key, renamed into place), and the change records that (`config_written`). After a crash between the two, the next start only writes the file. If a human has changed the file's Harness or billing since, it isn't overwritten: it is a hand edit, below.
- **Held Jobs:** a Job already held by an earlier change stays held by that one. Each waits (`job_held`) until `factory job resume <job>` (`POST /v1/jobs/:id/resume`, audited) or its cancel. The hold stops Harness Runs only. The factory's own steps can go on, as they use no account. New Jobs aren't held.
- **Nothing is moved or reset:** usage, pauses, limits and account Budgets stay with their account. Project and Job Budgets keep counting across the change.
- **A hand edit** that names another account is found at startup. The runtime uses the active account's saved settings and starts no Harness Run (`account_mismatch`). It clears at the next start once the file is restored, or once a confirmed `--from-config` change is applied. Without a Harness in `config.json`, nothing runs, as before.
- **Work never moves between billing modes on its own.** Only a confirmed change does that, and then each unfinished Job needs its own resume.

**API and CLI:** `GET /v1/account-changes`, `/audit`, and `POST …/preview`, `…/confirm` and `…/withdraw`; `factory account change`, `account withdraw` and `job resume`. `factory status` and the dashboard's Account page show a pending change or a hand edit. `job show` and the Job page show why each Job waits.

## Consequences

- A login changed outside the factory can't be reliably detected. `account list`, `account change` and the Account page say so.
- A hand edit made while the runtime is running is noticed only at the next start.

## Tests

Scenario `account-change` (Fake Harness, the stand-in CLI and a generated fake key). No scenario reaches an open Harness Run at startup, or an `uncertain` one at confirmation. Both use the same check as the active run that the scenario does refuse.
