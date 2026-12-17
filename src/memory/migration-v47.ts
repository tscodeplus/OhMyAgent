/**
 * Migration v47: a result that could not be delivered waits for the chat.
 *
 * §18 requires a result to arrive even when the channel cannot push it: WeChat
 * has no proactive message at all, and QQ can run out of quota outside its
 * passive window. Until now a failed send was only logged, so the one message
 * that matters was lost exactly when the job had already spent its time.
 *
 * `bot_result_queue` holds those results until the chat's next inbound message,
 * which opens a reply path again:
 *
 *  - `job_id` is the primary key: one job has at most one queued result, so a
 *    retry replaces instead of repeating.
 *  - `channel` + `chat_id` answer "what is waiting for this chat?", and the
 *    index makes that lookup cheap on every inbound message.
 *  - `attempts` / `last_error` keep a permanently failing send visible instead
 *    of retrying it silently forever.
 *
 * Only final results are stored; a milestone is dropped when it cannot be sent.
 * Timestamps are INTEGER epoch-ms (v31's convention).
 *
 * Like v41's bot tables, the DDL lives here rather than in `schema.ts`: the
 * layer is inert while `bots:` is off, so the table should not exist for a
 * deployment that never enables it. Every statement is `IF NOT EXISTS`, so a
 * replay on an already-migrated database does nothing.
 */

import type Database from 'better-sqlite3';

export interface V47MigrationResult {
  /** True when this run created the table (false on a replay). */
  created: boolean;
}

const TABLE = 'bot_result_queue';

const DDL = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  job_id     TEXT PRIMARY KEY,
  channel    TEXT NOT NULL,
  chat_id    TEXT NOT NULL,
  session_id TEXT,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
)`;

const INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_bot_result_queue_chat
  ON ${TABLE}(channel, chat_id, created_at)`;

export function migrateV47(db: Database.Database): V47MigrationResult {
  const existed =
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(TABLE) as { n: number }
    ).n > 0;
  db.exec(DDL);
  db.exec(INDEX_DDL);
  return { created: !existed };
}
