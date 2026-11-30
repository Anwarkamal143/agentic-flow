# Confirming that the hook was active

**Status:** accepted (#151, Phase E slice 4, 2026-11-30). Routine and reversible choices within ADR-0086.

**This finds a problem. It doesn't prevent one.** A missing record may be found only after a tool has run. In Tier 0 the agent runs as the operator's user, so it can read and forge the records. Not tested with the real Claude Code.

## Decision

- **What must match.** Each Harness Run has a one-time value, kept with its process record. The hook's records must show that the Session started, and a decision for **every** tool call in the stream. Each record must have that value and the Session id. Each decision must also have the call's id and tool. A call whose id is missing or malformed can never match.
- **When it is checked.** While the Harness Run goes on, a missing record stops it as soon as a tool call has its result. When it ends, its whole output file is checked: the output the factory keeps can be cut. A CLI that failed without starting a Session ran nothing, so that is an ordinary failure. A successful result always needs a Session. A Harness Run from before this version has no value, so it can't be confirmed.
- **Saved before the stop.** `harness_runs.hook_problem` is saved first, then the process is stopped. The exit becomes `hook_unconfirmed`, whatever the exit code, and even if a Budget or an account limit also stopped it. An account limit still pauses the account. After a shutdown, a crash or an expired lease, the same checks apply before anything goes on, from the saved problem or the spool. For a process that was killed, a call still waiting for its result needs no decision, and the Session's start counts once there is a call. A cancelled Job's Harness Run is only recorded: nothing goes on after it.
- **Each owner waits, and nothing retries by itself:**
  - **Developer:** the Attempt ends `interrupted` with `hook_unconfirmed`. Its commits and leftovers are kept, but its Task Result is neither read nor stored. No verification runs. "Retry now" is a Retry, as for other Blockers (the cap is raised by one if none is left).
  - **Review, including an Integration Review:** the Attempt stays `in_review` and its Task is blocked. "Retry now" moves the Task back (`blocked → in_review`) and repeats only that Harness Run, on the same SHAs. It uses no Retry. If the Task goes anywhere else, as after a cancel or a Replan, its Attempt ends and its Worktree is kept.
  - **Proposal Stage:** its Stage Run waits. "Retry now" repeats only that Harness Run, with the same re-prompt.
- **Asked once.** `harness_runs.hook_held` is set when the owner starts to wait, so a crash after a human's retry never asks about the same Harness Run again.
- **In one transaction.** A review or Stage starts to wait in the transaction that records the Harness Run's end. A developer's exit is saved in that transaction, and its Attempt ends from it, even after a crash. A crash before that transaction is found from `hook_problem` or the spool.
- **The old process must be proven stopped.** Otherwise the Blocker is `recovery_uncertain`. The Harness Run stays open (`uncertain`) with its usage and keeps its place in the account, and its spool is kept: without one, it would count as stopped. It becomes `finished` once its process is proven stopped. For a developer's Attempt, this comes before the secret scan, whose Blocker would hide it. The next Attempt scans the same commits. Every Blocker retry is refused until the owner's processes are proven stopped.
- **After a restore,** a held review's Worktree is lost. Its Attempt ends, and its Task waits with `recovery_uncertain`, like any other Attempt that was in progress.

## Known limitations

- **Claude Code rejects a tool call with invalid input before its hooks run.** The call is in the stream but has no decision, so the Harness Run is stopped. A failing command could print the same error, so the factory can't safely make an exception. How often this happens with the real CLI isn't known (spec issue 57).
- A shutdown or crash just as a call is made, before its Session start is written, asks a human when nothing was wrong.
- A Harness Run killed by its time limit or a Budget just before a call's hook finished is refused too.
- The Fake Harness has no hooks, so nothing is confirmed for it.

## Tests

The stand-in CLI covers missing, crashing and mismatched records for developers, a run stopped while it hangs, reviews (with a restart, cancel, Replan and restore), an Integration Review and a proposal Stage's re-prompt. For each kind of owner, it also covers a crash right after the problem is saved. `hook-records` (integration) covers crashed spools, malformed ids and long output; it found that a malformed id was skipped, which is fixed. `hook-unstopped` (integration) covers the record of a process that isn't proven stopped, but not its Blocker or its retry. **Not reproduced:** a review whose lease expires while it is being held. Its scenario passes with and without the fix.
