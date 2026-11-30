# Software Factory

A local-first platform that takes a requested software outcome, plans it into dependent units of work, has AI coding tools carry them out in isolation, verifies the results independently, and delivers them as pull requests under human-controlled policy.

## Language

### Ownership

**Project**:
A product or initiative that owns Repositories and Jobs. It is the boundary for policy and fair sharing of capacity.
_Avoid_: Workspace, product

**Repository**:
A git repository registered with the factory. It belongs to exactly one Project.
_Avoid_: Repo (fine in casual speech), codebase

**GitHub Coordinates**:
Where a Repository lives on GitHub, as `owner/name`: taken from a github.com remote URL or given at registration. A Repository without them has no GitHub remote.
_Avoid_: slug, full name

**Token Reference**:
Where the factory's GitHub token comes from, never the token itself: `gh` (the `gh` login) or `env:NAME`. It is resolved for each request and the value is only held in memory.
_Avoid_: token config, credentials

**Factory Clone**:
The factory's own copy of a Repository, from which every Worktree is made. The owner's own checkout is never written to.
_Avoid_: Mirror, local repo, checkout

**Repository Profile**:
What the factory knows about how to work in a Repository: its package manager, named commands, CI files, Sensitive Paths and instruction files. It is used only once a human has confirmed it.
_Avoid_: Repo config, repo settings

**Profile Detection**:
The factory's own inspection of a Repository's files to propose a Repository Profile. It is not the Job's `discovery` Stage.
_Avoid_: Repo discovery, scanning, onboarding scan

**Sensitive Path**:
A path in a Repository, such as environment files or CI workflows, that no Task may write unless a human explicitly grants that Task the path through a Scope Grant. It is listed in the Repository Profile.
_Avoid_: Protected path, secret path

### Work

**Job**:
One requested outcome, belonging to one Project. It may touch only that Project's Repositories.
_Avoid_: Ticket, issue, request, work item

**Recipe**:
A versioned, reusable definition of which Stages a kind of Job goes through and in what order.
_Avoid_: Template, pipeline

**Workflow Snapshot**:
The frozen copy of a Recipe attached to a Job when the Job is created. Later edits to the Recipe never change it.
_Avoid_: Workflow (on its own), pipeline instance

