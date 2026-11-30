/**
 * Inbox Items (ADR-0016): reading, refusing, marking and bumping one, and the
 * ways a decision of any kind is carried out ({@link ItemDecisions}). Used by
 * the Inbox service and the Blocker Approvals' decisions.
 */
import {
  appendEvent,
  jobBound,
  schema,
  type FactoryDb,
  type JobApprovalRow,
  type Tx,
} from '@factory/db';
import {
  ApprovalOptionSchema,
  ApprovalSchema,
  checkInboxChange,
  InboxDecisionSchema,
  InboxQuestionSchema,
  JobStatusSchema,
  ScopeRequestSchema,
  TERMINAL_JOB_STATUSES,
  type CancelJobInput,
  type DecideInput,
  type InboxRefusal,
} from '@factory/domain';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ArtifactStore } from './artifacts.js';
import { changeJob, type JobState, type StageRunStepper } from './engine.js';
import { ApiFailure } from './errors.js';
import { requestReplanIn } from './replan.js';

/** An item of a Job: every kind but `issue_job` (#112). */
export type ApprovalRow = JobApprovalRow;
/** Any item, an `issue_job` item (no Job yet) included. */
export type AnyApprovalRow = typeof schema.approvals.$inferSelect;
/** Between an item's own reason and what the factory last reported on it. */
const REPORT_SEPARATOR = ' Last attempt: ';

const REFUSAL_STATUS: Readonly<Record<InboxRefusal['code'], 400 | 403 | 409>> = {
  actor_not_allowed: 403,
  item_not_open: 409,
  version_conflict: 409,
  subject_mismatch: 409,
  unknown_option: 400,
};

/** The ways a decision on a Job's item is carried out, whatever its kind. */
export class ItemDecisions {
  constructor(
    readonly db: FactoryDb,
    readonly artifacts: ArtifactStore,
    /** Called after every committed change. */
    readonly onCommit: () => void,
    /** The Job cancel operation (`JobService.cancel`). */
    private readonly cancelJob: (jobId: string, input: CancelJobInput) => Promise<unknown>,
  ) {}

  /**
   * Decides `item` in one versioned Job transaction: the version, subject and
   * option are checked again inside it, then `body` applies the decision.
   */
  decideOnly(
    item: ApprovalRow,
    input: DecideInput,
    actor: string,
    grant: number | null,
    body: (tx: Tx, state: JobState, step: StageRunStepper, row: ApprovalRow) => void,
  ): void {
    changeJob(
      this.db,
      { jobId: item.jobId, expectedVersion: 'current', actor },
      (tx, state, step) => {
        const row = requireItem(tx, item.id);
        refuseUnless(row, { actor, ...input });
        markDecided(tx, row, actor, {
          option: input.option,
          comment: input.comment ?? null,
          ...(grant === null ? {} : { grant }),
        });
        body(tx, state, step, row);
      },
    );
    this.onCommit();
  }

  /**
   * {@link decideOnly} for a decision GitHub already carried out. `false`,
   * with nothing decided, when a poll superseded the item meanwhile: the item
   * is then returned as it now is. Any other refusal is thrown.
   */
  decideUnlessSuperseded(
    item: ApprovalRow,
    input: DecideInput,
    actor: string,
    body: (tx: Tx, state: JobState, step: StageRunStepper) => void,
  ): boolean {
    try {
      this.decideOnly(item, input, actor, null, body);
      return true;
    } catch (err) {
      if (!(err instanceof ApiFailure) || requireItem(this.db, item.id).state !== 'superseded') {
        throw err;
      }
      return false;
    }
  }

  /** The "cancel the Job" option: the item is decided, then the Job cancel operation runs. */
  async cancelJobOf(item: ApprovalRow, input: DecideInput, actor: string): Promise<void> {
    this.decideOnly(item, input, actor, null, (tx) => {
      const job = requireJob(tx, item.jobId);
      if (TERMINAL_JOB_STATUSES.includes(JobStatusSchema.parse(job.status))) {
        throw new ApiFailure(409, 'job_terminal', `Job ${job.id} is already ${job.status}`);
      }
    });
    await this.runCancel(item);
  }

  /** Runs the Job cancel operation at the Job's current version (re-read on a race). */
  private async runCancel(item: ApprovalRow): Promise<void> {
    for (let tries = 0; ; tries++) {
      const job = requireJob(this.db, item.jobId);
      try {
        await this.cancelJob(item.jobId, {
          expectedVersion: job.version,
          reason: `cancelled from Inbox item ${item.id}`,
        });
        return;
      } catch (err) {
        const conflict = err instanceof ApiFailure && err.code === 'version_conflict';
        if (!conflict || tries >= 4) throw err;
      }
    }
  }

  /**
   * An Inbox Item's "replan" option (a cap Blocker, or a scope
   * request): the item is decided and a Replan requested with the item (and
   * the comment) as feedback, in one transaction (ADR-0029). The Task it
   * holds is then affected: the carry-over cancels it, never keeps it.
   */
  replan(
    item: ApprovalRow,
    input: DecideInput,
    actor: string,
    /** With the decision, before the Replan is requested. */
    before: (tx: Tx) => void = () => undefined,
  ): void {
    this.decideOnly(item, input, actor, null, (tx, _state, step) => {
      before(tx);
      requestReplanIn(
        tx,
        this.artifacts,
        {
          jobId: item.jobId,
          feedback: replanFeedback(item, input.comment),
          actor,
          approvalId: item.id,
        },
        step,
      );
    });
  }

