# Dangerous operations are always denied to agents

**Status:** accepted as a design (Phase E grilling, 2026-11-29; summary confirmed by the human directly the same day). Not built: Phase E needs its own go-ahead.

ARCHITECTURE §11 said a dangerous operation "needs approval or is denied". An unattended Harness Run can't wait for an Approval, and command matching can be bypassed, so an approval would grant more than it appears to. Agents are always denied these operations, in both tiers, with no Approval that overrides it. Factory actions a human already approves, such as `integration_rewrite`, don't change.

- **Rules:** one versioned set in code splits compound commands, looks inside wrappers such as `sh -c` and `env`, and matches the program and its arguments, not words anywhere in the text. A command that can't be parsed but names a listed program is denied. All current blocks stay, including `git reset --hard` and `git clean` everywhere, and Immutable Invariant denials stay **in addition** to hooks. SQL is checked only when it is passed directly to a known database client. File tools can't write outside the Worktree or read known credential locations; symlinks are followed first.
- **Loading:** hooks come only from factory-owned settings passed with `--settings`; Repository and user settings stay off. A denial is a redacted event returned to the agent, and doesn't fail the Attempt by itself.
- **Confirming they are active:** the hook records a one-time value at session start and a matching decision for each tool call. If either is missing, the factory stops the run and **never accepts its output, even at exit 0**. That can be **after a tool has run**: it detects a problem and doesn't guarantee prevention, and in Tier 0 the records could be forged. The work is kept. The human Blocker `hook_unconfirmed` offers retry now or cancel the Job (for a retrospective, retry or dismiss), and nothing retries automatically.

It is always called a guardrail: it inspects tool calls, not what a program does once it runs. Until a separately approved real Harness Run checks it, reports say that the hooks haven't been tested with the real Claude Code.
