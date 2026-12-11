/**
 * Migration v44: `worker_jobs.wake_state` / `wake_note` — whether the conversation
 * that dispatched a job was ever told how it ended.
 *
 * v43 gave a job the session it came from, and `createJobWaker` wakes that session
 * when the plane settles the job. That wake lived **only in memory**: the plane
 * emitted `finished`, the waker ran, and nothing recorded the outcome. So a
 * gateway that died between "job settled" and "session woken" — a Termux OOM kill,
 * a phone reboot, `pnpm dev` restart — lost the notice permanently: the next boot
 * sweeps live rows to `orphaned`, logs a count, and the operator is left with a
 * transcript that ends on "Still running…".
 *
 * The state machine is small and total:
 *
 *  - `pending` — the job settled (or was interrupted) and its session has not been
 *    told. Written by the plane at settle time and by the boot sweep for rows a
 *    dead process left live; consumed at boot by `recoverWakes()`.
 *  - `woken`   — the notice reached the session: steered into the running turn, or
 *    answered by a wake turn of its own.
 *  - `skipped` — a deliberate no-op: `wake_on_completion` off, the dispatch already
 *    returned the result inside its own turn, or no session to wake.
 *  - `failed`  — the wake ran and lost (model error, session busy). Terminal: the
 *    answer may still exist, so retrying is not obviously right.
 *  - `legacy`  — every row that existed before this migration. Never re-woken: a
 *    job from last week must not wake a conversation because the gateway restarted.
 *
 * Nullable rather than defaulted, because NULL is a real state here: a live row
 * (queued/running) has not settled, so there is nothing to report yet.
 *
 * Idempotent, guarded on `table_info` like every other ALTER in this layer.
 */

import type Database from 'better-sqlite3';

export interface V44MigrationResult {
  /** Columns this run added (`[]` when the table or the columns already existed). */
  added: string[];
  /** Rows stamped `legacy` on this run (`0` when the columns already existed). */
  backfilled: number;
}

const TABLE = 'worker_jobs';
const COLUMNS = ['wake_state', 'wake_note'] as const;

export function migrateV44(db: Database.Database): V44MigrationResult {
  const added: string[] = [];
  let backfilled = 0;

  const cols = db.pragma(`table_info(${TABLE})`) as Array<{ name: string }>;
  // No table: v41 logged why and the bot layer cannot dispatch anyway.
  if (cols.length === 0) return { added, backfilled };

  for (const column of COLUMNS) {
    if (cols.some((col) => col.name === column)) continue;
    db.exec(`ALTER TABLE ${TABLE} ADD COLUMN ${column} TEXT`);
    added.push(column);
  }

  // Only on the run that adds the columns: every row that exists now belongs to a
  // process that is gone, and none of them may wake anything.
  if (added.includes('wake_state')) {
    const result = db
      .prepare(`UPDATE ${TABLE} SET wake_state = 'legacy' WHERE wake_state IS NULL`)
      .run();
    backfilled = Number(result.changes);
  }

  return { added, backfilled };
}
