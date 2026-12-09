/**
 * Benchmark the synchronous memory read paths.
 *
 * The point is to decide, with numbers, whether moving reads to a
 * worker_thread is worth it: better-sqlite3 is synchronous, so every
 * millisecond measured here is a millisecond the event loop cannot serve SSE,
 * Feishu cards or cron.
 *
 * Run: npx tsx scripts/bench-memory-read.ts [rows...]
 *
 * It builds a throwaway database with the real schema, fills it with
 * `memories` + `memory_embeddings` rows, and times the two reads the retriever
 * repeats per turn: the candidate-id scan and the no-vec cosine scan.
 */

import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySchema } from '../src/memory/schema.js';
import { EmbeddingRepository } from '../src/memory/repositories/embedding-repository.js';

const DIMENSION = 1536;
const QUERIES = 20;

function fill(db: Database.Database, rows: number): void {
  const insertMemory = db.prepare(
    `INSERT INTO memories (id, scope, scope_key, kind, content, status, created_at, updated_at)
     VALUES (?, 'user', '', 'fact', ?, 'active', ?, ?)`,
  );
  const insertEmbedding = db.prepare(
    `INSERT INTO memory_embeddings (id, memory_id, embedding, model, dimension)
     VALUES (?, ?, ?, 'bench', ?)`,
  );
  const now = Date.now();
  db.transaction(() => {
    for (let i = 0; i < rows; i++) {
      const id = `mem-${i}`;
      insertMemory.run(id, `memory number ${i}`, now, now);
      const vec = new Float32Array(DIMENSION);
      for (let d = 0; d < DIMENSION; d++) vec[d] = Math.sin(i + d);
      insertEmbedding.run(`emb-${i}`, id, Buffer.from(vec.buffer), DIMENSION);
    }
  })();
}

function time(fn: () => void): number {
  const started = performance.now();
  fn();
  return performance.now() - started;
}

function pct(values: number[], p: number): string {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!.toFixed(1);
}

const sizes = process.argv
  .slice(2)
  .map(Number)
  .filter((n) => n > 0);
const dir = mkdtempSync(join(tmpdir(), 'oma-bench-'));
const db = new Database(join(dir, 'bench.db'));
applySchema(db);

const queryVec = new Float32Array(DIMENSION).fill(0.01);
console.log('rows\tcandidateIds(ms)\tcosineScan(ms)');
for (const rows of sizes.length > 0 ? sizes : [500, 2000, 5000, 20000]) {
  db.prepare('DELETE FROM memory_embeddings').run();
  db.prepare('DELETE FROM memories').run();
  fill(db, rows);
  const repo = new EmbeddingRepository(db);

  const candidate: number[] = [];
  const cosine: number[] = [];
  for (let q = 0; q < QUERIES; q++) {
    candidate.push(
      time(() => {
        db.prepare('SELECT id FROM memories WHERE status = ?').all('active');
      }),
    );
    cosine.push(time(() => repo.cosineSearch(queryVec, 10, null)));
  }
  console.log(
    `${rows}\t${pct(candidate, 50)} / p95 ${pct(candidate, 95)}\t${pct(cosine, 50)} / p95 ${pct(cosine, 95)}`,
  );
}

db.close();
rmSync(dir, { recursive: true, force: true });
