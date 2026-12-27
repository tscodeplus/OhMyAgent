import { describe, expect, it, vi } from 'vitest';
import { TtsQueue } from '../../src/voice/tts-queue.js';
import type {
  TTSProvider,
  TTSStream,
  TTSStreamOptions,
} from '../../src/media-providers/tts/types.js';
import type { VoiceServerMessage } from '../../src/voice/types.js';

interface RecordedSynth {
  text: string;
  opts: TTSStreamOptions;
  canceled: boolean;
}

class FakeTtsProvider implements TTSProvider {
  id = 'fake-tts';
  readonly calls: RecordedSynth[] = [];
  readonly cancelSpies: Array<ReturnType<typeof vi.fn>> = [];
  delayMs = 0;
  failTexts = new Set<string>();
  activeGate?: { promise: Promise<void>; resolve: () => void };

  async synthesizeStream(text: AsyncIterable<string>, opts: TTSStreamOptions): Promise<TTSStream> {
    const recorded: RecordedSynth = { text: '', opts, canceled: false };
    const cancelSpy = vi.fn(() => {
      recorded.canceled = true;
    });
    this.cancelSpies.push(cancelSpy);
    this.calls.push(recorded);
    const provider = this;
    const gate = this.activeGate;
    this.activeGate = undefined;
    const chunks: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]() {
        return (async function* () {
          let full = '';
          for await (const part of text) full += part;
          recorded.text = full;
          if (provider.failTexts.has(full)) throw new Error(`synthesis failed: ${full}`);
          if (provider.delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, provider.delayMs));
          }
          if (recorded.canceled) return;
          if (gate) {
            yield Buffer.from(`chunk1:${full}`);
            await gate.promise;
            if (recorded.canceled) return;
            yield Buffer.from(`chunk2:${full}`);
            return;
          }
          yield Buffer.from(`audio:${full}`);
        })();
      },
    };
    return { chunks, cancel: cancelSpy };
  }
}

