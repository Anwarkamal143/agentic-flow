/** Which Artifacts retention may delete (#145, ADR-0083, ADR-0101). */
import {
  ArtifactKindSchema,
  retentionKeeps,
  RETENTION_DAYS_DEFAULT,
  type RetentionCandidate,
} from '@factory/domain';
import { describe, expect, it } from 'vitest';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-30T12:00:00.000Z');
const old: RetentionCandidate = {
  kind: 'log',
  jobStatus: 'completed',
  jobFinishedAt: NOW - 31 * DAY,
  jobInUse: false,
  referenced: false,
};
const keeps = (change: Partial<RetentionCandidate>, days = 30) =>
  retentionKeeps({ ...old, ...change }, { now: NOW, days });

describe('retentionKeeps', () => {
  it('lets an old log of a finished Job go, however the Job finished', () => {
    for (const jobStatus of ['completed', 'failed', 'cancelled', 'rejected'] as const) {
      expect(keeps({ jobStatus }), jobStatus).toBeUndefined();
    }
  });

  it('allows only the kinds no record depends on, so any other kind is kept', () => {
    const deletable = ArtifactKindSchema.options.filter((kind) => keeps({ kind }) === undefined);
    expect(deletable).toEqual(['discovery', 'task_result', 'log']);
  });

  it('keeps what belongs to an unfinished Job, is referenced, or is in use', () => {
    for (const jobStatus of ['draft', 'active', 'waiting_human', 'blocked'] as const) {
      expect(keeps({ jobStatus }), jobStatus).toBe('job_unfinished');
    }
    expect(keeps({ referenced: true })).toBe('referenced');
    expect(keeps({ jobInUse: true })).toBe('in_use');
  });

  it('keeps it for the whole period since the Job finished, or when that time is unknown', () => {
    expect(keeps({ jobFinishedAt: NOW - 30 * DAY })).toBeUndefined();
    expect(keeps({ jobFinishedAt: NOW - 30 * DAY + 1 })).toBe('too_recent');
    expect(keeps({}, 32)).toBe('too_recent');
    expect(keeps({ jobFinishedAt: null })).toBe('too_recent');
  });

  it('has a 30-day default', () => {
    expect(RETENTION_DAYS_DEFAULT).toBe(30);
  });
});
