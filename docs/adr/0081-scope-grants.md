# Scope Grants

**Status:** accepted as a design (Phase E grilling, 2026-11-29; summary confirmed by the human directly the same day). Not built: Phase E needs its own go-ahead.

An agent may find that its Task needs a path its Plan doesn't allow, but an approved Plan never changes and an answer to a Question never grants permission. An approved `scope_change` is therefore recorded as a separate **Scope Grant**, and the Plan stays as it was.

## Decision

- **A Scope Grant** is a permanent, audited permission for one Task under one Plan. The Task may write the Plan's paths plus its grants. Only a human decides: exactly what was requested, less, rejection with guidance, or a Replan; never more.
- **Sensitive Paths can be granted** (ADR-0051 and ADR-0061 leave that to `scope_change`), each by its own explicit choice with a warning. It is never recommended, part of a general approval, implied by a broader glob such as `src/**`, or wider than requested. The path Gate applies it as a recorded exception to "forbidden beats writable". The Repository Profile and the Job's frozen configuration don't change.
- **Never granted:** Immutable Invariants. The Plan's own `forbidden` globs need a Replan.
- **Overlap:** a grant that overlaps an unfinished Task in the same Job and Repository is refused, unless a dependency already orders them. This is checked again in the transaction that records the decision. No hidden dependency is added. Overlaps between Jobs are handled at integration, as today.
- **With other questions:** the Attempt's ordinary questions open a Question and its scope request opens a `scope_change` Approval, in one transaction. Once everything required is answered, **one** new Attempt gets the answers and any grant. It uses one `max_questions` round, even if only paths were requested or the request was rejected, and no Retry or Rework. A Replan marks an open Question superseded, or uses its answers as guidance. At `question_cap_reached` the stored requests are kept, never regenerated; more Attempts raise only the cap, and the grant still needs its own Approval. Questions open before the upgrade never grant paths.
- **After a Replan,** a changed Task loses its grants. A Task carried over unchanged keeps its approved result and the grants it used.

## Considered options

- Editing the Plan, or making a new one for each request: the first breaks the Plan's immutability, and the second uses a Replan and could disturb unrelated Tasks.
- Never granting Sensitive Paths: it would contradict ADR-0051, which the human confirmed.