function makeQueue(
  provider: TTSProvider,
  overrides: Partial<ConstructorParameters<typeof TtsQueue>[0]> = {},
) {
  const json: VoiceServerMessage[] = [];
  const binary: Buffer[] = [];
  let buffered = 0;
  let idleCount = 0;
  const errors: unknown[] = [];
  const queue = new TtsQueue({
    provider,
    sendJson: (msg) => json.push(msg),
    sendBinary: (chunk) => binary.push(chunk),
    getBufferedAmount: () => buffered,
    voice: 'test-voice',
    sampleRate: 24000,
    onIdle: () => {
      idleCount++;
    },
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
    getIdleCount: () => idleCount,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('TtsQueue', () => {
  it('serializes answer and notice segments with audio.start/binary/audio.end', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'answer', text: '你好', segmentId: 'seg-1' });
    ctx.queue.enqueue({ kind: 'notice', text: '提示', segmentId: 'seg-2' });
    await ctx.queue.drain();

    expect(provider.calls.map((c) => c.text)).toEqual(['你好', '提示']);
    expect(provider.calls[0].opts).toMatchObject({
      voice: 'test-voice',
      sampleRate: 24000,
      channels: 1,
      format: 'pcm_s16le',
    });
    expect(provider.calls[0].opts.signal).toBeInstanceOf(AbortSignal);
    const starts = ctx.json.filter((m) => m.type === 'audio.start');
    expect(starts).toEqual([
      {
        type: 'audio.start',
        segmentId: 'seg-1',
        kind: 'answer',
        format: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
      },
      {
        type: 'audio.start',
        segmentId: 'seg-2',
        kind: 'notice',
        format: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
      },
    ]);
    const ends = ctx.json.filter((m) => m.type === 'audio.end');
    expect(ends).toEqual([
      { type: 'audio.end', segmentId: 'seg-1' },
      { type: 'audio.end', segmentId: 'seg-2' },
    ]);
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:你好', 'audio:提示']);
    expect(ctx.getIdleCount()).toBe(1);
  });

  it('answer text drops a queued filler before it starts', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'filler', text: '我看一下' });
    ctx.queue.enqueue({ kind: 'answer', text: '答案' });
    await ctx.queue.drain();

    expect(provider.calls.map((c) => c.text)).toEqual(['答案']);
    expect(ctx.json.filter((m) => m.type === 'audio.start')).toHaveLength(1);
  });

  it('defers audio.start until the provider yields the first chunk', async () => {
    const provider = new FakeTtsProvider();
    provider.delayMs = 40;
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'answer', text: '稍后', segmentId: 'late-1' });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(ctx.binary).toHaveLength(0);
    expect(ctx.json.some((m) => m.type === 'audio.start')).toBe(false);

    await ctx.queue.drain();
    expect(ctx.json.filter((m) => m.type === 'audio.start')).toHaveLength(1);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'late-1' });
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:稍后']);
  });

  it('cancels an active filler and flushes when answer arrives', async () => {
    const provider = new FakeTtsProvider();
    const gate = deferred();
    provider.activeGate = gate;
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'filler', text: '我看一下', segmentId: 'f-1' });
    await vi.waitFor(() => {
      expect(ctx.binary).toHaveLength(1);
    });
    ctx.queue.enqueue({ kind: 'answer', text: '答案', segmentId: 'a-1' });
    gate.resolve();
    await ctx.queue.drain();

    expect(provider.cancelSpies[0]).toHaveBeenCalled();
    expect(ctx.json).toContainEqual({ type: 'audio.flush', segmentId: 'f-1' });
    expect(provider.calls.map((c) => c.text)).toEqual(['我看一下', '答案']);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'a-1' });
    expect(ctx.json).not.toContainEqual({ type: 'audio.end', segmentId: 'f-1' });
  });

  it('flush cancels the active stream, clears the queue and emits audio.flush', async () => {
    const provider = new FakeTtsProvider();
    const gate = deferred();
    provider.activeGate = gate;
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'answer', text: '长回答', segmentId: 'a-1' });
    ctx.queue.enqueue({ kind: 'notice', text: '稍后', segmentId: 'a-2' });
    await vi.waitFor(() => {
      expect(ctx.binary).toHaveLength(1);
    });
    ctx.queue.flush();
    gate.resolve();
    await ctx.queue.drain();

    expect(provider.cancelSpies[0]).toHaveBeenCalled();
    expect(ctx.json).toContainEqual({ type: 'audio.flush' });
    expect(ctx.json).not.toContainEqual({ type: 'audio.end', segmentId: 'a-1' });
    expect(provider.calls.map((c) => c.text)).toEqual(['长回答']);
    expect(ctx.queue.isActive()).toBe(false);
  });

  it('continues with the next segment when TTS fails', async () => {
    const provider = new FakeTtsProvider();
    provider.failTexts.add('会失败');
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'answer', text: '会失败', segmentId: 'bad' });
    ctx.queue.enqueue({ kind: 'answer', text: '会成功', segmentId: 'good' });
    await ctx.queue.drain();

    expect(ctx.errors).toHaveLength(1);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'bad' });
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'good' });
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:会成功']);
  });

  it('waits for backpressure to drain instead of dropping the segment', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider, {
      highWaterBytes: 100,
      maxBytes: 1000,
      pollIntervalMs: 5,
      maxBackpressureWaitMs: 2000,
    });
    ctx.setBuffered(500);
    ctx.queue.enqueue({ kind: 'answer', text: '背压测试', segmentId: 'bp-1' });
    setTimeout(() => ctx.setBuffered(0), 20);
    await ctx.queue.drain();

    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:背压测试']);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'bp-1' });
  });

  it('pauses and resumes PCM output on client playback backpressure without dropping audio', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.setPlaybackPaused(true);
    ctx.queue.enqueue({ kind: 'answer', text: '长回复', segmentId: 'flow-1' });
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ctx.binary).toHaveLength(0);

    ctx.queue.setPlaybackPaused(false);
    await ctx.queue.drain();
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:长回复']);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'flow-1' });
  });

  it('cancels and flushes a segment when bufferedAmount exceeds maxBytes', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider, {
      highWaterBytes: 100,
      maxBytes: 1000,
      pollIntervalMs: 5,
    });
    ctx.setBuffered(5000);
    ctx.queue.enqueue({ kind: 'answer', text: '超大背压', segmentId: 'bp-2' });
    await ctx.queue.drain();

    expect(ctx.binary).toHaveLength(0);
    expect(provider.cancelSpies[0]).toHaveBeenCalled();
    expect(ctx.json).toContainEqual({ type: 'audio.flush', segmentId: 'bp-2' });
    expect(ctx.json).not.toContainEqual({ type: 'audio.end', segmentId: 'bp-2' });
  });

  it('dispose cancels active work without sending audio.flush', async () => {
    const provider = new FakeTtsProvider();
    const gate = deferred();
    provider.activeGate = gate;
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'answer', text: '挂断', segmentId: 'd-1' });
    await vi.waitFor(() => {
      expect(ctx.binary).toHaveLength(1);
    });
    ctx.queue.dispose();
    gate.resolve();
    await ctx.queue.drain();

    expect(provider.cancelSpies[0]).toHaveBeenCalled();
    expect(ctx.json.some((m) => m.type === 'audio.flush')).toBe(false);
    expect(ctx.queue.isActive()).toBe(false);
  });

  it('coalesces consecutive answer clauses into one streaming provider task', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.enqueueAnswer({ text: '你好', segmentId: 'a-1' });
    ctx.queue.enqueueAnswer({ text: '世界', segmentId: 'a-2' });
    ctx.queue.endAnswer();
    await ctx.queue.drain();

    expect(provider.calls.map((c) => c.text)).toEqual(['你好世界']);
    expect(ctx.json.filter((m) => m.type === 'audio.start')).toEqual([
      {
        type: 'audio.start',
        segmentId: 'a-1',
        kind: 'answer',
        format: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
      },
    ]);
    expect(ctx.json.filter((m) => m.type === 'audio.end')).toEqual([
      { type: 'audio.end', segmentId: 'a-1' },
    ]);
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:你好世界']);
  });

  it('closes an answer run when a notice follows and starts a new run afterwards', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.enqueueAnswer({ text: '前句', segmentId: 'a-1' });
    ctx.queue.enqueue({ kind: 'notice', text: '提示', segmentId: 'n-1' });
    ctx.queue.enqueueAnswer({ text: '后句', segmentId: 'a-2' });
    ctx.queue.endAnswer();
    await ctx.queue.drain();

    expect(provider.calls.map((c) => c.text)).toEqual(['前句', '提示', '后句']);
    expect(ctx.json.filter((m) => m.type === 'audio.start').map((m) => m.kind)).toEqual([
      'answer',
      'notice',
      'answer',
    ]);
  });

  it('streams a pre-synthesized PCM clip without calling the provider', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    const pcm = Buffer.alloc(20_000, 7);
    ctx.queue.enqueue({ kind: 'filler', text: '嗯，我想一下', segmentId: 'cached-1', pcm });
    await ctx.queue.drain();

    expect(provider.calls).toHaveLength(0);
    expect(ctx.json.filter((m) => m.type === 'audio.start')).toHaveLength(1);
    expect(ctx.json.filter((m) => m.type === 'audio.end')).toEqual([
      { type: 'audio.end', segmentId: 'cached-1' },
    ]);
    // Chunked into 8 KiB frames; bytes arrive intact.
    expect(ctx.binary.map((b) => b.length)).toEqual([8000, 8000, 4000]);
    expect(Buffer.concat(ctx.binary).equals(pcm)).toBe(true);
  });

  it('caller can update voice and sampleRate before synthesis', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.setVoice('other');
    ctx.queue.setSampleRate(16000);
    ctx.queue.enqueue({ kind: 'answer', text: '新音色' });
    await ctx.queue.drain();
    expect(provider.calls[0].opts.voice).toBe('other');
    expect(provider.calls[0].opts.sampleRate).toBe(16000);
    expect(ctx.json.find((m) => m.type === 'audio.start')).toMatchObject({
      format: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
    });
  });

  it('drops a filler enqueued mid-answer without closing the open answer source', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.enqueueAnswer({ text: '前半句', segmentId: 'a-1' });
    ctx.queue.enqueue({ kind: 'filler', text: '我查一下', segmentId: 'f-1' });
    ctx.queue.enqueueAnswer({ text: '后半句', segmentId: 'a-2' });
    ctx.queue.endAnswer();
    await ctx.queue.drain();

    // The answer clauses stay in one streaming TTS task; the filler never
    // starts and no audio.flush cuts the answer run.
    expect(provider.calls.map((c) => c.text)).toEqual(['前半句后半句']);
    expect(ctx.json.filter((m) => m.type === 'audio.start').map((m) => m.segmentId)).toEqual([
      'a-1',
    ]);
    expect(ctx.json.filter((m) => m.type === 'audio.end').map((m) => m.segmentId)).toEqual(['a-1']);
    expect(ctx.json.some((m) => m.type === 'audio.flush')).toBe(false);
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:前半句后半句']);
  });

  it('drops a filler while an answer segment is actively playing', async () => {
    const provider = new FakeTtsProvider();
    const gate = deferred();
    provider.activeGate = gate;
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'answer', text: '答案', segmentId: 'a-1' });
    await vi.waitFor(() => {
      expect(ctx.binary).toHaveLength(1);
    });
    ctx.queue.enqueue({ kind: 'filler', text: '我查一下', segmentId: 'f-1' });
    gate.resolve();
    await ctx.queue.drain();

    expect(provider.calls.map((c) => c.text)).toEqual(['答案']);
    expect(ctx.json.some((m) => m.type === 'audio.start' && m.kind === 'filler')).toBe(false);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'a-1' });
  });

  it('holds active playback during barge-in and resumes it without canceling', async () => {
    const provider = new FakeTtsProvider();
    const gate = deferred();
    provider.activeGate = gate;
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'answer', text: '长回答', segmentId: 'h-1' });
    await vi.waitFor(() => {
      expect(ctx.binary).toHaveLength(1);
    });
    ctx.queue.pauseForBargeIn();
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ctx.binary).toHaveLength(1);
    expect(ctx.json.some((m) => m.type === 'audio.end')).toBe(false);

    ctx.queue.resumeFromBargeIn();
    await ctx.queue.drain();
    expect(ctx.binary.map((b) => b.toString())).toEqual(['chunk1:长回答', 'chunk2:长回答']);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'h-1' });
    expect(provider.cancelSpies[0]).not.toHaveBeenCalled();
  });

  it('defers starting a queued item while held for barge-in', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.pauseForBargeIn();
    ctx.queue.enqueue({ kind: 'answer', text: '暂停回复', segmentId: 'h-2' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(provider.calls).toHaveLength(0);
    expect(ctx.binary).toHaveLength(0);

    ctx.queue.resumeFromBargeIn();
    await ctx.queue.drain();
    expect(provider.calls.map((c) => c.text)).toEqual(['暂停回复']);
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:暂停回复']);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'h-2' });
  });

  it('flush clears a barge-in hold and emits audio.flush without segmentId', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.pauseForBargeIn();
    ctx.queue.enqueue({ kind: 'answer', text: '放弃', segmentId: 'h-3' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    ctx.queue.flush();
    await ctx.queue.drain();

    expect(provider.calls).toHaveLength(0);
    expect(ctx.binary).toHaveLength(0);
    const flushes = ctx.json.filter((m) => m.type === 'audio.flush');
    expect(flushes).toEqual([{ type: 'audio.flush' }]);
    expect(flushes[0]).not.toHaveProperty('segmentId');
  });

  it('aborts a pending TTS handshake on flush and cancels the late stream quietly', async () => {
    const signals: AbortSignal[] = [];
    const cancelSpy = vi.fn();
    let resolveStream!: (stream: TTSStream) => void;
    const provider: TTSProvider = {
      id: 'pending-tts',
      synthesizeStream: (_text, opts) => {
        if (opts.signal) signals.push(opts.signal);
        return new Promise<TTSStream>((resolve) => {
          resolveStream = resolve;
        });
      },
    };
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'answer', text: '握手', segmentId: 'ab-1' });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    ctx.queue.flush();
    expect(signals[0].aborted).toBe(true);

    resolveStream({
      chunks: (async function* () {
        yield Buffer.from('late-chunk');
      })(),
      cancel: cancelSpy,
    });
    await ctx.queue.drain();

    expect(cancelSpy).toHaveBeenCalled();
    expect(ctx.binary).toHaveLength(0);
    expect(ctx.errors).toHaveLength(0);
    expect(ctx.json.filter((m) => m.type === 'audio.flush')).toEqual([{ type: 'audio.flush' }]);
    expect(ctx.json.some((m) => m.type === 'audio.start' || m.type === 'audio.end')).toBe(false);
  });

  it('treats a handshake rejection after abort as a silent cancel', async () => {
    const provider: TTSProvider = {
      id: 'abort-reject-tts',
      synthesizeStream: (_text, opts) =>
        new Promise<TTSStream>((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    };
    const ctx = makeQueue(provider);
    ctx.queue.enqueue({ kind: 'answer', text: '中止', segmentId: 'ab-2' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    ctx.queue.flush();
    await ctx.queue.drain();

    expect(ctx.errors).toHaveLength(0);
    expect(ctx.json.filter((m) => m.type === 'audio.flush')).toEqual([{ type: 'audio.flush' }]);
    expect(ctx.json.some((m) => m.type === 'audio.start' || m.type === 'audio.end')).toBe(false);
  });

  it('prewarms one answer stream and claims it for the first answer clause', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.prewarm();
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].opts.signal).toBeInstanceOf(AbortSignal);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(ctx.binary).toHaveLength(0);
    expect(ctx.json).toHaveLength(0);

    ctx.queue.enqueueAnswer({ text: '预热', segmentId: 'pw-1' });
    ctx.queue.endAnswer();
    await ctx.queue.drain();

    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].text).toBe('预热');
    expect(ctx.json.filter((m) => m.type === 'audio.start')).toHaveLength(1);
    expect(ctx.json.filter((m) => m.type === 'audio.end')).toEqual([
      { type: 'audio.end', segmentId: 'pw-1' },
    ]);
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:预热']);
    expect(ctx.errors).toHaveLength(0);
  });

  it('ignores prewarm while an answer run is active and keeps an unused prewarm idempotent', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.prewarm();
    ctx.queue.prewarm();
    // A second prewarm before the stream is claimed must reuse the in-flight
    // handshake instead of cancelling and reopening it (startAgentTurn +
    // turn_start both request a pre-open).
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].opts.signal?.aborted).toBe(false);

    ctx.queue.enqueueAnswer({ text: '首句', segmentId: 'pw-2' });
    ctx.queue.prewarm();
    expect(provider.calls).toHaveLength(1);
    ctx.queue.endAnswer();
    await ctx.queue.drain();
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].text).toBe('首句');
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:首句']);
  });

  it('cancels an unused prewarm on flush and starts a fresh stream for the next answer', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.prewarm();
    expect(provider.calls).toHaveLength(1);
    ctx.queue.flush();
    expect(provider.calls[0].opts.signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(provider.cancelSpies[0]).toHaveBeenCalled());

    ctx.queue.enqueueAnswer({ text: '新回答', segmentId: 'pw-3' });
    ctx.queue.endAnswer();
    await ctx.queue.drain();
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1].text).toBe('新回答');
    expect(ctx.json.filter((m) => m.type === 'audio.flush')).toEqual([{ type: 'audio.flush' }]);
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:新回答']);
  });

  it('swallows a prewarm failure quietly and falls back to a fresh stream', async () => {
    const debug = vi.fn();
    let attempt = 0;
    const provider: TTSProvider = {
      id: 'prewarm-fail-tts',
      synthesizeStream: async () => {
        attempt++;
        if (attempt === 1) throw new Error('prewarm failed');
        return {
          chunks: (async function* () {
            yield Buffer.from('fresh');
          })(),
          cancel: () => undefined,
        };
      },
    };
    const ctx = makeQueue(provider, { logger: { debug } });
    ctx.queue.prewarm();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ctx.errors).toHaveLength(0);
    expect(ctx.json).toHaveLength(0);
    expect(debug).toHaveBeenCalled();

    ctx.queue.enqueue({ kind: 'answer', text: '回退', segmentId: 'pw-4' });
    await ctx.queue.drain();
    expect(attempt).toBe(2);
    expect(ctx.binary.map((b) => b.toString())).toEqual(['fresh']);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'pw-4' });
  });

  it('prewarms a notice stream and claims it for the next notice without a second handshake', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.prewarmNotice();
    ctx.queue.prewarmNotice();
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].opts.signal).toBeInstanceOf(AbortSignal);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(ctx.binary).toHaveLength(0);
    expect(ctx.json).toHaveLength(0);

    ctx.queue.enqueue({ kind: 'notice', text: '提示一下', segmentId: 'np-1' });
    await ctx.queue.drain();

    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].text).toBe('提示一下');
    expect(ctx.json.filter((m) => m.type === 'audio.start')).toEqual([
      {
        type: 'audio.start',
        segmentId: 'np-1',
        kind: 'notice',
        format: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
      },
    ]);
    expect(ctx.json.filter((m) => m.type === 'audio.end')).toEqual([
      { type: 'audio.end', segmentId: 'np-1' },
    ]);
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:提示一下']);
    expect(ctx.errors).toHaveLength(0);
  });

  it("cancels only the notice prewarm slot with cancelPrewarm('notice')", async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.prewarm();
    ctx.queue.prewarmNotice();
    expect(provider.calls).toHaveLength(2);

    ctx.queue.cancelPrewarm('notice');
    expect(provider.calls[1].opts.signal?.aborted).toBe(true);
    expect(provider.calls[0].opts.signal?.aborted).toBe(false);
    await vi.waitFor(() => expect(provider.cancelSpies[1]).toHaveBeenCalled());

    ctx.queue.enqueue({ kind: 'notice', text: '新旁白', segmentId: 'np-cancel' });
    await ctx.queue.drain();
    expect(provider.calls).toHaveLength(3);
    expect(provider.calls[2].text).toBe('新旁白');
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:新旁白']);
    expect(provider.calls[0].opts.signal?.aborted).toBe(false);

    ctx.queue.cancelPrewarm();
    expect(provider.calls[0].opts.signal?.aborted).toBe(true);
  });

  it('flush and dispose cancel an unused notice prewarm', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.prewarmNotice();
    expect(provider.calls).toHaveLength(1);
    ctx.queue.flush();
    expect(provider.calls[0].opts.signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(provider.cancelSpies[0]).toHaveBeenCalled());

    ctx.queue.enqueue({ kind: 'notice', text: '新提示', segmentId: 'np-3' });
    await ctx.queue.drain();
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1].text).toBe('新提示');
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:新提示']);

    ctx.queue.prewarm();
    ctx.queue.prewarmNotice();
    expect(provider.calls).toHaveLength(4);
    ctx.queue.dispose();
    expect(provider.calls[2].opts.signal?.aborted).toBe(true);
    expect(provider.calls[3].opts.signal?.aborted).toBe(true);
    await vi.waitFor(() => {
      expect(provider.cancelSpies[2]).toHaveBeenCalled();
      expect(provider.cancelSpies[3]).toHaveBeenCalled();
    });
  });

  it('keeps notice prewarm separate from the answer slot and closes an open answer run', async () => {
    const provider = new FakeTtsProvider();
    const ctx = makeQueue(provider);
    ctx.queue.prewarmNotice();
    expect(provider.calls).toHaveLength(1);

    ctx.queue.enqueueAnswer({ text: '前句', segmentId: 'a-1' });
    ctx.queue.enqueue({ kind: 'notice', text: '旁白', segmentId: 'n-pw' });
    await ctx.queue.drain();

    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0].text).toBe('旁白');
    expect(provider.calls[1].text).toBe('前句');
    expect(
      ctx.json.filter((m) => m.type === 'audio.start').map((m) => [m.segmentId, m.kind]),
    ).toEqual([
      ['a-1', 'answer'],
      ['n-pw', 'notice'],
    ]);
    expect(ctx.json.filter((m) => m.type === 'audio.end').map((m) => m.segmentId)).toEqual([
      'a-1',
      'n-pw',
    ]);
    expect(ctx.binary.map((b) => b.toString())).toEqual(['audio:前句', 'audio:旁白']);
  });

  it('sends the first chunk immediately and coalesces later provider deltas', async () => {
    const gate = deferred();
    const first = Buffer.alloc(100, 1);
    const parts = [
      Buffer.alloc(1000, 2),
      Buffer.alloc(1000, 2),
      Buffer.alloc(900, 2),
      Buffer.alloc(500, 3),
    ];
    const provider: TTSProvider = {
      id: 'chunk-tts',
      synthesizeStream: async () => ({
        chunks: (async function* () {
          yield first;
          await gate.promise;
          for (const part of parts) yield part;
        })(),
        cancel: () => undefined,
      }),
    };
    const audioChunks: Buffer[] = [];
    const firstAudio = vi.fn();
    const fillerPcm: Buffer[] = [];
    const ctx = makeQueue(provider, {
      onAudioChunk: (chunk) => audioChunks.push(Buffer.from(chunk)),
      onFirstAudioChunk: firstAudio,
      onSynthesizedFiller: (_item, pcm) => fillerPcm.push(pcm),
    });
    ctx.queue.enqueue({ kind: 'filler', text: '合并测试', segmentId: 'co-1' });
    await vi.waitFor(() => expect(ctx.binary).toHaveLength(1));
    expect(ctx.binary[0].length).toBe(100);
    expect(ctx.binary[0].equals(first)).toBe(true);
    expect(firstAudio).toHaveBeenCalledTimes(1);
    expect(ctx.json.some((m) => m.type === 'audio.end')).toBe(false);

    gate.resolve();
    await ctx.queue.drain();

    // 24 kHz -> 60 ms = 2880 bytes: 1000+1000+900 = 2900 coalesces; 500 flushes at end.
    expect(ctx.binary.map((b) => b.length)).toEqual([100, 2900, 500]);
    expect(audioChunks.map((b) => b.length)).toEqual([100, 2900, 500]);
    const recv = Buffer.concat(ctx.binary);
    expect(recv.equals(Buffer.concat([first, ...parts]))).toBe(true);
    expect(fillerPcm).toHaveLength(1);
    expect(fillerPcm[0].equals(Buffer.concat([first, ...parts]))).toBe(true);
    expect(ctx.json).toContainEqual({ type: 'audio.end', segmentId: 'co-1' });
    expect(firstAudio).toHaveBeenCalledTimes(1);
  });
});
