# Rebuilding work that holds a secret

**Status:** accepted (#127 and #128, Phase E slice 1, 2026-11-29). Implements the rebuild part of ADR-0080, for work that was never pushed.

## Decision

- **One engine for both cases.** An unapproved Task is a rebuild of one Task. Approved or integrated work adds its dependents and the unpublished Integration Branch. The Plan never changes.
- **What is affected.** The head where the secret was found is scanned again, to get every matched commit. In that Repository, a Task whose head holds one `contains` the secret. Every Task that depends on an affected one, in any Repository, is affected too, because it was built on that work or given it as context. So is the Integration Task of each affected Repository. Tasks that haven't started, and ones that failed or were cancelled, are left alone (`affectedTasks`, pure).
- **What the human sees** is stored on the Blocker Approval (`approvals.rebuild_json`), in the transaction that opens it: each Task and its head, each Integration Branch, and the redacted Finding. `inbox show` prints the exact command, and the dashboard's form carries the same heads.
- **The decision names the item's version and every head.** The factory then asks the remote whether it has any `factory/<job-id>/*` branch, and reads git again. It compares what it finds with what was shown, and checks the database once more in the deciding transaction. If anything changed, the item is updated and the decision refused (`stale_rebuild`). A published branch is refused and the option removed (`already_published`). If the remote can't be read, the decision is refused, since nothing proves the work wasn't published. While an affected Task is running, it is refused too (`affected_task_running`). It is also refused while an Integration Task is running, if the Stages after `execution` would start again.
- **No rebuild is offered** if an affected Repository already has a pull request in this Job. That includes secrets found in unpushed Rework on top of a published branch: the only option is to cancel the Job.
- **In the deciding transaction:** approved Attempts become `invalidated`, a new final state. Everything that looks for approved work, carry-over included, looks for `passed`, so none of it counts again; its reviews and Evidence stay. Old Worktrees become `quarantined`, because `closure` removes the `preserved` Worktrees of approved Tasks. Other open items of those Tasks are superseded. Each Task is `ready`, or `pending` if it depends on one being rebuilt. The Stages start again from the first one affected. One audit row lists every head.
- **The new Attempt** (cause `rebuild`, or `rebuild_merge` for the Integration Branch) starts in a new Worktree from the clean base. Its packet has only the redacted Finding: no old Findings, answers, guidance, diff or Session. Neither cause counts as Rework or a Retry.
- **Old commits:** before a branch is built again, its tip is kept at `refs/factory/quarantine/<replaced Attempt>`, outside `refs/heads`, and the old Worktree is detached in place. Factory pushes name one SHA and one branch (ADR-0088), so they can't include it.
- **Crashes.** `tasks.rebuild_approval_id` is cleared in the transaction that records the new Attempt, so after a crash before that the rebuild starts again. The quarantine ref keeps the first tip, and each try uses a new directory. One left by a crash is neither reused nor deleted. Once the Attempt is recorded, normal recovery applies (ADR-0012). If its Harness didn't survive, that is a Retry.
- **Nothing starts on contaminated work.** A Task's Dependency Base is scanned before its first Attempt. If it doesn't pass, the Task is blocked with no Attempt, and the item offers the same rebuild.

## Consequences

- Answers a human gave before a rebuild aren't passed on, because the new Attempt gets only the Finding. The agent may ask again, and each answer counts towards `maxQuestions`.
- Attempts before a rebuild still count towards `maxAttempts`, so a Task with none left stops at its cap if its rebuilt work fails.
- A rebuild covers one secret's commits. An unrelated secret in an independent Task keeps its own item.
- Several blocked Tasks can each have an item for the same secret. Deciding one supersedes the others for the Tasks it affects.
- Quarantined commits and Worktrees are kept until a human removes them.
