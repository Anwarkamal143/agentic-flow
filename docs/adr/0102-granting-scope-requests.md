# Granting scope requests

**Status:** accepted (#147, #148, #149, Phase E slice 4, 2026-11-30). Routine and reversible choices within ADR-0081.

## Decision

- **A request is stored as the agent wrote it** (redacted), with its Plan, on the Attempt and on its `scope_change` Approval. What can be granted is worked out from it each time, by code. Nothing is recommended.
- **Each requested path is one of three kinds:**
  - **Ordinary.** A glob is ordinary too, but a grant of it never includes a Sensitive Path, git's or the factory's own files (`.git`, `.factory`), or a path the Plan forbids.
  - **Sensitive.** Only an exact path can be one. A glob that covers only Sensitive Paths is refused: each must be requested by its exact path.
  - **Refused,** with the reason: an Immutable Invariant (`.git`, `.factory`), a path the Plan itself forbids (only a Replan changes that), an invalid glob, or a path the redactor changed. As a glob, the marker `[REDACTED:…]` would match other paths.
- **Three decisions besides a Replan:** `approve` (every ordinary path, nothing else), `approve_selected` (`paths` and `sensitivePaths`, each named), and `reject` (guidance required). An ordinary choice is a requested path, or an exact path inside a requested glob. A narrower glob is refused, because it can't be proven narrower. A Sensitive Path must have been requested by its exact path, even under a requested glob.
- **Overlap.** An exact path is compared exactly. Two globs are compared by their static prefixes, as plan validation does. The other Task's grants count as its paths. Finished Tasks don't count. Overlaps are worked out again each time the item is read, and in the immediate transaction that records the decision. A refused decision changes nothing.
- **Stale decisions are refused:** another item version or subject, another Plan, a Task that no longer waits, or a Plan that is being replaced.
- **Grants are in `scope_grants`,** which is only ever added to, with an `audit_log` row (`scope.granted`) and a `task.scope_granted` event. The Task's definition stays the Plan's. The Task Packet (v5) lists its grants in `scope.granted`, and every decision so far in `context.scopeDecisions`.
- **The path Gate** records each Sensitive Path it let through on the Attempt (`scopeExceptions`), with the grant and the glob that forbids it, and an `attempt.scope_exceptions` event.
- **The Integration Branch may hold its Tasks' granted paths, but its agent may not change them.** The Gate compares what the agent changed since the factory last made the branch with the Integration Task's own grants. A Sensitive Path granted only to a Plan Task stays closed to it, even inside its writable globs. Someone else's push is checked against all of them, which the human confirmed as an exception to "one Task" (ADR-0081).
- **Mixed requests.** The Question and the `scope_change` Approval are opened in one transaction. After each decision, `continueOnceDecided` looks for what is left. A scope request always needs its decision. A Question needs one only if any of it is blocking; otherwise it is closed when the Task goes on. The last required decision starts the one new Attempt (cause `answer`). Granting more Attempts at the question cap opens the stored requests again and grants no path.
- **Replans.** Choosing Replan on a scope request supersedes the Attempt's open Question. Every Replan, and the planning after a re-specification, is told the answers no Attempt has read yet, for a Task that still waits or is ready. That is worked out when the Replan is recorded, so answers given later aren't included. A Task that a Replan cancels has its Question and scope request superseded. An unchanged Task keeps its waiting request, under the new Plan and with a new version. An unfinished Task with grants isn't carried over if a Task of the new Plan could run in parallel and write what it was granted (`grant_overlap`). An approved Task counts as finished only if it carries over itself.
- **Requests from before this version** stay Questions, even when a raised cap opens them again. They can't be granted.

## Known limitations

- A path with glob characters, such as `app/[id]/page.tsx`, is read as a glob, as in a Plan. It can't be granted as a Sensitive Path.
- The dashboard offers only the requested paths. An exact path inside a requested glob needs the CLI.
- **A secret rebuild (ADR-0089) reopens finished Tasks without checking their grants for overlaps again.** User story 114's checks are made when a grant is decided. Its purpose, that Tasks that could run in parallel never write the same path, **isn't met after a rebuild**. Edits to the same part of a file show as a merge conflict. Edits to different parts can merge with none. The integration checks run on the result, but may not catch a problem. The human accepted this as a slice 4 limitation (spec issue 59).
- **The Integration Task still forbids no path of its own** (ADR-0034). With no grant of that path, its agent can change a Sensitive Path that its Tasks' writable globs cover. This was already so (spec issue 58).
- The Delivery Report and the PR don't list grants. The Task, its Attempts and the audit log do.

## Tests

Unit tests cover the kinds, what a decision may grant, the Gate and overlaps. The E8 scenarios cover an exact grant, the Integration Branch, refused and stale decisions, Replans, Sensitive Paths (CLI and dashboard) and overlaps. Others cover both orders of a mixed request with a crash between them, an optional Question, the question cap, and Replans. `scope-race` (integration) races two processes over the same path: exactly one succeeds. With the check in the transaction turned off, both do. It also covers old requests and a decision by an agent.
