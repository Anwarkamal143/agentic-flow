/**
 * A backup's copy of the database (ADR-0097): never the factory's own database,
 * which only the runtime opens. No migration runs on it, and it has no WAL, so
 * it stays one file and reading it changes nothing.
 */
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';

export interface Snapshot {
  readonly db: BetterSQLite3Database<typeof schema>;
  readonly appliedMigrations: number;
  /** What SQLite's own checks find wrong; empty when nothing is. */
  problems(): string[];
  close(): void;
}

/** Opens a backup's database. Throws when the file is no SQLite database. */
export function openSnapshot(path: string, opts: { readonly: boolean }): Snapshot {
  const sqlite = new Database(path, { readonly: opts.readonly, fileMustExist: true });
  try {
    // What redaction replaces is overwritten, not only unlinked.
    if (!opts.readonly) sqlite.pragma('secure_delete = ON');
    const row = sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as {
      n: number;
    };
    return {
      db: drizzle(sqlite, { schema }),
      appliedMigrations: row.n,
      problems: () => {
        const integrity = (sqlite.pragma('integrity_check') as { integrity_check: string }[]).map(
          (r) => r.integrity_check,
        );
        const keys = sqlite.pragma('foreign_key_check') as { table: string }[];
        return [
          ...integrity.filter((line) => line !== 'ok'),
          ...keys.map((k) => `a row of ${k.table} points at a row that doesn't exist`),
        ];
      },
      close: () => {
        sqlite.close();
      },
    };
  } catch (err) {
    sqlite.close();
    throw err;
  }
}

/** Rows read at once, between chances for other work to run. */
const BATCH = 200;

/**
 * Redacts every text in a snapshot. Rows are redacted as they are written
 * (ADR-0011), but one can be older than the day its secret was marked, and a
 * backup leaves the factory. Then the file is rewritten, so no old text is
 * left in its free space. Calls `pause` between batches.
 */
export async function redactSnapshot(
  path: string,
  redact: (text: string) => string,
  pause: () => Promise<void>,
): Promise<void> {
  const sqlite = new Database(path, { fileMustExist: true });
  try {
    sqlite.pragma('secure_delete = ON');
    sqlite.pragma('foreign_keys = OFF');
    const tables = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'",
      )
      .all() as { name: string }[];
    for (const { name } of tables) {
      const table = quoted(name);
      const read = sqlite.prepare(
        `SELECT rowid AS "rowid:", * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ${String(BATCH)}`,
      );
      for (let last = -1; ;) {
        const rows = read.all(last) as Record<string, unknown>[];
        for (const { 'rowid:': rowid, ...row } of rows) {
          last = Number(rowid);
          const changed = Object.entries(row).flatMap(([column, value]) => {
            const redacted = typeof value === 'string' ? redact(value) : value;
            return redacted === value ? [] : [{ column, redacted }];
          });
          if (changed.length === 0) continue;
          const set = changed.map((c) => `${quoted(c.column)} = ?`).join(', ');
          sqlite
            .prepare(`UPDATE ${table} SET ${set} WHERE rowid = ?`)
            .run(...changed.map((c) => c.redacted), rowid);
        }
        if (rows.length < BATCH) break;
        await pause();
      }
      await pause();
    }
    sqlite.exec('VACUUM');
  } finally {
    sqlite.close();
  }
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