**Stage**:
A named step in a Recipe, such as triage, specification, planning or execution.
_Avoid_: Phase (reserved for the factory's own build roadmap), step

**Stage Run**:
One execution of a Stage for a particular Job.
_Avoid_: Stage execution

**Specification**:
The Artifact that states a Job's intended outcome, its scope, and its Acceptance Criteria. It is finished only when every mandatory criterion has a way of being verified.
_Avoid_: Requirements doc, PRD, story

**Acceptance Criterion**:
One numbered, testable condition in a Specification, either mandatory or optional. A Task can't be approved while a mandatory criterion it covers has no Evidence, or has Evidence of fail, blocked or not tested.
_Avoid_: Test case, Definition of Done item, requirement

**Task**:
A unit of work within a Job. Its scope is one Repository, and it can depend on other Tasks. Most Tasks come from the Plan; the factory adds an Integration Task of its own.
_Avoid_: Subtask, ticket, step

**Plan**:
The Task graph for a Job, together with each Task's scope and dependencies. Once approved it never changes; replanning produces a new Plan, and Tasks already approved carry over.
_Avoid_: Roadmap, breakdown, schedule

**Scope Grant**:
A human's permission for one Task, under one Plan, to write specific paths the Plan doesn't allow. It never changes the Plan and is never wider than what was requested. A Sensitive Path is included only when the human chooses it explicitly.
_Avoid_: Plan change, scope expansion, scope override

**Plan Edit**:
A human's replacement of the Plan while it awaits approval. It produces a new Plan without the planner, and it is not a Replan.
_Avoid_: Plan change, revision

**Replan**:
The planner producing a new Plan for a Job that already has one, after a request from a human or a Finding whose Fault Origin is the plan or the Specification. Tasks it leaves unaffected carry over; every Replan counts against the Job's replan limit.
_Avoid_: Re-plan, plan revision, Plan Edit

**Dependency Base**:
The commit a dependent Task's Worktree starts from: the approved results of the Tasks it depends on, merged together. It is local to the Job and is not the Integration Branch.
_Avoid_: Integration base, merge base

**Attempt**:
One try at a Task: implementing it, the factory's own verification, and independent review. A Retry, a Rework, or resuming after a human answer always starts a new Attempt. The Integration Task's first Attempt is a merge Attempt: the factory merges the approved Task Branches and verifies the result, and no Harness runs. When the default branch moves under the approved Integration Branch, a base merge Attempt merges it in (a merge commit, never a rebase) and verifies the result again; no Harness runs there either. When someone else pushes to the Integration Branch, a foreign push Attempt fetches that head, never overwrites it, and verifies it like the factory's own; no Harness runs, and the Integration Review runs again. A rebuild Attempt replaces work that holds a secret, from a clean base in a new Worktree, once a human approves it; the passed Attempts it replaces are kept as invalidated. A rescan Attempt repeats the factory's checks after a secret scan that couldn't finish; no developer Harness runs. A continue Attempt goes on from the work of one whose developer Harness Run was ended by a limit on the Harness Account or by a Budget's hard limit. It counts as neither a Retry nor a Rework.
_Avoid_: Execution, try, iteration

**Retry**:
A new Attempt started because the previous one was cut short by an infrastructure failure, such as a crash or a timeout, rather than by a verdict on the work. It adds no Findings of its own (it redoes the interrupted Attempt, with that Attempt's prior Findings), and it counts against the Retry limit (`max_retries`), not the Rework limit.
_Avoid_: Rework, rerun

**Rework**:
A new Attempt started because a Gate failed or a review produced blocking Findings, or (for the Integration Task) because of feedback on the open pull request: a `CHANGES_REQUESTED` review, a `/factory` comment, `request_changes` in the Inbox, or `rework` on a failed required check (`ci_failed`). It carries those Findings or that feedback forward (GitHub and CI text labelled untrusted) and counts against the Task's attempt limit.
_Avoid_: Retry, fix-up, iteration

**Blocker**:
A recorded reason why work cannot proceed, with a kind (human, infrastructure, recovery or policy) and the action that would clear it. A Task waiting on unfinished dependencies is not blocked; it is pending.
_Avoid_: Impediment, hold, wait

### Harnesses

**Harness**:
An executable AI coding tool the factory drives, such as Claude Code or the scripted Fake.
_Avoid_: Agent, bot, provider

**Model**:
The underlying AI model a Harness is configured to use.
_Avoid_: Engine, provider

**Role**:
A responsibility a Harness is asked to carry out, such as Developer, Reviewer or Planner.
_Avoid_: Agent, persona

**Harness Run**:
Exactly one invocation of a Harness in one Role, in any Stage.
_Avoid_: Run (on its own), execution, agent run

**Session**:
A Harness's own conversation, which may continue across several Harness Runs.
_Avoid_: Conversation, thread

**Harness Account**:
One set of credentials a Harness runs under. Usage, capacity and budgets are tracked per Harness Account.
_Avoid_: Login, subscription, key

**Usage Window**:
The period during which a subscription-mode Harness Account is paused after the Harness reported a usage limit. New work for that account waits until it resets, and this is never a failure.
_Avoid_: Quota, rate limit (on its own), allowance

**Budget**:
A limit a human sets on the tokens or money that a Job, a Project or a Harness Account may use. Reaching it warns, or stops new Harness Runs until a human adds to it or a new period starts. Usage that isn't known never counts as zero.
_Avoid_: Quota, Usage Window, spending cap

**GitHub Pause**:
The factory-wide stop on GitHub API calls after GitHub answered with a rate limit. It lasts until GitHub's reset time, then calls resume on their own. Like a Usage Window, it is capacity and never a failure: no Stage Run changes and no Blocker is raised.
_Avoid_: GitHub outage, GitHub failure

**Worktree**:
The isolated checkout of a Repository where exactly one Task is carried out. A rebuilt Task gets a new one, and the old one is quarantined.
_Avoid_: Workspace, sandbox, environment

**Lease**:
A time-limited, renewable claim that gives one holder exclusive use of a Task, a port block or a unit of capacity. A Lease that is not renewed expires, and work under it is treated as interrupted.
_Avoid_: Lock, reservation

**Security Tier**:
How strongly a Harness Run is contained, either as a local guardrail or in an isolated container. A guardrail is never called a sandbox.
_Avoid_: Sandbox (for the guardrail tier), environment

### Verification

**Gate**:
A named, deterministic pass/fail check that must pass before work can advance.
_Avoid_: Check (on its own), quality bar

**Evidence**:
The recorded verdict of a Gate or an acceptance criterion, valid only for the exact code version it was produced against.
_Avoid_: Gate result, proof, test result

**Review**:
An independent judgement of one Task's change (or, for the Integration Review, of a Job's whole combined change on its Integration Branch) by a reviewer Harness Run in a fresh Session, which sees only the Review Packet. It approves the change or requests changes, carries Findings and a verdict per acceptance criterion, and is valid only for the `(head_sha, base_sha)` it reviewed. It is a Gate, stored once and never regenerated. When merging in a moved base leaves the reviewed diff unchanged, the Review is re-anchored to the new code version instead of run again, and the re-anchoring is recorded.
_Avoid_: Code review (on its own), QA, check

**Merge Gate**:
The Gate a Job's pull request must pass before it may be merged: the reviewed code is the pull request's head, its checks are green, no blocking Findings or unresolved change requests remain, it has no conflicts, branch protection is satisfied, and the Merge Policy is met.
_Avoid_: Merge check, merge conditions

**Review Packet**:
What a reviewer is sent: the specification, the acceptance criteria the Task covers, the diff of the Task Branch, and the factory's own Evidence. For the Integration Review: every acceptance criterion and the diff from the base to the Integration Branch head. Never the implementer's transcript or its claims.
_Avoid_: Review context, review prompt

**Finding**:
A problem raised by a review or a failed Gate, with a source (review | gate), a severity, a Fault Origin, a location and a recommended correction. It may be blocking. A failed-Gate Finding always blocks, and its Fault Origin is the implementation unless the Gate itself broke (then it is the infrastructure). Verdicts on acceptance criteria are Evidence, not Findings.
_Avoid_: Issue, comment, defect

**Fault Origin**:
Where a Finding's root cause lies: in the implementation, the Plan, the specification, or the infrastructure (the setup, tooling or machine broke). It decides where Rework goes.
_Avoid_: Root cause, category

**Skill**:
Reusable, text-only instructions that a human has reviewed and enabled, given to the developer for matching Tasks. It never grants a permission.
_Avoid_: Plugin, tool, prompt

**Learning**:
A lesson proposed from a finished Job and used as context only after a human approves it. It covers one Repository or its Project, and never grants a permission.
_Avoid_: Memory, rule, knowledge

**Artifact**:
An immutable stored output, such as a specification, plan, log, review or report.
_Avoid_: File, attachment, output

### Delivery

**Task Branch**:
The branch a single Task's work is committed to, inside its Worktree.
_Avoid_: Feature branch, work branch

**Integration Branch**:
The per-Job, per-Repository branch where a Job's approved Task Branches are combined before delivery. It is the Integration Task's branch and the head of the Job's pull request. When the base branch moves, the base is merged into it. Once it is a pull request's head it is rewritten only with a human's Approval: a force-push with a lease, or a new pull request on a new branch (`factory/<job-id>/integration-2`, and so on), the old pull request closed and replaced.
_Avoid_: Job branch, release branch

**Integration Task**:
The Task the factory itself creates for each Repository a Job delivers to, not the planner. Its work is the Integration Branch: combining the approved Task Branches, verifying and reviewing the combined change, and any Rework that review or pull-request feedback asks for. It is not part of the Plan and is never replanned.
_Avoid_: Merge task, integration job

**Integration Review**:
An independent review of a Job's combined change against its whole Specification, done after Task Branches are integrated and before delivery. It catches problems that no single Task's review can see.
_Avoid_: Final review, job review

**Delivery**:
Putting a Job's result in front of its owner: as pull requests, or, for a Repository with no GitHub remote (or a Job created before pull requests existed), as local branches in the Factory Clone plus a Delivery Report. Delivery is not deployment.
_Avoid_: Release, deployment, shipping

**Delivery Report**:
The closing Artifact of a Job, summarising what was delivered, the Evidence for it, and known limitations.
_Avoid_: Summary, completion report

**Delivery Order**:
The order in which a multi-Repository Job's pull requests may merge, taken from the dependencies between its Tasks across Repositories.
_Avoid_: Merge order, release order

**Partial Completion**:
A multi-Repository Job in which some Repositories are delivered and others are not. The pull requests are never atomic.
_Avoid_: Partial success, partial failure

### Operations

**Backup**:
A complete copy, checked by its manifest, of what the factory needs to show its history and go on: its database, Artifact contents, configuration and git commits. It has no Worktrees, so no uncommitted work, and it isn't encrypted.
_Avoid_: Snapshot (that is only its database)

**Retention**:
The deletion of old, non-essential Artifact contents of finished Jobs. It is off until a human previews a period and turns on exactly that one.
_Avoid_: Cleanup (that is what a canceled Job leaves), garbage collection

**Restore Hold**:
The state a factory restored from a backup starts in. Its history can be viewed, but no work starts and nothing outside the factory changes until a human has confirmed that the original is stopped, reviewed the checks and released the hold. Unfinished Jobs then stay paused until each is resumed or canceled.
_Avoid_: Maintenance mode, safe mode, pause

### Configuration

**Policy**:
A rule that limits what the factory may do on its own, such as when it may merge, which paths may change, or which actions need an Approval.
_Avoid_: Setting, rule set, permission

**Merge Policy**:
The Policy that says who merges a Repository's pull requests: never the factory (a human merges on GitHub), or the factory after a human's Approval. A Job may only make it stricter.
_Avoid_: Auto-merge setting, merge rule

**Immutable Invariant**:
A safety rule that no level of configuration can loosen. Lower levels may only narrow permissions, never widen them.
_Avoid_: Safety invariant, hard rule, default

**Factory Level**:
The factory-wide configuration level, above every Project. It replaces "org" for a single-user factory.
_Avoid_: Org, global config

**Effective Configuration**:
The settings that result for one Job once every configuration level is resolved, frozen when the Job is created. Letting a human deliberately re-freeze it, unlike the Workflow Snapshot, is planned for Phase F and not available yet.
_Avoid_: Config (on its own), merged settings

### Human decisions

**Inbox Item**:
Anything waiting on a human. It is either a Question or an Approval.
_Avoid_: Notification, ticket, request

**Question**:
An Inbox Item asking for information the factory lacks. It is answered with content.
_Avoid_: Clarification request, prompt

**Decision Record**:
An ADR-style Artifact holding the Technical decisions an agent made in a triage or specification Stage Run instead of asking a human (ADR-0071). It is agent output, recorded, never a permission.
_Avoid_: Agent ADR, technical answer

**Approval**:
An Inbox Item asking for authorization of a protected action, such as accepting a plan, merging or expanding scope. It is decided as approve, reject or request changes. An Approval may also be decided per question, each question with fixed options and a default: the cleanup Approval a cancel opens asks separately whether to discard the preserved Worktrees, close the PR and delete the remote branch, each defaulting to keep. Answering its questions is how it is decided; it is never a Question.
_Avoid_: Sign-off, permission request
