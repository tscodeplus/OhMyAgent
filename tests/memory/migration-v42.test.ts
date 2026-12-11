/**
 * Migration v42: `bot_bindings.source`, and the upgrade it makes safe.
 *
 * The column itself is one ALTER, so the tests are about what the value *means*:
 *
 *  - a database written by the release before v42 has bindings and no provenance,
 *    and every one of them must read as `'user'` — an upgrade may not reclaim a
 *    chat the operator claimed by hand, so the first config sync after upgrading
 *    must leave such a row exactly where it is;
 *  - `'config'` is the only value a sync may delete, which is what makes
 *    `removeStaleConfigBindings` the reconcile and not a wipe;
 *  - the repository's read shapes carry the value, because the WebUI's
 *    `fromConfig` is now that column rather than a recomputation from the file.
 */

import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import pino from 'pino';
import type { AppConfig, BotConfig } from '../../src/app/types';
import { migrateV41 } from '../../src/memory/migration-v41';
import { migrateV42 } from '../../src/memory/migration-v42';
import { BotRepository } from '../../src/memory/repositories/bot-repository';
import { createBotRuntime } from '../../src/app/composers/bot-runtime';
import { FakeTransport } from '../bots/fake-transport';

const silentLogger = pino({ level: 'silent' });

const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

/**
 * A database as the previous release left it: v41's tables, bindings, no
 * `source` column — the state every production install is in before this
 * migration runs.
 */
function preV42Db(): Database.Database {
  const db = new Database(':memory:');
  closers.push(() => {
    db.close();
  });
  migrateV41(db);
  db.prepare(
    `INSERT INTO bots (id, name, agent_id, persona_append, memory_scope, policy_json, created_at)
     VALUES ('dev', '小D', 'coder', '', 'bot:dev', '{}', 1700000000000)`,
  ).run();
  return db;
}

function seedLegacyBinding(db: Database.Database, channel: string, chatId: string): void {
  db.prepare(
    'INSERT INTO bot_bindings (channel, chat_id, bot_id, created_at) VALUES (?, ?, ?, ?)',
  ).run(channel, chatId, 'dev', 1_700_000_000_000);
}

function botConfig(channels: BotConfig['channels']): BotConfig {
  return {
    id: 'dev',
    name: '小D',
    agent: 'coder',
    persona_append: '',
    channels,
    memory_scope: 'bot:dev',
    workers: [],
    policy: {
      require_approval: [],
      deny_tools: [],
      undo_window_ms: 30_000,
      confirm_irreversible: [],
      max_concurrency: 1,
      max_jobs_per_hour: 1,
      max_wall_clock_ms: 60_000,
      first_output_timeout_ms: 120_000,
      abort_on_auth_failure: true,
      wake_on_completion: true,
      final_grace_ms: 5_000,
      allow_elevated: false,
      max_output_bytes: 4_096,
      allow_chat_commands: [],
    },
  };
}

function config(items: BotConfig[]): AppConfig {
  return {
    database: { path: './data/test.db' },
    workers: [],
    bots: { enabled: true, items },
  } as unknown as AppConfig;
}

function columns(
  db: Database.Database,
): Array<{ name: string; notnull: number; dflt_value: string }> {
  return db.pragma('table_info(bot_bindings)') as Array<{
    name: string;
    notnull: number;
    dflt_value: string;
  }>;
}

