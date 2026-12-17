/**
 * Migration v47 + `BotResultQueueRepository` (§18).
 *
 * The queue exists to make one promise: a final result is delivered exactly
 * once, even when its channel could not push it. That gives three properties
 * worth testing directly: one row per job, oldest-first per chat, and a row that
 * survives a failed send but not a successful one.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { migrateV47 } from '../../src/memory/migration-v47';
import { BotResultQueueRepository } from '../../src/memory/repositories/bot-result-queue-repository';

const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

function openMemoryDb(): Database.Database {
  const db = openDatabase(':memory:');
  closers.push(() => db.close());
  return db;
}

describe('migration v47 (bot result queue)', () => {
  it('creates the table and its chat index', () => {
    const db = openMemoryDb();
    db.exec('DROP TABLE IF EXISTS bot_result_queue');

    expect(migrateV47(db)).toEqual({ created: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_result_queue'")
      .all();
    expect(tables).toHaveLength(1);
    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_bot_result_queue_chat'",
      )
      .all();
    expect(indexes).toHaveLength(1);
  });

  it('is idempotent', () => {
    const db = openMemoryDb();
    expect(migrateV47(db)).toEqual({ created: false });
  });
});

describe('BotResultQueueRepository', () => {
  function repo(): BotResultQueueRepository {
    return new BotResultQueueRepository(openMemoryDb());
  }

  it('keeps at most one result per job', () => {
    const queue = repo();
    queue.enqueue({ jobId: 'job_1', channel: 'qq', chatId: 'u:1', text: 'first' });
    queue.enqueue({ jobId: 'job_1', channel: 'qq', chatId: 'u:1', text: 'newer' });

    expect(queue.count()).toBe(1);
    expect(queue.findByJob('job_1')?.text).toBe('newer');
  });

  it('lists one chat oldest first and leaves other chats alone', () => {
    const queue = repo();
    queue.enqueue({ jobId: 'job_b', channel: 'qq', chatId: 'u:1', text: 'b', createdAt: 20 });
    queue.enqueue({ jobId: 'job_a', channel: 'qq', chatId: 'u:1', text: 'a', createdAt: 10 });
    queue.enqueue({ jobId: 'job_c', channel: 'qq', chatId: 'u:2', text: 'c', createdAt: 5 });

    expect(queue.listForChat('qq', 'u:1').map((row) => row.job_id)).toEqual(['job_a', 'job_b']);
  });

  it('keeps a row through a failed send and deletes it after a successful one', () => {
    const queue = repo();
    queue.enqueue({ jobId: 'job_1', channel: 'wechat', chatId: 'wx_1', text: 'done' });

    queue.recordFailure('job_1', 'no token');
    const failed = queue.findByJob('job_1');
    expect(failed?.attempts).toBe(1);
    expect(failed?.last_error).toBe('no token');

    expect(queue.markDelivered('job_1')).toBe(true);
    expect(queue.findByJob('job_1')).toBeUndefined();
    expect(queue.markDelivered('job_1')).toBe(false);
  });
});
