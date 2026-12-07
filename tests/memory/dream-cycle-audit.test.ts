/**
 * DreamCycle `audit` phase — retroactive quality gate over the stock of active
 * preferences.
 *
 * The capture gates (`durable-shape`/`durability`) only saw rows written after
 * they landed; the stock accumulated unreviewed and the Termux corpus showed
 * ~31% of active preferences were one-off task narration. The phase replays
 * the deterministic gates and FLAGS suspicious rows in metadata
 * (`retro_audit`) — it must never delete or supersede.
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

function buildCycle(db: Database.Database): DreamCycle {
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
    auditBatchSize: 2,
  };
  return new DreamCycle(
    config,
    db,
    new MaintenanceRunRepository(db),
    new MemoryRepository(db),
    new EmbeddingRepository(db),
    { model: 'test', isConfigured: () => false } as never,
    { clean: () => ({ cleanedCount: 0 }) } as never,
    undefined,
    { mergeThreshold: 2, logger },
    logger,
  );
}

function metadataOf(db: Database.Database, id: string): Record<string, unknown> | null {
  const row = db.prepare('SELECT metadata FROM memories WHERE id = ?').get(id) as {
    metadata: string | null;
  };
  if (!row?.metadata) return null;
  try {
    return JSON.parse(row.metadata) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

describe('DreamCycle audit phase', () => {
  it('flags third-person narration and volatile rows, keeps real preferences untouched', async () => {
    const db = openDatabase(':memory:');
    closers.push(() => db.close());
    const memoryRepo = new MemoryRepository(db);
    const narration = memoryRepo.create({
      id: 'narr-1',
      scope: 'user',
      scope_key: '',
      kind: 'preference',
      content: '用户问过"现在是白天还是晚上"（2026-10-08）。助手无法获取当前时间。',
    });
    const volatile = memoryRepo.create({
      id: 'vol-1',
      scope: 'user',
      scope_key: '',
      kind: 'preference',
      content: '用户希望了解 E:\\Excel 目录下当前有 4 个 Excel 文件。',
    });
    const real = memoryRepo.create({
      id: 'real-1',
      scope: 'user',
      scope_key: '',
      kind: 'preference',
      content: '用户偏好简短回答。',
    });

    await buildCycle(db).runAll({ force: true });

    const narrMeta = metadataOf(db, narration.id);
    expect((narrMeta?.retro_audit as Record<string, unknown> | undefined)?.gate).toBeDefined();
    const volMeta = metadataOf(db, volatile.id);
    expect((volMeta?.retro_audit as Record<string, unknown> | undefined)?.gate).toBeDefined();
    expect(metadataOf(db, real.id)).toBeNull();

    // Flag-only: no row was deleted, superseded or rewritten.
    for (const row of [narration, volatile, real]) {
      const memory = memoryRepo.findById(row.id);
      expect(memory?.status).toBe('active');
      expect(memory?.content).toBe(row.content);
    }
  });

  it('does not duplicate flags on a second sweep', async () => {
    const db = openDatabase(':memory:');
    closers.push(() => db.close());
    const memoryRepo = new MemoryRepository(db);
    memoryRepo.create({
      id: 'narr-1',
      scope: 'user',
      scope_key: '',
      kind: 'preference',
      content: '用户问过"现在是白天还是晚上"（2026-10-08）。',
    });

    const cycle = buildCycle(db);
    await cycle.runAll({ force: true });
    await cycle.runAll({ force: true });

    const meta = metadataOf(db, 'narr-1');
    const history = meta?.retro_audit_history as unknown[] | undefined;
    expect(history?.length).toBe(1);
  });

  it('only audits preferences — facts and summaries are out of scope', async () => {
    const db = openDatabase(':memory:');
    closers.push(() => db.close());
    const memoryRepo = new MemoryRepository(db);
    memoryRepo.create({
      id: 'fact-1',
      scope: 'user',
      scope_key: '',
      kind: 'fact',
      content: '用户问过"现在是白天还是晚上"（2026-10-08）。',
    });

    await buildCycle(db).runAll({ force: true });

    expect(metadataOf(db, 'fact-1')).toBeNull();
  });
});
