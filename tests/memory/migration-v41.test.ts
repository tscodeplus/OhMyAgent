/**
 * Migration v41 — the bot layer's four tables (MyDocs/BOT_FEATURE_PLAN.md §5.2).
 *
 * Two things are worth testing beyond "the DDL ran": the timestamps are INTEGER
 * epoch-ms (the convention v31 established, and the reason readers still go
 * through `parseEpochMs`), and every repository statement the later lanes depend
 * on behaves — the binding lookup the router runs per message, the health update
 * that must not erase the last successful sighting, and the boot sweep that turns
 * rows no live process owns into `orphaned`.
 */

import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { migrateV41 } from '../../src/memory/migration-v41';
import { BotRepository } from '../../src/memory/repositories/bot-repository';
import { WorkerRepository } from '../../src/memory/repositories/worker-repository';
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

/** `column -> declared type`, from SQLite's own view of the table. */
function columnTypes(db: Database.Database, table: string): Record<string, string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    type: string;
  }>;
  return Object.fromEntries(rows.map((row) => [row.name, row.type]));
}

function indexNames(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

describe('migration v41 (bot tables)', () => {
  it('creates bots, bot_bindings, workers and worker_jobs', () => {
    const db = openMemoryDb();
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = rows.map((row) => row.name);

    expect(names).toEqual(
      expect.arrayContaining(['bots', 'bot_bindings', 'workers', 'worker_jobs']),
    );
  });

  it('stores every timestamp as INTEGER epoch ms', () => {
    const db = openMemoryDb();

    expect(columnTypes(db, 'bots').created_at).toBe('INTEGER');
    expect(columnTypes(db, 'bot_bindings').created_at).toBe('INTEGER');
    expect(columnTypes(db, 'workers')).toMatchObject({
      created_at: 'INTEGER',
      last_seen_at: 'INTEGER',
    });
    expect(columnTypes(db, 'worker_jobs')).toMatchObject({
      started_at: 'INTEGER',
      ended_at: 'INTEGER',
    });
  });

  it('creates the two job indexes §5.2 asks for', () => {
    const db = openMemoryDb();
    const names = indexNames(db, 'worker_jobs');

    expect(names).toContain('idx_worker_jobs_chat');
    expect(names).toContain('idx_worker_jobs_live');
  });

  it('is replay-safe', () => {
    const db = openMemoryDb();

    const again = migrateV41(db);
    expect(again.created).toBe(false);
    expect(() => migrateV41(db)).not.toThrow();
  });

  it('keeps (channel, chat_id) as the bot_bindings primary key', () => {
    const db = openMemoryDb();
    const rows = db.prepare('PRAGMA table_info(bot_bindings)').all() as Array<{
      name: string;
      pk: number;
    }>;

    expect(
      rows
        .filter((row) => row.pk > 0)
        .map((row) => row.name)
        .sort(),
    ).toEqual(['channel', 'chat_id']);
  });
});

describe('BotRepository', () => {
  function seedBot(repo: BotRepository, id = 'dev'): void {
    repo.upsert({
      id,
      name: '小D',
      agentId: 'coder',
      personaAppend: '只负责协调。',
      memoryScope: `bot:${id}`,
      policyJson: JSON.stringify({ require_approval: [] }),
    });
  }

  it('upserts a bot and reads it back', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo);

    const bot = repo.findById('dev')!;
    expect(bot).toMatchObject({
      id: 'dev',
      name: '小D',
      agent_id: 'coder',
      persona_append: '只负责协调。',
      memory_scope: 'bot:dev',
    });
    expect(JSON.parse(bot.policy_json)).toEqual({ require_approval: [] });
    expect(bot.created_at).toBeGreaterThan(0);
  });

  it('keeps created_at across a config re-sync', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo);
    const first = repo.findById('dev')!;

    seedBot(repo);
    seedBot(repo);

    expect(repo.list()).toHaveLength(1);
    expect(repo.findById('dev')!.created_at).toBe(first.created_at);
  });

  it('resolves a binding by (channel, chat_id) and rebinds on conflict', () => {
    const db = openMemoryDb();
    const repo = new BotRepository(db);
    seedBot(repo, 'dev');
    seedBot(repo, 'ops');

    repo.bind({ channel: 'feishu', chatId: 'oc_1', botId: 'dev' });
    expect(repo.findBinding('feishu', 'oc_1')!.bot_id).toBe('dev');
    expect(repo.findBinding('feishu', 'oc_2')).toBeUndefined();
    expect(repo.findBinding('qq', 'oc_1')).toBeUndefined();

    repo.bind({ channel: 'feishu', chatId: 'oc_1', botId: 'ops' });
    expect(repo.findBinding('feishu', 'oc_1')!.bot_id).toBe('ops');
    expect(repo.listBindings('ops')).toHaveLength(1);
    expect(repo.listBindings('dev')).toHaveLength(0);
  });

  it('refuses a binding to a bot that does not exist', () => {
    const repo = new BotRepository(openMemoryDb());
    expect(() => repo.bind({ channel: 'feishu', chatId: 'oc_1', botId: 'ghost' })).toThrow(
      /FOREIGN KEY/i,
    );
  });
});

