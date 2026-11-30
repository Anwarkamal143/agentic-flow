/**
 * A Harness Run whose hook can't be confirmed (ADR-0086, ADR-0104): the
 * Blocker a human decides, and what the hook can and can't do. No I/O.
 */
import type { HarnessExit } from './logs.js';
import type { Blocker } from './rework.js';

/** Said wherever the hook is described. It is a guardrail, never isolation. */
export const HOOK_GUARDRAIL_NOTE =
  'The hook is a guardrail, not isolation. A missing record may be found only after a tool has run, and in Tier 0 the agent runs as your user, so the records can be forged';

export const HOOK_UNTESTED_NOTE = 'The hooks have not been tested with the real Claude Code';

/**
 * The Blocker of a Harness Run whose hook couldn't be confirmed. While its
 * process isn't proven stopped it is `recovery_uncertain`, so nothing starts
 * beside it. Pure.
 */
export function hookBlocker(
  exit: Extract<HarnessExit, { kind: 'hook_unconfirmed' }>,
): Pick<Blocker, 'kind' | 'reason' | 'detail' | 'requiredAction'> {
  const refused = `the Harness Run's output was not accepted, whatever its exit code, because ${exit.problem}`;
  if (!exit.stopped) {
    return {
      kind: 'recovery',
      reason: 'recovery_uncertain',
      detail: `${refused}. Nothing proves that its process stopped`,
      requiredAction:
        'check whether the process is still running. The factory never starts another beside it',
    };
  }
  return {
    kind: 'human',
    reason: 'hook_unconfirmed',
    detail: `${refused}. Its process was stopped and its work is kept. ${HOOK_GUARDRAIL_NOTE}`,
    requiredAction:
      'look at the kept work and at what else the run may have done, then retry this step or cancel the Job. Nothing retries by itself',
  };
}