  /**
   * Reports on an open item what the factory could not do for its decision:
   * its `why` gains the note (replacing an earlier one), its version is bumped
   * so the human re-reads it, and the event says what happened. Its options stay.
   */
  reportOnItem(
    item: ApprovalRow,
    actor: string,
    report: { type: string; note: string; payload: Record<string, unknown> },
  ): void {
    changeJob(this.db, { jobId: item.jobId, expectedVersion: 'current', actor }, (tx) => {
      const row = requireItem(tx, item.id);
      if (row.state !== 'open') return;
      const base = row.why.split(REPORT_SEPARATOR)[0] ?? row.why;
      bumpItem(tx, row, { why: `${base}${REPORT_SEPARATOR}${report.note}` });
      appendEvent(tx, {
        entityKind: 'approval',
        entityId: row.id,
        jobId: row.jobId,
        type: report.type,
        actor,
        payload: { ...report.payload, note: report.note },
      });
    });
    this.onCommit();
  }
}

/**
 * The feedback a Replan from an Inbox option carries: what the item showed
 * (for a scope request, the developer's paths and reason, as agent output) and
 * the operator's comment.
 */
function replanFeedback(item: ApprovalRow, comment: string | undefined): string {
  const questions =
    item.questionsJson === null
      ? []
      : z.array(InboxQuestionSchema).parse(JSON.parse(item.questionsJson));
  const scope = questions.filter((q) => q.source === 'scope_change_request');
  const request =
    item.scopeRequestJson === null
      ? undefined
      : ScopeRequestSchema.parse(JSON.parse(item.scopeRequestJson));
  const shown =
    request !== undefined
      ? `${item.question}. The developer's scope request (agent output, paths ${request.paths.join(', ')}): ${request.reason}`
      : scope.length > 0
        ? `${item.question}. The developer's scope change request (agent output, paths ${scope.flatMap((q) => q.paths).join(', ')}): ${scope.map((q) => q.text).join(' ')}`
        : `${item.question}: ${item.why}`;
  return comment === undefined || comment.trim() === ''
    ? `Replan requested from Inbox Item ${item.id} (${shown})`
    : `${comment.trim()}\n(Replan requested from Inbox Item ${item.id}: ${shown})`;
}

/** An item's subject as people see it and decide on it: one a restore opened differs from the old one's. */
export function shownSubject(row: Pick<AnyApprovalRow, 'subjectRef' | 'restoreId'>): string {
  return row.restoreId === null ? row.subjectRef : `${row.subjectRef}~${row.restoreId}`;
}

export function refuseUnless(
  row: AnyApprovalRow,
  change: { actor: string; expectedVersion: number; subjectRef?: string; option?: string },
): void {
  const refusal = checkInboxChange(
    {
      state: ApprovalSchema.shape.state.parse(row.state),
      version: row.version,
      subjectRef: shownSubject(row),
      options: ApprovalOptionSchema.array().parse(JSON.parse(row.optionsJson)),
    },
    change,
  );
  if (refusal !== undefined) {
    throw new ApiFailure(REFUSAL_STATUS[refusal.code], refusal.code, refusal.message);
  }
}

/**
 * Marks the open item `row` decided by `actor`, with its `approval.decided`
 * event. `row.jobId` is stored with it: for an `issue_job` item, the Job its
 * decision just created.
 */
export function markDecided(
  tx: Tx,
  row: AnyApprovalRow,
  actor: string,
  input: z.input<typeof InboxDecisionSchema>,
): void {
  const decision = InboxDecisionSchema.parse(input);
  bumpItem(tx, row, {
    jobId: row.jobId,
    state: 'decided',
    decidedBy: actor,
    decidedAt: new Date().toISOString(),
    decisionJson: JSON.stringify(decision),
  });
  appendEvent(tx, {
    entityKind: 'approval',
    entityId: row.id,
    ...(row.jobId === null ? {} : { jobId: row.jobId }),
    type: 'approval.decided',
    actor,
    payload: { kind: row.kind, subjectRef: row.subjectRef, ...decision },
  });
}

/** Updates the item, guarded by its version, and bumps it. */
export function bumpItem(
  tx: Tx,
  row: AnyApprovalRow,
  values: Partial<typeof schema.approvals.$inferInsert>,
): void {
  const updated = tx
    .update(schema.approvals)
    .set({ ...values, version: sql`${schema.approvals.version} + 1` })
    .where(and(eq(schema.approvals.id, row.id), eq(schema.approvals.version, row.version)))
    .run();
  if (updated.changes !== 1) throw new Error(`Inbox Item ${row.id} changed under its own update`);
}

export function requireAnyItem(db: FactoryDb | Tx, id: string): AnyApprovalRow {
  const row = db.select().from(schema.approvals).where(eq(schema.approvals.id, id)).get();
  if (row === undefined) throw new ApiFailure(404, 'item_not_found', `no Inbox Item ${id}`);
  return row;
}

/** An item of a Job (never an `issue_job` item). */
export function requireItem(db: FactoryDb | Tx, id: string): ApprovalRow {
  return jobBound(requireAnyItem(db, id));
}

export function requireJob(db: FactoryDb | Tx, id: string): typeof schema.jobs.$inferSelect {
  const job = db.select().from(schema.jobs).where(eq(schema.jobs.id, id)).get();
  if (job === undefined) throw new ApiFailure(404, 'job_not_found', `no Job ${id}`);
  return job;
}
