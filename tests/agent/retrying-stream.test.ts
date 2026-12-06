import { describe, it, expect, vi } from 'vitest';
import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai';
import { AssistantMessageEventStream } from '../../src/pi-mono/ai/utils/event-stream.js';
import { createRetryingStreamFn } from '../../src/agent/retrying-stream.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'test',
    model: 'test-model',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeStream(events: AssistantMessageEvent[]): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();
  for (const event of events) stream.push(event);
  const terminal = [...events]
    .reverse()
    .find((event) => event.type === 'done' || event.type === 'error');
  if (!terminal) throw new Error('Expected a terminal stream event');
  stream.end(terminal.type === 'done' ? terminal.message : terminal.error);
  return stream;
}

const model = { id: 'test-model', provider: 'test', api: 'openai-completions' } as any;
const context = { systemPrompt: '', messages: [], tools: [] } as any;

function startEvent(): AssistantMessageEvent {
  return { type: 'start', partial: makeMessage() };
}

function deltaEvent(text: string): AssistantMessageEvent {
  return {
    type: 'text_delta',
    contentIndex: 0,
    delta: text,
    partial: makeMessage({ content: [{ type: 'text', text }] }),
  };
}

function doneEvent(): AssistantMessageEvent {
  return {
    type: 'done',
    reason: 'stop',
    message: makeMessage({ content: [{ type: 'text', text: 'ok' }] }),
  };
}

function errorEvent(errorMessage: string): AssistantMessageEvent {
  return {
    type: 'error',
    reason: 'error',
    error: makeMessage({
      stopReason: 'error',
      errorMessage,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    }),
  };
}

