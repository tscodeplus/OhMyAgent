/**
 * Migration v46: the wall-clock budget a job was dispatched with.
 *
 * The properties that matter are the ones a card reads: a pre-existing row has
 * no budget (so the UI shows elapsed only instead of inventing one), a replay
 * adds nothing, and the repository round-trips the value the plane stored.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { migrateV46 } from '../../src/memory/migration-v46';
import { WorkerJobRepository } from '../../src/memory/repositories/worker-job-repository';

const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

function openMemoryDb(): Database.Database {
  const db = openDatabase(':memory:');
  closers.push(() => db.close());
  return db;
}

function insert(repo: WorkerJobRepository, id: string, timeoutMs?: number): void {
  repo.insert({
    id,
    botId: 'dev',
    workerId: 'win',
    harness: 'codex',
    prompt: 'scan PATH',
    cwd: 'E:/Code',
    requestedBy: 'ou_owner',
    channel: 'webui',
    chatId: 'webui:p1',
    startedAt: 1_000,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

describe('migration v46 (wall-clock budget)', () => {
  it('adds timeout_ms and leaves pre-existing rows without a budget', () => {
    const db = openMemoryDb();
    const repo = new WorkerJobRepository(db);
    insert(repo, 'job_old');

    // `openDatabase` already runs the whole chain; rewind to the pre-v46 shape so
    // this exercises the migration rather than the current schema.
    db.exec('ALTER TABLE worker_jobs DROP COLUMN timeout_ms');

    const result = migrateV46(db);
    expect(result.added).toEqual(['timeout_ms']);

    // No budget is not zero: a row from before the column must not claim that
    // its job ran out of time instantly.
    expect(repo.findById('job_old')?.timeout_ms).toBeNull();
  });

  it('is idempotent — a second run adds nothing', () => {
    const db = openMemoryDb();
    const repo = new WorkerJobRepository(db);
    insert(repo, 'job_live', 30_000);

    expect(migrateV46(db)).toEqual({ added: [] });
    expect(repo.findById('job_live')?.timeout_ms).toBe(30_000);
  });

  it('round-trips the stored budget through insert and patch', () => {
    const db = openMemoryDb();
    const repo = new WorkerJobRepository(db);
    insert(repo, 'job_a', 45_000);
    expect(repo.findById('job_a')?.timeout_ms).toBe(45_000);

    repo.update('job_a', { timeoutMs: 90_000 });
    expect(repo.findById('job_a')?.timeout_ms).toBe(90_000);
  });
});