describe('migration v42 (bot_bindings.source)', () => {
  it('adds a NOT NULL source that defaults to user', () => {
    const db = preV42Db();
    seedLegacyBinding(db, 'telegram', '777');

    const result = migrateV42(db);

    expect(result.added).toEqual(['source']);
    const source = columns(db).find((column) => column.name === 'source')!;
    expect(source.notnull).toBe(1);
    expect(source.dflt_value).toBe("'user'");
    // The row that predates the column is a human claim, not a config binding:
    // nobody knows who wrote it, and only 'user' keeps the next sync off it.
    expect(new BotRepository(db).findBinding('telegram', '777')!.source).toBe('user');
  });

  it('rejects a provenance outside config|user', () => {
    const db = preV42Db();
    migrateV42(db);

    expect(() =>
      db
        .prepare(
          'INSERT INTO bot_bindings (channel, chat_id, bot_id, source, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('feishu', 'oc_1', 'dev', 'other', 1_700_000_000_000),
    ).toThrow(/CHECK/i);
  });

  it('is replay-safe', () => {
    const db = preV42Db();

    migrateV42(db);
    expect(migrateV42(db).added).toEqual([]);
  });

  it('leaves a pre-existing binding alone on the first sync after the upgrade', () => {
    const db = preV42Db();
    // The claim the operator made before upgrading — config.yaml never lists it.
    seedLegacyBinding(db, 'telegram', '777');
    migrateV42(db);

    const runtime = createBotRuntime({
      config: config([botConfig([{ channel: 'feishu', chat: 'oc_123' }])]),
      db,
      logger: silentLogger,
      resolveAgent: (agentId) => (agentId === 'coder' ? { id: 'coder' } : undefined),
      policyCenter: undefined,
      getServices: () => undefined,
      transport: new FakeTransport({ lines: [], exitCode: 0 }),
    });
    closers.push(async () => runtime?.shutdown());

    // The config binding was written as such…
    const bindings = new BotRepository(db);
    expect(bindings.findBinding('feishu', 'oc_123')?.source).toBe('config');
    // …and the upgraded row survived: the sync reclaims only what it wrote.
    expect(bindings.findBinding('telegram', '777')).toMatchObject({
      bot_id: 'dev',
      source: 'user',
    });
    expect(runtime!.router.resolve('telegram', '777')?.id).toBe('dev');
  });
});

describe('BotRepository binding provenance', () => {
  function seededRepo(db: Database.Database): BotRepository {
    const repo = new BotRepository(db);
    repo.upsert({ id: 'dev', name: '小D', agentId: 'coder', memoryScope: 'bot:dev' });
    return repo;
  }

  it('defaults to user, and a later write rewrites the source', () => {
    const db = preV42Db();
    migrateV42(db);
    const repo = seededRepo(db);

    repo.bind({ channel: 'feishu', chatId: 'oc_1', botId: 'dev' });
    expect(repo.findBinding('feishu', 'oc_1')!.source).toBe('user');

    // The config re-asserting a claimed chat takes ownership of the row: the file
    // lists it, so the file may drop it again.
    repo.bind({ channel: 'feishu', chatId: 'oc_1', botId: 'dev', source: 'config' });
    expect(repo.findBinding('feishu', 'oc_1')!.source).toBe('config');

    repo.bind({ channel: 'feishu', chatId: 'oc_1', botId: 'dev' });
    expect(repo.findBinding('feishu', 'oc_1')!.source).toBe('user');
  });

  it('removes only the bot’s config rows the list no longer has', () => {
    const db = preV42Db();
    migrateV42(db);
    const repo = seededRepo(db);
    repo.bind({ channel: 'feishu', chatId: 'oc_1', botId: 'dev', source: 'config' });
    repo.bind({ channel: 'feishu', chatId: 'oc_2', botId: 'dev', source: 'config' });
    repo.bind({ channel: 'qq', chatId: 'group_1', botId: 'dev' });

    const removed = repo.removeStaleConfigBindings('dev', [{ channel: 'feishu', chatId: 'oc_1' }]);

    expect(removed).toBe(1);
    expect(repo.findBinding('feishu', 'oc_1')?.source).toBe('config');
    expect(repo.findBinding('feishu', 'oc_2')).toBeUndefined();
    // The human claim is not a candidate, listed or not.
    expect(repo.findBinding('qq', 'group_1')?.source).toBe('user');

    // An entry with an empty `channels:` list releases everything the file wrote.
    expect(repo.removeStaleConfigBindings('dev', [])).toBe(1);
    expect(repo.listBindings('dev').map((row) => row.channel)).toEqual(['qq']);
  });

  it('exposes source on every read shape', () => {
    const db = preV42Db();
    migrateV42(db);
    const repo = seededRepo(db);
    repo.bind({ channel: 'feishu', chatId: 'oc_1', botId: 'dev', source: 'config' });
    repo.bind({ channel: 'qq', chatId: 'group_1', botId: 'dev' });

    expect(repo.listBindings('dev').map((row) => row.source)).toEqual(['config', 'user']);
    expect(repo.listAllBindings().map((row) => row.source)).toEqual(['config', 'user']);
  });
});
