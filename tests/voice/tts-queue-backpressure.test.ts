import { describe, expect, it, vi } from 'vitest';
import type {
  TTSProvider,
  TTSStream,
  TTSStreamOptions,
} from '../../src/media-providers/tts/types.js';
import { TtsQueue } from '../../src/voice/tts-queue.js';
import type { VoiceServerMessage } from '../../src/voice/types.js';

class InstantTtsProvider implements TTSProvider {
  id = 'instant-tts';
  readonly cancelSpies: Array<ReturnType<typeof vi.fn>> = [];

  async synthesizeStream(text: AsyncIterable<string>, _opts: TTSStreamOptions): Promise<TTSStream> {
    let full = '';
    for await (const part of text) full += part;
    let canceled = false;
    const cancel = vi.fn(() => {
      canceled = true;
    });
    this.cancelSpies.push(cancel);
    const chunks: AsyncIterable<Buffer> = {
      async *[Symbol.asyncIterator]() {
        if (canceled) return;
        yield Buffer.from(`audio:${full}`);
      },
    };
    return { chunks, cancel };
  }
}

function makeQueue(
  provider: TTSProvider,
  overrides: Partial<ConstructorParameters<typeof TtsQueue>[0]> = {},
) {
  const json: VoiceServerMessage[] = [];
  const binary: Buffer[] = [];
  let buffered = 0;
  const errors: unknown[] = [];
  const queue = new TtsQueue({
    provider,
    sendJson: (msg) => json.push(msg),
    sendBinary: (chunk) => binary.push(chunk),
    getBufferedAmount: () => buffered,
    voice: 'test-voice',
    sampleRate: 24000,
    onError: (err) => errors.push(err),
    ...overrides,
  });
  return {
    queue,
    json,
    binary,
    errors,
    setBuffered: (bytes: number) => {
      buffered = bytes;
    },
  };
}

describe('TtsQueue paused backpressure budget', () => {
  it('drops and flushes a segment when playback stays paused past maxBackpressureWaitMs', async () => {
    const provider = new InstantTtsProvider();
    const ctx = makeQueue(provider, {
      pollIntervalMs: 5,
      maxBackpressureWaitMs: 40,
    });
    ctx.queue.setPlaybackPaused(true);
    ctx.queue.enqueue({ kind: 'answer', text: '暂停超时', segmentId: 'paused-1' });
    await ctx.queue.drain();

    expect(ctx.binary).toHaveLength(0);
    expect(provider.cancelSpies[0]).toHaveBeenCalled();
    expect(ctx.json).toContainEqual({ type: 'audio.flush', segmentId: 'paused-1' });
    expect(ctx.json).not.toContainEqual({ type: 'audio.end', segmentId: 'paused-1' });
    expect(ctx.queue.isActive()).toBe(false);
  });

  it('still delivers audio when playback resumes within the paused budget', async () => {
    const provider = new InstantTtsProvider();
    const ctx = makeQueue(provider, {
      pollIntervalMs: 5,
      maxBackpressureWaitMs: 500,
    });
    ctx.queue.setPlaybackPaused(true);
    ctx.queue.enqueue({ kind: 'answer', text: '恢复播放', segmentId: 'paused-2' });
    setTimeout(() => ctx.queue.setPlaybackPaused(false), 25);
    await ctx.queue.drain();

    expect(ctx.binary.map((chunk) => chunk.toString())).toEqual(['audio:恢复播放']);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'paused-2' });
    expect(ctx.json.some((msg) => msg.type === 'audio.flush')).toBe(false);
  });

  it('never drops a segment for a healthy lookahead pause, only for a stalled context', async () => {
    const provider = new InstantTtsProvider();
    const ctx = makeQueue(provider, {
      pollIntervalMs: 5,
      maxBackpressureWaitMs: 20,
    });
    ctx.queue.setPlaybackPaused(true, { segmentId: 'look-1', reason: 'lookahead' });
    ctx.queue.enqueue({ kind: 'answer', text: '前瞻缓冲', segmentId: 'look-1' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(ctx.binary).toHaveLength(0);
    expect(provider.cancelSpies).toHaveLength(1);
    expect(provider.cancelSpies[0]).not.toHaveBeenCalled();

    ctx.queue.setPlaybackPaused(false, { segmentId: 'look-1' });
    await ctx.queue.drain();
    expect(ctx.binary.map((chunk) => chunk.toString())).toEqual(['audio:前瞻缓冲']);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'look-1' });
    expect(ctx.json.some((msg) => msg.type === 'audio.flush')).toBe(false);
  });

  it('drops a suspended-context pause once the budget expires', async () => {
    const provider = new InstantTtsProvider();
    const ctx = makeQueue(provider, {
      pollIntervalMs: 5,
      maxBackpressureWaitMs: 30,
    });
    ctx.queue.setPlaybackPaused(true, { segmentId: 'susp-1', reason: 'suspended' });
    ctx.queue.enqueue({ kind: 'answer', text: '挂起上下文', segmentId: 'susp-1' });
    await ctx.queue.drain();

    expect(ctx.binary).toHaveLength(0);
    expect(provider.cancelSpies[0]).toHaveBeenCalled();
    expect(ctx.json).toContainEqual({ type: 'audio.flush', segmentId: 'susp-1' });
  });

  it('ignores a stale pause scoped to a different segment so a new reply is not blocked', async () => {
    const provider = new InstantTtsProvider();
    const ctx = makeQueue(provider, {
      pollIntervalMs: 5,
      maxBackpressureWaitMs: 30,
    });
    ctx.queue.setPlaybackPaused(true, { segmentId: 'old-reply', reason: 'lookahead' });
    ctx.queue.enqueue({ kind: 'answer', text: '新回复', segmentId: 'new-reply' });
    await ctx.queue.drain();

    expect(ctx.binary.map((chunk) => chunk.toString())).toEqual(['audio:新回复']);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'new-reply' });
    expect(ctx.json.some((msg) => msg.type === 'audio.flush')).toBe(false);
  });
});

describe('TtsQueue answer source cleanup on segment errors', () => {
  it('closes the answer text source before clearing it when synthesis throws', async () => {
    let pendingNext: Promise<IteratorResult<string>> | undefined;
    const provider: TTSProvider = {
      id: 'failing-tts',
      async synthesizeStream(text: AsyncIterable<string>): Promise<TTSStream> {
        return {
          chunks: (async function* () {
            const iterator = text[Symbol.asyncIterator]();
            await iterator.next();
            // Suspends like the provider's text pump waiting for the next clause.
            pendingNext = iterator.next();
            throw new Error('synthesis failed');
          })(),
          cancel: () => undefined,
        };
      },
    };
    const ctx = makeQueue(provider);
    ctx.queue.enqueueAnswer({ text: '前半句', segmentId: 'err-1' });
    await ctx.queue.drain();

    expect(ctx.errors).toHaveLength(1);
    expect(pendingNext).toBeDefined();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), 500);
    });
    const result = await Promise.race([
      pendingNext!.then((value) => ({ kind: 'result' as const, value })),
      timeout.then((value) => ({ kind: 'timeout' as const, value })),
    ]);
    if (timer) clearTimeout(timer);
    expect(result.kind).toBe('result');
    if (result.kind === 'result') expect(result.value.done).toBe(true);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'err-1' });
  });
});
