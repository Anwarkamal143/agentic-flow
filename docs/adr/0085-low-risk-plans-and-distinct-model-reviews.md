# Low-risk plan approval and distinct-model reviews

**Status:** accepted as a design (Phase E grilling, 2026-11-29; summary confirmed by the human directly the same day). Not built: Phase E needs its own go-ahead.

Risk levels come from an LLM, and issue text could make a Job look low-risk, so a rating alone can't remove a human's check. Model settings can also be unset or name the same model twice, so they don't prove that two models differ. Both policies are off by default, frozen per Job, and lower levels can only make them stricter.

## `planApproval: low_risk`

It sits between `required` (the strictest) and `skip`. The human approved it directly (Q21). A plan skips approval only if every Task is rated low-risk **and** code confirms all of these: a human created the Job directly, not from a GitHub issue; it has one Repository, at most 2 Tasks and no Replan; each writable path is an exact file or on a human-set list of low-risk paths (empty at first); and it involves no dependency files, migrations, Sensitive Paths or Scope Grants. Anything unknown needs approval. The reason is recorded either way, and a skipped Stage is `skipped`. The existing `skip` doesn't change. E11 proves that a low LLM rating can't skip approval by itself.

## `review.require_distinct_model`

- **Where:** Reviews of high-risk Tasks, and the Integration Review if any Task is high-risk. Only this on/off rule is frozen.
- **The reviewer model** is one live, versioned, audited Factory Level setting, on the same Harness Account and billing, for all Reviews and Integration Reviews. Each Review records the requested and reported models. A change affects only Reviews that start later, so a running Job can be fixed without re-snapshotting (Phase F).
- **Comparison:** exact model ids as the Harness **reports** them, never similar names; a possible alias is not confirmed different. The Integration Review is compared with every model whose work is in the diff, including Integration Task Rework. Any overlap or unknown model fails the rule. A foreign push adds no model, but doesn't exempt the agent-written parts. Work with no implementing model still needs a known reviewer model.
- **When it isn't met,** the Review can't approve the work. The Task waits with the reason shown and **never falls back to the same model**. If the reviewer caused the wait, changing the setting allows one new Review of the same current SHAs; stale SHAs follow the staleness rules. If the only problem is an unknown implementer model, a new reviewer can't help: a human asks for a new implementation Attempt or cancels the Job.
