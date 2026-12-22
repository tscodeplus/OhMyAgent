/**
 * `BotRouter` — the one lookup that decides whether a chat is a bot chat
 * (MyDocs/BOT_FEATURE_PLAN.md §3.2, §9.2, §17.2).
 *
 * Two behaviours carry the whole regression risk of the feature:
 *
 *  - a **miss** (`undefined`) is what keeps the single-agent path exactly as it
 *    was, and
 *  - a **failure** (closed database, a binding whose bot row is gone) must be
 *    reported as a miss, because an experimental layer is never allowed to fail
 *    a normal chat turn.
 *
 * Everything here runs against a real in-memory database built by the real
 * migration, so the SQL the router depends on is the SQL that ships.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import { openDatabase } from '../../src/memory/db';
import { BotRepository } from '../../src/memory/repositories/bot-repository';
import { ANY_CHAT, BotRouter, resolveBotMemoryScope } from '../../src/channel/bot-router';

const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length > 0) closers.pop()!();
  vi.restoreAllMocks();
});

function openMemoryDb(): Database.Database {
  const db = openDatabase(':memory:');
  closers.push(() => db.close());
  return db;
}

interface FakeLogger {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
}

function makeLogger(): FakeLogger {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
}

function asLogger(logger: FakeLogger): Logger {
  return logger as unknown as Logger;
}

function seedBot(repo: BotRepository, id: string, name = id): void {
  repo.upsert({
    id,
    name,
    agentId: 'coder',
    personaAppend: `persona ${id}`,
    memoryScope: `bot:${id}`,
  });
}

describe('BotRouter.resolve', () => {
  it('returns undefined for a chat with no binding', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'dev');
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('feishu', 'oc_unbound')).toBeUndefined();
  });

  it('resolves an exact (channel, chat) binding to its bot', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'dev', '小D');
    repo.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    const bot = router.resolve('feishu', 'oc_123');
    expect(bot).toEqual({
      id: 'dev',
      name: '小D',
      agentId: 'coder',
      personaAppend: 'persona dev',
      memoryScope: 'bot:dev',
      policyJson: '{}',
    });
  });

  it('does not leak a binding across channels', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'dev');
    repo.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('telegram', 'oc_123')).toBeUndefined();
  });

  it('falls back to the channel wildcard when the exact chat is unbound', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'dev');
    repo.bind({ channel: 'webui', chatId: ANY_CHAT, botId: 'dev' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('webui', 'webui:proj_1')?.id).toBe('dev');
  });

  it('prefers the exact binding over the wildcard', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'dev');
    seedBot(repo, 'data');
    repo.bind({ channel: 'webui', chatId: ANY_CHAT, botId: 'dev' });
    repo.bind({ channel: 'webui', chatId: 'webui:proj_1', botId: 'data' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('webui', 'webui:proj_1')?.id).toBe('data');
    expect(router.resolve('webui', 'webui:proj_2')?.id).toBe('dev');
  });

  it('routes every chat on an IM channel through its wildcard binding', () => {
    // The WebUI settings can bind a bot to a whole channel ("this QQ bot is the
    // 运维 bot"): every chat on it is answered by that bot. Other channels are
    // untouched - the wildcard is per channel.
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'dev');
    repo.bind({ channel: 'qq', chatId: ANY_CHAT, botId: 'dev' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('qq', 'openid_1')?.id).toBe('dev');
    expect(router.resolve('qq', 'openid_2')?.id).toBe('dev');
    expect(router.resolve('feishu', 'oc_random')).toBeUndefined();
  });

  it('prefers an account-scoped binding over a base-channel binding', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'base');
    seedBot(repo, 'sales');
    repo.bind({ channel: 'telegram', chatId: '123', botId: 'base' });
    repo.bind({ channel: 'telegram:sales', chatId: '123', botId: 'sales' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('telegram:sales', '123')?.id).toBe('sales');
    // Another account (or the legacy bare channel) still uses the base binding.
    expect(router.resolve('telegram', '123')?.id).toBe('base');
    expect(router.resolve('telegram:support', '123')?.id).toBe('base');
  });

  it('does not let one account inherit another account-scoped binding', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'sales');
    repo.bind({ channel: 'telegram:sales', chatId: '*', botId: 'sales' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('telegram:sales', '999')?.id).toBe('sales');
    expect(router.resolve('telegram:support', '999')).toBeUndefined();
    expect(router.resolve('telegram', '999')).toBeUndefined();
  });

  it('allows an account-scoped wildcard to override a base exact binding', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'base');
    seedBot(repo, 'sales');
    repo.bind({ channel: 'telegram', chatId: '123', botId: 'base' });
    repo.bind({ channel: 'telegram:sales', chatId: ANY_CHAT, botId: 'sales' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('telegram:sales', '123')?.id).toBe('sales');
    expect(router.resolve('telegram', '123')?.id).toBe('base');
  });

  it('lets an exact IM chat binding override the channel wildcard', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'dev');
    seedBot(repo, 'data');
    repo.bind({ channel: 'qq', chatId: ANY_CHAT, botId: 'dev' });
    repo.bind({ channel: 'qq', chatId: 'openid_vip', botId: 'data' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('qq', 'openid_vip')?.id).toBe('data');
    expect(router.resolve('qq', 'openid_other')?.id).toBe('dev');
  });

  it('treats a missing chat or channel as a miss', () => {
    const repo = new BotRepository(openMemoryDb());
    const findSpy = vi.spyOn(repo, 'findBinding');
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.resolve('feishu', undefined)).toBeUndefined();
    expect(router.resolve(undefined, 'oc_123')).toBeUndefined();
    expect(findSpy).not.toHaveBeenCalled();
  });

  it('reports a binding whose bot row is gone as a miss, with a warning', () => {
    const db = openMemoryDb();
    const repo = new BotRepository(db);
    seedBot(repo, 'dev');
    repo.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    // A config edit removed the bot; the binding outlived it (§5.1 keeps rows).
    db.prepare('PRAGMA foreign_keys = OFF').run();
    db.prepare('DELETE FROM bots WHERE id = ?').run('dev');

    const logger = makeLogger();
    const router = new BotRouter({ botRepository: repo, logger: asLogger(logger) });

    expect(router.resolve('feishu', 'oc_123')).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ botId: 'dev' }),
      expect.stringContaining('missing bot'),
    );
  });

  it('turns a repository failure into a miss instead of throwing', () => {
    const logger = makeLogger();
    const broken = {
      findBinding: () => {
        throw new Error('database is closed');
      },
      findById: () => undefined,
      list: () => [],
      bind: () => undefined,
    };
    const router = new BotRouter({
      botRepository: broken as unknown as BotRepository,
      logger: asLogger(logger),
    });

    expect(router.resolve('feishu', 'oc_123')).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'feishu', chatId: 'oc_123' }),
      expect.stringContaining('using the default agent'),
    );
  });
});

describe('BotRouter.list / bind', () => {
  it('lists every bot ordered by id', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'zeta');
    seedBot(repo, 'alpha');
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.list().map((bot) => bot.id)).toEqual(['alpha', 'zeta']);
  });

  it('returns an empty list (not a throw) when the table is unreachable', () => {
    const logger = makeLogger();
    const router = new BotRouter({
      botRepository: {
        list: () => {
          throw new Error('no such table: bots');
        },
      } as unknown as BotRepository,
      logger: asLogger(logger),
    });

    expect(router.list()).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('rebinds a chat to a known bot (/bot switch)', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'dev');
    seedBot(repo, 'data');
    repo.bind({ channel: 'feishu', chatId: 'oc_123', botId: 'dev' });
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.bind('feishu', 'oc_123', 'data')?.id).toBe('data');
    expect(router.resolve('feishu', 'oc_123')?.id).toBe('data');
  });

  it('refuses an unknown bot id and writes nothing', () => {
    const repo = new BotRepository(openMemoryDb());
    seedBot(repo, 'dev');
    const router = new BotRouter({ botRepository: repo, logger: asLogger(makeLogger()) });

    expect(router.bind('feishu', 'oc_123', 'nope')).toBeUndefined();
    expect(router.resolve('feishu', 'oc_123')).toBeUndefined();
  });
});

describe('resolveBotMemoryScope', () => {
  it('splits `bot:<id>` into the retriever’s two access fields', () => {
    expect(resolveBotMemoryScope('bot:dev')).toEqual({ scope: 'bot', scopeKey: 'dev' });
  });

  it('treats a scope with no separator as a plain scope filter', () => {
    expect(resolveBotMemoryScope('global')).toEqual({ scope: 'global' });
  });

  it('splits on the first separator only, so a key may contain one', () => {
    expect(resolveBotMemoryScope('bot:team:dev')).toEqual({ scope: 'bot', scopeKey: 'team:dev' });
  });
});
