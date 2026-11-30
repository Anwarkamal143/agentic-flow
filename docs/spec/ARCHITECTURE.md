# Architecture

How the factory works. Product behavior and priorities are in `PRODUCT_SPEC.md`; phase scope is in `ROADMAP.md`. Sections are tagged **[MVP]**, **[v1]** or **[Later]**.

---

## 1. Topology [MVP]

```mermaid
flowchart LR
    Browser --> Dash[apps/dashboard<br/>Next.js]
    CLI[apps/cli] -->|HTTP| RT
    Dash -->|HTTP + SSE| RT[apps/runtime<br/>long-lived Node process]
    RT -->|sole writer| DB[(SQLite WAL)]
    RT --> FS[(.factory/artifacts)]
    RT --> WT[git worktrees]
    RT --> AG[agent processes]
    RT --> GH[GitHub API — polling]
    Dash -.->|optional read-only| DB
```

- **`apps/runtime` owns everything stateful**: the scheduler, the dispatcher, agent child processes, worktrees, the outbox publisher, the GitHub poller and the HTTP API (Fastify or Hono). It runs whether or not a browser is open.
- **Single DB writer.** Only the runtime writes. This sidesteps SQLite's single-writer limit and keeps transactions in one process. The dashboard may open the DB **read-only** for heavy queries. Every mutation goes through the runtime API.
- **The CLI is an API client.** It never touches the DB directly. `factory start` launches the runtime as a background process with a pidfile and a log file.
- The runtime binds to `127.0.0.1` only, and every request needs a bearer token stored in `~/.factory/token` (mode 0600).
- **Dashboard writes [Phase B].** The dashboard's only write controls are on the Inbox. Each action is a server-side call to the runtime API (the token stays server-side and never reaches the HTML), with actor `user:local`. Every mutation checks `Host` (loopback) and `Origin` (the dashboard's own loopback origin), and names the Inbox Item and its expected version, so a stale decision is refused with a message. Job pages have no write controls.

## 2. Repository layout [MVP]

```text
apps/
  runtime/        # process entry, HTTP API, wiring (composition root)
  dashboard/      # Next.js; presentation only
  cli/            # thin API client
packages/
  domain/         # entities, state machines, Task Packet/Result schemas (Zod). No I/O.
  db/             # Drizzle schema, migrations, repositories, transaction helpers
  engine/         # stage handlers, transition logic, gate evaluation
  scheduler/      # claims, leases, fairness, dispatch loop
  harness/        # AgentHarness interface + FakeHarness
  workspace/      # worktree lifecycle, port allocation, cleanup
  policy/         # effective-config resolution, policy checks, path gate
  verify/         # command runner, evidence capture, redaction
  git/            # local git ops (simple-git or execa wrappers)
adapters/
  harness-claude-code/
  git-github/     # [Phase C]
fixtures/
  repos/          # tiny sample repos used by e2e tests (created by script, not committed as nested .git)
docs/  spec/  adr/  agents/  diagrams/
```

Create a package only when the code it will hold exists. `adapters/*` depend on `packages/*`, never the other way round.

## 3. The deterministic / LLM boundary [MVP]

| Decided by deterministic code | Proposed by an LLM, then validated and stored |
|---|---|
| State transitions and guards | Triage classification and risk |
| Scheduling, claims, leases, concurrency | Discovery report |
| Gate pass/fail (from exit codes, evidence, SHAs) | Specification, acceptance criteria |
| Policy and permission checks | Plan and task DAG |
| Path-scope check | Implementation (commits) |
| Retry decisions and backoff | Review findings, QA verdicts |
| Routing among *eligible* agents (rules first) | Clarifying questions |

Rules:
- Every LLM output is parsed against a Zod schema. If it fails, re-prompt once with the validation error, then fail the attempt with `invalid_output`.
- LLM outputs are stored as immutable **artifacts** (content-hashed). Recovery and replay read the stored artifact and **never call the model again**.
- A plan's DAG is validated in code: no cycles, every task has a repo, path scopes are valid globs, dependencies exist, and no two tasks that can run in parallel claim overlapping writable paths unless both are marked `coordination: serialized`.

## 4. State model [MVP]

### 4.1 Authority

- The **state tables** (`jobs`, `stage_runs`, `tasks`, `attempts`, …) are authoritative.
- Each state change writes **one row to `events` in the same transaction** (outbox). A publisher loop pushes new events to SSE subscribers and marks them published. Events carry a monotonically increasing `seq`, and clients reconnect with `Last-Event-ID`.
- This is **not** event sourcing. We never rebuild state by folding events. Events are for audit, live UI and timeline.

### 4.2 Jobs and stages

A job runs a **workflow snapshot**, a frozen copy of its recipe taken at creation. The recipe is a list of stage definitions with IDs (never numbers). The job's position is the set of `stage_runs`.

`job.status` is **derived** from the stage runs and stored denormalized for queries:

| job.status | Condition |
|---|---|
| `draft` | Not submitted |
| `active` | Some stage run is `running` or `queued` |
| `waiting_human` | Some open approval/question blocks progress, nothing running |
| `blocked` | Some stage run is `blocked` (non-human cause) |
| `completed` | Terminal stage succeeded |
| `failed` | A stage failed with retries exhausted, no rework route |
| `cancelled` | Cancelled by a human |
| `rejected` | A stage run is `rejected` (at triage or plan approval). Derived straight from that state, never from an artifact |

[Phase E] The `retrospective` is a follow-up Stage with its own status. The derivation **excludes it**, so it never changes `job.status` (ADR-0084).

Board columns show **the current stage**. Status shows as a badge.

### 4.3 Stage-run states

`pending → queued → running → (succeeded | failed | blocked | waiting_human | skipped | cancelled | rejected)`

[Phase E] A proposal Stage Run goes back from `running` to `queued` when its next Harness Run can't start yet, or something outside it ended the last one (ADR-0093 to ADR-0095).

`rejected` is terminal and means a correct "no", not a broken stage: `running → rejected` (triage) and `waiting_human → rejected` (plan_approval). It is never `failed` (which would mix it up with a broken stage in retries and metrics) and never `succeeded` with the verdict only in an artifact (the status derivation reads state tables, not artifacts).

Every blocked or waiting stage run stores `resume_stage_id` (usually itself) and `blocker` (kind, reason, required action, evidence links). **Resolving the blocker re-queues `resume_stage_id`, not the start of the job.**

### 4.4 Task states (definitions matter)

