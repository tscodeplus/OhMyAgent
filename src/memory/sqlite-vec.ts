import type Database from 'better-sqlite3';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Resolve the path to the locally compiled vec0 binary.
 *
 * When running from source: src/memory/  → ../../native/vec0
 * When running compiled:  dist/src/memory/ → ../../../native/vec0
 */
function resolveNativeVec0Path(): string {
  // The compiled binary on disk carries a platform suffix (`vec0.so` / `.dll` /
  // `.dylib`), so the resolver must probe suffixes too — a bare-stem probe
  // never matched, which (together with the loader's own probe below) kept
  // linux/android installs on the JS cosine fallback forever.
  const roots = [
    join(__dirname, '..', '..', '..'), // compiled: dist/src/memory/ → project root
    join(__dirname, '..', '..'), // source: src/memory/ → project root
  ];
  const suffixes = ['', '.so', '.dylib', '.dll'];
  for (const root of roots) {
    for (const suffix of suffixes) {
      const candidate = join(root, 'native', `vec0${suffix}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return join(roots[0]!, 'native', 'vec0');
}

const dbsWithExtension = new WeakSet<Database.Database>();
const dbsWithFailedExtension = new WeakSet<Database.Database>();

let _vecLogger: { info: (...args: any[]) => void; warn: (...args: any[]) => void } | undefined;

export function setVecLogger(logger: {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
}): void {
  _vecLogger = logger;
}

/**
 * Load the sqlite-vec native extension into the given database.
 *
 * Tries three paths in order:
 * 1. Standard sqlite-vec npm package (works on darwin-x64, linux-x64, etc.)
 * 2. Locally compiled native/vec0 binary (e.g., on android-arm64 / Termux)
 *
 * Safe to call multiple times — subsequent calls are no-ops.
 * Once loading fails for a database, further calls are also no-ops.
 * Returns true on success, false on failure.
 */
export function loadSqliteVecExtension(db: Database.Database): boolean {
  if (dbsWithExtension.has(db)) return true;
  if (dbsWithFailedExtension.has(db)) return false;

  // Path 1: Standard sqlite-vec npm package
  try {
    const sqliteVec = require('sqlite-vec') as { load: (db: Database.Database) => void };
    sqliteVec.load(db);
    dbsWithExtension.add(db);
    return true;
  } catch (err: any) {
    // Path 2: Locally compiled binary (e.g., Termux/android-arm64)
    const nativePath = resolveNativeVec0Path();
    // The file on disk carries the platform suffix (`vec0.so` / `.dll` /
    // `.dylib`) while better-sqlite3 wants the STEM: it appends the suffix
    // itself. Probe both — probing only the stem made existsSync() false on
    // every Linux/android install, so the locally compiled binary was never
    // even attempted and those platforms silently ran on the JS cosine
    // fallback (the Termux deployment for its whole life).
    const nativeCandidates = [
      nativePath,
      `${nativePath}.so`,
      `${nativePath}.dylib`,
      `${nativePath}.dll`,
    ];
    const nativeFile = nativeCandidates.find((candidate) => existsSync(candidate));
    if (nativeFile) {
      try {
        // better-sqlite3 loadExtension appends platform suffix automatically.
        // Pass the path WITHOUT the extension — it adds .so on linux/android.
        const stemPath = nativeFile.replace(/\.(so|dylib|dll)$/, '');
        db.loadExtension(stemPath);
        dbsWithExtension.add(db);
        _vecLogger?.info('[sqlite-vec] Loaded native extension from', nativeFile);
        return true;
      } catch (nativeErr: any) {
        _vecLogger?.warn(
          '[sqlite-vec] Failed to load native extension:',
          nativeErr?.message ?? nativeErr,
        );
      }
    }
    _vecLogger?.warn('[sqlite-vec] Failed to load extension:', err?.message ?? err);
    dbsWithFailedExtension.add(db);
    return false;
  }
}

/**
 * Load the extension (if needed) and create the vec0 virtual table.
 * The virtual table is created with the given embedding dimension.
 * Dimension only matters on first call — subsequent calls with a different
 * dimension are ignored because the table already exists (IF NOT EXISTS).
 */
export function loadSqliteVec(db: Database.Database, dimension: number): boolean {
  if (!loadSqliteVecExtension(db)) return false;

  try {
    // `distance_metric=cosine` is the load-bearing half of the score contract:
    // vec0 defaults to L2, and the score consumers (write-side dedup at 0.9,
    // DreamCycle merge probe at 0.85, expansion gate) are all calibrated as
    // COSINE similarities. Under L2 the mapped score `1/(1+distance)` turns a
    // cosine-0.9 pair into 0.69 — the dedup/merge machinery was effectively
    // deaf on the vec lane for every deployment (reworded duplicates never
    // fired, which is how the Termux corpus accumulated). With the cosine
    // metric, `vecSearch`'s `1 - distance` IS the cosine similarity and every
    // threshold means what its name says. migration-v40 rebuilds tables that
    // were created without the metric.
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS vec_memory_embeddings USING vec0(
        memory_id TEXT PRIMARY KEY,
        embedding float[${dimension}] distance_metric=cosine
      )
    `);
    return true;
  } catch (err: any) {
    _vecLogger?.warn('[sqlite-vec] Failed to create virtual table:', err?.message ?? err);
    return false;
  }
}

/**
 * Probe whether sqlite-vec can be loaded into the given database.
 * Actually loads the extension (so any DLL/platform issues surface
 * immediately) but does NOT create the virtual table — that happens
 * lazily on first embedding write with the real dimension.
 *
 * Throws with a diagnostic message on failure.
 */
export function probeSqliteVec(db: Database.Database): void {
  if (!loadSqliteVecExtension(db)) {
    throw new Error(
      'sqlite-vec extension failed to load; check earlier [sqlite-vec] log line for details',
    );
  }
}

/**
 * Returns true if the sqlite-vec extension has been loaded into this database.
 * The virtual table may not exist yet on fresh installs — it's created lazily
 * when the first embedding is written with a known dimension.
 */
export function sqliteVecAvailable(db: Database.Database): boolean {
  return dbsWithExtension.has(db);
}

/**
 * Returns true if the vec0 virtual table is ready for queries.
 */
export function sqliteVecTableReady(db: Database.Database): boolean {
  if (!dbsWithExtension.has(db)) return false;
  try {
    const row = db
      .prepare(
        `
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'vec_memory_embeddings'
    `,
      )
      .get() as { name: string } | undefined;
    return row?.name === 'vec_memory_embeddings';
  } catch {
    return false;
  }
}

/**
 * Insert embedding into vec0 table.
 */
export function vecInsert(db: Database.Database, memoryId: string, embedding: Float32Array): void {
  db.prepare('DELETE FROM vec_memory_embeddings WHERE memory_id = ?').run(memoryId);
  const stmt = db.prepare('INSERT INTO vec_memory_embeddings (memory_id, embedding) VALUES (?, ?)');
  stmt.run(memoryId, Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength));
}

