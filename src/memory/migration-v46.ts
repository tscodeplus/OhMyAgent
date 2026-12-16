/**
 * Migration v46: remember the wall-clock budget a job was dispatched with.
 *
 * `policy.max_wall_clock_ms` is a cap, not the budget: a caller may ask for a
 * shorter run (`worker_run`'s `timeoutMs`), and `resolveTimeoutMs` clamps the
 * request to the cap. Until now that resolved number lived only in the running
 * process, so a card could show elapsed time but never say how much was left,
 * and a page reload lost it entirely.
 *
 * `timeout_ms` stores the resolved value once, at dispatch, and is the same
 * number the plane uses to kill the job. It is nullable on purpose: rows from
 * before this migration (and refusals, which never run) have no budget to
 * report, and the UI renders elapsed-only for them rather than inventing a
 * limit from today's policy.
 *
 * Idempotent, guarded on `table_info` like every other ALTER in this layer.
 */

import type Database from 'better-sqlite3';

export interface V46MigrationResult {
  /** Columns this run added (`[]` when the table or the column already existed). */
  added: string[];
}

const TABLE = 'worker_jobs';

/** `[column, SQL type + default]` in the order a reader of the row expects them. */
const COLUMNS: ReadonlyArray<readonly [string, string]> = [['timeout_ms', 'INTEGER']];

export function migrateV46(db: Database.Database): V46MigrationResult {
  const added: string[] = [];

  const cols = db.pragma(`table_info(${TABLE})`) as Array<{ name: string }>;
  // No table: v41 logs why and the bot layer cannot dispatch anyway.
  if (cols.length === 0) return { added };

  for (const [column, type] of COLUMNS) {
    if (cols.some((col) => col.name === column)) continue;
    db.exec(`ALTER TABLE ${TABLE} ADD COLUMN ${column} ${type}`);
    added.push(column);
  }

  return { added };
}