| State | Meaning |
|---|---|
| `pending` | Dependencies not yet satisfied |
| `ready` | Dependencies satisfied, waiting for capacity |
| `claimed` | Lease acquired by the dispatcher (holds a lease ID) |
| `running` | An attempt is executing (agent process alive) |
| `verifying` | Factory-run verification commands and path gate in progress |
| `in_review` | Independent review in progress |
| `changes_requested` | A gate failed and routes back to this task, creating a new attempt |
| `approved` | **All task gates passed on `head_sha` X.** Not yet integrated. [Phase E] An approved rebuild sends it back to `pending` or `ready`, and its passed Attempts become `invalidated` (ADR-0089). An affected `ready` or `blocked` Task can go back to `pending` too. Feedback on the open PR sends the Integration Task back to `changes_requested` (ADR-0039). |
| `integrated` | Merged into the job integration branch. **Terminal success.** |
| `blocked` | A Blocker holds the Task (e.g. `awaiting_human` for a Question, a cap reached, `base_merge_conflict`, `recovery_uncertain`). No process is alive; the Worktree is kept. |
| `failed` | A non-routable end, such as `invalid_output` after its one re-prompt or `factory_error`. Hitting a cap is never `failed`; it is a human Blocker (§4.6). |
| `cancelled` | By a human, by a Replan, or with reason `dependency_failed` when a Task it depends on `failed`. Never carried over by a Replan. |

**Independent branches keep going [Phase B].** When one Task is `blocked` or `failed`, Tasks that don't depend on it keep dispatching; only its dependents wait (`pending`) or, for `failed`, become `cancelled` (`dependency_failed`, one event each, same transaction). The Job is `failed` only when nothing else can make progress.

### 4.5 Transitions

All transitions go through `engine.transition(entity, from, to, actor, reason, evidenceRefs)`:
1. `BEGIN IMMEDIATE`
2. `UPDATE … SET state = :to, version = version + 1 WHERE id = :id AND state = :from AND version = :v` (optimistic concurrency; 0 rows updated = conflict, so re-read and re-decide)
3. Guard checks (evidence present, deps satisfied, policy allows)
4. `INSERT INTO events (…)`
5. `COMMIT`

The API exposes **operations** (`approvePlan`, `cancelJob`, `answerQuestion`), never "set state".

### 4.6 Rework routing

Blocking review, QA and Gate Findings route by `fault_origin`. Non-blocking Findings never route. They are reported as open in the Delivery Report (and the PR body, from Phase C).

| fault_origin | Routes to |
|---|---|
| `implementation` | Same task, new attempt (findings attached) |
| `plan` | `planning` stage. Affected tasks are cancelled and re-planned. Needs plan re-approval if policy requires it. |
| `spec` | `specification` stage. Needs a human approval to accept the spec change. |
| `infrastructure` | Task `blocked` with an infrastructure blocker |

Rework attempts are capped per task (`max_attempts`, default 3) and replans per job (`max_replans`, default 2). When a cap is hit, the work is `waiting_human`, never looped.

