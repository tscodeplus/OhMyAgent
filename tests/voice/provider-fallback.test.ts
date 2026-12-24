import { describe, expect, it, vi } from 'vitest';
import {
  markInitialSttError,
  type StreamingSTTCallbacks,
  type StreamingSTTOptions,
  type StreamingSTTProvider,
  type StreamingSTTSession,
} from '../../src/media-providers/stt/streaming.js';
import type {
  TTSProvider,
  TTSStream,
  TTSStreamOptions,
} from '../../src/media-providers/tts/types.js';
import {
  createResilientSTTProvider,
  createResilientTTSProvider,
} from '../../src/voice/provider-fallback.js';
import { VoiceMetricsCollector } from '../../src/voice/metrics.js';

const sttOpts: StreamingSTTOptions = {
  model: 'm',
  sampleRate: 16000,
  channels: 1,
};

type TestSttSession = StreamingSTTSession & {
  pushed: Buffer[];
  ended: number;
  closed: number;
  cb?: StreamingSTTCallbacks;
};

function fakeSttSession(): TestSttSession {
  const session = {
    pushed: [] as Buffer[],
    ended: 0,
    closed: 0,
    pushPcm(frame: Buffer) {
      this.pushed.push(Buffer.from(frame));
    },
    endUtterance() {
      this.ended++;
    },
    cancelUtterance() {},
    async close() {
      this.closed++;
    },
  };
  return session;
}

function fakeSttProvider(
  openImpl: (cb: StreamingSTTCallbacks) => Promise<StreamingSTTSession>,
): StreamingSTTProvider & { id: string } {
  return {
    id: 'p',
    open: vi.fn(async (_opts, cb) => openImpl(cb)),
  };
}

