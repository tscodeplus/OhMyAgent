/**
 * MemorySummarizer — chat-slot scope keys and `memory_sources` provenance.
 *
 * 1. Durable user attributes must scope to the session's `chat_id` (the
 *    conversation slot that `/new` rotation does not change), not the
 *    transcript id; without a session row the raw session key is kept.
 * 2. Every memory a summarization run writes must carry provenance: one
 *    `memory_sources` row per window message, `source='pipeline'`.
 */

import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { SessionRepository } from '../../src/memory/repositories/session-repository';
import { MessageRepository } from '../../src/memory/repositories/message-repository';
import { EpisodeRepository } from '../../src/memory/repositories/episode-repository';
import { MemoryRepository } from '../../src/memory/repositories/memory-repository';
import { MemoryWriter } from '../../src/memory/memory-writer';
import { EmbeddingRepository } from '../../src/memory/repositories/embedding-repository';
import { MemorySummarizer } from '../../src/memory/memory-summarizer';

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  child() {
    return logger;
  },
} as never;

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

function buildSummarizer(db: Database.Database) {
  const sessionRepo = new SessionRepository(db);
  const messageRepo = new MessageRepository(db);
  const episodeRepo = new EpisodeRepository(db);
  const memoryRepo = new MemoryRepository(db);
  const writer = new MemoryWriter({
    memoryRepository: memoryRepo,
    embeddingRepository: new EmbeddingRepository(db),
    embeddingClient: { isConfigured: () => false, model: 'test' } as never,
    embeddingCacheRepo: { get: () => undefined, set: () => {} } as never,
    db,
  });
  const summarizer = new MemorySummarizer(
    messageRepo,
    episodeRepo,
    memoryRepo,
    writer,
    logger,
    // No modelRef → the rule-based path, which still writes the summary.
    undefined,
    undefined,
    undefined,
    sessionRepo,
  );
  return { sessionRepo, messageRepo, memoryRepo, summarizer };
}

describe('MemorySummarizer scope + provenance', () => {
  it('resolves the durable-attribute scope to the session chat slot', () => {
    const db = openDatabase(':memory:');
    closers.push(() => db.close());
    const { sessionRepo, summarizer } = buildSummarizer(db);
    sessionRepo.create({
      id: 'webui:proj~2',
      chat_id: 'webui:proj',
      user_id: 'u',
      channel: 'webui',
    });

    const chatScopeKey = (
      summarizer as unknown as { chatScopeKey: (key: string) => string }
    ).chatScopeKey.bind(summarizer);
    expect(chatScopeKey('webui:proj~2')).toBe('webui:proj');
    // Unknown session → the raw key (IM transports: the session id IS the chat).
    expect(chatScopeKey('qq:c2c:friend')).toBe('qq:c2c:friend');
  });

  it('writes memory_sources rows for the rule-based summary window', async () => {
    const db = openDatabase(':memory:');
    closers.push(() => db.close());
    const { sessionRepo, messageRepo, memoryRepo, summarizer } = buildSummarizer(db);
    sessionRepo.create({
      id: 'oc_chat_1',
      chat_id: 'oc_chat_1',
      user_id: 'u',
      channel: 'feishu',
    });
    for (let i = 0; i < 4; i++) {
      messageRepo.create({
        id: `msg-${i}`,
        session_id: 'oc_chat_1',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `message ${i}`,
      });
    }

    await summarizer.summarizeSession('oc_chat_1', { channel: 'feishu', maxMessages: 10 });

    const summary = memoryRepo
      .findByScopeKind('session', 'summary')
      .find((m) => m.scope_key === 'oc_chat_1');
    expect(summary).toBeDefined();

    const sources = db
      .prepare('SELECT message_id, source FROM memory_sources WHERE memory_id = ?')
      .all(summary!.id) as Array<{ message_id: string; source: string }>;
    expect(sources.length).toBe(4);
    expect(new Set(sources.map((s) => s.message_id))).toEqual(
      new Set(['msg-0', 'msg-1', 'msg-2', 'msg-3']),
    );
    expect(sources.every((s) => s.source === 'pipeline')).toBe(true);
  });
});
