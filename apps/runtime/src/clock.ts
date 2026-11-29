/**
 * The clock of the factory's long waits: pauses, resets and periods (ADR-0091).
 * Leases, heartbeats and process timeouts never use it: they keep the real
 * time. Pure date rules take the time as an input.
 *
 * Normally it is the real time. The test-only clock (`FACTORY_TEST_CLOCK`)
 * reads how far ahead it is from a file, so a scenario can move it while the
 * runtime runs and across restarts. Only that variable turns it on.
 */
import { readFileSync } from 'node:fs';

export interface Clock {
  /** The time now (ms since the epoch). */
  now(): number;
  /** Calls `ring` once the clock reaches `at`, even if it is moved there. Returns how to cancel it. */
  alarm(at: number, ring: () => void): () => void;
}

/** setTimeout's longest delay; a later alarm is checked again then. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How often the test clock's file is read. */
const TEST_POLL_MS = 50;

interface Alarm {
  at: number;
  ring: () => void;
  timer: NodeJS.Timeout | undefined;
}

class OffsetClock implements Clock {
  private readonly alarms = new Set<Alarm>();

  constructor(private ahead: number) {}

  now(): number {
    return Date.now() + this.ahead;
  }

  alarm(at: number, ring: () => void): () => void {
    const alarm: Alarm = { at, ring, timer: undefined };
    this.alarms.add(alarm);
    this.arm(alarm);
    return () => {
      clearTimeout(alarm.timer);
      this.alarms.delete(alarm);
    };
  }

  /** Moves the clock forward, never back, and checks every alarm again. */
  moveTo(ahead: number): void {
    if (ahead <= this.ahead) return;
    this.ahead = ahead;
    for (const alarm of [...this.alarms]) this.arm(alarm);
  }

  private arm(alarm: Alarm): void {
    clearTimeout(alarm.timer);
    const wait = Math.min(Math.max(0, alarm.at - this.now()), MAX_TIMER_MS);
    alarm.timer = setTimeout(() => {
      if (!this.alarms.has(alarm)) return;
      if (this.now() < alarm.at) {
        this.arm(alarm);
        return;
      }
      this.alarms.delete(alarm);
      alarm.ring();
    }, wait);
  }
}

/** The real time. */
export function realClock(): Clock {
  return new OffsetClock(0);
}

/** The clock this environment asks for; a test clock that can't be read is an error, never ignored. */
export function clockFromEnv(
  env: NodeJS.ProcessEnv,
): { ok: true; clock: Clock } | { ok: false; error: string } {
  const path = env['FACTORY_TEST_CLOCK'];
  if (path === undefined) return { ok: true, clock: realClock() };
  const ahead = readAhead(path);
  if (ahead === undefined) {
    return {
      ok: false,
      error: `FACTORY_TEST_CLOCK: ${path} must hold the milliseconds the clock is ahead`,
    };
  }
  const clock = new OffsetClock(ahead);
  setInterval(() => {
    const moved = readAhead(path);
    if (moved !== undefined) clock.moveTo(moved);
  }, TEST_POLL_MS).unref();
  return { ok: true, clock };
}

function readAhead(path: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8').trim();
  } catch {
    return undefined;
  }
  const ahead = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(ahead) ? ahead : undefined;
}