describe('WorkerRepository', () => {
  function seedWorker(repo: WorkerRepository): void {
    repo.upsert({
      id: 'win-main',
      host: '192.168.1.203',
      port: 8022,
      sshUser: 'ThinkPad',
      keyRef: '~/.ssh/id_ed25519_worker',
      os: 'windows',
      harnesses: ['codex', 'claude'],
    });
  }

  it('upserts a worker and parses the harnesses column', () => {
    const repo = new WorkerRepository(openMemoryDb());
    seedWorker(repo);

    const worker = repo.findById('win-main')!;
    expect(worker.port).toBe(8022);
    expect(worker.ssh_user).toBe('ThinkPad');
    expect(worker.key_ref).toBe('~/.ssh/id_ed25519_worker');
    expect(worker.harnesses).toEqual(['codex', 'claude']);
    expect(worker.status).toBe('unknown');
    expect(worker.last_seen_at).toBeNull();
  });

  it('stamps last_seen_at on ok and keeps it on unreachable', () => {
    const repo = new WorkerRepository(openMemoryDb());
    seedWorker(repo);

    repo.updateHealth('win-main', 'ok', 1_700_000_000_000);
    expect(repo.findById('win-main')).toMatchObject({
      status: 'ok',
      last_seen_at: 1_700_000_000_000,
    });

    repo.updateHealth('win-main', 'unreachable');
    expect(repo.findById('win-main')).toMatchObject({
      status: 'unreachable',
      last_seen_at: 1_700_000_000_000,
    });
  });
});

describe('WorkerJobRepository', () => {
  function newRepo(): WorkerJobRepository {
    return new WorkerJobRepository(openMemoryDb());
  }

  function insert(repo: WorkerJobRepository, id: string, startedAt: number): void {
    repo.insert({
      id,
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: '跑测试',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_1',
      requestedBy: 'ou_owner',
      triggerMsg: 'om_1',
      startedAt,
    });
  }

  it('inserts a queued job with the §5.2 defaults', () => {
    const repo = newRepo();
    insert(repo, 'job_1', 1_700_000_000_000);

    const job = repo.findById('job_1')!;
    expect(job).toMatchObject({
      bot_id: 'dev',
      worker_id: 'win-main',
      harness: 'codex',
      cwd: 'E:/Code/shop',
      status: 'queued',
      exit_code: null,
      output_tail: null,
      session_ref: null,
      requested_by: 'ou_owner',
      trigger_msg: 'om_1',
      needs_approval: false,
      started_at: 1_700_000_000_000,
      ended_at: null,
    });
  });

  it('updates only the fields a patch names', () => {
    const repo = newRepo();
    insert(repo, 'job_1', 1_700_000_000_000);

    repo.update('job_1', {
      status: 'success',
      exitCode: 0,
      outputTail: 'PASS',
      endedAt: 1_700_000_060_000,
    });

    const job = repo.findById('job_1')!;
    expect(job.status).toBe('success');
    expect(job.exit_code).toBe(0);
    expect(job.output_tail).toBe('PASS');
    expect(job.ended_at).toBe(1_700_000_060_000);
    expect(job.prompt).toBe('跑测试');
  });

  it('lists live jobs oldest first and a chat history newest first', () => {
    const repo = newRepo();
    insert(repo, 'job_old', 1_000);
    insert(repo, 'job_new', 2_000);
    repo.update('job_old', { status: 'success', endedAt: 3_000 });

    expect(repo.listLive().map((job) => job.id)).toEqual(['job_new']);
    expect(repo.listByChat('feishu', 'oc_1').map((job) => job.id)).toEqual(['job_new', 'job_old']);
    expect(repo.listByChat('feishu', 'oc_2')).toEqual([]);
  });

  it('orphans every row a dead process left live, once', () => {
    const repo = newRepo();
    insert(repo, 'job_running', 1_000);
    repo.update('job_running', { status: 'running' });
    insert(repo, 'job_queued', 2_000);
    insert(repo, 'job_done', 3_000);
    repo.update('job_done', { status: 'success', endedAt: 4_000 });

    expect(repo.orphanLive(5_000)).toBe(2);
    expect(repo.findById('job_running')).toMatchObject({ status: 'orphaned', ended_at: 5_000 });
    expect(repo.findById('job_queued')).toMatchObject({ status: 'orphaned', ended_at: 5_000 });
    expect(repo.findById('job_done')).toMatchObject({ status: 'success', ended_at: 4_000 });

    expect(repo.orphanLive()).toBe(0);
  });
});
