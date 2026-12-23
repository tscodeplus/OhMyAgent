import { describe, expect, it, vi } from 'vitest';
import type {
  StreamingSTTCallbacks,
  StreamingSTTOptions,
  StreamingSTTProvider,
  StreamingSTTSession,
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
});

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
