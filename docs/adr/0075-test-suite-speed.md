# The test suite's speed: worker count and shared setup

**Status:** accepted (2026-11-29, asked for by the human: the full suite under 5 minutes, with nothing it checks changed). Routine and reversible: test configuration and test support only, no product code. Amends ADR-0025's and the scenario tier's setup, not what they check.

## Context

`pnpm test` with Vitest's default workers (about one per hardware thread) failed under load, so the gates ran it with `--maxWorkers=4`, which leaves most of the machine idle. Measured on an 8-core, 16-thread Intel laptop: 454 s and 49 of 967 tests failed by default (load timeouts such as "runtime did not become ready within 10s"). Nearly all the time is processes, not assertions. Over one run the scenarios started 347 runtimes, 1,234 CLI processes (951 of them `init`, `project create` and `repo add`, nearly all as setup), 357 fixture generators, and the runtimes ran about 16,000 git commands.

## Decision

- **Workers:** `maxWorkers` is three quarters of the hardware threads (12 of 16 here). With the setup below, 12 workers were faster than 8 without failing.
- **Runtime start** (replaced by ADR-0077: the resolver now ships in the runtime, and the preload is gone)**:** test runtimes start with `--import tests/support/fast-resolve.mjs`. Node reads drizzle-orm's 179 KB `package.json` again for each of its modules and each import of it. The preload gives Node's own answer without the repeated reads: the median start went from 914 ms to 435 ms (interleaved measurements). The built runtime it loads is unchanged. Runtimes started by `factory start` don't use it.
- **`factory init` and the fixture generator run once per test run**, in the global setup. `initializedHome` and `tinyTsRepo` copy their output. Each home still gets its own token and workspace root, and a copied repo's git index is refreshed.
- **Setup through the API:** `createProject` and the new `addRepository` (`tests/support/api.ts`) send the requests `factory project create` and `factory repo add --project demo --yes` send.
- **C1's poll interval** is 250 ms, like the other GitHub scenarios. It waited up to 30 s for the default poll.

## What still runs for real

- `factory init`: `cli.test.ts`. The fixture generator and its determinism check: `fixtures.test.ts`, through `generatedTinyTsRepo`, because comparing two copies would always pass.
- `factory project create`: `projects.test.ts`. `factory repo add`: `repo-add.test.ts`, and every scenario that uses its other flags or checks its output.
- No test or assertion was removed, skipped or loosened and no timeout was raised: the same 967 test names run before and after. Temporary tests, not kept, compared each shortcut with the real command: the home's files, modes and config; the fixture's files, modes, commit, index, git config and status; and the registered Repository with and without a GitHub origin (ids and timestamps aside). All matched.

## Results

`pnpm test`, build included, 967 of 967 tests passing each time: 269 s, 282 s and 279 s. CPU time went from 4,445 s to about 3,300 s.

**Later runs (2026-11-29), with tests added since:** 313 s for 973 tests (`f0b5af2`, this change merged with ADR-0076's), a little over the 5-minute goal, then 294 s for 975 tests (`ce7d3df`, with ADR-0077). Both passed, one run each, so expect about 5 minutes, not always under it.

Two more runs were discarded (391 s with 4 failures, 460 s with 5). The power log shows the Mac repeatedly going to sleep during both, about every 50 s, with the CPU limited (29% just after the second). On a Mac that may sleep, run `caffeinate -i pnpm test`. A slow or busy machine can still cause load timeouts; lower the workers with `--maxWorkers`.

## Not done

- V8 flags and `NODE_COMPILE_CACHE`: no gain, or a small one, when measured.
- Turning off test isolation: about 1% of the CPU, not worth shared state.
- Bundling the runtime for the tests: they would no longer test what ships.
- Fewer git commands per Job: that is product code.
