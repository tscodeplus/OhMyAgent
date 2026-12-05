import { describe, it, expect, vi } from 'vitest';
import { createTransformContext } from '../../src/agent/context-transform.js';
import { judgeInjectionExclusions } from '../../src/agent/injection-judge.js';
import type { MemoryRetriever, RetrievedMemory } from '../../src/memory/memory-retriever.js';
import { estimateTokensForText } from '../../src/shared/token-estimate.js';
import { makeEngine } from '../judge/decisions-helpers.js';

function makeMessage(role: string, content: string) {
  return { role, content, timestamp: Date.now() };
}

describe('Context transform', () => {
  it('returns a copy of the messages when under the limit', async () => {
    const transform = createTransformContext({ maxMessages: 10 });
    const messages = [
      makeMessage('user', 'hello'),
      makeMessage('assistant', 'hi there'),
      makeMessage('user', 'how are you?'),
    ];

    const result = await transform(messages);

    expect(result).toHaveLength(3);
    expect(result).toEqual(messages);
    // Should not mutate original
    expect(result).not.toBe(messages);
  });

  it('trims messages when over maxMessages limit', async () => {
    const transform = createTransformContext({ maxMessages: 2 });
    const messages = [
      makeMessage('system', 'You are helpful.'),
      makeMessage('user', 'message 1'),
      makeMessage('assistant', 'reply 1'),
      makeMessage('user', 'message 2'),
    ];

    const result = await transform(messages);

    // Keeps system prompt + last 2 non-system messages
    expect(result).toHaveLength(3);
    expect(result[0].content).toBe('You are helpful.');
    expect(result[1].content).toBe('reply 1');
    expect(result[2].content).toBe('message 2');
  });

  it('preserves system prompt when trimming', async () => {
    const transform = createTransformContext({ maxMessages: 1 });
    const messages = [
      makeMessage('system', 'System prompt'),
      makeMessage('user', 'hello'),
      makeMessage('assistant', 'hi'),
    ];

    const result = await transform(messages);

    expect(result).toHaveLength(2);
    expect(result[0].content).toBe('System prompt');
    expect(result[1].content).toBe('hi');
  });

  it('trims without system prompt when none exists', async () => {
    const transform = createTransformContext({ maxMessages: 1 });
    const messages = [
      makeMessage('user', 'first'),
      makeMessage('assistant', 'second'),
      makeMessage('user', 'third'),
    ];

    const result = await transform(messages);

    expect(result).toHaveLength(1);
    expect(result[0].content).toBe('third');
  });

  it('defaults to maxMessages 100 when no options provided', async () => {
    const transform = createTransformContext();
    const messages = Array.from({ length: 50 }, (_, i) => makeMessage('user', `msg ${i}`));

    const result = await transform(messages);

    expect(result).toHaveLength(50);
  });

  it('returns a copy and does not mutate the original', async () => {
    const transform = createTransformContext();
    const messages = [makeMessage('system', 'sys'), makeMessage('user', 'hello')];
    const original = [...messages];

    await transform(messages);

    expect(messages).toEqual(original);
  });
});

/**
 * `memory.inject` (action #2): the judge may EXCLUDE a recalled memory.
 *
 * The point exists because rank fusion's blind spot is "topically similar but
 * irrelevant to this turn", and the only safe direction for a judge on this
 * path is removal: everything it is not confident about stays exactly where the
 * retriever put it. These tests therefore pin the two halves together — what an
 * exclusion may look like (confident, ≤ half, never the `current` pool, rank
 * order preserved) and what every other outcome must be (today's block, byte
 * for byte).
 *
 * The judge is never a network call here: the decision points are driven by the
 * deterministic mock tier (tests/judge/mock.ts) through the real engine, so mode
 * gating, the gray band and the fallback are exercised end to end.
 */

/**
 * Content of the trailing injected message.
 *
 * Per-build context is appended as ONE extra message after the transcript, not
 * spliced into the user's message: the transcript is replayed next turn, so a
 * splice makes the history differ from what was sent and costs the provider's
 * prefix cache every leading message.
 */
function injectedContent(result: any[]): unknown {
  const last = result[result.length - 1];
  return last?.injected === true ? last.content : [];
}

/** The rendered `<memory_context>` block of the injected trailing message. */
function memoryBlock(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (block: any) =>
        block?.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.includes('<memory_context>'),
    )
    .map((block: any) => block.text as string)
    .join('\n');
}

function retrievedMemory(id: string, content: string, pool: string): RetrievedMemory {
  return {
    id,
    content,
    scope: 'agent',
    kind: 'fact',
    score: 0.5,
    createdAt: Date.UTC(2026, 9, 1),
    sourcePool: pool,
  };
}

