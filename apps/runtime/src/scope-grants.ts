/** Reads the stored Scope Grants (ADR-0081). They are only ever added. */
import { schema, type FactoryDb, type Tx } from '@factory/db';
import { GrantedPathsSchema, type GrantedPaths, type ScopeGrant } from '@factory/domain';
import { asc, inArray, sql } from 'drizzle-orm';

/** These Tasks' Scope Grants, oldest first. */
export function grantsOf(db: FactoryDb | Tx, taskIds: readonly string[]): ScopeGrant[] {
  if (taskIds.length === 0) return [];
  return db
    .select()
    .from(schema.scopeGrants)
    .where(inArray(schema.scopeGrants.taskId, [...taskIds]))
    .orderBy(asc(sql`"scope_grants"."rowid"`))
    .all()
    .map((row) => ({
      ...GrantedPathsSchema.parse({
        paths: JSON.parse(row.pathsJson) as unknown,
        sensitivePaths: JSON.parse(row.sensitivePathsJson) as unknown,
      }),
      ...{ id: row.id, taskId: row.taskId, planArtifactId: row.planArtifactId },
      ...{ attemptId: row.attemptId, approvalId: row.approvalId },
      ...{ grantedBy: row.grantedBy, createdAt: row.createdAt },
    }));
}

/** Everything the Task's own grants add, for its Task Packet. */
export function grantedTo(db: FactoryDb | Tx, taskId: string): GrantedPaths {
  const grants = grantsOf(db, [taskId]);
  return {
    paths: [...new Set(grants.flatMap((g) => g.paths))],
    sensitivePaths: [...new Set(grants.flatMap((g) => g.sensitivePaths))],
  };
}
