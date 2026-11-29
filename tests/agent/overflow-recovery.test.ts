import { describe, it, expect, vi } from 'vitest';

/**
 * Context overflow recovery rewrites `agent.state.messages` into
 * `[summary, ...recent]`. `persistMessages` walks that transcript with a
 * "already persisted" counter, so a rewritten (shorter) transcript leaves the
 * counter past the end — the state the duplicate-transcript bug came from: the
 * counter wrapped to 0 and the whole surviving conversation was written again as
 * fresh rows, so every earlier tool call showed up a second time at the end of
 * the turn.
 *
 * These tests pin the contract that makes the counter safe: the pre-compaction
 * transcript is flushed BEFORE it is dropped, and the counter is re-based onto
 * the compacted transcript right after it is installed.
 */

const summaryMessage = {
  role: 'user',
  content: [{ type: 'text', text: '[Context Compression — Earlier Conversation Summary]' }],
  timestamp: 1_700_000_000_000,
};

vi.mock('../../src/agent/compress', () => ({
  compressContext: vi.fn(async () => ({
    summaryMessage,
    compressedIndex: 3,
  })),
}));

const { recoverFromOverflow } = await import('../../src/agent/overflow-recovery');

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function user(text: string, ts: number) {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: ts };
}

function assistant(text: string, ts: number) {
  return { role: 'assistant', content: [{ type: 'text', text }], timestamp: ts };
}

/** A context-overflow failure as the provider reports it. */
function overflowFailure() {
  return {
    role: 'assistant',
    content: [],
    stopReason: 'error',
    errorMessage: 'prompt is too long: 210000 tokens > 200000 maximum',
    usage: { input: 210_000, output: 0, cacheRead: 0, cacheWrite: 0 },
    timestamp: 1_700_000_009_000,
  };
}

const compressCfg = {
  contextWindow: 200_000,
  mainModelRef: 'test/model',
  globalFallbackRefs: [],
  apiKeys: {},
  baseUrls: {},
};

describe('recoverFromOverflow state rebuild', () => {
  it('flushes the pre-compaction transcript, then re-bases the persist counter', async () => {
    const order: string[] = [];
    const transcript = [
      user('q1', 1),
      assistant('a1', 2),
      user('q2', 3),
      assistant('a2', 4),
      user('q3', 5),
      assistant('a3', 6),
    ];
    const agent = {
      state: { messages: [...transcript, overflowFailure()] },
      continue: vi.fn(async () => {
        agent.state.messages.push(assistant('retried answer', 10));
      }),
    };

    let counter = 0;
    const result = await recoverFromOverflow({
      agent: agent as never,
      sessionId: 's1',
      compressCfg,
      logger: makeLogger() as never,
      onBeforeCompact: async () => {
        order.push(`flush:${agent.state.messages.length}`);
        counter = agent.state.messages.length;
      },
      onStateRebuilt: (persistableCount) => {
        order.push(`rebase:${persistableCount}`);
        counter = persistableCount;
      },
      onRetryPersist: async () => {
        order.push('retry-persist');
      },
    });

    expect(result).toBe(true);
    // The overflow message is dropped from state before the flush, so it is
    // never written as a row.
    expect(order).toEqual(['flush:6', 'rebase:4', 'retry-persist']);
    // [summary, ...3 kept messages] → 4 persistable entries, so the counter
    // points at the end of the compacted transcript and only the retry's own
    // message is written afterwards.
    expect(counter).toBe(4);
    expect(agent.state.messages).toHaveLength(5);
    expect(agent.state.messages[0]).toBe(summaryMessage);
    expect(counter).toBe(agent.state.messages.length - 1);
  });

  it('re-bases the counter even when the retry itself fails', async () => {
    // A failed retry still leaves the compacted state behind, and the normal
    // turn-end persist then walks it.
    let counter = 0;
    const agent = {
      state: {
        messages: [
          user('q1', 1),
          assistant('a1', 2),
          user('q2', 3),
          assistant('a2', 4),
          overflowFailure(),
        ],
      },
      continue: vi.fn(async () => {
        throw new Error('provider down');
      }),
    };

    const result = await recoverFromOverflow({
      agent: agent as never,
      sessionId: 's2',
      compressCfg,
      logger: makeLogger() as never,
      onBeforeCompact: async () => {},
      onStateRebuilt: (persistableCount) => {
        counter = persistableCount;
      },
      onRetryPersist: async () => {
        throw new Error('must not run after a failed retry');
      },
    });

    expect(result).toBe(false);
    // compressedIndex 3 → kept [assistant('a2')] plus the summary.
    expect(counter).toBe(2);
    expect(counter).toBe(agent.state.messages.length);
  });

  it('does nothing when the failure is not a context overflow', async () => {
    const onBeforeCompact = vi.fn(async () => {});
    const onStateRebuilt = vi.fn();
    const agent = {
      state: {
        messages: [
          user('q1', 1),
          {
            role: 'assistant',
            content: [],
            stopReason: 'error',
            errorMessage: 'rate limit exceeded',
            usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 },
            timestamp: 2,
          },
        ],
      },
      continue: vi.fn(async () => {}),
    };

    const result = await recoverFromOverflow({
      agent: agent as never,
      sessionId: 's3',
      compressCfg,
      logger: makeLogger() as never,
      onBeforeCompact,
      onStateRebuilt,
      onRetryPersist: async () => {},
    });

    expect(result).toBe(false);
    expect(onBeforeCompact).not.toHaveBeenCalled();
    expect(onStateRebuilt).not.toHaveBeenCalled();
  });
});