Route details [Phase B]:
- **`plan`:** immediately cancels the Task that raised the Finding and its transitive dependents (they can't have started), in one transaction with one event per Task; their open Inbox Items become `cancelled`. The raising Task's Worktree is `preserved` and its branch kept. Every other Task follows the requested-Replan rule (§4.7). Counts against `max_replans`.
- **`spec`:** re-runs `specification` with the Findings, producing a new spec Artifact (the old one is kept, never regenerated), then a `spec_change` Approval. Approve → `planning` → `plan_approval` under the same policy. Request changes → specification re-runs with the human's feedback. Reject → the new spec is discarded (its Artifact kept) and the original Finding becomes a human Blocker with options: replan under the old spec, Rework with guidance, or cancel the Job. Re-specification counts against `max_replans`; Rework counts against `max_attempts`. No option escapes the caps.
- **Caps** that create Attempts: `max_attempts` (Rework), `max_retries` (Retry, default 2) and `max_questions` (answers, default 3). Each, and `max_replans`, ends in a human Blocker with an Inbox Approval (§8.1), never `failed`.

### 4.7 Replanning and carry-over [Phase B]

A **Replan** (GLOSSARY) is started by a human (`requestReplan`, or "request changes" at `plan_approval`), by a blocking `plan` or `spec` Finding, or by an Inbox option. A **Plan Edit** (a human's full replacement Plan at `plan_approval`) is not a Replan and doesn't count against `max_replans`.

- **Requested Replan:** the Job's `replan_requested` is set (persisted, with its event). No new Task or Rework is dispatched. `planning` starts only once every in-flight Attempt has settled (`claimed`, `running`, `verifying` and `in_review` are in flight). An Attempt ending `needs_decision` in the window settles its Task as `blocked`. Cancelling the Job still works during the wait.
- **The planner** receives the current Plan, the Findings or feedback, and returns a new Plan, validated as usual. The new Plan always goes through `plan_approval` under the same policy.
- **Carry-over:** a Task is unaffected, and carries over, only if its key, definition and whole dependency chain are identical in the new Plan. It keeps its id, Task Branch, Worktree and every Attempt, and its cap counts continue. `approved` stays `approved` only if its current Evidence and review still match its `(head_sha, base_sha)`. `blocked` keeps its Inbox Item unless this Replan resolved it (an item whose "replan" option triggered the Replan is closed as decided). `pending`/`ready` is recomputed.
- **Everything else** that is unfinished is `cancelled`, its Worktree `preserved`. An approved Task whose definition changed is re-run; the old approved head is kept on record. A `cancelled` Task is never carried over: an identical definition becomes a new Task (new id, fresh counts, bounded by `max_replans`), with a fresh Worktree. The old branch is kept, never reused.
- Base staleness between carried-over and new Tasks (mixed bases) is a Phase C concern (§14).

## 5. Core data model [MVP subset]

```text
projects(id, name, config_json, created_at)
repositories(id, project_id, name, source /*path or URL given at registration*/,
             remote_url?, clone_path /*factory clone*/, default_branch, profile_json /*Repository Profile v2, ADR-0060*/,
             github_owner?, github_name? /*Phase C, ADR-0033*/,
             merge_policy /*never_auto|human_approval*/, merge_method /*merge|squash|rebase; Phase C, ADR-0038*/,
             fetched_base_sha? /*Phase E, ADR-0088*/)
jobs(id, project_id, title, description, type, priority, status, workflow_snapshot_json,
     config_snapshot_json, created_by, created_at, version,
     replan_requested_json? /*Phase B, §4.7*/, replans_used)
job_repositories(job_id, repository_id)
stage_runs(id, job_id, stage_id, position /*recipe order, ADR-0005*/, state, attempt,
           resume_stage_id, blocker_json, started_at, finished_at, version)
artifacts(id, job_id, task_id?, attempt_id?, kind, content_hash, path, schema_version, created_at)
         -- kind: discovery | spec | plan | task_result | review | qa | report | log
acceptance_criteria(id, job_id, code /*AC-01*/, text, mandatory)
tasks(id, job_id, repository_id, key, title, packet_json, state, priority /*low|normal|high*/,
      max_attempts, max_retries, max_questions, cancel_reason?, plan_artifact_id,
      base_merge_requested /*Phase C, ADR-0041*/, rebuild_approval_id? /*Phase E, ADR-0089*/, version)
task_dependencies(task_id, depends_on_task_id)
attempts(id, task_id, n, state, harness_id, session_ref, worktree_id,
         base_sha, head_sha, started_at, finished_at, exit_reason, usage_json,
         scope_request_json?, scope_exceptions_json /*Phase E, ADR-0102*/)
leases(resource_kind, resource_id, holder, lease_id, expires_at, heartbeat_at)
         -- PK (resource_kind, resource_id)
worktrees(id, repository_id, path, branch, base_sha, state /*active|preserved|quarantined|removed|lost (Phase E, ADR-0098)*/,
          recreated_at? /*Phase E, ADR-0100*/)
verification_runs(id, attempt_id, command_key, command, command_name?, command_args_json?,
                  head_sha, exit_code, started_at, duration_ms, output_artifact_id)
         -- command: the shell that ran; command_name/args: the profile command it named [Phase D]
evidence(id, attempt_id, criterion_id?, kind, verdict, head_sha, base_sha, artifact_id)
         -- verdict: pass | fail | blocked | not_tested | not_applicable(+justification)
reviews(id, attempt_id, reviewer_harness_id, head_sha, outcome, artifact_id,
        reanchored_from_review_id? /*a re-anchored Review: no reviewer ran; Phase C, ADR-0041*/)
review_findings(id, review_id, severity, fault_origin, location, problem, why,
                recommendation, blocking)
approvals(id, job_id, task_id?, kind, subject_ref, question, options_json, recommended,
          state, deferred, decided_by, decided_at, decision_json, expires_policy,
          scope_request_json? /*Phase E, ADR-0102*/,
          rebuild_json?, secret_commits_json? /*Phase E, ADR-0089*/,
          restore_id? /*Phase E: part of the subject people see, ADR-0100*/, version)
         -- kind: question | scope_change [Phase E] | plan | spec_change | blocker | cleanup | merge [Phase C] | contract_job | issue_job [Phase D] | budget [Phase E]   (an "Inbox Item"; job_id null for issue_job, ADR-0072, and for a Project's or account's budget, ADR-0095)
         --   a PR closed without merging: the `pr_closed` Blocker Approval [Phase C, ADR-0043]
         --   cleanup: questions worktrees | pull_request | remote_branch, each default keep [ADR-0043]
         -- state: open | decided | cancelled | superseded;  expires_policy: remain_pending
         -- subject_ref: what is decided on (e.g. the plan Artifact id); a decision naming
         --   another subject or version is refused
events(seq INTEGER PK AUTOINCREMENT, ts, entity_kind, entity_id, job_id?, type,
       actor, payload_json, published_at?)
audit_log(id, ts, actor, action, target, before_json, after_json, policy_ref, correlation_id)
```

Added in Phase C: pull_requests, pr_checks, pr_feedback (written only by the runtime: the `pull_request` Stage, the GitHub poller and the Inbox; the views read only these rows).

```
pull_requests(id, job_id, repository_id, task_id, owner, name, number, url, state,
              head_branch, base_branch, head_sha, base_sha, pushed_sha, adopted,
              created_at, last_polled_at?, merge_sha?, mergeable_state?, head_seen_at?,
              changes_requested_json, gate_json?, gate_evaluated_at?, body_sha256?,
              changed_files?, version)                               -- [Phase C, #57, #58]
         -- one per (Job, Repository, head branch); task_id: the Integration Task
         -- state: open | closed | merged;  pushed_sha: the last head the factory pushed
         -- adopted: recovery found it on the head branch carrying the Job's marker
         -- changed_files: files the pushed head changes against its base; 0 flags an empty delivery (ADR-0048)
         -- last_polled_at is the poller's only write without an event (ADR-0037)
pr_checks(id, pull_request_id, head_sha, source, name, status, conclusion, outcome, url,
          summary?, app?, observed_at)                                       -- [Phase C, #58]
         -- one per (pull request, head, source, name): the newest check run of a name or
         --   status of a context; source: check_run | status;
         --   outcome: pending | success | neutral | skipped | failure
         --   summary: output.summary (or title) / a status's description; redacted (#61)
         --   app: the slug of the app that made a check run (github-actions); null for a
         --   status (#77: rerun_checks re-runs only Actions jobs)
pr_feedback(id, job_id, pull_request_id, source, external_id, author, review_state?, path?,
            url?, kind, body, created_at, observed_at, attempt_id?)          -- [Phase C, #60]
         -- one per (pull request, source, external id); source: review | issue_comment |
         --   review_comment | inbox | ci (a failed check sent to Rework, ADR-0040); kind: trigger | context; body redacted, untrusted
         --   GitHub text; attempt_id: the Rework Attempt that carried it (ADR-0039)
```

Added in Phase E: secret_scans, harness_accounts, account_changes, harness_runs, unrecorded_harness_runs, budgets, budget_periods, backups, restores, restored_jobs, retention, retention_runs, artifact_removals, scope_grants. Also `wait_json` on attempts and stage_runs (the Harness Run it starts next), and `held_by_account_change` on jobs.

```
secret_scans(id, job_id, task_id, attempt_id?, purpose, head_sha, base_sha, remote_base_sha?,
             rules_version, status, matches_json, match_count, commits_json, error?, created_at)
         -- purpose: approval | push | published; status: passed | found | failed (only passed passes)
         -- matches_json: rule and place only, never a value (ADR-0088)
harness_accounts(id, name, harness_id, billing?, active /*at most one*/, max_concurrent_runs?,
             pause_json?, harness_json?, config_mismatch?, created_at, version)
         -- no credential, ever (ADR-0092, ADR-0094, ADR-0096)
account_changes(id, state, from_account_id, to_account_id?, to_name, harness_json, confirmed_by,
             confirmed_at, ended_at?, failed_check?, config_written)
         -- state: pending | withdrawn | active; at most one is pending (ADR-0096)
harness_runs(id, account_id, job_id, stage_run_id?, task_id?, attempt_id?, stage_id, role, n, state,
             spool, pid?, stop_requested_by?, hook_problem?, hook_held /*ADR-0104*/, started_at, finished_at?, exit_json?,
             /* usage, null when unknown: */ usage_tag, input_tokens?, output_tokens?,
             cache_read_tokens?, cache_write_tokens?, cost_usd?, cost_tag)
         -- state: running | uncertain | finished | lost; one row per Harness Run (ADR-0092)
unrecorded_harness_runs(execution_id, account_id, job_id, started_at)
         -- from before accounts: their usage is unknown (ADR-0092)
budgets(id, scope, subject_id, unit, warn?, soft?, hard?, cancel_on_hard, version, created_at,
             updated_at)
budget_periods(budget_id, period, added, accepted_unknown_runs, accepted_unenforceable, warned_at?)
         -- what a period used is read from harness_runs, never stored (ADR-0095)
backups(id, directory, state, requested_by, started_at, finished_at?, error?, files?, bytes?)
         -- state: running | succeeded | failed; at most one is running (ADR-0097)
restores(id /*the backup's*/, state, backed_up_at, started_at?, stopped_confirmed_at?,
             stopped_confirmed_by?, report_json?, released_at?, released_by?, version)
         -- state: snapshot (a backup's own database) | held | released; at most one isn't released
restored_jobs(restore_id, job_id, state, blocker_json?)
         -- state: paused | resumed | ended (ADR-0099, ADR-0100)
retention(id, enabled_days?, enabled_at?, enabled_by?, preview_id?, preview_days?, version)
retention_runs(id, state, days, started_at, finished_at?, files, bytes)
         -- state: running | finished; never while a backup is running (ADR-0101)
scope_grants(id, job_id, task_id, plan_artifact_id, attempt_id, approval_id, paths_json,
             sensitive_paths_json, granted_by, created_at)
         -- only ever added to; the Plan and the Task's definition don't change (ADR-0102)
artifact_removals(artifact_id, run_id, content_hash, bytes, state, removed_at?)
         -- state: removing | removed; the Artifact's own row never changes
```

Added in v1: organizations, users, memberships, skills, recipes (as DB rows), notifications. (budgets and usage_records were in this list; Phase E built budgets, and harness_runs for usage.) Write a table's migration only in the phase that uses it.

## 6. Agent harness contract [MVP]

```ts
interface AgentHarness {
  id: string;                       // "claude-code", "fake"
  capabilities: Capability[];       // includes "resume", "structured_output", "cancel"
  detect(): Promise<Detection>;     // installed? version? auth present? (never reads secret values)
  start(input: HarnessStartInput): Promise<HarnessRun>;
  resume?(sessionRef: string, message: string, opts: RunOpts): Promise<HarnessRun>;
}
interface HarnessRun {
  executionId: string;
  sessionRef?: string;              // harness-native session id, persisted on the attempt
  events: AsyncIterable<HarnessEvent>;   // progress, tool_use, text, usage, heartbeat
  result: Promise<HarnessRawResult>;     // final text/JSON + exit info + usage
  cancel(): Promise<void>;          // SIGTERM, grace period, then SIGKILL of the process group
}
```

- **FakeHarness** runs a script (YAML) per task key: write these files, make these commits, emit this Task Result, or ask this question. It is required for deterministic tests of every scenario.
- **Claude Code adapter**: headless mode with streaming JSON output. It passes the Task Packet as the prompt, sets the working directory to the worktree, sets permission and allowed-tool flags from the effective policy, sets max-turns, and captures the session ID for `resume`. Verify the exact CLI flags against the installed version during `detect()` and record the version on each attempt.

## 7. Task Packet and Task Result [MVP]

The packet is what the factory **sends**. It is versioned (`packet_version`), stored on the task, and rendered into the prompt by a versioned template (`prompt_template_id@version`; the hash is recorded on the attempt).

```ts
TaskPacket = {
  packet_version: 4,                       // 2 since Phase D (#102); 3: verification is profile commands only (#104); 4: context.upstream (#105)
  job: { id, title, objective },
  task: { id, key, title, objective, role, risk: "low"|"medium"|"high" },
  repository: { id, worktree_path, base_branch, base_sha },
  scope: { writable: Glob[], forbidden: Glob[], read_hints: string[] },
  acceptance: { code: string, text: string, mandatory: boolean }[],
  verification: { key: string, command: string /* profile command name */, args?: string[],
                  run: string /* the shell it resolves to */, required: boolean }[],
  context: { artifacts: ArtifactRef[], files: string[], prior_findings?: Finding[],
             instruction_files: string[] /* the frozen profile's; guidance only [Phase D] */,
             upstream: { task, repository, base_sha, head_sha, summary, diff }[]
               /* approved Tasks of other Repositories it depends on; read-only context [Phase D, ADR-0065] */ },
  skills: SkillRef[],
  limits: { max_turns, wall_clock_s, max_output_tokens? },
  protocol: { result_file: ".factory/result.json", may_ask_questions: boolean }
}
```

The result is what the agent **claims**. The agent writes it to `protocol.result_file` in the worktree, which is excluded from commits.

```ts
TaskResult = {
  status: "done" | "needs_decision" | "blocked" | "failed",
  summary: string,
  commits: string[],                       // SHAs the agent believes it made
  criteria: { code, claim: "met"|"not_met"|"unknown", how: string }[],
  questions?: { text, options?: string[], recommended?: string, blocking: boolean }[],
  blocker?: { kind, detail },
  scope_change_request?: { paths: Glob[], reason }
}
```

**The factory trusts none of it.** After the agent exits:
1. Check that the worktree is clean apart from the result file. If not, commit the leftovers as a `wip` commit on the task branch and flag them for review (never discard them).
2. Read the actual `head_sha` from git. Commits that are listed but missing are a protocol violation.
3. **Path gate:** `git diff --name-only base_sha..head_sha` must be inside `writable` and outside `forbidden`. A violation fails the gate, with the offending paths attached A Task's `forbidden` includes its Repository's Sensitive Paths, frozen in the Job's per-Repository section; forbidden beats writable (ADR-0051, ADR-0061). [Phase E] A Scope Grant that names a Sensitive Path explicitly is an exception, recorded on the Attempt. The Integration Task's agent can't use its Tasks' grants (ADR-0081, ADR-0102). The secret-scan Gate runs first, on every commit the Job adds, and again before every push and merge the factory makes (ADR-0080, ADR-0088, ADR-0090).
4. Run every `verification` command in the worktree. [Phase D] Each entry names a Repository Profile command (with validated arguments when the command accepts them), resolved from the Job's frozen Effective Configuration, never a planner-written shell command: plan validation refuses an entry that names no profile command (`plan.verification_command`, ADR-0051, ADR-0064). Only a Plan accepted before that refusal can still hold free shell; it runs as written, since a stored Plan is never re-validated. Store the exit code and the redacted output as evidence tied to `head_sha`.
5. Missing or invalid result → the attempt is `failed` with `invalid_output`. The commits are preserved.

Question rules [Phase B]: the developer packet sets `may_ask_questions: true`; the reviewer can't ask. `needs_decision` without a blocking question, and `done` with a blocking question, are protocol violations that get the one re-prompt (ADR-0010). A `scope_change_request` is treated as `needs_decision` (§8); the Plan never changes ([Phase E] a `scope_change` Approval records a separate Scope Grant, ADR-0081).

Plan Task fields [Phase B], beside those in PRODUCT_SPEC §7: `priority: low | normal | high` (default `normal`) and an optional `maxAttempts` that may only **narrow** the Effective Configuration. The Plan validator also rejects overlapping writable paths between Tasks no dependency path orders (either direction, transitively): a static-prefix overlap decides, and matching against the tracked files at the planning base in the Factory Clone names the paths. A planner's invalid Plan gets the one re-prompt; a Plan Edit's errors go back to the human.

## 8. Human questions during execution [MVP protocol, Phase B UI]

1. The agent ends with `status: needs_decision` and its questions.
2. In one transaction the factory creates **one** `approvals` row (kind `question`) batching the Attempt's questions (blocking ones, plus non-blocking ones marked optional), sets the task to `blocked` with blocker `awaiting_human`, **releases the agent lease and its tokens** (no process stays alive), and keeps the worktree. Question text and options are agent output: redacted before storage and shown as agent-proposed. An answer never grants permissions.
3. When the human answers (each question by option or free text, in one `answerQuestion`), the factory starts a **fresh attempt** (`cause: answer`) on the same Task Branch, with the questions and answers in `context`. It counts against `max_questions` (default 3), not `max_attempts` or `max_retries`. `resume(sessionRef, …)` stays an extension point of the Harness contract, unused in Phase B.
4. Interactive skills are never loaded into unattended runs. The harness is started in a mode that can't prompt on stdin, and stdin is closed.
5. Non-blocking questions under `status: done` create no Inbox Item; they are recorded on the Attempt and listed as open in the Delivery Report.
6. A `scope_change_request` becomes the same kind of Question, showing the request, answered with guidance or "replan with this request as feedback" (a Replan; the wider scope is then approved at `plan_approval`). [Phase E] This is replaced: a scope request opens a `scope_change` Approval, and any ordinary questions a separate Question, in one transaction. Once everything required is answered, one new Attempt starts. It uses one `max_questions` round, but no Rework or Retry. Scope requests already open as Questions stay Questions and never grant paths (ADR-0081, ADR-0102). The decisions are `approve`, `approve_selected`, `reject` and `replan`.

### 8.1 Blocker Approvals [Phase B]

Every human-kind Blocker opens an Inbox Approval (kind `blocker`) with fixed options. `discoverable_unresolved` (kind `policy`: a proposal Stage still has a Discoverable question after its one discovery re-run) opens none, since a Discoverable question is never asked of a human: the Job is `blocked` and only cancelling it goes on (ADR-0071).

| Blocker | Options |
|---|---|
| `rework_cap_reached`, `question_cap_reached` | grant +N Attempts (optional guidance into `context`), replan, cancel the Job |
| `replan_cap_reached` | grant +1 replan, cancel the Job |
| `clarification_cap_reached` [Phase D] | grant +N rounds (Question batches) to this proposal Stage, cancel the Job. Held by the Stage Run (`waiting_human`), not a Task. The grant opens the questions already stored, never regenerated; the Job's `maxQuestions` stays as it was frozen (ADR-0071) |
| `recovery_uncertain`, `retry_cap_reached` | retry now, cancel the Job |
| `base_merge_conflict` | replan, cancel the Job. [Phase C] also covers a Task Branch conflicting while merging into the Integration Branch, and a base merge-in conflict; the conflict details become the replan feedback |
| `ci_failed` [Phase C] | rework (the check's name, summary and link as untrusted context), re-run the checks (failed GitHub Actions jobs, through the Actions API; another app's check run or a commit status is named and not re-run), cancel the Job. Held by `merge_approval`; raised and cleared by the poller from the `pr_checks` rows (ADR-0040) |
| `merge_method_refused` [Phase C] | retry the merge (after the repository's settings changed), cancel the Job |
| `foreign_push_out_of_scope` [Phase C] | rework on top of the foreign commits (the path-scope Findings and the comment as guidance), cancel the Job. A foreign push to the Integration Branch failed the path-scope Gate (ADR-0042) |
| `foreign_push_rewrite` [Phase C] | adopt the rewrite (audited; verified and reviewed like any foreign push, the dropped approved commits listed in the PR body and the Delivery Report), cancel the Job. No "restore our head": it would overwrite the foreign push (ADR-0042) |
| `pr_closed` [Phase C] | reopen the PR (a refusal from GitHub is reported on the item, which stays open), cancel the Job. Held by `merge_approval`; raised by the poller when the PR is closed without merging, and closed by it when the PR is open again (ADR-0043). Never cancels the Job on its own |
| `integration_rewrite` [Phase C] | force-push with lease (pinned to the last head the factory pushed; audited; the PR is updated in place), open a new PR on `factory/<job-id>/integration-<n>` (`integration-2` the first time; the old one closed with a marked comment), cancel the Job |
| `repository_not_writable` [Phase D] | check again (a Task the preflight blocked is readied and checked again before its first Attempt; a refused push re-queues `pull_request`), cancel the Job. Kind `infrastructure`, so the Job is `blocked`. Raised by the preflight before a Task's first Attempt (the Factory Clone not writable, or the token without push permission on GitHub) and by a push GitHub refuses for lack of permission, with the exact reason. Checking again after a Partial Completion runs the Stages from `execution` again (`attempt + 1`) for the held Repository only, in Delivery Order; what was delivered is not touched, and the next closure writes a new Delivery Report (ADR-0068) |
| `container_resources` [Phase E] | retry now, grant this Job specific resources (audited, within the Factory ceiling and available memory), cancel the Job (ADR-0078) |
| `hook_unconfirmed` [Phase E] | retry now (only the step whose hook couldn't be confirmed, once its old process is proven stopped: a Retry for a developer, otherwise the same review or proposal Harness Run), cancel the Job (ADR-0086, ADR-0104) |
| `secret_found`, `secret_found_approved` [Phase E] | rebuild from a clean base (the decision names the version and every affected Task's head; offered only while nothing affected is published), cancel the Job (ADR-0089) |
| `secret_exposed` [Phase E] | check again (scans every commit the Job's branches have on the remote now), cancel the Job. Never a rebuild: the human rotates the secret and cleans up the branch (ADR-0090) |
| `secret_scan_failed` [Phase E] | scan again (`rescan`: no developer Harness Run), cancel the Job (ADR-0088) |

[Phase E] Each Blocker has one owner: the Task for its Attempts and their reviews (the Integration Task for its Integration Review, ADR-0035), the Stage Run for a proposal Stage, or the follow-up for a retrospective. The follow-up's Blocker offers retry or dismiss, never cancelling the Job, and never affects `job.status`. A retry runs only the interrupted step, once the old process or container is confirmed stopped; otherwise it is `recovery_uncertain`. Waiting for Docker, an image, a budget or a Usage Window adds no "retry now" Approval.

"Retry now" re-checks the pid and start time first; if the process is still alive it offers "kill and retry" instead. A human's word alone never starts a second process. A "replan" option counts against `max_replans`. Raising a cap is written to `audit_log` (`decided_by user:local`). Approvals stay pending (`remain_pending`, §17) and never auto-approve; "defer" only hides an item from the default view and can be undone.

## 9. Independent review [MVP]

Independence means:
- A **fresh session**, with no access to the implementer's transcript or reasoning.
- Inputs: the spec, the acceptance criteria, the diff `base_sha..head_sha`, the repo at `head_sha` (a separate read-only worktree, or the same one with writes forbidden), and the factory's verification evidence.
- Output: a schema-validated review (outcome, findings with severity, fault_origin, location, recommendation, blocking).
- Policy may require a **different model or harness** for high-risk tasks (`review.require_distinct_model: true`). [Phase E] It compares the models the Harness reports, and the Task waits if they can't be confirmed different, never falling back (ADR-0085).
- A review is valid only for its `head_sha`.

**Integration review [Phase C].** Task reviews can't see problems *between* tasks: two changes that are each correct but inconsistent together, duplicated helpers, or a mandatory AC that no single task fully satisfies. So once integration is complete, one more fresh-session review runs against the **whole Specification**, with the diff `base_sha..integration_head_sha` and the evidence from the integration branch. It is valid only for that integration-branch SHA, and its findings route by `fault_origin` like any other review (§4.6). It is skipped when the Job has a single Task and integration changed nothing beyond that Task's reviewed diff. Staleness (§14) re-runs it whenever the integrated diff changes.

## 10. Workspaces and local resource isolation [MVP]

- **Factory clone [MVP] (ADR-0001).** At registration, the factory makes its **own clone** of each Repository at `<workspace_root>/clones/<repo-id>`. Worktrees, task branches and integration branches are created only there. **The user's own checkout is never written to**: no branches, worktree entries, refs or config changes.
  - Registered by **URL**: clone from the URL.
  - Registered by **path**: read the path's `origin` URL. If it has one, clone from that URL, using `--reference <path>` to save disk and time. If it has none (for example the Phase A fixture repos), clone from the path itself.
  - Before creating a worktree, the clone fetches from its source.
  - In Phase A, delivery is a branch **inside the factory clone**. The Delivery Report gives the clone path, branch name and a ready-to-run `git fetch <clone_path> <branch>` command, so the user can pull the result into their own checkout.
  - In Phase C, the factory pushes from its clone to the remote.
- One worktree per task: `<workspace_root>/<repo>/<job-id>/<task-key>` on branch `factory/<job-id>/<task-key>-<slug>`, created from a freshly fetched `base_sha`.
- **Dependency Base [Phase B].** A Task with dependencies starts from the approved heads of the Tasks it depends on: one dependency's head directly, several merged in Plan order into a local commit in the Factory Clone. `base_sha` is that exact commit. This is **not** the Integration Branch (§14). A merge conflict is a human Blocker `base_merge_conflict` (§8.1), never an automatic replan. Only dependencies in the Task's own Repository make the base [Phase D]: a dependency in another Repository only orders the Task (it is `ready` once that Task is approved) and gives it that Task's result summary and diff as `context.upstream` (ADR-0052, ADR-0065).
- **Port allocation:** each worktree leases a block of 10 ports. The factory exports `FACTORY_PORT_BASE` and `PORT`, and records the lease.
- **Test databases and services:** export `FACTORY_TASK_ID` and recommend repo commands use it in DB names and container names. The repo profile can declare `services` that need serializing (`lock: shared-db`).
- **Dependency installs:** use the shared package-manager store (pnpm store, npm cache, uv cache). [Phase E] Tier 1 shares no writable cache or dependency (ADR-0078). Record disk usage per worktree. A cleanup job removes worktrees in `removed`-eligible states only.
- **Setup command [MVP, Phase C].** A Repository may carry one setup command, set only by a human (`factory repo add --setup`), never inferred or taken from repo content. The factory runs it in each Worktree under the Tier 0 guardrail, with the shared caches and lifecycle scripts off, before the Harness Run and before verification: once per Worktree, and again when the dependency files change. Each run is recorded (`setup_runs`: exit code, redacted log, duration, `(head_sha, base_sha)`, disk usage). It must leave git status clean. A failure is the human Blocker `setup_failed`, never Rework (ADR-0047). [Phase E] Under Tier 1, setup also runs again in a fresh copy of the exact commit for each verification (ADR-0078); Tier 0 doesn't change.
- Worktree lifecycle: `active` → `preserved` (attempt over, not yet integrated) → `removed` (after integration + delivery, or explicit human discard). On cancel, a `cleanup` Approval asks whether to discard the preserved Worktrees (default keep); Task Branches are always kept. Any worktree with unknown status after a crash becomes `quarantined`, never auto-deleted.

## 11. Security tiers [MVP: Tier 0; v1: Tier 1]

| | **Tier 0 — Local guardrail** (default) | **Tier 1 — Container** |
|---|---|---|
| Filesystem | The harness's own permission/allow-list flags; worktree as cwd; **post-run path gate** | A self-contained copy of the Task's workspace, never the Factory Clone, with no shared cache; reviewers get a read-only copy (ADR-0078) |
| Environment | `env -i` plus an explicit allowlist; secrets never in env unless a policy grants a named one; `GH_TOKEN`, `GITHUB_TOKEN`, `GH_CONFIG_DIR` never (ADR-0032) | Same. The credential for the chosen billing reaches only Harness Runs, never saved by Docker; the token is opt-in (ADR-0079) |
| Network | Not enforced | An allowlist per kind of process, through the factory proxy; none for verification. An allowed host can still leak data |
| Commands | Harness tool allow-lists and hooks to deny dangerous patterns (defense in depth only); `gh` denied to every Role, though the `gh` login on disk stays readable | Same, plus container limits |
| Untrusted repo setup scripts | **Refused** (needs a human override per repo) | Dockerfiles never; lifecycle scripts only if a human turns them on for the Repository (audited, frozen per Job) |
| What we claim | "Guardrails; the agent runs as your user" | "Isolated" |

The UI always shows the tier of every running attempt. [Phase E] `securityTier` is frozen per Job, lower levels can only make it stricter, and a Job that needs Tier 1 never falls back to Tier 0. Dangerous-operation policy (**always denied to agents**, with no Approval; a guardrail, ADR-0086): force-push, protected-branch writes, `git reset --hard` and `git clean` (everywhere), destructive SQL (`DROP`, `TRUNCATE`, an unscoped `DELETE`), `curl|sh`, package publishing, permission or credential changes (only `chmod +x` on files named in the Worktree is allowed), and production deploys. A hook checks each Claude Code tool call, and a Harness Run whose hook can't be confirmed is never accepted (ADR-0103, ADR-0104).

## 12. Scheduler [MVP basic; v1 fairness]

Loop (every 1–2 s, plus a wake-up after any relevant event):
1. Select `ready` tasks ordered by `effective_priority = priority_weight + aging(wait_time) − project_share_penalty`. [Phase B: task priority, then time ready. Phase D, ADR-0050: `priority_weight + 0.5 × floor(wait_s / 60) − in_flight ÷ project limit` (0 when unlimited), shared by the proposal-Stage scheduler; `concurrency.perProjectJobs` counts Jobs with work in flight.]
2. For each, check the capacity counters (global, per-project, per-repo, per-harness, per-job) and the usage-window state (§13). [Phase B: global (the Factory Level's `concurrency.global`, default 3; Phase D moved it out of `config.json`, ADR-0056), per repo and per job (Effective Configuration `concurrency.perRepository` / `perJob`, default 2 each, Job overrides may raise or lower). Phase D (ADR-0058): per project, `concurrency.perProjectJobs` (Factory Level, overridable per Project, read at each claim, default unlimited) as a `capacity.project` slot a Job holds while it has work in flight. [Phase E] Per Harness Account, unlimited by default (ADR-0082). The proposal Stages keep their own one-slot scheduler.]
3. Claim in one transaction: `INSERT INTO leases (...) ON CONFLICT DO NOTHING` for `('task', id)` plus the capacity tokens, then transition `ready → claimed` with an optimistic version check. If any step fails, roll back.
4. Dispatch: create the worktree if needed, then `harness.start`. Heartbeat the lease every 15 s. A lease expires after 90 s without a heartbeat.
5. On exit: release the lease and tokens in the same transaction as the attempt's state change.
6. **Lease expiry [Phase B].** A sweeper checks every heartbeat. For an Attempt whose lease is past `expires_at`, it kills the process group (pid + start time checked), marks the Attempt `interrupted`, preserves the Worktree, and releases the lease and tokens in the same transaction. It requeues the Task as a Retry **only if the process is confirmed dead**; otherwise the Task is `blocked` with `recovery_uncertain`.

**Recovery on startup:** for each `claimed` or `running` attempt, check whether the PID (stored together with its start time) is alive *and* still ours. If it is alive, re-attach to its log file or let it finish and read the result file. If it is dead, mark the attempt `interrupted`, preserve the worktree, and requeue only if the task's retry policy allows and the worktree is clean or committed. Otherwise the task is `blocked` with reason `recovery_uncertain`. The factory never starts a second process for a lease that could still be live.

## 13. Usage and cost [MVP record; v1 budgets]

- Record the harness-reported usage per attempt (tokens, duration, cost if the harness reports it), each value tagged `actual | estimated | unknown`.
- **Subscription mode:** cost is `unknown/subscription`. The scheduler tracks a **usage-window state** per harness account: when the harness reports a rate or usage limit, it sets `paused_until`, stops new dispatches for that account, and resumes on its own afterwards. This is treated as capacity, not as a failure.
- [Phase E] One active Harness Account per runtime, never switched automatically. Usage is saved once for every Harness Run, not only for Attempts. An interrupted implementation ends as `usage_limited`, and its new Attempt uses no Retry or Rework; an interrupted review runs again on its own. A dollar limit can't be set on a subscription account (ADR-0082).
- API-key mode: compute an estimate from a configurable price table and mark it `estimated` unless the provider reports actual cost.

## 14. Git, staleness and delivery [Phase C]

- **Closing keywords [Phase D]:** text from an agent or an issue can never close an issue on GitHub. Closing keywords are broken in the PR body and title, and in the messages of an Attempt's new commits before anything is tied to their SHAs. Only the factory's own `Closes #N` line is left whole (ADR-0072).
- **Integration:** approved task branches merge into `factory/<job-id>/integration` (the job integration branch; `factory/<job-id>` would clash with the Task Branch refs under it) in dependency order. The branch belongs to the Job's Integration Task (one per Job and Repository), created by the factory, not the planner. After each merge, the affected verification re-runs on the integration branch. A conflict creates an `integration` task (role: integration agent) or asks a human, depending on policy. [Phase C builds the human route only: the `base_merge_conflict` Blocker; the integration agent is an extension point.] Then the **integration review** (§9) runs on the integration branch before any PR is opened.
- **Staleness:** before the first push, on every poll while the PR is open, and right before merge, compare `base_sha` with the remote default branch. If the base moved, merge the base into the integration branch (never rebase it), in the Integration Task's `base_merge` Attempt (ADR-0041). A conflict is the `base_merge_conflict` Blocker. The Review is re-anchored (a new Review row for the new SHAs pointing to the original, no reviewer run) when `git patch-id --stable` of the diff from the merge-base to the head is unchanged and `review.rerunOnBaseChange` is `if_diff_changed` (the default); otherwise the Integration Review re-runs. A published integration branch is rewritten only through the `integration_rewrite` Blocker Approval (§8.1), never by the factory's own judgment. **Every gate with an old `(head, base)` pair is stale** and re-runs (verification and CI always; review only if the diff changed beyond the merge itself, or when policy says always).
- **Foreign pushes:** a PR head the factory didn't push (compared with the last SHA it pushed) is fetched, never overwritten, and treated as a new head: the Integration Task's `foreign_push` Attempt verifies it (path-scope Gate over the union of writable globs, every command), and the Integration Review, CI and the Merge Gate re-run through `attempt + 1` Stage Runs. A foreign commit outside the scope fails the path-scope Gate with the `foreign_push_out_of_scope` Blocker, and a human decides. A foreign push that no longer holds the approved head is a rewrite: it waits on the `foreign_push_rewrite` Blocker and is adopted only on a human's Approval. The PR body and the Delivery Report list the foreign commits, and every later factory push fast-forwards from that head (ADR-0042).
- **PR feedback loop:** the poller reads PR reviews and comments. A human "changes requested", or a comment addressed to the factory, creates a rework attempt on the integration branch and updates the PR in place. Comment text is untrusted: it is shown to the agent as context and never treated as instructions about permissions.
- **Transport:** one GitHub port, REST over `fetch` at a configurable API base URL. Authentication is a **token reference** (`gh` or `env:NAME`) resolved for each request, never stored, and taught to redaction. A Repository's coordinates (`owner/name`) come from a github.com remote or `repo add --github` (ADR-0033).
- **Local-first:** GitHub is **polled** (conditional requests with ETag, 30–60 s while a PR is open). Webhooks or a tunnel are optional [Later].
- **Rate limits and backoff:** a rate limit is capacity, not failure. It sets a GitHub-wide `paused_until` (the `github_state` row, GitHub's reset), with `github.paused` and `github.resumed` events. No GitHub API call is made until the reset, no Stage Run changes, and no Blocker is raised. Transient failures (5xx, network) back the poller off exponentially from the poll interval, capped at 5 minutes (ADR-0045).
- **Multi-repo:** one integration branch and one PR per repository. Each job has a `delivery_order` (from the DAG; `jobs.delivery_order_json`, written with the Plan's Tasks, ADR-0065). The default contract strategy is **expand → migrate consumers → contract**, with feature flags where a change can't be made additive. Reports must say that multiple PRs are *not* atomic. [Phase D] Every PR opens when its integration is ready; a later Repository's Merge Gate waits until the earlier PR in the Delivery Order has merged. The contract step (removing the old interface) is never in the same Job: the planner marks it deferred, and once every PR has merged an Approval offers a follow-up Job for it (ADR-0052). [Phase D, #106, ADR-0066] Each Repository's Integration Review gets the other Repositories' approved Plan Task diffs as read-only context (`otherRepositories`, `integration-review-packet@2`) and is tied to its own `(head, base)`. Each PR body has a "Part of a multi-repository Job" section (sibling PRs, the Delivery Order, the not-atomic sentence), re-rendered by the poller as siblings open and merge. The Merge Gate's `delivery_order` condition (only for a Repository with an `after` list) is pending until each earlier PR merged; under `human_approval` an earlier PR whose merge is approved also passes, because the merger merges a Job's PRs in Delivery Order and stops at the first it can't merge. A merge seen on GitHub while an earlier PR is unmerged is recorded on the row (`merged_before_json`, `pull_request.merged_out_of_order`) and flagged in the Delivery Report v7, which lists each Repository in Delivery Order with its status, Integration Branch and PR. [Phase D, #108, ADR-0068] When the only Blockers are `repository_not_writable` and every other Repository's Plan Tasks are approved, `execution` succeeds and only those Repositories are integrated and delivered; `closure` writes the report, then ends `blocked` on the held Repository's Blocker, so a Partial Completion is never `completed`. The report's `partialCompletion` ("partial completion: N of M delivered") and each Repository's `blocker` say what was not delivered and why, while blocked and after a cancel. [Phase D, #110, ADR-0070] A Plan Task marked `deferred` (the contract step) gets no Task row and is left out of the Delivery Order, the overlap check and mandatory coverage; no Task that runs may depend on one, and an upstream of another Repository's Task must cover Acceptance Criteria (the contract). The Delivery Report's `contractStep` lists the deferred Tasks as pending; when `closure` succeeds with every Repository's PR merged it opens a `contract_job` Approval, whose `start_job` creates the follow-up Job (same Project, the contract Repositories, the deferred Tasks as its description) in the decision's transaction.

## 15. Configuration [MVP minimal; v1 full hierarchy]

- **The DB is authoritative at runtime.** `factory config export` / `import` gives a YAML GitOps path. An import is validated, diffed, and applied as one audited change, at the configuration version its diff was shown at (ADR-0073).
- Levels [Phase D, ADR-0049], from least to most specific: recipe defaults < **Factory** (the factory-wide level in the DB; "org" for a single-user factory) < project < repository < job overrides < task restrictions. The most specific level that sets a value wins; Immutable Invariants are a ceiling no level lifts. A level may only **narrow** anything permission-related relative to the level above it (also on import). The Factory's `config.json` is bootstrap-only (home, port, workspace root, the API token's location).
- `resolveEffectiveConfig(job)` is a pure function. Its result is stored in `jobs.config_snapshot_json` at creation, so later config edits never change a running job. The snapshot holds Job-wide values plus a section for every Repository of the Project at creation; the Job uses the sections of its confirmed Repository set. (Re-snapshotting by a human is not built: [Phase F], spec issue 46.)
- Each effective value records its source level (for the "effective value" UI); permission values (`mergePolicy`, `planApproval`, ADR-0057) also record their chain of narrowings. Every config write is checked against the whole stored tree and refused when it would leave a level wider than its parent.
- The effective-config page [Phase D, ADR-0059]: a Job page shows its frozen snapshot; a Project page and a Repository page show a live preview, `GET /v1/projects/:ref/effective-config` and `GET /v1/repositories/:id/effective-config`, which resolve the stored levels at each read with no Job-level overrides (the reader `job create` uses) and store nothing.

## 16. Identity [MVP single user; v1 RBAC]

- MVP: one local operator, plus a token for the API. The actor on every event is `user:local`, `agent:<harness>/<attempt>`, or `system:<component>`.
- v1 roles: viewer, operator, approver, admin. **Separation of duties:** an agent actor can never decide an approval. When policy enables it, the requester of a job can't approve its merge or production deploy.

## 17. Operations [MVP basic; v1 full]

- **Logs:** structured JSON (pino) with `job_id`, `task_id`, `attempt_id`, `correlation_id`. Agent stdout goes to per-attempt log artifacts, redacted on write.
- **Redaction:** matches known secret patterns plus the values of any environment variable marked secret. It is applied before anything is persisted or streamed. [Phase E] A human can mark more variables as secret, by name only (`redaction.secretVariables`, ADR-0087). The corpus also covers JSON-escaped, split and truncated secrets, the live tail, errors, exports and backups. Responses and SSE messages are redacted again as they are sent. Encoded or transformed secrets are a documented limitation.
- **Retention:** keep artifacts and logs for N days (default 30) for terminal jobs. Evidence and review artifacts for jobs that delivered are kept. Events and audit are never deleted (archived jobs stay queryable). [Phase E] **The 30-day default doesn't turn deletion on:** nothing is deleted until a human previews and enables it (ADR-0083). Only the contents of `log`, `discovery` and `task_result` Artifacts that nothing points at can go (ADR-0101).
- **Backup:** `factory backup` runs `VACUUM INTO` (safe while the runtime is running) and tars the artifacts. [Phase E] It also includes non-secret configuration, installed skills, a checked manifest, and a git bundle per Factory Clone with every commit the database needs, or it fails. It is not encrypted and has no uncommitted work. A restored factory starts in Restore Hold (ADR-0083, ADR-0097 to ADR-0100).
- **Event schema:** every event `type` has a `v` field. Consumers ignore event types they don't know.
- **Approval expiry:** default `remain_pending`; the 24 h reminder is [Phase F]. Approvals **never** auto-approve on timeout.