async function collect(wrapped: ReturnType<ReturnType<typeof createRetryingStreamFn>>) {
  const stream = await wrapped;
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createRetryingStreamFn', () => {
  it('passes successful streams through unchanged', async () => {
    const base = vi.fn().mockReturnValue(makeStream([startEvent(), deltaEvent('hi'), doneEvent()]));
    const wrapped = createRetryingStreamFn(base, { maxRetries: 2, baseDelayMs: 1 })(
      model,
      context,
      {},
    );

    const { events, result } = await collect(wrapped);

    expect(base).toHaveBeenCalledTimes(1);
    expect(events.map((e) => e.type)).toEqual(['start', 'text_delta', 'done']);
    expect(result.stopReason).toBe('stop');
  });

  it('retries a transient mid-stream error and succeeds on the second attempt', async () => {
    const base = vi
      .fn()
      .mockReturnValueOnce(
        makeStream([startEvent(), deltaEvent('partial '), errorEvent('fetch failed')]),
      )
      .mockReturnValueOnce(makeStream([startEvent(), deltaEvent('full'), doneEvent()]));
    const wrapped = createRetryingStreamFn(base, { maxRetries: 2, baseDelayMs: 1 })(
      model,
      context,
      {},
    );

    const { events, result } = await collect(wrapped);

    expect(base).toHaveBeenCalledTimes(2);
    // 'start' is forwarded once; retried attempt re-emits it internally but
    // the wrapper drops the duplicate. Partial deltas may repeat.
    expect(events.filter((e) => e.type === 'start')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'text_delta').map((e) => (e as any).delta)).toEqual([
      'partial ',
      'full',
    ]);
    expect(events.at(-1)?.type).toBe('done');
    expect(result.stopReason).toBe('stop');
  });

  it('does not retry non-transient errors (quota/billing)', async () => {
    const base = vi
      .fn()
      .mockReturnValue(makeStream([startEvent(), errorEvent('insufficient_quota')]));
    const wrapped = createRetryingStreamFn(base, { maxRetries: 3, baseDelayMs: 1 })(
      model,
      context,
      {},
    );

    const { events, result } = await collect(wrapped);

    expect(base).toHaveBeenCalledTimes(1);
    expect(events.at(-1)?.type).toBe('error');
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toContain('insufficient_quota');
  });

  it('gives up after exhausting retries and surfaces the last error', async () => {
    const errorStream = () => makeStream([startEvent(), errorEvent('connection refused')]);
    const base = vi
      .fn()
      .mockReturnValueOnce(errorStream())
      .mockReturnValueOnce(errorStream())
      .mockReturnValueOnce(errorStream());
    const wrapped = createRetryingStreamFn(base, { maxRetries: 2, baseDelayMs: 1 })(
      model,
      context,
      {},
    );

    const { events, result } = await collect(wrapped);

    expect(base).toHaveBeenCalledTimes(3); // initial + 2 retries
    expect(events.at(-1)?.type).toBe('error');
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toContain('connection refused');
  });

  it('does not retry aborted streams', async () => {
    const base = vi
      .fn()
      .mockReturnValue(makeStream([startEvent(), errorEvent('Request was aborted')]));
    const wrapped = createRetryingStreamFn(base, { maxRetries: 2, baseDelayMs: 1 })(
      model,
      context,
      {},
    );

    const { result } = await collect(wrapped);

    expect(base).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe('error');
  });

  it('invokes onStreamRetry before each retry backoff and forwards attempt counters', async () => {
    const errorStream = () => makeStream([startEvent(), errorEvent('503 service unavailable')]);
    const base = vi.fn().mockReturnValue(errorStream());
    const onStreamRetry = vi.fn().mockResolvedValue(undefined);
    const wrapped = createRetryingStreamFn(base, { maxRetries: 2, baseDelayMs: 1 })(
      model,
      context,
      { onStreamRetry } as any,
    );

    const { events, result } = await collect(wrapped);

    expect(base).toHaveBeenCalledTimes(3); // initial + 2 retries
    expect(result.stopReason).toBe('error');
    // One callback per retry (not per attempt), with 1-based attempt numbers.
    expect(onStreamRetry).toHaveBeenCalledTimes(2);
    expect(onStreamRetry).toHaveBeenNthCalledWith(1, {
      provider: model.provider,
      model: model.id,
      attempt: 1,
      maxRetries: 2,
      delayMs: 1,
      errorMessage: '503 service unavailable',
    });
    expect(onStreamRetry).toHaveBeenNthCalledWith(2, expect.objectContaining({ attempt: 2 }));
    // The callback must not leak any events into the stream — consumers only
    // see the protocol events (start forwarded once + terminal error).
    expect(events.filter((e) => e.type === 'start')).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('error');
  });

  it('does not invoke onStreamRetry for non-retryable failures', async () => {
    const base = vi
      .fn()
      .mockReturnValue(makeStream([startEvent(), errorEvent('insufficient_quota')]));
    const onStreamRetry = vi.fn().mockResolvedValue(undefined);
    const wrapped = createRetryingStreamFn(base, { maxRetries: 2, baseDelayMs: 1 })(
      model,
      context,
      { onStreamRetry } as any,
    );

    await collect(wrapped);

    expect(base).toHaveBeenCalledTimes(1);
    expect(onStreamRetry).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Mid-stream idle timeout
// ---------------------------------------------------------------------------

/** A stream that emits the given events and then goes silent forever. */
function makeStallingStream(events: AssistantMessageEvent[]): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();
  for (const event of events) stream.push(event);
  return stream; // never end()ed — the provider stalled
}

describe('createRetryingStreamFn — idle timeout', () => {
  it('retries an attempt that goes silent after the first byte', async () => {
    const base = vi
      .fn()
      .mockReturnValueOnce(makeStallingStream([startEvent(), deltaEvent('partial ')]))
      .mockReturnValueOnce(makeStream([startEvent(), deltaEvent('full'), doneEvent()]));
    const wrapped = createRetryingStreamFn(base, {
      maxRetries: 2,
      baseDelayMs: 1,
      idleTimeoutMs: 20,
    })(model, context, {});

    const { events, result } = await collect(wrapped);

    expect(base).toHaveBeenCalledTimes(2);
    expect(result.stopReason).toBe('stop');
    expect(events.at(-1)?.type).toBe('done');
    // 'start' still forwarded exactly once across attempts.
    expect(events.filter((e) => e.type === 'start')).toHaveLength(1);
  });

  it('keeps a stream that is slow but never silent alive', async () => {
    const stream = new AssistantMessageEventStream();
    const wrapped = createRetryingStreamFn(() => stream, {
      maxRetries: 1,
      baseDelayMs: 1,
      // 12x headroom over the 25ms gaps on purpose: with a 30ms cap and 15ms
      // gaps (2x) a single delayed timer under parallel load aborted the stream
      // and turned this into an intermittent failure. What the test asserts is
      // the *ratio* — deltas arriving under the cap keep the attempt alive.
      idleTimeoutMs: 300,
    })(model, context, {});

    const consuming = collect(wrapped);
    stream.push(startEvent());
    await new Promise((resolve) => setTimeout(resolve, 25));
    stream.push(deltaEvent('a'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    stream.push(deltaEvent('b'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    stream.push(doneEvent());
    stream.end(makeMessage({ content: [{ type: 'text', text: 'ok' }] }));

    const { events, result } = await consuming;

    expect(result.stopReason).toBe('stop');
    expect(events.map((e) => e.type)).toEqual(['start', 'text_delta', 'text_delta', 'done']);
  });

  it('reports a retryable idle error when every attempt stalls', async () => {
    const base = vi
      .fn()
      .mockImplementation(() => makeStallingStream([startEvent(), deltaEvent('partial ')]));
    const onStreamRetry = vi.fn().mockResolvedValue(undefined);
    const wrapped = createRetryingStreamFn(base, {
      maxRetries: 1,
      baseDelayMs: 1,
      idleTimeoutMs: 20,
    })(model, context, { onStreamRetry } as any);

    const { events, result } = await collect(wrapped);

    expect(base).toHaveBeenCalledTimes(2); // initial + 1 retry
    expect(onStreamRetry).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toMatch(/timed out/i);
    expect(events.at(-1)?.type).toBe('error');
  });

  it('is disabled by default (no idle timeout without an explicit option)', async () => {
    const stalling = makeStallingStream([startEvent()]);
    const base = vi.fn().mockReturnValue(stalling);
    const wrapped = createRetryingStreamFn(base, { maxRetries: 2, baseDelayMs: 1 })(
      model,
      context,
      {},
    );

    const consuming = collect(wrapped);
    // 60ms of silence with no idle timeout configured: still the same attempt.
    await new Promise((resolve) => setTimeout(resolve, 60));
    stalling.push(doneEvent());
    stalling.end(makeMessage({ content: [{ type: 'text', text: 'ok' }] }));

    const { result } = await consuming;
    expect(base).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe('stop');
  });
});
