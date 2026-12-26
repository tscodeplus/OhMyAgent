/**
 * Migration v49: persisted voiceprint profiles for target-speaker isolation.
 *
 * The realtime voice pipeline already runs Alkove Focus before VAD/STT, but
 * without an enrolled voiceprint Focus picks the nearest/loudest voice. A
 * profile stores the owner's `VoiceprintJSON` (embedding centers only — never
 * raw audio) so every later call can supply `focus.voiceprint` and gate
 * non-owner utterances.
 *
 * One row per profile; the runtime uses `id = 'owner'` as the active profile.
 * `print_json` is the SDK's JSON (includes `model` and `source`), so a future
 * Timbre model upgrade can detect stale prints instead of mixing embeddings.
 * Timestamps are epoch-ms TEXT like most voice/history tables.
 *
 * The table lives here rather than in `schema.ts`: the voice layer is inert
 * while `voice:` is absent/disabled, so deployments that never enable voice do
 * not carry the table. Every statement is `IF NOT EXISTS`, so replays no-op.
 */

import type Database from 'better-sqlite3';

export interface V49MigrationResult {
  /** True when this run created the table (false on a replay). */
  created: boolean;
}

const TABLE = 'voiceprint_profiles';

const DDL = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL DEFAULT 'owner',
  print_json TEXT NOT NULL,
  model      TEXT,
  source     TEXT,
  seconds    REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_voiceprint_profiles_updated
  ON ${TABLE}(updated_at)`;

export function migrateV49(db: Database.Database): V49MigrationResult {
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
