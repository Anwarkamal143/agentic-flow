/**
 * How a Harness Account pauses after a limit (ADR-0082, ADR-0094). Pure;
 * tested through `@factory/domain`.
 */
import { pauseAdmission, pauseAfterLimit, type AccountPause } from '@factory/domain';
import { describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const MINUTE = 60_000;
const at = (minutes: number) => new Date(NOW + minutes * MINUTE).toISOString();
const unknown = { kind: 'usage_window', resetAt: null } as const;

/** The pause after another limit, when the run that was tried hit it. */
function triedAgain(pause: AccountPause, kind: 'usage_window' | 'overloaded'): AccountPause {
  const now = Date.parse(pause.until ?? '');
  return pauseAfterLimit(pause, { kind, resetAt: null }, { now, tried: true });
}
const waited = (p: AccountPause) => (Date.parse(p.until ?? '') - Date.parse(p.since)) / MINUTE;

describe('pauseAfterLimit', () => {
  it('waits for the reported reset, and for the later of two', () => {
    const first = pauseAfterLimit(
      null,
      { kind: 'usage_window', resetAt: at(60) },
      { now: NOW, tried: false },
    );
    expect(first).toMatchObject({ kind: 'usage_window', until: at(60), estimated: false });
    const later = { kind: 'usage_window', resetAt: at(90) } as const;
    const earlier = { kind: 'usage_window', resetAt: at(30) } as const;
    expect(pauseAfterLimit(first, later, { now: NOW, tried: false }).until).toBe(at(90));
    expect(pauseAfterLimit(first, earlier, { now: NOW, tried: false }).until).toBe(at(60));
  });

  it('with no reset, estimates 15 minutes, then doubles it up to 2 hours', () => {
    let pause = pauseAfterLimit(null, unknown, { now: NOW, tried: false });
    expect(pause).toMatchObject({ until: at(15), estimated: true });
    const waits = [15];
    for (let i = 0; i < 5; i++) {
      const next = triedAgain(pause, 'usage_window');
      waits.push((Date.parse(next.until ?? '') - Date.parse(pause.until ?? '')) / MINUTE);
      pause = next;
    }
    expect(waits).toEqual([15, 30, 60, 120, 120, 120]);
  });

  it('never doubles for another Harness Run that was already running', () => {
    const pause = pauseAfterLimit(null, unknown, { now: NOW, tried: false });
    expect(pauseAfterLimit(pause, unknown, { now: NOW + MINUTE, tried: false })).toEqual(pause);
  });

  it('treats a reset that has passed as unknown', () => {
    const past = { kind: 'usage_window', resetAt: at(-1) } as const;
    expect(pauseAfterLimit(null, past, { now: NOW, tried: false })).toMatchObject({
      until: at(15),
      estimated: true,
    });
  });

  it('keeps a known reset that has not come when another limit reports none', () => {
    const known = pauseAfterLimit(
      null,
      { kind: 'usage_window', resetAt: at(60) },
      { now: NOW, tried: false },
    );
    expect(pauseAfterLimit(known, unknown, { now: NOW, tried: false })).toEqual(known);
  });

  it('calls a temporary limit what it is, and retries it sooner', () => {
    const pause = pauseAfterLimit(
      null,
      { kind: 'overloaded', resetAt: null },
      { now: NOW, tried: false },
    );
    expect(pause).toMatchObject({ kind: 'overloaded', until: at(1), estimated: true });
    expect(waited(pause)).toBe(1);
  });

  it('waits for the human after a login or credit error, whatever else is reported', () => {
    for (const kind of ['login', 'credit'] as const) {
      const pause = pauseAfterLimit(null, { kind, resetAt: null }, { now: NOW, tried: false });
      expect(pause).toMatchObject({ kind, until: null, estimated: false });
      expect(pauseAfterLimit(pause, unknown, { now: NOW, tried: false })).toEqual(pause);
    }
    const window = pauseAfterLimit(null, unknown, { now: NOW, tried: false });
    const login = { kind: 'login', resetAt: null } as const;
    expect(pauseAfterLimit(window, login, { now: NOW, tried: false }).until).toBeNull();
  });

  it('gives a Usage Window its own wait after a temporary limit, tried or not', () => {
    let pause = pauseAfterLimit(
      null,
      { kind: 'overloaded', resetAt: null },
      { now: NOW, tried: false },
    );
    expect(pauseAfterLimit(pause, unknown, { now: NOW, tried: false })).toMatchObject({
      kind: 'usage_window',
      until: at(15),
    });
    for (let i = 0; i < 3; i++) pause = triedAgain(pause, 'overloaded');
    const now = Date.parse(pause.until ?? '');
    const next = pauseAfterLimit(pause, unknown, { now, tried: true });
    expect((Date.parse(next.until ?? '') - now) / MINUTE).toBe(15);
  });

  it('keeps doubling when one temporary limit follows another', () => {
    const first = pauseAfterLimit(
      null,
      { kind: 'overloaded', resetAt: null },
      { now: NOW, tried: false },
    );
    const other = { kind: 'rate_limited', resetAt: null } as const;
    const now = Date.parse(first.until ?? '');
    const next = pauseAfterLimit(first, other, { now, tried: true });
    expect((Date.parse(next.until ?? '') - now) / MINUTE).toBe(2);
  });
});

describe('pauseAdmission', () => {
  const idle = { reserved: false, otherPlaces: 0, trying: false };

  it('opens at a known reset, for every Harness Run', () => {
    const pause = pauseAfterLimit(
      null,
      { kind: 'usage_window', resetAt: at(60) },
      { now: NOW, tried: false },
    );
    expect(pauseAdmission(null, NOW, idle)).toBe('open');
    expect(pauseAdmission(pause, NOW + 59 * MINUTE, idle)).toBe('paused');
    expect(pauseAdmission(pause, NOW + 60 * MINUTE, { ...idle, trying: true })).toBe('open');
  });

  it('lets one Harness Run try after an estimated wait', () => {
    const pause = pauseAfterLimit(null, unknown, { now: NOW, tried: false });
    const after = NOW + 15 * MINUTE;
    expect(pauseAdmission(pause, after - 1, idle)).toBe('paused');
    expect(pauseAdmission(pause, after, idle)).toBe('try');
    // Another claim has the try, or it is already running.
    expect(pauseAdmission(pause, after, { ...idle, otherPlaces: 1 })).toBe('paused');
    expect(pauseAdmission(pause, after, { ...idle, reserved: true, otherPlaces: 1 })).toBe('try');
    expect(pauseAdmission(pause, after, { ...idle, reserved: true, trying: true })).toBe('paused');
  });

  it('never opens on its own after a login error', () => {
    const login = { kind: 'login', resetAt: null } as const;
    const pause = pauseAfterLimit(null, login, { now: NOW, tried: false });
    expect(pauseAdmission(pause, NOW + 365 * 24 * 60 * MINUTE, idle)).toBe('paused');
  });
});
