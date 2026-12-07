/**
 * Migration v40: rebuild `vec_memory_embeddings` with `distance_metric=cosine`.
 *
 * vec0 defaults to L2 distance, and the table was created without a metric —
 * so `vecSearch`'s score mapping (`1 - distance`, or earlier `1/(1+distance)`)
 * was never the cosine similarity its consumers were calibrated against:
 * the write-side dedup threshold (0.9) and the DreamCycle merge probe (0.85)
 * were unreachable on the vec lane (a cosine-0.9 pair mapped to ~0.69), which
 * let reworded duplicates accumulate in every long-lived corpus. With the
 * cosine metric the vec distance IS `1 - cosine similarity`, and every
 * threshold means what its name says.
 *
 * The vectors themselves are unchanged — `memory_embeddings` is the canonical
 * store and the vec0 table is a derived index — so the rebuild is drop +
 * recreate + reinsert, guarded by a marker row in `embedding_meta`
 * (`vec_distance_metric = 'cosine'`) to keep the idempotent migration from
 * rebuilding on every startup.
 *
 * The table is created lazily by EmbeddingRepository, so a fresh database has
 * none at migration time: the marker is set and the lazy creation (which now
 * declares the cosine metric) owns the shape. A platform where the sqlite-vec
 * extension cannot load skips gracefully — the old table cannot be dropped
 * without its module, and the next startup retries.
 */

import type Database from 'better-sqlite3';
import { loadSqliteVecExtension } from './sqlite-vec.js';
import { createLogger } from '../app/logger.js';

const logger = createLogger();

const TABLE = 'vec_memory_embeddings';
const MARKER_KEY = 'vec_distance_metric';
const MARKER_VALUE = 'cosine';

export interface V40MigrationResult {
  rebuilt: boolean;
  /** Rows reinserted into the rebuilt table (0 when nothing was rebuilt). */
  rows: number;
  skipped?: 'no-table' | 'already-cosine' | 'extension-unavailable' | 'no-rows';
}

export function migrateV40(db: Database.Database): V40MigrationResult {
  const tableExists = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?")
    .get(TABLE);

  let marker: string | undefined;
  try {
    const row = db.prepare('SELECT value FROM embedding_meta WHERE key = ?').get(MARKER_KEY) as
      { value: string } | undefined;
    marker = row?.value;
  } catch {
    // embedding_meta missing → treat as unmarked; its creation is in schema.ts
    // and migration-v13, both of which run before this point.
  }

  if (marker === MARKER_VALUE) {
    return { rebuilt: false, rows: 0, skipped: 'already-cosine' };
  }

  if (!tableExists) {
    // Fresh (or lazily-created-later) database: set the marker so this
    // migration never rebuilds a table the lazy path already creates with
    // the cosine metric.
    try {
      db.prepare('INSERT OR REPLACE INTO embedding_meta (key, value) VALUES (?, ?)').run(
        MARKER_KEY,
        MARKER_VALUE,
      );
    } catch {
      // Marker write failure only costs a rebuild on the next startup.
    }
    return { rebuilt: false, rows: 0, skipped: 'no-table' };
  }

  if (!loadSqliteVecExtension(db)) {
    logger.warn('[V40] sqlite-vec unavailable — vec table metric rebuild deferred to next startup');
    return { rebuilt: false, rows: 0, skipped: 'extension-unavailable' };
  }

  const rows = db
    .prepare('SELECT memory_id, embedding, dimension FROM memory_embeddings')
    .all() as Array<{ memory_id: string; embedding: Buffer; dimension: number }>;
  if (rows.length === 0) {
    try {
      db.exec(`DROP TABLE IF EXISTS ${TABLE}`);
      db.exec(
        `CREATE VIRTUAL TABLE ${TABLE} USING vec0(memory_id TEXT PRIMARY KEY, embedding float[1024] distance_metric=cosine)`,
      );
      db.prepare('INSERT OR REPLACE INTO embedding_meta (key, value) VALUES (?, ?)').run(
        MARKER_KEY,
        MARKER_VALUE,
      );
    } catch (err) {
      logger.warn({ err }, '[V40] empty vec table rebuild failed — deferring');
      return { rebuilt: false, rows: 0, skipped: 'no-rows' };
    }
    return { rebuilt: true, rows: 0 };
  }

  const dimension = rows[0]!.dimension;
  const insert = db.prepare(`INSERT INTO ${TABLE} (memory_id, embedding) VALUES (?, ?)`);
  const rebuild = db.transaction(() => {
    db.exec(`DROP TABLE IF EXISTS ${TABLE}`);
    db.exec(
      `CREATE VIRTUAL TABLE ${TABLE} USING vec0(memory_id TEXT PRIMARY KEY, embedding float[${dimension}] distance_metric=cosine)`,
    );
    for (const row of rows) {
      insert.run(
        row.memory_id,
        Buffer.from(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength),
      );
    }
    db.prepare('INSERT OR REPLACE INTO embedding_meta (key, value) VALUES (?, ?)').run(
      MARKER_KEY,
      MARKER_VALUE,
    );
  });

  try {
    rebuild();
  } catch (err) {
    logger.warn({ err }, '[V40] vec table metric rebuild failed — old table left in place');
    return { rebuilt: false, rows: 0, skipped: 'extension-unavailable' };
  }

  logger.info(
    { rows: rows.length, dimension },
    '[V40] vec_memory_embeddings rebuilt with distance_metric=cosine',
  );
  return { rebuilt: true, rows: rows.length };
}
