/**
 * Migration v43: `worker_jobs.session_id` — the conversation a job was dispatched
 * from, so the job can report back to it.
 *
 * v41 made `worker_jobs` the record of a dispatch, and it carries the *chat*
 * (`channel`, `chat_id`) but not the **session**: the row is written by
 * `worker_run`, which reads a tool context holding both keys, and the session is
 * the one that holds the conversation the model must resume. Without it a
 * completion can only be announced to the chat ("job_x finished") — nobody can
 * pick the question back up, which is why every bot followed its own job by
 * polling `worker_status` sixty times in one turn (session a8b3ba65).
 *
 * Deliberately NOT `session_ref`: that column is the *harness's* resume id
 * (`codex --resume <id>`), owned by the adapter, present only after a job has
 * run, and meaningless to `AgentService`.
 *
 * Nullable, and no backfill: a job dispatched before this column existed has no
 * session to wake, and inventing one (`channel:chat`) would wake a session that
 * may not be the one that asked. A null session means "no wake", which is exactly
 * the pre-migration behaviour.
 *
 * Runs after v41 (the only place `worker_jobs` is created); idempotent, guarded on
 * `table_info` like every other ALTER in this layer.
 */

import type Database from 'better-sqlite3';

export interface V43MigrationResult {
  /** Columns this run added (`[]` when the table or the column already existed). */
  added: string[];
}

const TABLE = 'worker_jobs';
const COLUMN = 'session_id';

export function migrateV43(db: Database.Database): V43MigrationResult {
  const added: string[] = [];

  const cols = db.pragma(`table_info(${TABLE})`) as Array<{ name: string }>;
  // No table: v41 logged why and the bot layer cannot dispatch anyway.
  if (cols.length === 0) return { added };
  if (cols.some((col) => col.name === COLUMN)) return { added };

  db.exec(`ALTER TABLE ${TABLE} ADD COLUMN ${COLUMN} TEXT`);
  added.push(COLUMN);
  return { added };
}
