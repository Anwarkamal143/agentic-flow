# Phase D — Multi-project, multi-repo, onboarding: phase report

Status: **accepted by the human** (2026-11-29). The rest of this report is as written for that review, apart from follow-up 1. Accepting the phase didn't settle the commit-rewriting crash window. **It and most of the other follow-ups were fixed afterwards (ADR-0076, ADR-0077; PR #119, merged into `main` on 2026-11-29)**; [Follow-ups](#follow-ups) says which, and what is still open. Phase E has not been started.

**Nothing in Phase D was `[real]` when this report was written** (since then, only commit rewriting has been tried on the real GitHub: see [Follow-ups](#follow-ups)). Every result below comes from the Fake Harness and the fake GitHub (`tests/support/github.ts`, over real local HTTP). No Phase D code has run with the real Claude Code or against the real GitHub, and `pnpm test:real` was not run. The local tier (Tier 0) is still a guardrail, not isolation.

**Contents:** [read this first](#read-this-first-commit-rewriting) · [what was built](#what-was-built) · [exit tests](#exit-tests) · [test runs](#test-runs) · [how it was built and reviewed](#how-it-was-built-and-reviewed) · [human decisions](#human-decisions-already-made) · [to check](#for-the-human-to-check) · [limitations](#known-limitations) · [test history](#test-history) · [spec issues](#spec-issues) · [ADRs](#adrs) · [follow-ups](#follow-ups)

## Read this first: commit rewriting

**What it does (code review finding S1, story 99, ADR-0072).** The factory now **makes some of the agent's commits again**. A commit message such as "fixes #12" would close an unrelated issue once the PR merges, and a later commit can't change an earlier message. So, when the factory inspects an Attempt (`inspect` → `rewordCommits`), and before that Attempt's head is recorded or verified, it:

- finds the Attempt's unpublished commits: those not reachable from the base, from any earlier Attempt's recorded head (`refs/factory/attempts/*`) or from a remote-tracking branch;
- puts an invisible zero-width space inside each closing keyword that is followed by an issue reference;
- makes those commits, **and every new commit that comes after them**, again. The trees, authors and dates stay the same; the SHAs change;
- keeps the original head at `refs/factory/reworded/<attempt-id>` in the Factory Clone, then moves the Task Branch;
- records an `attempt.commits_reworded` event with both heads.

Nothing already published is rewritten, and no force-push is needed. When no message needs a change, nothing happens.

**What to know before accepting it:**

- **Signatures are lost** on every commit made again (`git commit-tree` doesn't sign).
- **It is untested on the real GitHub.** The keyword rules follow GitHub's documentation. Tested by unit `closing-keywords` and one `pull-request` scenario, against the fake GitHub.
- **HTML that splits a keyword** across several elements isn't handled.
- A copied keyword keeps its invisible character. Commits pushed by someone else (a foreign push) are never rewritten, so their keywords still work.

### Crash between moving the branch and writing the event

Found by reading the code, then checked by calling the built `commitLeftovers` and `rewordCommits` twice on a scratch repository, as a resumed verification would. The runtime itself was **not** killed in this window; no test covers it, and the existing crash points don't include it.

| Step | If the runtime dies just after it |
|---|---|
| 1. New commits made, no ref moved | Harmless. On restart they are made again. |
| 2. Original head pinned at `refs/factory/reworded/<attempt-id>` | Harmless. On restart the same head is pinned, the branch moves and the event is written. |
| 3. **Branch moved (`git reset --soft`)** | **The event is lost for good.** The Attempt is `verifying`, so recovery resumes at verification and inspects again. The messages are already clean, so `rewordCommits` finds nothing to do and no `attempt.commits_reworded` event is ever written. |
| 4. Event written, in its own transaction | Nothing is lost. The head is recorded later, with the Attempt's result. |

**What still holds after a crash at step 3:** no commit is lost (the original head stays pinned), the Task Result may still name the original commits (the check reads the pin, not the event), and verification, review and the PR all use the new head. Nothing is redone by an LLM. **What is lost:** the database has no record that the commits were made again, or of the original head. The pinned ref is the only trace.

**Against CLAUDE.md §2:** the rule that fits is "Events are … written in the same transaction as the state change (outbox)". The change here is in git, not in a state table, and no transaction can cover both, so **the letter of the rule isn't broken**. No state table is ever wrong, and gates stay tied to SHAs. But **the audit trail isn't crash-safe**: the event can be missing for a change that did happen. Not redesigned at the gate. A likely fix is to record the intent before the branch moves, or on resume to write the missing event when the pin exists without one. **For the human: is this acceptable for Phase D, or should it be fixed first?**

**The same window also loses the WIP flag, with or without rewriting.** `inspect` commits the developer's leftovers as a WIP commit, but `attempts.wip_commit` is saved only once the Gates finish. A crash anywhere between (the whole verification, not just the moment above) resumes with a clean Worktree and stores `null`. The work is kept, and its commit message still says `wip:` and `Factory-WIP: true`, but `job show` and the Delivery Report no longer flag it for review. The scratch check showed this too. It is **older than Phase D**: that code predates it. It falls short of ARCHITECTURE §7 step 1 (leftovers are a *flagged* WIP commit) and needs its own ticket.

## What was built

The factory now runs several Projects fairly, freezes configuration from a full hierarchy, verifies only with commands a human confirmed, and delivers one Job across several Repositories in a fixed order. It can ask questions before planning, start Jobs from GitHub Issues, export and import its configuration, and guide a first setup in the dashboard.

| Issue | What it adds | ADR |
|---|---|---|
| (design) | The Phase D grilling, Q1–Q35 | 0049–0053 |
| #94 | The Job API returns a list of Repositories (prefactor) | 0054 |
| #95 | First-class Projects: `project create / list / show / config set`; `repo add` refuses an unknown Project | 0055 |
| #96 | The Factory Level in the database: versioned and audited; `concurrency.global` copied in once | 0056 |
| #97 | Recipe < Factory < Project < Repository < Job < Task, narrowing only for permission values, one frozen section per Repository (D3) | 0057 |
| #98 | Read-only effective-config pages: frozen on the Job, a live preview on the Project and Repository (D3) | 0059 |
| #99 | Fair scheduling with aging and per-Project limits, for Tasks and proposal Stages (D2) | 0058 |
| #100 | Repository Profile v2 and Profile Detection; `repo profile detect / set` (D4) | 0060 |
| #101 | Sensitive Paths forbidden to every Task | 0061 |
| #102–#104 | Verification by profile command name only, built in three steps (expand, migrate the tests, refuse free shell) | 0062, 0063, 0064 |
| #105 | Multi-repo Jobs: the Plan, the Delivery Order, execution, upstream work as read-only context (D1) | 0065 |
| #106 | One review and one PR per Repository, the ordered Merge Gate, Delivery Report v7 (D1) | 0066 |
| #107 | Triage may choose the Repository set; a human confirms a set of more than one | 0067 |
| #108 | `repository_not_writable` and Partial Completion (D5) | 0068 |
| #109 | Cancel cleanup questions per Repository | 0069 |
| #110 | The contract step, offered as a follow-up Job | 0070 |
| #111 | The clarification engine for triage and specification | 0071 |
| #112 | GitHub Issues intake, `job create --from-issue`, `Closes` / `Refs` in PRs | 0072 |
| #113 | `config export` and `config import` | 0073 |
| #114 | The onboarding wizard and `factory status` progress | 0074 |
| Fixes | Flaky tests; the C4 `rerun_checks` race; the code review findings (H1–H3, S1–S6, T1–T5) | 0058, 0066, 0068, 0071, 0072, 0074 amended |

Migrations 0030–0037 were added.

## Exit tests

All of them use the Fake Harness. D1 and D5 also use the fake GitHub. Every assertion was checked against ROADMAP's text, as amended by spec issues 48 and 49. **No coverage gap was found, so no test was added or changed at the gate.** Two exit tests are covered by more than one test together, as shown.

| Exit test | Tests (under `tests/scenarios/`) | Result |
|---|---|---|
| **D1** A multi-repo Job: the API expand step first, separate Worktrees and PRs, Delivery Order respected, not-atomic stated | `multi-repo.test.ts` ("runs api before web, each in its own Worktree and integration, in Delivery Order"): the order in which Tasks become ready and are claimed, and the separate Worktrees and branches. `multi-repo-delivery.test.ts` ("reviews and opens one PR per Repository, holds web until api merged, and reports the PRs as not atomic"): the PRs, the gate on web's merge, and the report. Same file, under `human_approval` ("under human_approval, offers web only once api is approved, and the factory merges api first") | pass (local Delivery, and fake GitHub) |
| **D2** Five Jobs across three Projects, limit 1, no Project starved | `fair-scheduling.test.ts` ("runs a Job of every Project before any Project its second, with no Project starved") | pass |
| **D3** A config change doesn't affect a running Job; a new Job gets it; the UI shows the source | `config-hierarchy.test.ts` ("D3: a config change after creation leaves the running Job unchanged; a new Job gets it, with its source") and `dashboard-config.test.ts` ("D3: after a config edit the previews change and the running Job’s page does not"): the stored values and the pages. `verification-commands.test.ts` ("runs the named command from the frozen profile with its arguments, and the Evidence names them"): a Job that runs to completion uses the command it froze, although the profile was changed after it was created | pass |
| **D4** A `CLAUDE.md` stays byte-identical when its Repository is registered | `repo-add.test.ts` ("clones from origin, reusing local objects, and never writes to the source checkout"): the checkout and the Factory Clone, and that the file is listed as an instruction file and a Sensitive Path | pass |
| **D5** A Repository that isn't writable: the Task blocked with the exact reason, the others continue, Partial Completion reported | `repository-not-writable.test.ts` ("blocks the unwritable Repository with the exact reason, delivers the other, and reports partial completion while blocked and after a cancel") | pass (fake GitHub) |

What to know when reading these results:

- **D1** is covered by two tests: the Worktree and ordering checks run with local Delivery, and the PR checks against the fake GitHub. "Expand-style" is the scripted Plan's shape (api adds a new export, web uses it); the factory doesn't judge whether a change is really additive.
- **D2, spec issue 48:** "each Project has a Job in flight before any starts its second" is measured at each Job's first Task claim. **Spec issue 49:** a wait is the number of other Projects' claims made while the work was ready, not milliseconds. The 2× bound is unchanged. The claim race is tested separately, in `tests/integration/` (not an exit test).
- **D3:** in the two tests named D3 no Harness is configured, so the "running" Job is active but waits at triage. They check the frozen values and pages. The third test checks what a Job that actually runs uses, for a profile command only; no scenario changes each of the other frozen values while a Job runs. **By design**, the scheduler reads `concurrency.global`, `concurrency.perProjectJobs` and `scheduling.*` at each claim. They are never frozen, so a change also reaches existing Jobs (ADR-0056, ADR-0058).
- **D5:** the exact reason comes from the fake GitHub's permission answer (no push permission). A Factory Clone that isn't writable is covered by a unit test of the rule, not by this scenario.

## Test runs

The gate run, 2026-11-29, on **`9ca9b50d8b57096f6bf8f9caf13316501ef44dff`** (the tip of `phase-d/integration`) with a clean working tree:

```
pnpm install                     Done
pnpm typecheck                   exit 0
pnpm lint                        exit 0 (ESLint, Prettier, "Migrations are up to date with the schema.")

pnpm test --maxWorkers=4         exit 0; the gate's only full run, not repeated
                                 Test Files  120 passed (120)
                                 Tests       967 passed (967)    Duration 803 s

pnpm exec vitest run --maxWorkers=4 <the 8 exit test files>
                                 exit 0
                                 Test Files  8 passed (8)
                                 Tests       39 passed (39)      Duration 110 s
```

- The 120 test files are 48 unit, 7 integration and 65 scenario files. The three `[real]` files weren't run.
- The exit test files, run on their own (test counts per file):

| Exit test | Files | Tests passed | Exit-test cases among them |
|---|---|---|---|
| D1 | `multi-repo` (2), `multi-repo-delivery` (5) | 7 / 7 | 3 |
| D2 | `fair-scheduling` (2) | 2 / 2 | 1 |
| D3 | `config-hierarchy` (4), `dashboard-config` (3), `verification-commands` (4) | 11 / 11 | 3 |
| D4 | `repo-add` (12) | 12 / 12 | 1 |
| D5 | `repository-not-writable` (7) | 7 / 7 | 1 |
| **Total** | **8 files** | **39 / 39** | **9** |

- **Machine load:** `uptime` and the busiest processes were logged every few seconds during the full run (150 samples). The 1-minute load average was between 2.9 and 7.4 (median 6.2). No process from the other project appeared in those samples.
- **Commits after the tested SHA change documentation only:** `docs/phases/D.md`, `PROGRESS.md` and `README.md`. `pnpm lint` was run again on them and passed.

## How it was built and reviewed

- **Build.** Each ticket was built on its own branch and merged into `phase-d/integration`, which has one draft PR to `main` (#118). **This differs from the agreed plan** of one PR per slice (Phase D Q1, spec #93): the whole phase is one large PR (about 50,000 lines added in 236 files, tests and generated migration files included). Shared contracts and file ownership were recorded in `PROGRESS.md`.
- **Code review** of the finished integration branch had two passes:
  - **Standards: it sampled the diff and wasn't exhaustive.** Code it didn't sample had no separate Standards review.
  - **Spec:** the behaviour against spec #93.
- **The fixes** for H1–H3, S1–S6 and T1–T5 were checked against their report, and the commit-rewriting code was read. **The full fix diff had no second independent review.**
- **Source of this account.** The account of the code review above (the sampled Standards pass, the Spec pass, how the review fixes were checked, and that the full fix diff had no second independent review) comes from the session that ran Phase D and has no saved record this gate could check.
- **At this gate** the exit test assertions and the crash window were checked. The gate was not another code review.

## Human decisions already made

All of these are in `PROGRESS.md` "Human decisions".

| Decision | Outcome |
|---|---|
| Spec issue 48 (2026-11-22) | D2's "before any Project starts its second" is measured at each Job's first Task claim. No slot is held for queued proposal work. |
| Spec issue 49 (2026-11-28) | D2's ready-wait is counted in other Projects' claims, with the same 2× bound. |
| H1 (2026-11-29) | "Check again" works after a Partial Completion, and delivers only the held Repository. Earlier reports are never rewritten. |
| H2 (2026-11-29) | `clarification_cap_reached` asks the human to grant more rounds or cancel the Job. `discoverable_unresolved` can still only be cancelled. |
| H3 (2026-11-29) | In the wizard, a detected Claude Code logout only warns and doesn't block Finish. **The human chose this over a recommendation to keep blocking Finish.** (The decision is in `PROGRESS.md`; the recommendation isn't, and comes from the session that ran Phase D.) |

## For the human to check

The agents made these choices. The ADRs call them routine and reversible, and mark some of them as flagged for review. Commit rewriting and its crash window are [at the top](#read-this-first-commit-rewriting).

**Configuration and setup**

| ADR | Choice to check |
|---|---|
| 0057 | Recipe defaults don't limit lower levels, so a Project may set `planApproval: skip` when no level above it requires approval. There is no `repo config set`. |
| 0059 | The config pages are read-only. The preview leaves out overrides given when a Job is created. |
| 0073 | A new counter, `config_version`, covers every configuration change, and `--expect-version` checks it. A key left out of an entry the file names is **unset**; an entry left out entirely is kept. After registration, import is the only way to change a Repository's Merge Policy or merge method. |
| 0074 | The basics, harnesses and GitHub steps save no configuration. The wizard is optional, registers local paths only, and sets no setup command or required checks. "Confirm and register" also completes its step, and a retry keeps the profile already saved. |

**Profiles and verification**

| ADR | Choice to check |
|---|---|
| 0060 | A v1 profile is upgraded when read; its stored row changes only when a human runs `detect` or `set`. Candidate CI checks never become required checks automatically. Only `build`, `lint`, `test` and `typecheck` are detected, and `acceptsArgs` never is. |
| 0061 | Only a `writable` entry exactly equal to a Sensitive Path is a Plan error. Broader entries pass, and the path-scope Gate still blocks the Sensitive Path itself. A Task from before #101 that a new Plan carries over **keeps its old forbidden list**, without the Sensitive Paths. |
| 0062 | Jobs from before #102 give the developer no instruction files. The reviewer's packet never includes them. |
| 0064 | **A Plan accepted before #104 still runs its free-shell commands**, because a stored Plan is never validated again. |

**Multi-repo delivery**

| ADR | Choice to check |
|---|---|
| 0066 | Under `human_approval`, approving the earlier PR is enough to pass the later PR's `delivery_order` condition; the factory then merges in order. Waiting for the actual merge would deadlock. Under `never_auto`, only a real merge counts. If two merges happen between polls, the out-of-order flag may be missed. |
| 0067 | Approving the Plan also confirms a triage-chosen Repository set. To change the set, reject the Plan and create the Job again with `--repo`. |
| 0068 | If `repository_not_writable` is the only Blocker and the other Repositories' Tasks are all approved, those Repositories are delivered without the held one. The Blocker's kind is `infrastructure`, so the Job shows `blocked`. A refused push is recognised from **git's error text, not checked on the real GitHub**. In the code review changes (H1), "check again" adds new Stage Runs for the held Repository only, approvals already given still stand, and each `closure` Stage Run writes its own report. |
| 0070 | `plan.contract_criteria`: a Task that another Repository's Task depends on must cover at least one Acceptance Criterion. Whether that criterion describes the interface is left to judgement. The follow-up Job is offered only when every Repository's PR has merged on GitHub. The report is never rewritten, so it **keeps saying "pending"** after that Job is created; the Approval's decision names the Job. |

**Intake and questions**

| ADR | Choice to check |
|---|---|
| 0071 | A grant raises the cap for that one Stage (by 1 to 5), not the Job's frozen `maxQuestions`, which still sets the starting cap. The stored questions are then opened without another Harness Run. A Job at the cap shows `waiting_human`, not `blocked`. A re-specification never asks questions. |
| 0072 | `approvals.job_id` can now be null, because an issue's Approval comes before its Job. Other Repositories' PRs say `Refs owner/name#N`, because a bare `#N` would point at their own issue (spec issue 50). `--from-issue` accepts closed issues. From intake, a Job uses the issue text saved when it was offered, so later edits aren't picked up (one relabeled after a cancelled offer is read again); `--from-issue` reads the text when it runs. Closing keywords are broken in the PR title, in every PR body section except the factory's own `## Issue`, and in new Attempt commit messages. |

## Known limitations

The full list is in `PROGRESS.md` "Known limitations". The ones that matter most here:

- **Nothing in Phase D is tested on the real GitHub or with the real Claude Code.** That includes push permission, refused pushes, issue intake, PR bodies and closing keywords.
- **All of a Job's PRs open together** (S3, story 63), once every Repository's Tasks are approved, not as each Repository is ready. Kept as designed. A Repository held by `repository_not_writable` is the exception.
- **A `human_approval` Job can stay waiting.** If one PR is approved and a human then merges the last unapproved PR on GitHub, `merge_approval` keeps waiting. Merging on GitHub completes the Stage only once every PR has merged, and only an Approval starts the factory's merge, but none is left to give. To get out, merge the approved PR on GitHub or cancel the Job. **Found by reading the code, untested, and needs its own ticket.**
- **"Check again" (H1):**
  - PRs already open aren't polled while the held Repository's Stages run, so a stuck re-check delays their polling.
  - Each check after `closure` that finds the Repository still not writable adds another Delivery Report.
  - If `merge` or `pull_request` had already failed, the Job still ends `failed`.
  - The report wording when the re-checked Tasks fail is untested.
- **PRs are never atomic.** A human can merge out of order on GitHub; the factory flags this but can't prevent it.
- **Crash windows:** a missing `attempt.commits_reworded` event, and the older loss of the WIP flag ([above](#crash-between-moving-the-branch-and-writing-the-event)).
- **Projects** can't be deleted or renamed, and a Repository can't move between them (Q34). An import never deletes anything or registers a Repository.
- **Profile Detection** covers only `package.json` projects and GitHub Actions. It reads workflow files line by line, not with a YAML parser.
- **Three large pieces of code weren't split:** `InboxService.decide` with its per-kind deciders, and `rerunChecksFromItem` (both in `apps/runtime/src/inbox.ts`), and `packages/domain/src/index.ts`.

## Test history

The runs before this gate. Those in `PROGRESS.md`'s work log are marked **(log)**. The rest come from the session that ran Phase D and have no saved log that this gate could check.

**Causes found and fixed (log):**

| Failure | Cause |
|---|---|
| `plan-validation` priority test | Test timing: it read the order Attempts started, not the order Tasks were claimed |
| D2 | Test timing: it measured waits in milliseconds (spec issue 49) |
| The sandbox test's `ECONNRESET` | The fake GitHub's keep-alive |
| C4 | **A real race in the runtime**: a poll that began before a `rerun_checks` decision could open a false `ci_failed` Approval |

The #112 merge was pushed after two full runs that each had one failure: C4 in the first, `plan-validation` in the second. Both were known to be flaky and not yet fixed, and each file passed when run alone. (The log has only the #112 branch's own green run.)

**Not investigated:**

- `profile-migration`, `plan-route` B4 (twice) and `review` each failed while three test suites ran at the same time.
- The `blocker-approvals` dashboard test timed out at 30 s once, under heavy load (log, #113). The file passed alone.
- During the review fixes, `profile-migration` timed out again at 30 s and passed when re-run (log). The same full run had two other failures that were real bugs, now fixed (`proposal-stages` and `recovery`).
- One review-fix full run was stopped at **56 failures**, with the load average near 70 while another project's tests ran (log). Those failures weren't looked into one by one.
- Another review-fix full run left no result (log), so it counts as neither a pass nor a failure.

The review-fix branch then passed 967/967 tests in 120 files on `0e5e2ca` (log).

**On the merge commit `9ca9b50`, before this gate:** these failures are **intermittent and unexplained**.

| Run | Result |
|---|---|
| Full run 1 | **6 failed**, 961 of 967 passed: `api-key-billing` (2), `base-change` (1), `multi-repo-delivery` (1) and `pull-request` (2) |
| Each failed file, alone | Passed |
| Full run 2, same commit | 967/967 in 120 files |

- All 6 failed with `runtime did not become ready within 10s` and no output from the runtime.
- The four files finished one after another, with four workers. That fits one shared stall but doesn't prove it.
- The merge's one new startup argument is only stored by the `OnboardingService` constructor, which makes it an unlikely cause.
- The old tip wasn't run for comparison.

**At this gate,** the one full run passed 967/967, so **it didn't reproduce the startup failures**. The load stayed low throughout, so the load data neither confirms nor rules out load as a cause. One green run doesn't show that the problem is gone.

## Spec issues

| Issue | Status |
|---|---|
| 44 A planner-written command could install dependencies | Resolved (ADR-0051), implemented by #104 |
| 45 The order of configuration levels | Resolved (ADR-0049) |
| 46 Re-snapshotting a Job | **Decided after this report (2026-11-29):** Phase F |
| 47 `auto_if_low_risk_and_green` is in no phase's scope | **Decided after this report (2026-11-29):** Phase F, not Phase E. The wizard shows Controlled autonomy as "not available yet" |
| 48 Where D2 measures "before its second" | Resolved by the human |
| 49 How D2 measures waits | Resolved by the human |
| 50 `Refs #N` in another Repository | Resolved (ADR-0072): the factory writes `Refs owner/name#N`. Spec #93 itself isn't edited |

No new spec issue was raised at the gate. The older open ones in `PROGRESS.md` are unchanged. That includes 24 (`services` locks), which Q16 kept out of Phase D.

## ADRs

ADR-0049 to ADR-0053 record the design agreed with the human. ADR-0054 to ADR-0074 record the choices made while building it. All are in `docs/adr/` and indexed in `PROGRESS.md`; 0061 and 0062 were missing from the index and were added at the gate. During Phase D, ADR-0058 was amended for spec issue 49, and ADR-0066, 0068, 0071, 0072 and 0074 for the code review.

## Follow-ups

**For the human to decide:**

1. **Accept or reject Phase D: accepted 2026-11-29.** When the gate ran, no Phase D code had been merged to `main` (the design docs had, #116). PR #118's description says "Closes" for #93 to #115, so merging it closes all of them. Phase E waits for your go-ahead.
2. **Commit rewriting:** the human asked for the fix, and the record is crash-safe now (ADR-0076). It was also tried on the real GitHub (2026-11-29, ADR-0046): two merges with the keyword broken in the commit, the title and the body each left the issue open. The `[real]` test passed in run 3; run 1 failed on an npm crash in the sandbox's CI, and run 2 was inconclusive. **Not shown:** that GitHub read the agent's own commit, and a control with a whole keyword.
3. **A real multi-repo run.** No exit test needs one, but nothing in Phase D has been tested beyond the fakes.
4. **Spec issues 46 and 47: decided 2026-11-29.** Both are in Phase F.

**Suggested at the gate, and what happened since (ADR-0076; no tickets were created):**

- **Fixed:** a crash-safe record of reworded commits, and of the WIP commit.
- **Fixed:** the `human_approval` Job that stays waiting after a human merges the last unapproved PR. A scenario reproduced it first.
- **Fixed, with one thing not proven (ADR-0077):** the intermittent "runtime did not become ready within 10s" failures. The same symptom was reproduced with 48 runtimes starting at once, and the shipped runtime no longer shows it there (3.7 s). That this caused the 6 failures isn't proven. The 10 s limit is unchanged.
- **Done:** a test of the report when re-checked Tasks fail (its wording was already right), and polling open PRs during a re-check, to record only.
- **Done:** splitting the three large pieces of code, with no behaviour change.
