/**
 * `createBotRuntime` — the bot layer's boot (MyDocs/BOT_FEATURE_PLAN.md §5.1, §7.5, §17.1).
 *
 * This is the seam `bootstrap()` mounts through one guarded block, so the tests
 * are about the three jobs that may only happen once:
 *
 *  - **config → registry sync**, including the promise that a binding the file
 *    does not list survives a restart (the WebUI claims chats into this table);
 *  - **the cross-reference check** that fails at boot with both ids named, rather
 *    than at the first message with a wrong persona;
 *  - **the boot sweep**, which is the only thing that turns rows from a killed
 *    process into `orphaned` — and the graceful stop, which must not relabel them
 *    `cancelled`, because nobody cancelled them.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import pino from 'pino';
import type Database from 'better-sqlite3';
import type { AppConfig, BotConfig, WorkerConfig } from '../../src/app/types';
import { openDatabase } from '../../src/memory/db';
import { BotRepository } from '../../src/memory/repositories/bot-repository';
import { WorkerJobRepository } from '../../src/memory/repositories/worker-job-repository';
import { createBotRuntime } from '../../src/app/composers/bot-runtime';

const silentLogger = pino({ level: 'silent' });

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  vi.restoreAllMocks();
});

const worker: WorkerConfig = {
  id: 'win-main',
  host: '192.168.1.203',
  port: 8022,
  user: 'ThinkPad',
  key_path: '~/.ssh/id_ed25519_worker',
  host_key_checking: 'accept-new',
  os: 'windows',
  runner: 'E:/Tools/oma-runner/runner.js',
  shell: 'node',
  harnesses: ['codex', 'claude'],
  workspace_roots: ['E:/Code'],
};

function bot(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: 'dev',
    name: '小D',
    agent: 'coder',
    persona_append: 'dispatch heavy work with worker_run',
    channels: [{ channel: 'feishu', chat: 'oc_123' }],
    memory_scope: 'bot:dev',
    workers: ['win-main'],
    policy: {
      require_approval: [],
      undo_window_ms: 30_000,
      confirm_irreversible: ['git_push_force'],
      max_concurrency: 2,
      max_jobs_per_hour: 10,
      max_wall_clock_ms: 1_800_000,
      max_output_bytes: 8_388_608,
      allow_chat_commands: ['run', 'status', 'kill'],
    },
    ...overrides,
  };
}

function config(options: { enabled?: boolean; items?: BotConfig[] } = {}): AppConfig {
  return {
    database: { path: './data/test.db' },
    workers: [worker],
    bots: { enabled: options.enabled ?? true, items: options.items ?? [bot()] },
  } as unknown as AppConfig;
}

function openMemoryDb(): Database.Database {
  const db = openDatabase(':memory:');
  cleanups.push(() => {
    db.close();
  });
  return db;
}

function build(options: { config?: AppConfig; db?: Database.Database } = {}) {
  const db = options.db ?? openMemoryDb();
  const runtime = createBotRuntime({
    config: options.config ?? config(),
    db,
    logger: silentLogger,
    resolveAgent: (agentId) => (agentId === 'coder' ? { id: 'coder' } : undefined),
    policyCenter: undefined,
    getServices: () => undefined,
  });
  if (runtime) cleanups.push(async () => runtime.shutdown());
  return { db, runtime };
}

describe('createBotRuntime while the layer is off', () => {
  it('returns undefined and never touches the database', () => {
    // A database handle that fails on any statement: reaching it proves a read.
    const untouched = {
      prepare: () => {
        throw new Error('the bot layer must not read the database while disabled');
      },
    } as unknown as Database.Database;

    const disabled = createBotRuntime({
      config: config({ enabled: false }),
      db: untouched,
      logger: silentLogger,
      resolveAgent: () => ({ id: 'coder' }),
      policyCenter: undefined,
      getServices: () => undefined,
    });
    expect(disabled).toBeUndefined();

    const absent = createBotRuntime({
      config: { database: { path: './data/test.db' } } as AppConfig,
      db: untouched,
      logger: silentLogger,
      resolveAgent: () => ({ id: 'coder' }),
      policyCenter: undefined,
      getServices: () => undefined,
    });
    expect(absent).toBeUndefined();
  });
});

describe('createBotRuntime registry sync', () => {
  it('materialises bots, bindings and workers from config.yaml', () => {
    const { db, runtime } = build();
    const bots = new BotRepository(db);

    expect(runtime).toBeDefined();
    expect(bots.findById('dev')).toMatchObject({
      id: 'dev',
      name: '小D',
      agent_id: 'coder',
      memory_scope: 'bot:dev',
    });
    expect(runtime!.router.resolve('feishu', 'oc_123')?.id).toBe('dev');
    const workers = db.prepare('SELECT * FROM workers').all() as Array<Record<string, unknown>>;
    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatchObject({
      id: 'win-main',
      port: 8022,
      ssh_user: 'ThinkPad',
      harnesses: '["codex","claude"]',
    });
  });

  it('keeps a binding the config no longer lists (WebUI-claimed chats survive)', () => {
    const db = openMemoryDb();
    // A chat claimed from the inbox in a previous run (§16.6).
    new BotRepository(db).upsert({
      id: 'dev',
      name: '小D',
      agentId: 'coder',
      memoryScope: 'bot:dev',
    });
    new BotRepository(db).bind({ channel: 'telegram', chatId: '777', botId: 'dev' });

    const { runtime } = build({ db });

    expect(runtime!.router.resolve('telegram', '777')?.id).toBe('dev');
    expect(runtime!.router.resolve('feishu', 'oc_123')?.id).toBe('dev');
  });

  it('fails at boot, naming both ids, when a bot points at an unknown agent', () => {
    const db = openMemoryDb();
    expect(() =>
      createBotRuntime({
        config: config({ items: [bot({ id: 'dev', agent: 'ghost-agent' })] }),
        db,
        logger: silentLogger,
        resolveAgent: () => undefined,
        policyCenter: undefined,
        getServices: () => undefined,
      }),
    ).toThrow(/dev.*ghost-agent/s);
  });
});

describe('createBotRuntime boot sweep and shutdown', () => {
  function seedRunning(db: Database.Database, id = 'job_stale'): void {
    new WorkerJobRepository(db).insert({
      id,
      botId: 'dev',
      workerId: 'win-main',
      harness: 'codex',
      prompt: 'run the tests',
      cwd: 'E:/Code/shop',
      channel: 'feishu',
      chatId: 'oc_123',
      requestedBy: 'ou_owner',
      status: 'running',
    });
  }

  it('marks jobs left running by a previous process as orphaned at boot', () => {
    const db = openMemoryDb();
    seedRunning(db);

    build({ db });

    const row = new WorkerJobRepository(db).findById('job_stale');
    expect(row?.status).toBe('orphaned');
    expect(row?.ended_at).not.toBeNull();
  });

  it('marks this process’s live jobs orphaned on shutdown, not cancelled', async () => {
    const db = openMemoryDb();
    const { runtime } = build({ db });
    seedRunning(db);

    await runtime!.shutdown();

    const row = new WorkerJobRepository(db).findById('job_stale');
    // Nobody cancelled it: the gateway stopped. The distinction is what tells the
    // user to look for the process on the worker instead of looking for a click.
    expect(row?.status).toBe('orphaned');
    expect(row?.ended_at).not.toBeNull();
  });
});

describe('createBotRuntime worker tools', () => {
  it('builds the four dispatch tools per bot and reuses them', () => {
    const { runtime } = build();

    const tools = runtime!.workerToolsFor('dev');
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'worker_cancel',
      'worker_output',
      'worker_run',
      'worker_status',
    ]);
    // One set per bot id: rebuilding them per turn would re-adapter the schemas.
    expect(runtime!.workerToolsFor('dev')).toBe(tools);
  });
});