/**
 * Search vec0 table for similar embeddings.
 * Returns array of { memoryId, distance } sorted by distance ascending.
 */
export function vecSearch(
  db: Database.Database,
  queryEmbedding: Float32Array,
  limit: number = 10,
  candidateIds?: string[] | null,
): Array<{ memoryId: string; distance: number }> {
  if (candidateIds !== undefined && candidateIds !== null && candidateIds.length === 0) {
    return [];
  }
  const query = Buffer.from(
    queryEmbedding.buffer,
    queryEmbedding.byteOffset,
    queryEmbedding.byteLength,
  );
  const rows =
    candidateIds && candidateIds.length > 0
      ? db
          .prepare(
            `
        SELECT memory_id, distance
        FROM vec_memory_embeddings
        WHERE embedding MATCH ? AND memory_id IN (${candidateIds.map(() => '?').join(',')})
        ORDER BY distance
        LIMIT ?
      `,
          )
          .all(query, ...candidateIds, limit)
      : db
          .prepare(
            `
        SELECT memory_id, distance
        FROM vec_memory_embeddings
        WHERE embedding MATCH ?
        ORDER BY distance
        LIMIT ?
      `,
          )
          .all(query, limit);
  return (
    rows as Array<{
      memory_id: string;
      distance: number;
    }>
  ).map((r) => ({ memoryId: r.memory_id, distance: r.distance }));
}

/**
 * Delete embedding from vec0 table.
 */
export function vecDelete(db: Database.Database, memoryId: string): void {
  db.prepare('DELETE FROM vec_memory_embeddings WHERE memory_id = ?').run(memoryId);
}
