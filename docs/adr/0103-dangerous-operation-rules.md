# The dangerous-operation rules and their hook

**Status:** accepted (#150, Phase E slice 4, 2026-11-30). Routine and reversible choices within ADR-0086.

**This is a guardrail, not isolation.** It checks tool calls, not what a program does once it runs, and the agent runs as the operator's user. **It has not been tested with the real Claude Code.** The stand-in CLI follows Claude Code's published hooks reference, as read on 2026-11-30.

## Decision

- **The rules are code** (`checkToolUse` in `@factory/domain`), with a version recorded with each decision. They apply to every Role, in addition to the Role's tool policy and the Immutable Invariant denials, which don't change. No setting or Approval turns them off.
- **Commands are split first** (`shell-commands.ts`): lists, pipelines, groups, functions, substitutions, here-documents and quotes. The rules then look inside common wrappers: `sh -c`, `eval`, `env`, `xargs`, `find -exec`, `timeout`, `npx`, `docker exec`, `ssh` and others, and a literal `echo` or here-document piped into a shell. They match the program and its arguments.
- **What can't be followed is denied if the command names a listed program.** Examples are unclosed quotes, a `case` inside a substitution, a program or git command held in a variable, SQL held in a variable, and very deep nesting.
- **What is denied:**
  - any push, or writing a branch directly;
  - `git reset --hard`, `git clean`, and the other git commands denied before, changing Worktrees, and checking out a branch with a usual protected name (such as `main` or `release/…`);
  - `DROP`, `TRUNCATE` and a `DELETE` with no real condition, only when given directly to a known SQL client;
  - `curl` and `wget` anywhere, and downloads run by other tools;
  - publishing packages, and deploy commands;
  - `gh`, `sudo`, and account or credential commands.
- **File permissions.** ARCHITECTURE §11 says "permission or credential changes". Adding execute (`chmod +x`) is normal work, so it stays allowed, but only on files named in full, in the Worktree and outside `.git` (the human confirmed this reading). Globs, variables, recursion, other options and paths that lead outside are denied, with links followed as for file tools. A quoted name with glob characters counts as a glob. Any other `chmod`, and `chown` and `chgrp`, are denied.
- **File tools.** Writes must stay inside the Worktree, and never touch `.git`. Reads and searches can't reach known credential locations, the factory's API token, its database (with SQLite's files beside it) or its run files. A search of a directory that contains one is denied too. Links are followed, and both ways of working out `..` (before and after links) must be allowed. Case is ignored for credential locations.
- **A denial is recorded and returned to the agent,** which can choose another way. The `harness_run.tool_denied` event has the tool, rule, program and reason, and never the command, which could hold a secret. Denials are recorded when the Harness Run ends. A denial alone never fails the Attempt.
- **Loading.** The adapter writes a settings file for each Harness Run in its spool and passes it with `--settings`. `--setting-sources ''` still keeps Repository and user settings off.
- **It fails closed.** When a hook crashes, times out or exits with anything but 2, Claude Code lets the call go ahead. So any error in this hook exits 2, and its settings say `"onFailure": "block"`, which needs Claude Code **2.1.295 or later**. `factory doctor` and the runtime's startup check that version and the `--settings` flag, with no Harness Run. **An older Claude Code that worked before is now refused,** and setup can't be finished with one.

## Known limitations

- Protected branches are recognized by their usual names, not the Repository's own settings.
- A relative `chmod` path is read from the Worktree's root. An earlier `cd`, even in the same command, isn't followed.
- Only commands that name their work are found. A script file, a package script (`npm run release`), another language, an alias, or an unlisted tool isn't. File tools can't read credentials, but a Bash command can.
- Some harmless commands are denied, such as `git config` reads, `curl` to a local server, or an unusual command that names `git` in its text.
- Managed (administrator) settings can turn hooks off. Each Harness Run is then refused (ADR-0104).
- A hook starts a Node process for every tool call.

## Rules versions

- **1:** the first rules. They were never released.
- **2:** the code review's fixes, and `chmod +x` only on files named in the Worktree.

## Tests

Unit tests cover each rule with allowed controls, 40 compound and wrapped forms of one command (several were added after the code review found ways past the rules), what can't be parsed, and file tools. The scenario checks what ran, what the agent was told and what was recorded, including a secret in a denied command. Very long and deeply nested input was tried by hand. It found a stack overflow (fixed, with a test) and slow SQL checks, so SQL over 50,000 characters now can't be parsed.
