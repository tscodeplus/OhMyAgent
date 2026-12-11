/**
 * Migration v44 + the wake ledger — did the conversation that dispatched a job
 * ever hear how it ended?
 *
 * The wake used to live entirely in memory: the plane settled a job, the waker ran,
 * nothing was written down. A process that died in between (Termux OOM, phone
 * reboot, `pnpm dev` restart) lost the notice for good — the boot sweep turned the
 * row `orphaned`, logged a count, and the transcript ended on "Still running…".
 * These cases pin the three things that make recovery possible: the state survives
 * a restart, old rows are `legacy` and never re-woken, and a pending notice is
 * bounded by age.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { migrateV41 } from '../../src/memory/migration-v41';
import { migrateV44 } from '../../src/memory/migration-v44';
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

function newRepo(): { db: Database.Database; repo: WorkerJobRepository } {
  const db = openMemoryDb();
  migrateV41(db);
  return { db, repo: new WorkerJobRepository(db) };
}

function insert(
  repo: WorkerJobRepository,
  id: string,
  startedAt: number,
  sessionId: string | null = 'webui:p1',
): void {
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
    sessionId,
  });
}

describe('migration v44 (wake state)', () => {
  it('adds the two columns and marks pre-existing rows legacy', () => {
    const { db } = newRepo();
    const repo = new WorkerJobRepository(db);
    insert(repo, 'job_old', 1_000);
    repo.update('job_old', { status: 'success', endedAt: 2_000 });

    // `openDatabase` already runs the whole chain; rewind to the pre-v44 shape so
    // this exercises the migration rather than the current schema.
    db.exec('ALTER TABLE worker_jobs DROP COLUMN wake_state');
    db.exec('ALTER TABLE worker_jobs DROP COLUMN wake_note');

    const result = migrateV44(db);
    expect(result.added).toEqual(['wake_state', 'wake_note']);
    expect(result.backfilled).toBe(1);

    // A job from before the migration must never wake anything: the process that
    // could have answered it is long gone.
    expect(repo.findById('job_old')).toMatchObject({ wake_state: 'legacy' });
    expect(repo.listPendingWakes(0)).toEqual([]);
  });

  it('is idempotent — a second run adds nothing and backfills nothing', () => {
    const { db } = newRepo();
    const repo = new WorkerJobRepository(db);
    insert(repo, 'job_live', 1_000);

    expect(migrateV44(db)).toEqual({ added: [], backfilled: 0 });
    // A live row keeps its NULL state: nothing has settled, nothing to report.
    expect(repo.findById('job_live')!.wake_state).toBeNull();
  });
});

describe('wake ledger', () => {
  it('lists a settled job whose conversation was never told', () => {
    const { db, repo } = newRepo();
    migrateV44(db);
    insert(repo, 'job_pending', 1_000);
    repo.update('job_pending', { status: 'success', endedAt: 61_000 });
    repo.markWake('job_pending', 'pending');

    insert(repo, 'job_woken', 2_000);
    repo.update('job_woken', { status: 'success', endedAt: 62_000 });
    repo.markWake('job_woken', 'woken', 'answered');

    // Live row: no ended_at, nothing to report even if a state was written.
    insert(repo, 'job_running', 3_000);
    repo.markWake('job_running', 'pending');

    // Pre-v43 row: nowhere to report to.
    insert(repo, 'job_no_session', 4_000, null);
    repo.update('job_no_session', { status: 'error', endedAt: 63_000 });
    repo.markWake('job_no_session', 'pending');

    expect(repo.listPendingWakes(0).map((row) => row.id)).toEqual(['job_pending']);
  });

  it('retires notices too old to deliver, so a long outage does not wake a burst', () => {
    const { db, repo } = newRepo();
    migrateV44(db);
    insert(repo, 'job_ancient', 1_000);
    repo.update('job_ancient', { status: 'success', endedAt: 2_000 });
    repo.markWake('job_ancient', 'pending');

    insert(repo, 'job_fresh', 100_000);
    repo.update('job_fresh', { status: 'success', endedAt: 101_000 });
    repo.markWake('job_fresh', 'pending');

    expect(repo.retireStaleWakes(50_000)).toBe(1);
    expect(repo.findById('job_ancient')).toMatchObject({
      wake_state: 'skipped',
      wake_note: 'stale',
    });
    expect(repo.listPendingWakes(50_000).map((row) => row.id)).toEqual(['job_fresh']);
  });
});