describe('resilient STT provider', () => {
  it('retries primary once then opens the configured fallback', async () => {
    const metrics = new VoiceMetricsCollector();
    const primary = fakeSttProvider(async () => {
      throw new Error('primary down');
    });
    const fallbackSession = fakeSttSession();
    const fallback = fakeSttProvider(async () => fallbackSession);
    const provider = createResilientSTTProvider(primary, {
      fallback,
      metrics,
      retryDelayMs: 0,
    });
    const callbacks: StreamingSTTCallbacks = { onFinal: vi.fn() };
    const session = await provider.open(sttOpts, callbacks);
    expect(primary.open).toHaveBeenCalledTimes(2);
    expect(fallback.open).toHaveBeenCalledTimes(1);
    expect(metrics.snapshot().counters.asrFallbacks).toBe(1);
    session.pushPcm(Buffer.from([1, 2]));
    expect(fallbackSession.pushed).toEqual([Buffer.from([1, 2])]);
    await session.close();
  });

  it('forwards initial handshake errors without reconnecting (Qwen open-before-ack contract)', async () => {
    const sessions: TestSttSession[] = [];
    const wrappedCallbacks: StreamingSTTCallbacks[] = [];
    const primary = fakeSttProvider(async (cb) => {
      const s: TestSttSession = { ...fakeSttSession(), cb };
      sessions.push(s);
      wrappedCallbacks.push(cb);
      return s;
    });
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onError = vi.fn();
    await provider.open(sttOpts, { onFinal: vi.fn(), onError });
    expect(primary.open).toHaveBeenCalledTimes(1);

    const initial = markInitialSttError(new Error('InvalidApiKey: bad key'));
    wrappedCallbacks[0]!.onError?.(initial);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]![0]).toBe(initial);
    await sleepMs(20);
    // Fatal handshake error must not trigger the reconnect/fallback loop.
    expect(primary.open).toHaveBeenCalledTimes(1);
    expect(sessions).toHaveLength(1);
  });

  it('reconnects on runtime provider error and replays queued audio', async () => {
    const sessions: TestSttSession[] = [];
    let callbacks!: StreamingSTTCallbacks;
    const primary = fakeSttProvider(async (cb) => {
      callbacks = cb;
      const s: TestSttSession = { ...fakeSttSession(), cb };
      sessions.push(s);
      return s;
    });
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onFinal = vi.fn();
    const session = await provider.open(sttOpts, { onFinal });
    expect(primary.open).toHaveBeenCalledTimes(1);
    callbacks.onError?.(new Error('socket lost'));
    // Push while the reopen is pending: audio must be kept and replayed.
    session.pushPcm(Buffer.from('early'));
    await vi.waitFor(() => expect(primary.open).toHaveBeenCalledTimes(2));
    session.pushPcm(Buffer.from('later'));
    session.endUtterance();
    const second = sessions[1]!;
    expect(second.pushed.map((b) => b.toString())).toEqual(['early', 'later']);
    expect(second.ended).toBe(1);
    await session.close();
  });

  it('notifies onError once per outage and recovers after the reconnect budget is exhausted', async () => {
    const sessions: TestSttSession[] = [];
    const wrappedCallbacks: StreamingSTTCallbacks[] = [];
    const outcomes: Array<'ok' | 'fail'> = ['ok', 'fail', 'fail', 'ok'];
    const primary: StreamingSTTProvider = {
      id: 'p',
      open: vi.fn(async (_opts, cb) => {
        const outcome = outcomes.shift() ?? 'ok';
        if (outcome === 'fail') throw new Error('provider still down');
        wrappedCallbacks.push(cb);
        const s: TestSttSession = { ...fakeSttSession(), cb };
        sessions.push(s);
        return s;
      }),
    };
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onError = vi.fn();
    const session = await provider.open(sttOpts, { onFinal: vi.fn(), onError });
    expect(primary.open).toHaveBeenCalledTimes(1);

    wrappedCallbacks[0]!.onError?.(new Error('socket lost'));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(primary.open).toHaveBeenCalledTimes(2);

    // Lazy attempts triggered by audio spend the remaining budget, then fail...
    session.pushPcm(Buffer.from('first'));
    await vi.waitFor(() => expect(primary.open).toHaveBeenCalledTimes(3));
    // ...and a later audio/endUtterance still recovers even with budget 0.
    session.pushPcm(Buffer.from('second'));
    await vi.waitFor(() => expect(primary.open).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(onError).toHaveBeenCalledTimes(1);

    const recovered = sessions[1]!;
    await vi.waitFor(() => expect(recovered.pushed).toHaveLength(2));
    expect(recovered.pushed.map((b) => b.toString())).toEqual(['first', 'second']);
    session.pushPcm(Buffer.from('third'));
    session.endUtterance();
    await vi.waitFor(() =>
      expect(recovered.pushed.map((b) => b.toString())).toEqual(['first', 'second', 'third']),
    );
    expect(recovered.ended).toBe(1);
    await session.close();
  });

  it('recovers after a reconnect open failure on the next utterance end', async () => {
    const sessions: TestSttSession[] = [];
    const wrappedCallbacks: StreamingSTTCallbacks[] = [];
    const outcomes: Array<'ok' | 'fail' | 'ok'> = ['ok', 'fail', 'ok'];
    const primary: StreamingSTTProvider = {
      id: 'p',
      open: vi.fn(async (_opts, cb) => {
        const outcome = outcomes.shift() ?? 'ok';
        if (outcome === 'fail') throw new Error('reopen failed');
        wrappedCallbacks.push(cb);
        const s: TestSttSession = { ...fakeSttSession(), cb };
        sessions.push(s);
        return s;
      }),
    };
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onError = vi.fn();
    const session = await provider.open(sttOpts, { onFinal: vi.fn(), onError });

    wrappedCallbacks[0]!.onError?.(new Error('socket lost'));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(primary.open).toHaveBeenCalledTimes(2);
    await sleepMs(30);
    // No background retries without audio/endUtterance stimulus.
    expect(primary.open).toHaveBeenCalledTimes(2);
    expect(sessions).toHaveLength(1);

    // endUtterance alone must trigger recovery even though no new audio arrives.
    session.endUtterance();
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(primary.open).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(sessions[1]!.ended).toBe(1));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(sessions[1]!.pushed).toEqual([]);
    await session.close();
  });

  it('coalesces concurrent reopens and ignores stale runtime errors', async () => {
    const sessions: TestSttSession[] = [];
    const wrappedCallbacks: StreamingSTTCallbacks[] = [];
    let openCalls = 0;
    let releaseReopen!: () => void;
    const reopenGate = new Promise<void>((resolve) => {
      releaseReopen = resolve;
    });
    const primary: StreamingSTTProvider = {
      id: 'p',
      open: vi.fn(async (_opts, cb) => {
        openCalls++;
        if (openCalls === 2) await reopenGate;
        wrappedCallbacks.push(cb);
        const s: TestSttSession = { ...fakeSttSession(), cb };
        sessions.push(s);
        return s;
      }),
    };
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onError = vi.fn();
    const session = await provider.open(sttOpts, { onFinal: vi.fn(), onError });
    const firstCallbacks = wrappedCallbacks[0]!;

    firstCallbacks.onError?.(new Error('socket lost'));
    firstCallbacks.onError?.(new Error('socket lost again'));
    for (let i = 0; i < 5; i++) session.pushPcm(Buffer.from([i]));
    await vi.waitFor(() => expect(primary.open).toHaveBeenCalledTimes(2));
    await sleepMs(20);
    expect(primary.open).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();

    releaseReopen();
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    const recovered = sessions[1]!;
    await vi.waitFor(() => expect(recovered.pushed).toHaveLength(5));
    expect(recovered.pushed.map((b) => b[0])).toEqual([0, 1, 2, 3, 4]);

    // Late errors from the retired provider session cannot open another socket.
    firstCallbacks.onError?.(new Error('late error'));
    session.pushPcm(Buffer.from([9]));
    await sleepMs(20);
    expect(primary.open).toHaveBeenCalledTimes(2);
    expect(recovered.pushed.map((b) => b[0])).toEqual([0, 1, 2, 3, 4, 9]);
    await session.close();
  });

  it('resets the reconnect budget after a successful reconnect', async () => {
    const sessions: TestSttSession[] = [];
    const wrappedCallbacks: StreamingSTTCallbacks[] = [];
    const outcomes: Array<'ok' | 'fail'> = ['ok', 'fail', 'ok', 'ok'];
    const primary: StreamingSTTProvider = {
      id: 'p',
      open: vi.fn(async (_opts, cb) => {
        const outcome = outcomes.shift() ?? 'ok';
        if (outcome === 'fail') throw new Error('reopen failed');
        wrappedCallbacks.push(cb);
        const s: TestSttSession = { ...fakeSttSession(), cb };
        sessions.push(s);
        return s;
      }),
    };
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onError = vi.fn();
    const session = await provider.open(sttOpts, { onFinal: vi.fn(), onError });

    wrappedCallbacks[0]!.onError?.(new Error('first outage'));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    session.pushPcm(Buffer.from('recover'));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(primary.open).toHaveBeenCalledTimes(3);

    // A fresh outage after recovery gets a budgeted immediate attempt again.
    wrappedCallbacks[1]!.onError?.(new Error('second outage'));
    await vi.waitFor(() => expect(primary.open).toHaveBeenCalledTimes(4));
    await vi.waitFor(() => expect(sessions).toHaveLength(3));
    expect(onError).toHaveBeenCalledTimes(1);
    await session.close();
  });
});

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeTtsProvider(
  build: (text: AsyncIterable<string>) => TTSStream,
): TTSProvider & { calls: number } {
  const provider = {
    id: 'tts',
    calls: 0,
    async synthesizeStream(text: AsyncIterable<string>, _opts: TTSStreamOptions) {
      provider.calls++;
      return build(text);
    },
  };
  return provider;
}