/** Snapshot-mode retriever: `retrieveGrouped` is the spy the tests count. */
function snapshotRetriever(memories: RetrievedMemory[]): {
  retriever: MemoryRetriever;
  retrieveGrouped: ReturnType<typeof vi.fn>;
} {
  const retrieveGrouped = vi.fn(async () => memories);
  return {
    retriever: { retrieveGrouped, retrieve: async () => [] } as unknown as MemoryRetriever,
    retrieveGrouped,
  };
}

const QUICK_SORT_TS = '写一个 TypeScript 的快速排序函数，带注释';
const QUICK_SORT_PY = '写一个 Python 的快速排序函数，带注释';

const STYLE_MEMORY = '偏好简洁回复，不要长篇大论';
const TOOLING_MEMORY = '这个项目用 pnpm，不要用 npm install';
const OLD_TASK_MEMORY = '上周排查过飞书机器人重复推送的问题';

describe('memory.inject gate envelope', () => {
  const candidate = (id: string, pool?: string) => ({ id, pool, digest: `${id} 的摘要` });

  it('asks nothing when a single candidate is all there is', async () => {
    let asked = 0;
    const result = await judgeInjectionExclusions({
      request: QUICK_SORT_TS,
      candidates: [candidate('a', 'shared')],
      classify: async () => {
        asked += 1;
        return { excludeIds: ['a'] };
      },
    });

    // floor(1/2) = 0: a one-item lane can never be emptied, so the call is not
    // worth making.
    expect(asked).toBe(0);
    expect(result).toEqual({ excludedIds: [], answered: false });
  });

  it('excludes exactly the flagged candidate and passes the rest in rank order', async () => {
    let received: string[] = [];
    const result = await judgeInjectionExclusions({
      request: QUICK_SORT_TS,
      candidates: [candidate('a', 'shared'), candidate('b', 'shared'), candidate('c', 'other')],
      classify: async ({ candidates: judged, signal }) => {
        expect(signal.aborted).toBe(false);
        received = judged.map((entry) => entry.id);
        return { excludeIds: ['b'] };
      },
    });

    expect(received).toEqual(['a', 'b', 'c']);
    expect(result).toEqual({ excludedIds: ['b'], answered: true });
  });

  it('never drops more than half of the judged candidates', async () => {
    const result = await judgeInjectionExclusions({
      request: QUICK_SORT_TS,
      candidates: [candidate('a'), candidate('b'), candidate('c'), candidate('d')],
      classify: async () => ({ excludeIds: ['a', 'b', 'c', 'd'] }),
    });

    // floor(4/2) = 2 — and the two dropped are the best-ranked flagged ones,
    // which is the case this point exists for; the tail keeps the block half
    // full instead of empty.
    expect(result.excludedIds).toEqual(['a', 'b']);
  });

  it('never judges the current pool and leaves it out of the cap', async () => {
    let received: string[] = [];
    const result = await judgeInjectionExclusions({
      request: '继续，把第 3 点再展开',
      candidates: [
        candidate('current-1', 'current'),
        candidate('shared-1', 'shared'),
        candidate('other-1', 'other'),
      ],
      classify: async ({ candidates: judged }) => {
        received = judged.map((entry) => entry.id);
        return { excludeIds: ['current-1', 'shared-1', 'other-1'] };
      },
    });

    expect(received).toEqual(['shared-1', 'other-1']);
    // floor(2/2) = 1: the cap counts the judged candidates only, and the
    // session-current memory is never among them.
    expect(result.excludedIds).toEqual(['shared-1']);
  });

  it('keeps every candidate when the classifier throws', async () => {
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const result = await judgeInjectionExclusions({
      request: QUICK_SORT_TS,
      candidates: [candidate('a'), candidate('b')],
      classify: async () => {
        throw new Error('judge backend down');
      },
      logger,
    });

    expect(result).toEqual({ excludedIds: [], answered: false });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('keeps every candidate — and aborts the call — when the budget expires', async () => {
    let signal: AbortSignal | undefined;
    const started = Date.now();
    const result = await judgeInjectionExclusions({
      request: QUICK_SORT_TS,
      candidates: [candidate('a'), candidate('b')],
      budgetMs: 5,
      classify: ({ signal: provided }) => {
        signal = provided;
        return new Promise(() => {});
      },
    });

    expect(result).toEqual({ excludedIds: [], answered: false });
    expect(signal?.aborted).toBe(true);
    // The default is 800 ms; a stuck judge must not hold the turn for it when a
    // caller passes its own budget, and the gate itself must not wait at all.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('keeps every candidate when the classifier answers nothing', async () => {
    const result = await judgeInjectionExclusions({
      request: QUICK_SORT_TS,
      candidates: [candidate('a'), candidate('b')],
      classify: async () => ({ excludeIds: [] }),
    });

    expect(result).toEqual({ excludedIds: [], answered: true });
  });
});

describe('memory.inject through the context transform', () => {
  it('renders the pre-judge block byte for byte when the judge is absent or off', async () => {
    const memories = [
      retrievedMemory('mem-style', STYLE_MEMORY, 'shared'),
      retrievedMemory('mem-tooling', TOOLING_MEMORY, 'other'),
    ];
    const baseline = await createTransformContext({
      maxMessages: 5,
      sessionKey: 'inject-judge-baseline',
      agentId: 'agent-judge',
      memoryRetriever: snapshotRetriever(memories).retriever,
    })([{ role: 'user', content: QUICK_SORT_TS }]);

    const { engine, calls } = makeEngine('off');
    const judged = await createTransformContext({
      maxMessages: 5,
      sessionKey: 'inject-judge-off',
      agentId: 'agent-judge',
      memoryRetriever: snapshotRetriever(memories).retriever,
      judgeGet: () => engine,
    })([{ role: 'user', content: QUICK_SORT_TS }]);

    expect(memoryBlock(injectedContent(baseline))).toContain(STYLE_MEMORY);
    expect(memoryBlock(injectedContent(judged))).toBe(memoryBlock(injectedContent(baseline)));
    // `off` never asks: no judge call, no ledger line.
    expect(calls).toHaveLength(0);
  });

  it('drops the confidently unrelated memory and keeps the others in rank order', async () => {
    const memories = [
      retrievedMemory('mem-old', OLD_TASK_MEMORY, 'shared'),
      retrievedMemory('mem-style', STYLE_MEMORY, 'shared'),
      retrievedMemory('mem-tooling', TOOLING_MEMORY, 'other'),
    ];
    const { engine } = makeEngine('active', {
      answers: {
        m1: { type: 'noul', probability: 0.95 },
        m2: { type: 'noul', probability: 0.05 },
        m3: { type: 'noul', probability: 0.1 },
      },
    });

    const result = await createTransformContext({
      maxMessages: 5,
      sessionKey: 'inject-judge-exclude',
      agentId: 'agent-judge',
      memoryRetriever: snapshotRetriever(memories).retriever,
      judgeGet: () => engine,
    })([{ role: 'user', content: QUICK_SORT_TS }]);

    const block = memoryBlock(injectedContent(result));
    expect(block).not.toContain(OLD_TASK_MEMORY);
    expect(block).toContain(STYLE_MEMORY);
    expect(block).toContain(TOOLING_MEMORY);
    // Injection order stays rank order.
    expect(block.indexOf(STYLE_MEMORY)).toBeLessThan(block.indexOf(TOOLING_MEMORY));
  });

  it('keeps every memory when the answers land in the gray band', async () => {
    const memories = [
      retrievedMemory('mem-old', OLD_TASK_MEMORY, 'shared'),
      retrievedMemory('mem-style', STYLE_MEMORY, 'shared'),
    ];
    const { engine } = makeEngine('active', {
      answers: {
        m1: { type: 'noul', probability: 0.5 },
        m2: { type: 'noul', probability: 0.5 },
      },
    });

    const result = await createTransformContext({
      maxMessages: 5,
      sessionKey: 'inject-judge-gray',
      agentId: 'agent-judge',
      memoryRetriever: snapshotRetriever(memories).retriever,
      judgeGet: () => engine,
    })([{ role: 'user', content: QUICK_SORT_TS }]);

    const block = memoryBlock(injectedContent(result));
    expect(block).toContain(OLD_TASK_MEMORY);
    expect(block).toContain(STYLE_MEMORY);
  });

  it('keeps every memory when the judge hangs past the 3 s budget', async () => {
    const memories = [
      retrievedMemory('mem-old', OLD_TASK_MEMORY, 'shared'),
      retrievedMemory('mem-style', STYLE_MEMORY, 'shared'),
    ];
    // The tier never answers on its own; only the gate's budget ends the wait
    // (the engine's own timeout is 4 s), and the abort has to reach the tier —
    // if it did not, this build would sit here for the engine timeout instead.
    const { engine, calls } = makeEngine('active', { hangUntilAbort: true });
    const started = Date.now();

    const result = await createTransformContext({
      maxMessages: 5,
      sessionKey: 'inject-judge-budget',
      agentId: 'agent-judge',
      memoryRetriever: snapshotRetriever(memories).retriever,
      judgeGet: () => engine,
    })([{ role: 'user', content: QUICK_SORT_TS }]);

    const block = memoryBlock(injectedContent(result));
    expect(block).toContain(OLD_TASK_MEMORY);
    expect(block).toContain(STYLE_MEMORY);
    expect(calls).toHaveLength(1);
    // The gate budget (3 s, measured median ~0.9 s) ends the wait well before
    // the engine's own 4 s timeout.
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('keeps every memory when the judge accessor throws, and still completes the turn', async () => {
    const memories = [
      retrievedMemory('mem-old', OLD_TASK_MEMORY, 'shared'),
      retrievedMemory('mem-style', STYLE_MEMORY, 'shared'),
    ];
    const logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn() };

    const result = await createTransformContext({
      maxMessages: 5,
      sessionKey: 'inject-judge-throws',
      agentId: 'agent-judge',
      memoryRetriever: snapshotRetriever(memories).retriever,
      judgeGet: () => {
        throw new Error('engine unavailable');
      },
      logger,
    })([{ role: 'user', content: QUICK_SORT_TS }]);

    const block = memoryBlock(injectedContent(result));
    expect(block).toContain(OLD_TASK_MEMORY);
    expect(block).toContain(STYLE_MEMORY);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('still honours the token cap after a memory is removed', async () => {
    const long = (label: string) => `${label}：${'项目约定与排查记录 '.repeat(40)}`;
    const memories = [
      retrievedMemory('mem-old', long('旧任务'), 'shared'),
      retrievedMemory('mem-style', long('回复风格'), 'shared'),
      retrievedMemory('mem-tooling', long('工具约定'), 'other'),
    ];
    // What one memory block costs, measured with the same estimator the
    // transform uses.
    const singleTokens = Math.ceil(
      estimateTokensForText(
        memoryBlock(
          injectedContent(
            await createTransformContext({
              maxMessages: 5,
              sessionKey: 'inject-judge-cap-measure',
              agentId: 'agent-judge',
              injectionBudget: { totalTokens: 10_000 },
              memoryRetriever: snapshotRetriever([memories[1]!]).retriever,
            })([{ role: 'user', content: QUICK_SORT_TS }]),
          ),
        ),
      ),
    );

    const { engine } = makeEngine('active', {
      answers: {
        m1: { type: 'noul', probability: 0.95 },
        m2: { type: 'noul', probability: 0.05 },
        m3: { type: 'noul', probability: 0.1 },
      },
    });
    const result = await createTransformContext({
      maxMessages: 5,
      sessionKey: 'inject-judge-cap',
      agentId: 'agent-judge',
      injectionBudget: { totalTokens: singleTokens },
      memoryRetriever: snapshotRetriever(memories).retriever,
      judgeGet: () => engine,
    })([{ role: 'user', content: QUICK_SORT_TS }]);

    const block = memoryBlock(injectedContent(result));
    // Removal happens before allocation, so the pool measures what actually
    // reaches the prompt — and it still holds.
    expect(estimateTokensForText(block)).toBeLessThanOrEqual(singleTokens);
    expect(block).toContain('回复风格');
    expect(block).not.toContain('旧任务');
  });

  it('judges each turn separately even when snapshot retrieval is cached', async () => {
    const memories = [
      retrievedMemory('mem-old', OLD_TASK_MEMORY, 'shared'),
      retrievedMemory('mem-style', STYLE_MEMORY, 'shared'),
    ];
    // The mock reads the answer table at call time, so flipping `m1` between
    // turns is how a real judge answers differently for a new request.
    const answers: Record<string, { type: 'noul'; probability: number }> = {
      m1: { type: 'noul', probability: 0.95 },
      m2: { type: 'noul', probability: 0.05 },
    };
    const { engine, calls } = makeEngine('active', { answers });
    const { retriever, retrieveGrouped } = snapshotRetriever(memories);
    const transform = createTransformContext({
      maxMessages: 5,
      sessionKey: 'inject-judge-per-turn',
      agentId: 'agent-judge',
      memoryRetriever: retriever,
      judgeGet: () => engine,
    });

    const first = await transform([{ role: 'user', content: QUICK_SORT_TS }]);
    expect(memoryBlock(injectedContent(first))).not.toContain(OLD_TASK_MEMORY);

    answers.m1 = { type: 'noul', probability: 0.05 };
    const second = await transform([{ role: 'user', content: QUICK_SORT_PY }]);

    // Same cached snapshot, different turn: the exclusion must not freeze.
    expect(memoryBlock(injectedContent(second))).toContain(OLD_TASK_MEMORY);
    expect(retrieveGrouped).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);

    // …while a rebuild of the same turn reuses the verdict instead of paying
    // for a second judge call (a tool-using turn builds several prompts).
    await transform([{ role: 'user', content: QUICK_SORT_PY }]);
    expect(calls).toHaveLength(2);
  });
});
