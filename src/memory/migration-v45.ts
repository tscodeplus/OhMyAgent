/**
 * Migration v45: a worker job becomes a task, not just a log row.
 *
 * Until now a job was identified by `job_xxx` alone and the WebUI card could only
 * echo that id: there was no human title, no way to say "this job is the third
 * round of that one", and no record of the stages it passed through. The live
 * event was one preformatted string, so the browser could not draw a timeline.
 *
 * Four columns give the row that shape:
 *
 *  - `title` — a one-line human title (`worker_run`'s `title`, or the first line
 *    of the prompt when the caller omits it).
 *  - `root_job_id` — the job at the head of this chain. A rerun/continue points
 *    at the job it came from, so a board can group the rounds of one task.
 *  - `round_no`  — 1 for a fresh dispatch, `parent.round_no + 1` for a rerun or a
 *    continue. Together with `root_job_id` it is the whole lineage.
 *  - `stage_log` — JSON `StageSegment[]` (the stages the harness reported, with
 *    their start/end instants). Written on each stage *change*, not on each
 *    throttled progress tick: one row update per stage, never one per 3 s.
 *
 * Existing rows are their own root (`root_job_id = id`): a job dispatched before
 * this migration has no parent to attribute it to, and NULL would make every
 * board query treat it as an orphan. `round_no` defaults to 1 for the same reason.
 *
 * Idempotent, guarded on `table_info` like every other ALTER in this layer.
 */

import type Database from 'better-sqlite3';

export interface V45MigrationResult {
  /** Columns this run added (`[]` when the table or the columns already existed). */
  added: string[];
  /** Rows stamped as their own root on this run (`0` when the column already existed). */
  backfilled: number;
}

const TABLE = 'worker_jobs';

/** `[column, SQL type + default]` in the order a reader of the row expects them. */
const COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['title', 'TEXT'],
  ['root_job_id', 'TEXT'],
  ['round_no', 'INTEGER NOT NULL DEFAULT 1'],
  ['stage_log', 'TEXT'],
];

export function migrateV45(db: Database.Database): V45MigrationResult {
  const added: string[] = [];
  let backfilled = 0;

  const cols = db.pragma(`table_info(${TABLE})`) as Array<{ name: string }>;
  // No table: v41 logs why and the bot layer cannot dispatch anyway.
  if (cols.length === 0) return { added, backfilled };

  for (const [column, type] of COLUMNS) {
    if (cols.some((col) => col.name === column)) continue;
    db.exec(`ALTER TABLE ${TABLE} ADD COLUMN ${column} ${type}`);
    added.push(column);
  }

  // Only on the run that adds the column: every row that exists now belongs to a
  // job that has no parent, so it is its own root.
  if (added.includes('root_job_id')) {
    const result = db
      .prepare(`UPDATE ${TABLE} SET root_job_id = id WHERE root_job_id IS NULL`)
      .run();
    backfilled = Number(result.changes);
  }

  // "every round of this task" is the board's second ordering, after the bot's.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_worker_jobs_root ON ${TABLE}(root_job_id)`);

  return { added, backfilled };
}
