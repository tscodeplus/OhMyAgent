/**
 * DreamCycle embed phase — batch backfill, `embedding_status` bookkeeping and
 * the all-batches-failed failure signal.
 *
 * The old phase selected `LIMIT 20` rows per night and swallowed every error,
 * so a balance-exhausted embedding provider starved the vector lane for a
 * month while the phase reported quiet zero-row successes (the Termux
 * incident). These tests pin the three behaviors that fix it.
 */

import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { DreamCycle, type DreamCycleConfig } from '../../src/memory/dream-cycle';
import { MaintenanceRunRepository } from '../../src/memory/maintenance/maintenance-run-repository';
import { MemoryRepository } from '../../src/memory/repositories/memory-repository';
import { EmbeddingRepository } from '../../src/memory/repositories/embedding-repository';

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  child() {
    return logger;
  },
} as never;

interface Harness {
  db: Database.Database;
  memoryRepo: MemoryRepository;
  cycle: DreamCycle;
}

function buildHarness(failingBatches: number): Harness {
  const db = openDatabase(':memory:');
  const runRepo = new MaintenanceRunRepository(db);
  const memoryRepo = new MemoryRepository(db);
  const embeddingRepo = new EmbeddingRepository(db);

  let batchCalls = 0;
  const embeddingClient = {
    model: 'test',
    isConfigured: () => true,
    embedOne: async (text: string) => new Float32Array([text.length, 1]),
    embedBatch: async (texts: string[]) => {
      batchCalls++;
      if (batchCalls <= failingBatches) {
        throw new Error('Embedding API error: 402 — balance insufficient');
      }
      return texts.map((t) => new Float32Array([t.length, 1]));
    },
  };

  const config: DreamCycleConfig = {
    enabled: true,
    timezone: '',
    hour: 2,
    minute: 0,
    windowGraceMinutes: 120,
    phaseTimeoutMs: 60_000,
    synthesizeBatchSize: 50,
    sceneClusterBatchSize: 8,
    catchUpOnStart: false,
    embedBatchSize: 4,
    auditBatchSize: 50,
  };
  const cycle = new DreamCycle(
    config,
    db,
    runRepo,
    memoryRepo,
    embeddingRepo,
    embeddingClient as never,
    { clean: () => ({ cleanedCount: 0 }) } as never,
    undefined,
    { mergeThreshold: 2, logger },
    logger,
  );
  return { db, memoryRepo, cycle };
}

function lastEmbedRun(db: Database.Database): { status: string; error: string | null } | undefined {
  return db
    .prepare(
      `SELECT status, error FROM maintenance_runs
        WHERE job_name = 'dreamcycle_embed'
        ORDER BY CAST(started_at AS INTEGER) DESC, rowid DESC LIMIT 1`,
    )
    .get() as { status: string; error: string | null } | undefined;
}

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

describe('DreamCycle embed phase', () => {
  it('backfills the whole backlog in batches and marks rows ok', async () => {
    const { db, memoryRepo, cycle } = buildHarness(0);
    closers.push(() => db.close());
    for (let i = 0; i < 9; i++) {
      memoryRepo.create({
        id: `m${i}`,
        scope: 'user',
        scope_key: '',
        kind: 'fact',
        content: `fact ${i}`,
      });
    }

    await cycle.runAll({ force: true });

    const count = (db.prepare('SELECT COUNT(*) n FROM memory_embeddings').get() as { n: number }).n;
    expect(count).toBe(9);
    const notOk = (
      db.prepare("SELECT COUNT(*) n FROM memories WHERE embedding_status IS NOT 'ok'").get() as {
        n: number;
      }
    ).n;
    expect(notOk).toBe(0);
    expect(lastEmbedRun(db)?.status).toBe('success');
  });

  it('marks rows failed on a batch error and still completes the phase', async () => {
    const { db, memoryRepo, cycle } = buildHarness(1);
    closers.push(() => db.close());
    for (let i = 0; i < 8; i++) {
      memoryRepo.create({
        id: `m${i}`,
        scope: 'user',
        scope_key: '',
        kind: 'fact',
        content: `fact ${i}`,
      });
    }

    await cycle.runAll({ force: true });

    // First batch (4 rows) failed → failed status; second batch succeeded.
    const statuses = db
      .prepare('SELECT embedding_status, COUNT(*) n FROM memories GROUP BY 1')
      .all() as Array<{ embedding_status: string; n: number }>;
    const byStatus = Object.fromEntries(statuses.map((r) => [r.embedding_status, r.n]));
    expect(byStatus['failed']).toBe(4);
    expect(byStatus['ok']).toBe(4);
    expect(lastEmbedRun(db)?.status).toBe('success');
  });

  it('throws when every attempted batch fails — the phase is a failure, not a quiet zero', async () => {
    const { db, memoryRepo, cycle } = buildHarness(999);
    closers.push(() => db.close());
    for (let i = 0; i < 6; i++) {
      memoryRepo.create({
        id: `m${i}`,
        scope: 'user',
        scope_key: '',
        kind: 'fact',
        content: `fact ${i}`,
      });
    }

    await cycle.runAll({ force: true });

    expect(lastEmbedRun(db)?.status).toBe('failed');
    expect(lastEmbedRun(db)?.error).toContain('402');
  });

  it('reconciles embedding_status for rows that already carry vectors', async () => {
    const { db, memoryRepo, cycle } = buildHarness(0);
    closers.push(() => db.close());
    // Simulate the Termux state: vectors exist, the status column was never set.
    memoryRepo.create({
      id: 'm1',
      scope: 'user',
      scope_key: '',
      kind: 'fact',
      content: 'fact one',
    });
    db.prepare(
      "INSERT INTO memory_embeddings (id, memory_id, embedding, model, dimension) VALUES ('e1', 'm1', ?, 'test', 2)",
    ).run(new Float32Array([1, 0]));
    memoryRepo.create({
      id: 'm2',
      scope: 'user',
      scope_key: '',
      kind: 'fact',
      content: 'fact two',
    });

    await cycle.runAll({ force: true });

    const statusOf = (id: string): string | null =>
      (
        db.prepare('SELECT embedding_status s FROM memories WHERE id = ?').get(id) as {
          s: string | null;
        }
      ).s;
    expect(statusOf('m1')).toBe('ok');
    expect(statusOf('m2')).toBe('ok');
  });
});
