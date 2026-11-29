# The runtime's start no longer collapses when many processes start at once

**Status:** accepted (2026-11-29, asked for by the human: fix the late runtime starts ADR-0076 left open). Routine and reversible. Replaces ADR-0075's test-only preload (`tests/support/fast-resolve.mjs`) with the same resolver in the runtime itself; the rest of ADR-0075 stands.

## Context

"runtime did not become ready within 10s", with no output, failed 6 tests in one full run on `9ca9b50`, and no cause was known (ADR-0076). ADR-0075 had halved the start of test runtimes only. `factory start`, which also gives up after 10 s, still started the slow way.

**Reproduced.** N copies of the built runtime were started at once, each on its own initialized home, on an 8-core, 16-thread laptop. Each run was timed until `runtime.json` existed. The old way was run twice at 48. The new way is the shipped entry below.

| Runtimes at once | Old: slowest | New: slowest |
|---|---|---|
| 1 | 1.0 s | 0.7 s |
| 16 | 3.3 s | not measured (1.4 s with ADR-0075's preload, the same resolver) |
| 48 | 27.9 s and 14.3 s; all 48 over 10 s both times | 3.7 s |
| 96 | none ready in 90 s | 8.9 s |

**Cause.** To load 113 drizzle-orm files, Node looks them up 454 times (401 imports inside drizzle-orm, 53 in our code), and 465 times for the whole entry. ADR-0075 found that the lookups read drizzle-orm's 179 KB `package.json` again and again. Processes starting together slow each other down by more than their CPU time explains. In the 27.9 s run, each used about 4.7 s of CPU, about 14 s of work for 16 threads, so the rest was waiting. The extra wait fits many processes reading that file at once; system calls weren't traced. All of it comes before any of the runtime's own code runs, so nothing is printed.

## Decision

- **`apps/runtime/src/start.ts` is the runtime's entry** (`main` of `@factory/runtime`). It calls `resolveDrizzleOnce` (`resolve-once.ts`), then imports `main.ts`. Static imports load before a module's own code, so this can't be done in `main.ts`. `factory start`, `pnpm dev` and the scenario tests all start it, so the tests start exactly what ships, with no preload.
- **The resolver** is ADR-0075's, unchanged. It answers an import between drizzle-orm's own files itself, and reuses Node's own answer for `drizzle-orm...` per importing directory and conditions. Everything else goes to Node.
- **Node before 22.15** (the repo allows 22.12 and later) has no `module.registerHooks`: there the runtime starts as before, slow.
- **No timeout was raised.**

## Consequences

- **The test counts lookups, never time** (`tests/integration/runtime-start.test.ts`, with a recording preload): the shipped entry sends Node fewer than 20 drizzle-orm lookups (it was 465). It loads exactly the same modules with the same formats as `main.js` does directly, apart from the two new files. A second test checks that the entry the CLI resolves is the one the tests run. Both need `registerHooks` (Node 22.15).
- **What isn't proven:** that this caused the 6 failures. That run had 4 workers, and no load was logged during it. What was reproduced is the same symptom (no start in 10 s, before any output) and that the shipped entry removes it at 48 and 96 starts at once. A heavily overloaded machine can still be late; the timeout error now gives the process's state, its CPU time and the load average (ADR-0076).
- A drizzle-orm upgrade that isn't ES modules beside each other, or that changes how its own files import each other, fails the test above.
- The CLI doesn't load drizzle-orm, so it needs none of this.

## Not done

Bundling drizzle-orm into `@factory/db` would avoid the lookups without a hook, but it adds a build step and changes what ships. The hook is smaller and easy to remove.
