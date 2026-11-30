# The secret-scan Gate

**Status:** accepted as a design (Phase E grilling, 2026-11-29; summary confirmed by the human directly the same day). Built in Phase E slice 1: see ADR-0087 to ADR-0090.

Redaction keeps secrets out of history the factory stores, but nothing stops one from being committed and pushed, and prompts are redacted, so the reviewer's diff hides it. A later commit that deletes it leaves it in git history. Phase E adds a deterministic Gate (E7) that scans commits, not just the final diff.

## Decision

- **What it scans:** every commit the Job adds, leaving out those already reachable from the fetched remote base, so merging the base can't block the Job on existing history. It runs before approval and before every factory push, and again before a push if the rules have changed. The result is tied to `(head_sha, base_sha)`, records the rule version, and reports only the rule and location, never the value.
- **Detection only blocks.** Rework can't remove a secret from history, so a human chooses to rebuild from a clean base or cancel the Job, after seeing every affected Task and Integration Branch.
- **Unapproved work:** the new Attempt starts from the clean Dependency Base in a new workspace. It gets the redacted Finding, but no old diff, Session or files. It uses no Retry or Rework.
- **Approved or integrated work that wasn't pushed:** everything that includes the commit is blocked. After a human's choice, the Task and everything based on it are rebuilt, their approved results marked invalidated but kept, and the unpublished Integration Branch is rebuilt. The Plan doesn't change.
- **Keeping old work:** old commits stay under a quarantine ref outside `refs/heads`, and factory pushes use explicit refspecs. Old Worktrees and branch tips are kept.
- **Already pushed, including by a foreign push:** approval, merge and factory pushes are blocked, and the human is told that the secret **is already exposed and must be rotated**. The factory never claims it prevented the push and never rewrites the branch to remove the secret. After a cleanup on GitHub, the human can check again or cancel; a rewritten branch goes through `foreign_push_rewrite`. Cleaning up a branch doesn't undo the exposure.

## Consequences

- There is no ignore option in Phase E, so false positives, such as fake keys in test fixtures, can block work: a documented limitation. Encoded or otherwise transformed secrets can be missed.
- Quarantined commits stay in the Factory Clone and can be in a backup's git bundles (ADR-0083). Phase E can't erase them automatically.
