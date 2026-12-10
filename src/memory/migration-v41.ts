/**
 * Migration v41 — the bot layer's four tables (MyDocs/BOT_FEATURE_PLAN.md §5.2).
 *
 * `bots` + `bot_bindings` are the identity half (`(channel, chat_id) → bot id`,
 * the one lookup that does not exist today), `workers` is the remote-execution
 * registry, and `worker_jobs` is the only place a dispatched job lives: the plan
 * requires the phone to recover from a kill from the table alone (§4, §7.5), so
 * no job state may exist only in memory.
 *
 * The plan calls this "v36" because it was written when the chain ended at v35
 * (`session_context_summaries`); v36–v40 have since been used by the notes and
 * vec migrations, so the four tables land at the current head. The table shapes
 * are §5.2 verbatim.
 *
 * Registration is **after** `applySchema()` like v31/v32/v33: `schema.ts` owns no
 * DDL for these tables, so the "column-adding migration must run before
 * applySchema" trap documented in `db.ts` cannot apply. Every statement is
 * `IF NOT EXISTS`, so a replay on an already-migrated database does nothing and a
 * fresh install creates everything here.
 *
 * Timestamps are INTEGER epoch-ms (v31's convention) and readers still go through
 * `parseEpochMs`, which accepts both the number and the digit-string shape a TEXT
 * column would have produced.
 *
 * Two deliberate omissions from §5.2's sketch:
 *
 *  - `worker_jobs.bot_id` / `worker_id` carry **no** foreign key, exactly as the
 *    plan draws them. Rows in `bots`/`workers` are rewritten from `config.yaml`
 *    on every boot, and a job must outlive the worker entry it was dispatched to
 *    (a removed worker is precisely the case where the audit trail matters).
 *  - the `status` vocabulary is wider than the DDL comment's
 *    `queued|running|success|error|timeout|cancelled`: §7.5 marks every row left
 *    `running` by a restart as `orphaned`, and §15.4 records a hard-denied
 *    dispatch as `rejected` instead of pretending a subprocess failed. Both are
 *    part of the contract even though the column is a free-text TEXT (nothing
 *    enforces it at the DDL level, which is why the repository owns the union).
 */

import type Database from 'better-sqlite3';

export interface MigrateV41Result {
  /** True when the `bots` table did not exist and this call created the set. */
  created: boolean;
}

const BOTS_DDL = `
CREATE TABLE IF NOT EXISTS bots (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  agent_id       TEXT NOT NULL,
  persona_append TEXT NOT NULL DEFAULT '',
  memory_scope   TEXT NOT NULL,
  policy_json    TEXT NOT NULL DEFAULT '{}',
  created_at     INTEGER NOT NULL            -- epoch ms
)`;

/** One row per chat a bot answers on; the pair is the primary key, so a chat has one bot. */
const BOT_BINDINGS_DDL = `
CREATE TABLE IF NOT EXISTS bot_bindings (
  channel    TEXT NOT NULL,
  chat_id    TEXT NOT NULL,
  bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,               -- epoch ms
  PRIMARY KEY (channel, chat_id)
)`;

/** `status` is `unknown|ok|unreachable`, refreshed by the health check (§7.5). */
const WORKERS_DDL = `
CREATE TABLE IF NOT EXISTS workers (
  id           TEXT PRIMARY KEY,
  host         TEXT NOT NULL,
  port         INTEGER NOT NULL DEFAULT 22,
  ssh_user     TEXT NOT NULL,
  key_ref      TEXT NOT NULL,
  os           TEXT NOT NULL,
  harnesses    TEXT NOT NULL DEFAULT '[]',   -- JSON array of harness ids
  status       TEXT NOT NULL DEFAULT 'unknown',
  last_seen_at INTEGER,                      -- epoch ms
  created_at   INTEGER NOT NULL              -- epoch ms
)`;

/**
 * `output_full` holds the spill file's path as soon as output steps past the in-row
 * head/tail window (§10, §16.5); `policy.max_output_bytes` caps that file instead of
 * deciding whether it exists — a pageable log has to start at byte 0.
 */
const WORKER_JOBS_DDL = `
CREATE TABLE IF NOT EXISTS worker_jobs (
  id            TEXT PRIMARY KEY,            -- job_<short-uuid>
  bot_id        TEXT NOT NULL,
  worker_id     TEXT NOT NULL,
  harness       TEXT NOT NULL,
  prompt        TEXT NOT NULL,
  cwd           TEXT NOT NULL,
  status        TEXT NOT NULL,               -- queued|running|success|error|timeout|cancelled|orphaned|rejected
  exit_code     INTEGER,
  output_head   TEXT,                        -- first 8KB
  output_tail   TEXT,                        -- last 8KB
  output_full   TEXT,                        -- path of the spilled log once output passed the head window
  session_ref   TEXT,                        -- codex session id / claude uuid / pi session / dsh session-id
  requested_by  TEXT NOT NULL,               -- feishu open_id / qq uid / 'owner'
  channel       TEXT NOT NULL,
  chat_id       TEXT NOT NULL,
  trigger_msg   TEXT,                        -- original message id: the QQ passive-reply window (§8)
  needs_approval INTEGER NOT NULL DEFAULT 0,
  started_at    INTEGER NOT NULL,            -- epoch ms
  ended_at      INTEGER                      -- epoch ms, NULL while running
)`;

const WORKER_JOBS_INDEXES = [
  // "this chat's jobs, newest first" — the status card and /bot job listing (§16.4).
  `CREATE INDEX IF NOT EXISTS idx_worker_jobs_chat
     ON worker_jobs(channel, chat_id, started_at DESC)`,
  // The boot-time orphan sweep and the concurrency gate both read only live rows,
  // so a partial index keeps them off the historical rows.
  `CREATE INDEX IF NOT EXISTS idx_worker_jobs_live
     ON worker_jobs(status) WHERE status IN ('queued','running')`,
];

export function migrateV41(db: Database.Database): MigrateV41Result {
  const existing = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get('bots') as { name: string } | undefined;

  db.exec(BOTS_DDL);
  db.exec(BOT_BINDINGS_DDL);
  db.exec(WORKERS_DDL);
  db.exec(WORKER_JOBS_DDL);
  for (const statement of WORKER_JOBS_INDEXES) db.exec(statement);

  return { created: !existing };
}