async function textAll(): Promise<string[]> {
  return ['hello ', 'world'];
}

describe('resilient TTS provider', () => {
  it('retries the primary after an early failure with replayed text', async () => {
    const metrics = new VoiceMetricsCollector();
    let attempt = 0;
    const primary = fakeTtsProvider((text) => {
      attempt++;
      if (attempt === 1) {
        return {
          chunks: (async function* () {
            // Consume the first clause then fail before emitting any audio.
            const it = text[Symbol.asyncIterator]();
            await it.next();
            throw new Error('handshake lost');
          })(),
          cancel: vi.fn(),
        };
      }
      return {
        chunks: (async function* () {
          for await (const part of text) yield Buffer.from(part);
        })(),
        cancel: vi.fn(),
      };
    });
    const provider = createResilientTTSProvider(primary, { metrics, retryDelayMs: 0 });
    const stream = await provider.synthesizeStream(
      (async function* () {
        yield* await textAll();
      })(),
      { sampleRate: 24000, channels: 1, format: 'pcm_s16le' },
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream.chunks) chunks.push(chunk);
    expect(chunks.map((c) => c.toString()).join('')).toBe('hello world');
    expect(primary.calls).toBe(2);
    expect(metrics.snapshot().errors.tts_stream_failed).toBe(1);
    expect(metrics.snapshot().counters.ttsRetries).toBe(1);
  });

  it('falls back when the primary exhausts retries before audio', async () => {
    const metrics = new VoiceMetricsCollector();
    const primary = fakeTtsProvider(() => ({
      chunks: (async function* () {
        throw new Error('primary unavailable');
      })(),
      cancel: vi.fn(),
    }));
    const fallback = fakeTtsProvider((text) => ({
      chunks: (async function* () {
        for await (const part of text) yield Buffer.from(`fallback:${part}`);
      })(),
      cancel: vi.fn(),
    }));
    const provider = createResilientTTSProvider(primary, {
      fallback,
      metrics,
      retryDelayMs: 0,
    });
    const stream = await provider.synthesizeStream(
      (async function* () {
        yield 'abc';
      })(),
      { sampleRate: 24000, channels: 1, format: 'pcm_s16le' },
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream.chunks) chunks.push(chunk);
    expect(chunks.map((c) => c.toString())).toEqual(['fallback:abc']);
    expect(primary.calls).toBe(2);
    expect(fallback.calls).toBe(1);
    expect(metrics.snapshot().counters.ttsFallbacks).toBe(1);
    expect(metrics.snapshot().counters.ttsRetries).toBe(1);
  });

  it('does not replay already-yielded audio after a mid-stream error', async () => {
    const primary = fakeTtsProvider(() => ({
      chunks: (async function* () {
        yield Buffer.from('spoken');
        throw new Error('mid-stream');
      })(),
      cancel: vi.fn(),
    }));
    const fallback = fakeTtsProvider((text) => ({
      chunks: (async function* () {
        for await (const part of text) yield Buffer.from(`bad:${part}`);
      })(),
      cancel: vi.fn(),
    }));
    const provider = createResilientTTSProvider(primary, { fallback, retryDelayMs: 0 });
    const stream = await provider.synthesizeStream(
      (async function* () {
        yield 'x';
      })(),
      { sampleRate: 24000, channels: 1, format: 'pcm_s16le' },
    );
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const chunk of stream.chunks) seen.push(chunk.toString());
      })(),
    ).rejects.toThrow('mid-stream');
    expect(seen).toEqual(['spoken']);
    expect(fallback.calls).toBe(0);
  });
});
