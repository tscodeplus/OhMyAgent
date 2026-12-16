/**
 * Migration v45: a worker job becomes a task (title, lineage, stage timeline).
 *
 * The three properties that matter are the ones a board reads: an existing row
 * is its own root at round 1 (never an orphan), a replay adds nothing, and the
 * stage log is a plain JSON column the repository round-trips.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { migrateV45 } from '../../src/memory/migration-v45';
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

function insert(repo: WorkerJobRepository, id: string, startedAt: number): void {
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
    startedAt,
  });
}

describe('migration v45 (task fields)', () => {
  it('adds the four columns and roots pre-existing rows at themselves', () => {
    const db = openMemoryDb();
    const repo = new WorkerJobRepository(db);
    insert(repo, 'job_old', 1_000);

    // `openDatabase` already runs the whole chain; rewind to the pre-v45 shape so
    // this exercises the migration rather than the current schema.
    db.exec('DROP INDEX IF EXISTS idx_worker_jobs_root');
    for (const column of ['title', 'root_job_id', 'round_no', 'stage_log']) {
      db.exec(`ALTER TABLE worker_jobs DROP COLUMN ${column}`);
    }

    const result = migrateV45(db);
    expect(result.added).toEqual(['title', 'root_job_id', 'round_no', 'stage_log']);
    expect(result.backfilled).toBe(1);

    // A job from before this migration has no parent to name: it is its own root,
    // first round, with no title or stage log yet.
    expect(repo.findById('job_old')).toMatchObject({
      title: null,
      root_job_id: 'job_old',
      round_no: 1,
      stage_log: null,
    });
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get('idx_worker_jobs_root'),
    ).toBeDefined();
  });

  it('is idempotent — a second run adds nothing and backfills nothing', () => {
    const db = openMemoryDb();
    const repo = new WorkerJobRepository(db);
    insert(repo, 'job_live', 1_000);

    expect(migrateV45(db)).toEqual({ added: [], backfilled: 0 });
    expect(repo.findById('job_live')!.root_job_id).toBeNull();
  });
});
