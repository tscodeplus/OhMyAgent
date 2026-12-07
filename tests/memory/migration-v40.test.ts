/**
 * Migration v40 — rebuild `vec_memory_embeddings` with `distance_metric=cosine`.
 *
 * The table was created without a metric, so vec0 ran L2 and the mapped score
 * made the write-side dedup (0.9) and the DreamCycle merge probe (0.85)
 * unreachable: a cosine-0.9 pair scored ~0.69. The migration rebuilds the
 * table (vectors come from the canonical `memory_embeddings` store) and marks
 * the rebuild in `embedding_meta` so it never runs twice.
 */

import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { EmbeddingRepository } from '../../src/memory/repositories/embedding-repository';
import { MemoryRepository } from '../../src/memory/repositories/memory-repository';
import { migrateV40 } from '../../src/memory/migration-v40';
import { loadSqliteVec } from '../../src/memory/sqlite-vec';

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

function seedLegacyL2Table(db: Database.Database): void {
  // openDatabase already ran v40 (and marked the DB), so a legacy-shaped test
  // fixture has to roll both back: unmark, then recreate the pre-v40 table
  // via the legacy creation path — no metric (L2 default).
  db.prepare("DELETE FROM embedding_meta WHERE key = 'vec_distance_metric'").run();
  db.exec('DROP TABLE IF EXISTS vec_memory_embeddings');
  loadSqliteVec(db, 2);
  const memoryRepo = new MemoryRepository(db);
  const embeddingRepo = new EmbeddingRepository(db);
  memoryRepo.create({ id: 'm1', scope: 'user', scope_key: '', kind: 'fact', content: 'a' });
  memoryRepo.create({ id: 'm2', scope: 'user', scope_key: '', kind: 'fact', content: 'b' });
  // Cosine 0.9 pair: v1=(1,0), v2=(0.9,0.43589) normalized — L2 distance maps
  // this to a score far below 0.9 under the old semantics.
  embeddingRepo.create({
    id: 'e1',
    memory_id: 'm1',
    embedding: new Float32Array([1, 0]),
    model: 'test',
    dimension: 2,
  });
  embeddingRepo.create({
    id: 'e2',
    memory_id: 'm2',
    embedding: new Float32Array([0.9, 0.43589]),
    model: 'test',
    dimension: 2,
  });
}

describe('migration v40 (vec cosine metric)', () => {
  it('rebuilds an L2 table so near-duplicate scores clear the dedup threshold', () => {
    const db = openDatabase(':memory:');
    closers.push(() => db.close());
    seedLegacyL2Table(db);
    const repo = new EmbeddingRepository(db);

    const before = repo.vecSearch(new Float32Array([1, 0]), 2);
    const beforeSelf = before.find((r) => r.memory_id === 'm1')!.score;
    const beforeOther = before.find((r) => r.memory_id === 'm2')!.score;
    expect(beforeSelf).toBeGreaterThan(beforeOther);
    // L2 mapping of a cosine-0.9 pair is ~0.69 — below the 0.9 dedup threshold.
    expect(beforeOther).toBeLessThan(0.9);

    const result = migrateV40(db);
    expect(result.rebuilt).toBe(true);
    expect(result.rows).toBe(2);

    // After the rebuild the same pair scores ≈ its true cosine (0.9).
    const after = repo.vecSearch(new Float32Array([1, 0]), 2);
    const afterSelf = after.find((r) => r.memory_id === 'm1')!.score;
    const afterOther = after.find((r) => r.memory_id === 'm2')!.score;
    expect(afterOther).toBeGreaterThan(0.85);
    expect(Math.abs(afterSelf - 1)).toBeLessThan(0.001);

    // The marker prevents a second rebuild.
    const again = migrateV40(db);
    expect(again.rebuilt).toBe(false);
    expect(again.skipped).toBe('already-cosine');
  });

  it('marks a fresh database (no vec table yet) without rebuilding', () => {
    const db = openDatabase(':memory:');
    closers.push(() => db.close());
    // openDatabase's own v40 run already marked and skipped ('no-table'); a
    // second invocation is the already-cosine fast path — both are covered.
    const result = migrateV40(db);
    expect(result.rebuilt).toBe(false);
    expect(result.skipped).toBe('already-cosine');

    const marker = db
      .prepare("SELECT value FROM embedding_meta WHERE key = 'vec_distance_metric'")
      .get() as { value: string };
    expect(marker.value).toBe('cosine');
  });

  it('is idempotent across runs', () => {
    const db = openDatabase(':memory:');
    closers.push(() => db.close());
    seedLegacyL2Table(db);

    const first = migrateV40(db);
    const second = migrateV40(db);
    expect(first.rebuilt).toBe(true);
    expect(second.rebuilt).toBe(false);

    // The rebuilt table still serves queries for all canonical rows.
    const repo = new EmbeddingRepository(db);
    const hits = repo.vecSearch(new Float32Array([1, 0]), 5);
    expect(hits.length).toBe(2);
  });
});
