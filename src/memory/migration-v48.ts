/**
 * Migration v48: one running job per (worker, directory), enforced across processes.
 *
 * The `(worker, cwd)` lock in `src/bots/lock.ts` is an in-memory `KeyedLock`. It is
 * the right scheduling decision inside one gateway process, but it cannot see a
 * second process sharing the same database (a Termux gateway and the desktop
 * sidecar on one machine), so both can hold "their own" lock and edit one
 * worktree at once - the git-index race the lock exists to prevent.
 *
 * A partial unique index on the rows that actually run closes that hole at the
 * only place both processes agree on: the ledger. `queued` rows are deliberately
 * outside it - queueing behind a busy directory is a feature, and the plane only
 * claims the running slot once it holds the in-process lock.
 *
 * Existing duplicates mean the race already happened. Only the newest row per
 * group can be assumed live; the rest are unverifiable, which is exactly what
 * `orphaned` means, and the boot recovery probes them like any other orphan.
 *
 * The same run adds the lookup index behind the prompt's per-worker "last
 * failure" line: that read happens once per worker per turn, and `worker_jobs`
 * keeps every row, so without it the prompt's cost would grow with history.
 *
 * Idempotent: guarded on `sqlite_master`, and a missing table (v41 logs why) is
 * simply a no-op.
 */

import type Database from 'better-sqlite3';

export interface V48MigrationResult {
  /** The unique running index exists after this run. */
  created: boolean;
  /** Duplicate running rows moved to `orphaned` before it was created. */
  repaired: number;
}

const TABLE = 'worker_jobs';
const INDEX = 'idx_worker_jobs_running_dir';
const LOOKUP_INDEX = 'idx_worker_jobs_worker_ended';

function hasIndex(db: Database.Database, name: string): boolean {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !==
    undefined
  );
}

export function migrateV48(db: Database.Database): V48MigrationResult {
  const cols = db.pragma(`table_info(${TABLE})`) as Array<{ name: string }>;
  // No table: v41 logs why and the bot layer cannot dispatch anyway.
  if (cols.length === 0) return { created: false, repaired: 0 };

  const created = hasIndex(db, INDEX);
  let repaired = 0;
  if (!created) {
    // Keep the newest running row of each (worker, cwd); everything older in the
    // same group cannot be running "at the same time" without overlapping writes.
    const at = Date.now();
    const result = db
      .prepare(
        `UPDATE ${TABLE}
            SET status = 'orphaned', ended_at = @at
          WHERE status = 'running'
            AND EXISTS (
              SELECT 1 FROM ${TABLE} AS newer
               WHERE newer.status = 'running'
                 AND newer.worker_id = ${TABLE}.worker_id
                 AND newer.cwd = ${TABLE}.cwd
                 AND (newer.started_at > ${TABLE}.started_at
                      OR (newer.started_at = ${TABLE}.started_at AND newer.id > ${TABLE}.id))
            )`,
      )
      .run({ at });
    repaired = Number(result.changes);
    db.exec(
      `CREATE UNIQUE INDEX ${INDEX}
         ON ${TABLE}(worker_id, cwd) WHERE status = 'running'`,
    );
  }

  if (!hasIndex(db, LOOKUP_INDEX)) {
    db.exec(`CREATE INDEX ${LOOKUP_INDEX} ON ${TABLE}(worker_id, ended_at DESC)`);
  }
  return { created: true, repaired };
}
