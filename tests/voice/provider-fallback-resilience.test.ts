import { describe, expect, it, vi } from 'vitest';
import {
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
import { VoiceMetricsCollector } from '../../src/voice/metrics.js';
import {
  createResilientSTTProvider,
  createResilientTTSProvider,
} from '../../src/voice/provider-fallback.js';

const STT_OPTS: StreamingSTTOptions = {
  model: 'm',
  sampleRate: 16000,
  channels: 1,
};

const TTS_OPTS: TTSStreamOptions = {
  sampleRate: 24000,
  channels: 1,
  format: 'pcm_s16le',
};

type FakeSttSession = StreamingSTTSession & {
  pushed: Buffer[];
  ended: number;
  canceled: number;
};

function fakeSttSession(): FakeSttSession {
  const session = {
    pushed: [] as Buffer[],
    ended: 0,
    canceled: 0,
    pushPcm(frame: Buffer) {
      this.pushed.push(Buffer.from(frame));
    },
    endUtterance() {
      this.ended++;
    },
    cancelUtterance() {
      this.canceled++;
    },
    async close() {},
  };
  return session;
}

function sttHarness() {
  const sessions: FakeSttSession[] = [];
  const callbacks: StreamingSTTCallbacks[] = [];
  let openCalls = 0;
  const primary: StreamingSTTProvider = {
    id: 'p',
    open: vi.fn(async (_opts, cb) => {
      openCalls++;
      const session = fakeSttSession();
      sessions.push(session);
      callbacks.push(cb);
      return session;
    }),
  };
  return {
    primary,
    sessions,
    callbacks,
    openCalls: () => openCalls,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('resilient STT ended-utterance recovery', () => {
  it('uses lastPartial as the final when the provider errors after a forwarded endUtterance', async () => {
    const { primary, sessions, callbacks } = sttHarness();
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onFinal = vi.fn();
    const onError = vi.fn();
    const session = await provider.open(STT_OPTS, { onFinal, onError });

    callbacks[0]!.onPartial?.('hello world');
    session.endUtterance();
    expect(sessions[0]!.ended).toBe(1);

    callbacks[0]!.onError?.(new Error('socket lost after finish'));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(onFinal).toHaveBeenCalledTimes(1));

    // The new session has no audio to finalize and must not be ended empty.
    expect(sessions[1]!.ended).toBe(0);
    expect(onFinal.mock.calls[0]![0]).toBe('hello world');
    expect(onFinal.mock.calls[0]![1]).toEqual({ utteranceId: 'stt-fallback-1' });
    expect(onError).not.toHaveBeenCalled();

    // A duplicate provider final for the already-sealed utterance is ignored.
    callbacks[1]!.onFinal?.('hello world', { utteranceId: 'late-provider-final' });
    expect(onFinal).toHaveBeenCalledTimes(1);

    // A later utterance still arrives normally and clears the duplicate guard.
    session.pushPcm(Buffer.from([1]));
    callbacks[1]!.onPartial?.('next');
    session.endUtterance();
    expect(sessions[1]!.ended).toBe(1);
    callbacks[1]!.onFinal?.('next', { utteranceId: 'provider-2' });
    expect(onFinal).toHaveBeenCalledTimes(2);
    expect(onFinal.mock.calls[1]![0]).toBe('next');
    await session.close();
  });

  it('replays pending audio then re-sends endUtterance after a runtime error on a forwarded end', async () => {
    const { primary, sessions, callbacks } = sttHarness();
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onFinal = vi.fn();
    const session = await provider.open(STT_OPTS, { onFinal });

    callbacks[0]!.onPartial?.('partial-before');
    session.endUtterance();
    callbacks[0]!.onError?.(new Error('socket lost'));
    session.pushPcm(Buffer.from('queued-during-reconnect'));

    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(sessions[1]!.ended).toBe(1));
    expect(sessions[1]!.pushed.map((b) => b.toString())).toEqual(['queued-during-reconnect']);
    // Audio replay takes precedence; no fallback final is synthesized.
    expect(onFinal).not.toHaveBeenCalled();

    callbacks[1]!.onFinal?.('provider final', { utteranceId: '1' });
    expect(onFinal).toHaveBeenCalledTimes(1);
    expect(onFinal.mock.calls[0]![0]).toBe('provider final');
    await session.close();
  });

  it('re-sends endUtterance on a second reconnect when the provider final is still missing', async () => {
    const { primary, sessions, callbacks } = sttHarness();
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onFinal = vi.fn();
    const session = await provider.open(STT_OPTS, { onFinal });

    session.endUtterance();
    expect(sessions[0]!.ended).toBe(1);
    callbacks[0]!.onError?.(new Error('socket lost'));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(sessions[1]!.ended).toBe(1));
    expect(onFinal).not.toHaveBeenCalled();

    callbacks[1]!.onError?.(new Error('socket lost again'));
    await vi.waitFor(() => expect(sessions).toHaveLength(3));
    await vi.waitFor(() => expect(sessions[2]!.ended).toBe(1));
    expect(onFinal).not.toHaveBeenCalled();

    callbacks[2]!.onFinal?.('finally', { utteranceId: '1' });
    expect(onFinal).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it('does not re-send endUtterance once the provider final arrived', async () => {
    const { primary, sessions, callbacks } = sttHarness();
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onFinal = vi.fn();
    const session = await provider.open(STT_OPTS, { onFinal });

    callbacks[0]!.onPartial?.('done');
    session.endUtterance();
    callbacks[0]!.onFinal?.('done', { utteranceId: '1' });
    expect(onFinal).toHaveBeenCalledTimes(1);

    callbacks[0]!.onError?.(new Error('late outage'));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await sleepMs(10);
    expect(sessions[1]!.ended).toBe(0);
    expect(onFinal).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it('cancelUtterance clears the pending final and last partial', async () => {
    const { primary, sessions, callbacks } = sttHarness();
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onFinal = vi.fn();
    const session = await provider.open(STT_OPTS, { onFinal });

    callbacks[0]!.onPartial?.('discard me');
    session.endUtterance();
    session.cancelUtterance();
    expect(sessions[0]!.canceled).toBe(1);

    callbacks[0]!.onError?.(new Error('socket lost after cancel'));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await sleepMs(10);
    expect(sessions[1]!.ended).toBe(0);
    expect(onFinal).not.toHaveBeenCalled();
    await session.close();
  });
});

function collectChunks(stream: TTSStream): Promise<string[]> {
  return (async () => {
    const chunks: string[] = [];
    for await (const chunk of stream.chunks) chunks.push(chunk.toString());
    return chunks;
  })();
}

describe('resilient TTS cancellation', () => {
  it('cancels a stream that resolves from a pending synthesizeStream without retrying', async () => {
    let release!: (stream: TTSStream) => void;
    const pending = new Promise<TTSStream>((resolve) => {
      release = resolve;
    });
    const firstCancel = vi.fn();
    const fallback = {
      id: 'fallback',
      synthesizeStream: vi.fn(async (): Promise<TTSStream> => ({
        chunks: (async function* () {
          yield Buffer.from('fallback');
        })(),
        cancel: vi.fn(),
      })),
    };
    const primary: TTSProvider = {
      id: 'tts',
      synthesizeStream: vi.fn(async () => pending),
    };
    const provider = createResilientTTSProvider(primary, { fallback, retryDelayMs: 0 });
    const stream = await provider.synthesizeStream(
      (async function* () {
        yield 'hello';
      })(),
      TTS_OPTS,
    );

    const consume = collectChunks(stream);
    await vi.waitFor(() => expect(primary.synthesizeStream).toHaveBeenCalledTimes(1));
    stream.cancel();
    release({
      chunks: (async function* () {
        // Even if a provider yields after cancel, no chunk is forwarded.
        yield Buffer.from('late');
      })(),
      cancel: firstCancel,
    });
    expect(await consume).toEqual([]);
    expect(firstCancel).toHaveBeenCalledTimes(1);
    expect(primary.synthesizeStream).toHaveBeenCalledTimes(1);
    expect(fallback.synthesizeStream).not.toHaveBeenCalled();
  });

  it('stops retrying when canceled during the retry delay', async () => {
    const metrics = new VoiceMetricsCollector();
    const primary: TTSProvider = {
      id: 'tts',
      synthesizeStream: vi.fn(async (): Promise<TTSStream> => ({
        chunks: (async function* () {
          throw new Error('handshake lost');
        })(),
        cancel: vi.fn(),
      })),
    };
    const fallback: TTSProvider = {
      id: 'fallback',
      synthesizeStream: vi.fn(async (): Promise<TTSStream> => ({
        chunks: (async function* () {
          yield Buffer.from('fallback');
        })(),
        cancel: vi.fn(),
      })),
    };
    const provider = createResilientTTSProvider(primary, {
      fallback,
      metrics,
      retryDelayMs: 80,
    });
    const stream = await provider.synthesizeStream(
      (async function* () {
        yield 'hello';
      })(),
      TTS_OPTS,
    );

    const consume = collectChunks(stream);
    await vi.waitFor(() => expect(metrics.snapshot().errors.tts_stream_failed).toBe(1));
    stream.cancel();
    expect(await consume).toEqual([]);
    await sleepMs(100);
    expect(primary.synthesizeStream).toHaveBeenCalledTimes(1);
    expect(fallback.synthesizeStream).not.toHaveBeenCalled();
    expect(metrics.snapshot().errors.tts_stream_failed).toBe(1);
  });

  it('aborts on opts.signal before opening and cancels the active stream on abort', async () => {
    let capturedOpts: TTSStreamOptions | undefined;
    let stopActive!: () => void;
    const activeStopped = new Promise<void>((resolve) => {
      stopActive = resolve;
    });
    const activeCancel = vi.fn(() => stopActive());
    const activeStream: TTSStream = {
      chunks: (async function* () {
        yield Buffer.from('one');
        await activeStopped;
      })(),
      cancel: activeCancel,
    };
    const primary = {
      id: 'tts',
      synthesizeStream: vi.fn(async (_text: AsyncIterable<string>, opts: TTSStreamOptions) => {
        capturedOpts = opts;
        return activeStream;
      }),
    };
    const provider = createResilientTTSProvider(primary, { retryDelayMs: 0 });

    // Already-aborted signal: no provider connection is started.
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedStream = await provider.synthesizeStream(
      (async function* () {
        yield 'never';
      })(),
      { ...TTS_OPTS, signal: preAborted.signal } as TTSStreamOptions & { signal: AbortSignal },
    );
    expect(await collectChunks(preAbortedStream)).toEqual([]);
    expect(primary.synthesizeStream).not.toHaveBeenCalled();

    // Abort while chunks are streaming: active stream is canceled.
    const controller = new AbortController();
    const stream = await provider.synthesizeStream(
      (async function* () {
        yield 'hello';
      })(),
      { ...TTS_OPTS, signal: controller.signal } as TTSStreamOptions & { signal: AbortSignal },
    );
    const chunks: string[] = [];
    const consume = (async () => {
      for await (const chunk of stream.chunks) chunks.push(chunk.toString());
    })();
    await vi.waitFor(() => expect(chunks).toEqual(['one']));
    controller.abort();
    await consume;
    expect(chunks).toEqual(['one']);
    expect(activeCancel).toHaveBeenCalledTimes(1);
    expect(primary.synthesizeStream).toHaveBeenCalledTimes(1);
    // The caller's signal is forwarded in the options to the provider.
    expect((capturedOpts as TTSStreamOptions & { signal?: AbortSignal })?.signal).toBe(
      controller.signal,
    );
  });
});
