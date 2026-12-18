/**
 * Migration v48: one running job per (worker, directory), across processes.
 *
 * The lock in `src/bots/lock.ts` is per process; two gateways sharing one
 * database could both run an agent in the same worktree. The index is the only
 * arbiter both processes see, and existing duplicates (the race already
 * happened) must not make its creation fail.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { migrateV48 } from '../../src/memory/migration-v48';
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

function insert(repo: WorkerJobRepository, id: string, startedAt: number, cwd = 'E:/Code'): void {
  repo.insert({
    id,
    botId: 'dev',
    workerId: 'win',
    harness: 'codex',
    prompt: 'run the tests',
    cwd,
    requestedBy: 'ou_owner',
    channel: 'webui',
    chatId: 'webui:p1',
    startedAt,
    status: 'running',
  });
}

describe('migration v48 (running-directory guard)', () => {
  it('orphans older duplicates and creates the unique index', () => {
    const db = openMemoryDb();
    const repo = new WorkerJobRepository(db);
    // `openDatabase` already ran the chain; rewind to the pre-v48 shape so this
    // exercises the migration rather than the current schema.
    db.exec('DROP INDEX IF EXISTS idx_worker_jobs_running_dir');
    insert(repo, 'job_old', 1_000);
    insert(repo, 'job_new', 2_000);

    const result = migrateV48(db);
    expect(result).toEqual({ created: true, repaired: 1 });
    // The newest row is the only one that can still be live; the older one is
    // unverifiable, which is what `orphaned` means (boot recovery probes it).
    expect(repo.findById('job_old')!.status).toBe('orphaned');
    expect(repo.findById('job_new')!.status).toBe('running');
  });

  it('lets a second running row exist only on another directory or worker', () => {
    const db = openMemoryDb();
    const repo = new WorkerJobRepository(db);
    insert(repo, 'job_a', 1_000, 'E:/Code/a');
    insert(repo, 'job_b', 2_000, 'E:/Code/b');
    // Same (worker, cwd) while one is running is the one insert the index refuses.
    expect(() => insert(repo, 'job_c', 3_000, 'E:/Code/a')).toThrow(/UNIQUE/);
    // A queued row is deliberately outside the index: queueing behind a busy
    // directory is the design, not a conflict.
    repo.insert({
      id: 'job_q',
      botId: 'dev',
      workerId: 'win',
      harness: 'codex',
      prompt: 'later',
      cwd: 'E:/Code/a',
      requestedBy: 'ou_owner',
      channel: 'webui',
      chatId: 'webui:p1',
      startedAt: 4_000,
      status: 'queued',
    });
    expect(repo.findById('job_q')!.status).toBe('queued');
  });

  it('is idempotent', () => {
    const db = openMemoryDb();
    expect(migrateV48(db)).toEqual({ created: true, repaired: 0 });
    expect(migrateV48(db)).toEqual({ created: true, repaired: 0 });
  });
});
