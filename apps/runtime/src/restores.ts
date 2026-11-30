/**
 * Ending Restore Hold (ADR-0083, ADR-0099), in two audited decisions of a
 * human: that the original is stopped, which allows the read-only checks, and
 * the release, on exactly the report those checks made. A report counts only
 * for the runtime that made it: after a restart, the checks must run again.
 * The release also ends every old Approval of an external action (ADR-0100).
 * Releasing it starts nothing. It ends when the runtime restarts, and every
 * unfinished Job is still paused then.
 */
import { appendEvent, schema, type FactoryDb, type Tx } from '@factory/db';
import {
  ORIGINAL_STOPPED_NOTE,
  RestoreReportSchema,
  RestoreStateSchema,
  type AuditEntry,
  type ConfirmOriginalStoppedInput,
  type ReleaseRestoreInput,
  type Restore,
  type RestoreReport,
} from '@factory/domain';
import { and, desc, eq, isNotNull, sql } from 'drizzle-orm';
import { auditOf, recordAudit } from './audit.js';
import type { Clock } from './clock.js';
import { ApiFailure } from './errors.js';
import { newId } from './ids.js';
import { supersedeExternalApprovals } from './restore-approvals.js';
import { checkRestored, type RestoreCheckDeps } from './restore-checks.js';
import { startedHeld, withRemoteReads, type RestoreRow } from './restore-hold.js';

const StoredReportSchema = RestoreReportSchema.omit({ current: true });
type StoredReport = Omit<RestoreReport, 'current'>;

/** Every restore's audit entries: there is one factory. */
const TARGET = 'restore';

export class RestoreService {
  /** The report this runtime made last: only that one can release the hold. */
  private currentReport: string | undefined;
  private checking = false;

  constructor(private readonly deps: RestoreCheckDeps & { clock: Clock; onCommit: () => void }) {}

  /** The newest restore; null when this factory was never restored. */
  current(): Restore | null {
    const row = this.row(this.deps.db);
    if (row?.startedAt == null) return null;
    const { reportJson, startedAt, ...shown } = row;
    const report = reportJson === null ? null : StoredReportSchema.parse(JSON.parse(reportJson));
    return {
      ...shown,
      startedAt,
      state: RestoreStateSchema.parse(row.state),
      restartNeeded: row.state === 'released' && startedHeld(),
      report: report === null ? null : { ...report, current: report.id === this.currentReport },
    };
  }

  audit(): AuditEntry[] {
    return auditOf(this.deps.db, TARGET);
  }

  /** A human confirms that the original is stopped. Then the checks run for the first time. */
  async confirmOriginalStopped(
    input: ConfirmOriginalStoppedInput,
    actor: string,
  ): Promise<Restore> {
    const now = this.now();
    this.change(input.expectedVersion, (tx, row) => {
      if (row.stoppedConfirmedAt !== null) {
        throw new ApiFailure(
          409,
          'already_confirmed',
          `${row.stoppedConfirmedBy ?? 'someone'} already confirmed it at ${row.stoppedConfirmedAt}`,
        );
      }
      const values = { stoppedConfirmedAt: now, stoppedConfirmedBy: actor };
      this.record(tx, row, actor, {
        action: 'restore.original_stopped_confirmed',
        before: { stoppedConfirmedAt: null },
        after: { ...values, note: ORIGINAL_STOPPED_NOTE },
      });
      return values;
    });
    return this.check();
  }

  /** Runs the read-only checks, and saves their report. */
  async check(): Promise<Restore> {
    const held = this.requireHeld(this.deps.db);
    if (held.stoppedConfirmedAt === null) throw notConfirmed();
    if (this.checking) {
      throw new ApiFailure(409, 'check_running', 'the checks are already running');
    }
    this.checking = true;
    this.currentReport = undefined;
    try {
      const found = await withRemoteReads(() => checkRestored(this.deps));
      const report: StoredReport = { id: newId('rep'), checkedAt: this.now(), ...found };
      this.change('current', (tx, row) => {
        appendEvent(tx, {
          ...{ entityKind: 'restore', entityId: row.id, type: 'restore.checked' },
          actor: 'system:restore',
          payload: {
            reportId: report.id,
            jobsWithProblems: report.jobs.filter((j) => j.problems.length > 0).map((j) => j.jobId),
          },
        });
        return { reportJson: JSON.stringify(report) };
      });
      this.currentReport = report.id;
    } finally {
      this.checking = false;
    }
    return this.require();
  }

  /** The second decision, on the report that was reviewed. It takes effect at the next start. */
  release(input: ReleaseRestoreInput, actor: string): Restore {
    const now = this.now();
    this.change(input.expectedVersion, (tx, row) => {
      if (row.stoppedConfirmedAt === null) throw notConfirmed();
      if (this.currentReport === undefined || input.report !== this.currentReport) {
        throw new ApiFailure(
          409,
          'report_not_current',
          'that is not the report of the newest checks since the runtime started. Check again (factory hold check), review the new report, and release on that one',
        );
      }
      supersedeExternalApprovals(tx, this.deps.db, row.id);
      const values = { state: 'released', releasedAt: now, releasedBy: actor };
      this.record(tx, row, actor, {
        action: 'restore.released',
        before: { state: row.state },
        after: { ...values, reportId: input.report },
      });
      return values;
    });
    return this.require();
  }

  private row(db: FactoryDb | Tx): RestoreRow | undefined {
    return db
      .select()
      .from(schema.restores)
      .where(isNotNull(schema.restores.startedAt))
      .orderBy(desc(sql`rowid`))
      .limit(1)
      .get();
  }

  private requireHeld(db: FactoryDb | Tx): RestoreRow {
    const row = this.row(db);
    if (row?.state !== 'held') {
      throw new ApiFailure(409, 'not_held', 'this factory is not in Restore Hold');
    }
    return row;
  }

  private require(): Restore {
    const restore = this.current();
    if (restore === null) throw new Error('this factory was never restored');
    return restore;
  }

  /** One versioned change of the held restore. */
  private change(
    expectedVersion: number | 'current',
    body: (tx: Tx, row: RestoreRow) => Partial<RestoreRow>,
  ): void {
    this.deps.db.transaction(
      (tx) => {
        const row = this.requireHeld(tx);
        if (expectedVersion !== 'current' && expectedVersion !== row.version) {
          throw new ApiFailure(
            409,
            'version_conflict',
            `the restore is at version ${String(row.version)}, not ${String(expectedVersion)}. Read it again (factory hold show)`,
          );
        }
        const values = body(tx, row);
        tx.update(schema.restores)
          .set({ ...values, version: row.version + 1 })
          .where(and(eq(schema.restores.id, row.id), eq(schema.restores.version, row.version)))
          .run();
      },
      { behavior: 'immediate' },
    );
    this.deps.onCommit();
  }

  private record(
    tx: Tx,
    row: RestoreRow,
    actor: string,
    change: { action: string; before: unknown; after: Record<string, unknown> },
  ): void {
    const auditId = recordAudit(tx, { actor, target: TARGET, correlationId: row.id, ...change });
    appendEvent(tx, {
      ...{ entityKind: 'restore', entityId: row.id, type: change.action, actor },
      payload: { auditId, ...change.after },
    });
  }

  private now(): string {
    return new Date(this.deps.clock.now()).toISOString();
  }
}

function notConfirmed(): ApiFailure {
  return new ApiFailure(
    409,
    'original_not_confirmed',
    `confirm first that the original is stopped (factory hold confirm-original-stopped). ${ORIGINAL_STOPPED_NOTE} If you can't confirm it, this factory stays read-only`,
  );
}
