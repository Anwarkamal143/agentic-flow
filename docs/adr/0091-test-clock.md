# The test-only clock

**Status:** accepted (#132, Phase E slice 2). The human confirmed the test seam on 2026-11-29 (spec #123). It follows the test-only knobs of ADR-0012 and ADR-0024.

Budgets, Usage Windows and retention wait for hours or months. Scenarios can't wait that long and must not change the computer's clock.

## Decision

- **One clock for long waits** (`apps/runtime/src/clock.ts`): `now()`, and `alarm(at, ring)`, which rings once the clock reaches `at`. It is the real time, unless a test moved it. The GitHub Pause (ADR-0045) is its first user.
- **Leases, heartbeats, schedulers' poll timers and process timeouts keep the real time.** Moving the clock never expires a live lease or times out a process. Recorded times that nothing waits on (an event's `ts`, for example) are also real.
- **`FACTORY_TEST_CLOCK=<file>`** turns the test clock on. The file holds how many milliseconds the clock is ahead, so it can be moved while the runtime runs and keeps its place across a restart. The runtime reads it every 50 ms. The clock never moves back, and each move checks every alarm again. A file that is missing or isn't a whole number of milliseconds stops the runtime at startup.
- **Nothing else turns it on:** there is no setting for it in `config.json`, the Factory Level or the API. Unset, the variable has no effect.
- **Pure date rules take the time as an input,** so month ends and daylight-saving changes are unit tests.

## Tests

`tests/scenarios/test-clock.test.ts` (helper `tests/support/clock.ts`).
