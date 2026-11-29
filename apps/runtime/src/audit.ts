/** Writing and reading the audit log's rows (ARCHITECTURE §5), for accounts, Budgets and account changes. */
import { schema, type FactoryDb, type Tx } from '@factory/db';
import { AuditEntrySchema, type AuditEntry } from '@factory/domain';
import { asc, eq, sql } from 'drizzle-orm';
import { newId } from './ids.js';

/** Adds one entry, in the transaction of the change it records. Returns its id. */
export function recordAudit(
  tx: Tx,
  entry: {
    actor: string;
    action: string;
    target: string;
    before: unknown;
    after: unknown;
    jobId?: string | null;
    policyRef?: string;
    correlationId?: string;
  },
): string {
  const id = newId('aud');
  tx.insert(schema.auditLog)
    .values({
      id,
      ts: new Date().toISOString(),
      actor: entry.actor,
      action: entry.action,
      target: entry.target,
      jobId: entry.jobId ?? null,
      beforeJson: JSON.stringify(entry.before),
      afterJson: JSON.stringify(entry.after),
      policyRef: entry.policyRef ?? null,
      correlationId: entry.correlationId ?? null,
    })
    .run();
  return id;
}

/** Every entry about `target`, oldest first. */
export function auditOf(db: FactoryDb | Tx, target: string): AuditEntry[] {
  return db
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.target, target))
    .orderBy(asc(schema.auditLog.ts), asc(sql`"audit_log"."rowid"`))
    .all()
    .map((r) =>
      AuditEntrySchema.parse({
        ...r,
        before: JSON.parse(r.beforeJson) as unknown,
        after: JSON.parse(r.afterJson) as unknown,
      }),
    );
}
