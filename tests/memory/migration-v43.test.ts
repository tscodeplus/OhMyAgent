/**
 * Migration v43: `worker_jobs.session_id` — the conversation that dispatched a job.
 *
 * The column is one ALTER; what matters is what a null means. A job dispatched
 * before this migration has no session, and the completion push must not invent
 * one: waking `channel:chat` when the asker was `webui:<uuid>` would start a turn
 * in a conversation that never asked the question. Null therefore means "announce
 * only" — the result card — which is exactly the pre-migration behaviour.
 */

import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrateV41 } from '../../src/memory/migration-v41';
import { migrateV43 } from '../../src/memory/migration-v43';
import { migrateV44 } from '../../src/memory/migration-v44';
import { migrateV45 } from '../../src/memory/migration-v45';
import { WorkerJobRepository } from '../../src/memory/repositories/worker-job-repository';

const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

/** A database as v41 left it: `worker_jobs` exists, without the session column. */
function preV43Db(): Database.Database {
  const db = new Database(':memory:');
  closers.push(() => db.close());
  migrateV41(db);
  return db;
}

function seedJob(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO worker_jobs
       (id, bot_id, worker_id, harness, prompt, cwd, status, exit_code,
        output_head, output_tail, output_full, session_ref, requested_by,
        channel, chat_id, trigger_msg, needs_approval, started_at, ended_at)
     VALUES (?, 'dev', 'win', 'codex', 'scan', 'E:/Code', 'success', 0,
        NULL, NULL, NULL, NULL, 'ou_owner',
        'feishu', 'oc_1', NULL, 0, 1700000000000, 1700000060000)`,
  ).run(id);
}

describe('migration v43', () => {
  it('adds the column once and leaves existing rows null', () => {
    const db = preV43Db();
    seedJob(db, 'job_old');

    expect(migrateV43(db).added).toEqual(['session_id']);
    // Idempotent: a replay changes nothing.
    expect(migrateV43(db).added).toEqual([]);

    const row = new WorkerJobRepository(db).findById('job_old');
    // Null, not `channel:chat`: a job from before the column cannot know which
    // session asked, and guessing would wake the wrong conversation.
    expect(row?.session_id).toBeNull();
  });

  it('round-trips the session a new dispatch carries', () => {
    const db = preV43Db();
    migrateV43(db);
    // The repository writes the current schema (production always opens a
    // fully migrated database), so this test has to be at head before using it.
    migrateV44(db);
    migrateV45(db);
    const repo = new WorkerJobRepository(db);

    repo.insert({
      id: 'job_new',
      botId: 'dev',
      workerId: 'win',
      harness: 'codex',
      prompt: 'scan',
      cwd: 'E:/Code',
      channel: 'webui',
      chatId: 'webui:p1',
      requestedBy: 'ou_owner',
      sessionId: 'b04e2d67-94da-428c-854a-5b2a6c9273a9',
    });

    expect(repo.findById('job_new')?.session_id).toBe('b04e2d67-94da-428c-854a-5b2a6c9273a9');
  });

  it('does nothing when the bot layer never ran', () => {
    const db = new Database(':memory:');
    closers.push(() => db.close());

    // No `worker_jobs` table: v41 logged why, and a second complaint at boot
    // would only repeat the same cause.
    expect(migrateV43(db).added).toEqual([]);
  });
});
