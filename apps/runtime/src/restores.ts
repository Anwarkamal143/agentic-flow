/** The restore a factory was made by, as the API shows it (ADR-0098). */
import { schema, type FactoryDb } from '@factory/db';
import { RestoreStateSchema, type Restore } from '@factory/domain';
import { desc, isNotNull, sql } from 'drizzle-orm';

export class RestoreService {
  constructor(private readonly db: FactoryDb) {}

  /** The newest restore; null when this factory was never restored. */
  current(): Restore | null {
    const row = this.db
      .select()
      .from(schema.restores)
      .where(isNotNull(schema.restores.startedAt))
      .orderBy(desc(sql`rowid`))
      .limit(1)
      .get();
    if (row?.startedAt == null) return null;
    const { id, backedUpAt, startedAt, version } = row;
    return { id, backedUpAt, startedAt, version, state: RestoreStateSchema.parse(row.state) };
  }
}
