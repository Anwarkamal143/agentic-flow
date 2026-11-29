# C7: the `[real]` GitHub test and its sandbox

**Status:** accepted (#67, Phase C, C7). **C7 passed on 2026-11-17** (run 5, `Anwarkamal143/factory-sandbox#6`), after the Worktree setup command (spec issue 43, ADR-0047) and the merge-guard fix (#87); its PR changed no files, because run 4 had already merged `sum()` (see PROGRESS.md and `docs/phases/C.md`). The sandbox is the human's answer 4 (PROGRESS.md): `Anwarkamal143/factory-sandbox`, a dedicated throwaway repository, used only by the `[real]` tests. The choices below are routine and reversible.

## Decision

### The test

`tests/real/c7-github.test.ts` runs only with `pnpm test:real` (never `pnpm test`, never CI). It uses the real Claude Code (as A7 does) and the real GitHub:

1. Preconditions, each failing with its own message (none of them is a C7 result): `gh` logged in as the sandbox's owner with the `repo` and `workflow` scopes, and `claude` logged in.
2. The sandbox setup (below).
3. A factory home with `github.token: gh`, `pollIntervalMs: 10000`, and the Repository registered from a clone of the sandbox with `--merge-policy human_approval --required-check test`. Plan approval is skipped (Project config), so the merge is the human's one decision in the run.
4. One Job, "Add sum() to math.ts". The test waits for `merge_approval` to be `waiting_human`, then checks the PR on GitHub: open, head `factory/<job-id>/integration`, base `main`, the Job's marker in its body, and its head is the head the factory approved and pushed. That head is the reviewed SHA: the Integration Review's approved head when it ran, or, when it was skipped (one Plan Task, ADR-0035), a head whose tree is the tree of the Task head its review approved.
5. CI is real GitHub Actions. The test waits for the required check to pass and the `merge` item to offer `merge`, and checks that the policy condition is still pending and the PR is not merged.
6. **The human decides the merge.** The test prints the exact `factory inbox decide … merge` command (with that run's `FACTORY_HOME`) and writes it to `tests/real/results/c7-waiting.txt`, then waits up to 30 minutes. On each poll while it waits, it checks that the PR on GitHub is still unmerged. The test never decides it itself: a run nobody approves times out, unmerged.
7. After the decision: the Job is `completed`, the PR is merged on GitHub, the recorded merge SHA is GitHub's, `merge.approved` is audited by `user:local` for the reviewed head with method `merge`, and the merge commit's parents are (`main` before the run, the reviewed head).

Each run writes `tests/real/results/c7-<time>.json` (gitignored): the setup, the Job, the PR, the gate, the decision, the reasons it stopped, and the Job's logs.

### Credentials

The runtime keeps the token reference `gh`. Its pushes are plain git (ADR-0036), so the test gives the runtime, through `GIT_CONFIG_COUNT`, a github.com credential helper of `gh auth git-credential` only (the machine's own helpers are cleared for that URL). The pushes and the API calls then use the same login, and the operator's keychain is never consulted. The test reads the token with `gh auth token` for its own reads and never prints it.

### The sandbox setup (`tests/support/sandbox.ts`)

- **Seeded once.** A sandbox with no branches gets two commits on `main`: the generated `tiny-ts` fixture's own commit, then `.github/workflows/ci.yml`, one job named `test` that runs `npm install`, `npm run typecheck` and `npm test` on `pull_request` and on pushes to `main`. A sandbox with branches is never re-seeded. A `main` without that workflow is refused as "not a sandbox this test seeded", and nothing is changed.
- **The workflow kept current (#77).** The seeded workflow now also has the job `rerun-probe`, for `tests/real/rerun-checks.test.ts`: it fails its workflow run's first attempt when the head has `rerun-probe.txt`, and passes otherwise (so it never fails C7, which requires only `test`). Every workflow these tests seed starts with the header `# Seeded by the Software Factory's`. At each run's start, a `main` whose workflow carries that header but differs from today's gets one commit replacing it, pushed as a fast-forward (a `main` that moved meanwhile refuses the push). This is the only write to `main` after the seed. A workflow without the header is refused as "not one these tests seeded", and nothing is changed.
- **Cleaned at the start of each run, not at the end.** The run's own PR stays for the human to look at, and the next run cleans it up. It closes an open PR only when all three hold: its head branch is under `factory/`, the head is in the sandbox itself (not a fork), and its body carries a factory marker. It then deletes every `factory/*` branch, except one that is the head of an open PR the factory didn't open. Deleting that branch would close someone else's PR.
- **Scoped to one repository.** Every API request is built under `/repos/<owner>/<name>/`, and the full name is checked against GitHub's owner/name shape before anything is sent. The C7 test passes the constant `SANDBOX`. Apart from the sandbox, the test reads only `GET /user` (the precondition).

`tests/integration/sandbox.test.ts` drives the same client against the fake GitHub, over real HTTP: it seeds an empty repository once and refuses a `main` without the workflow. With a second repository holding a marked factory PR, it closes only the marked factory PR, deletes only the factory branches that no unmarked PR uses, and sends requests to the sandbox's paths only. For this the fake GitHub gained empty repositories and `GET /repos/{o}/{n}/git/matching-refs/{ref}`. This widens the integration tier (ADR-0025, ADR-0033) to a test-support GitHub client driven against the fake; CLAUDE.md §6 says so.
- **One page only.** The cleanup reads one page of 100 open PRs. With 100 or more it refuses and changes nothing, because a later page could hold an unmarked PR whose `factory/*` branch must be kept.

### Closing keywords (added 2026-11-29)

`tests/real/closing-keywords.test.ts` checks ADR-0072's broken closing keywords on the real GitHub, with the Fake Harness. The human allowed two more writes, in the sandbox only:

- **One issue per run.** `openSandboxIssue` creates it and returns the only way to close it, so no other issue can be closed. The test tries to close it at the end, whatever happened, and says so if it can't.
- **Merging its PR into `main`**, only after the human approves the `merge` item, as in C7. The probe file stays on `main`.

**The sandbox's CI uses Node 24** (for npm 11), through the workflow update above. Node 22's npm 10 crashes on the fixture's `npm install` ("Cannot read properties of null (reading 'edgesOut')"), reproduced with npm 10.9.4 and CI's 10.9.9; npm 11 installs it. The same npm 10.9.9 worked on 2026-11-17 and the sandbox has no lockfile, so a newer indirect dependency is the likely trigger (not confirmed).

**Runs (2026-11-29): 1 of 3 passed:**

1. **Failed** before any merge (`factory-sandbox#10`, issue #9): the npm crash failed the required check. Nothing was merged.
2. **Failed as inconclusive** (`factory-sandbox#12`, issue #11; merged as `4fcb156` after the human's approval). The test waited for GitHub to list the agent's commit (`d612ddc`) on the issue's timeline, and GitHub never did. It listed the merge commit, 2 seconds after the merge. What was seen:
   - The commit message, the PR's title and body, and the merge commit's message all had the broken keyword and no whole one.
   - Both commits are on `main`.
   - The issue stayed open for 10 min 12 s after the merge, until the test closed it. The timeline has no other `closed` event.

3. **Passed** on `49eb359` (`factory-sandbox#14`, issue #13; merged as `72b54b9` after the human's approval). After run 2, the test waits for the merge commit instead, and also checks that its message has the broken keyword. GitHub listed the merge commit 2 seconds after the merge. The issue stayed open for 2 min 10 s, until the test closed it; the timeline has no other `closed` event.

Runs 1 and 2 stay recorded as failed. **Not shown:** that GitHub read the agent's own commit (it is on `main`, but GitHub never listed it), and that a whole keyword would have closed the issue (there is no control; that is GitHub's documented behaviour).

## Consequences

- C7 needs the human to finish. It is a demonstration on demand, not a regression check.
- C5 on the real GitHub needs a review from a second account (Q7), so C7 doesn't run it. C1–C6 and C8 are proven against the fake GitHub only.
- A subscription usage limit hit during the run fails the Job with the CLI's reason (the usage-window pause is Phase E, E2). The outcome file records it, and it is not a C7 result.
