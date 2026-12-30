import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoicePlaybackQueue } from './playback';

interface FakeSource {
  buffer: unknown;
  onended: (() => void) | null;
  stopped: boolean;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

class FakeAudioContext {
  currentTime = 0;
  sampleRate = 48_000;
  baseLatency = 0;
  outputLatency = 0;
  destination = {};
  sources: FakeSource[] = [];
  createBuffer = vi.fn((_channels: number, length: number, rate: number) => {
    const data = new Float32Array(length);
    return {
      duration: length / rate,
      sampleRate: rate,
      data,
      getChannelData: () => ({ set: (values: Float32Array) => data.set(values) }),
    };
  });
  analyserData = new Float32Array(256);
  createAnalyser = vi.fn(() => ({
    fftSize: 256,
    smoothingTimeConstant: 0,
    connect: vi.fn(),
    getFloatTimeDomainData: (buffer: Float32Array) => {
      buffer.set(this.analyserData);
    },
  }));
  createBufferSource = vi.fn(() => {
    const source: FakeSource = {
      buffer: null,
      onended: null,
      stopped: false,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    source.stop.mockImplementation(() => {
      source.stopped = true;
    });
    this.sources.push(source);
    return source;
  });
  gains: Array<{
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    gain: {
      value: number;
      cancelScheduledValues: ReturnType<typeof vi.fn>;
      setValueAtTime: ReturnType<typeof vi.fn>;
      linearRampToValueAtTime: ReturnType<typeof vi.fn>;
    };
  }> = [];
  createGain = vi.fn(() => {
    const gain = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      gain: {
        value: 1,
        cancelScheduledValues: vi.fn(),
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
      },
    };
    this.gains.push(gain);
    return gain;
  });
}

function activeSources(context: FakeAudioContext): FakeSource[] {
  return context.sources.filter((source) => !source.stopped);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('VoicePlaybackQueue.isPlaying', () => {
  it('reports true while scheduled audio has not finished and false after it ends or is flushed', () => {
    const context = new FakeAudioContext();
    const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
    expect(queue.isPlaying()).toBe(false);
    expect(queue.isBusy()).toBe(false);

    queue.beginSegment({ segmentId: 's1', kind: 'answer', sampleRate: 24_000 });
    expect(queue.isBusy()).toBe(true);
    // 2400 mono s16 samples = 100 ms at 24 kHz.
    queue.pushChunk(new Uint8Array(4800));
    expect(queue.isPlaying()).toBe(true);
    expect(context.createBufferSource).toHaveBeenCalledTimes(1);

    context.currentTime = 0.2;
    expect(queue.isPlaying()).toBe(false);

    queue.beginSegment({ segmentId: 's2', kind: 'answer', sampleRate: 24_000 });
    queue.pushChunk(new Uint8Array(4800));
    expect(queue.isPlaying()).toBe(true);
    queue.flush();
    expect(queue.isPlaying()).toBe(false);
    expect(queue.isBusy()).toBe(false);
    expect(activeSources(context)).toHaveLength(0);
  });

  it('stays busy while a segment is open even between chunks, then clears on endSegment', () => {
    const context = new FakeAudioContext();
    const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
    queue.beginSegment({ segmentId: 's1', kind: 'answer', sampleRate: 24_000 });
    expect(queue.isPlaying()).toBe(false);
    expect(queue.isBusy()).toBe(true);
    queue.endSegment('s1');
    expect(queue.isBusy()).toBe(false);
  });
});

it('keeps chunk boundaries seamless without fading every frame', () => {
  const context = new FakeAudioContext();
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
  queue.beginSegment({ segmentId: 's1', kind: 'answer', sampleRate: 24000 });

  // Two 10 ms chunks of constant 0.5 amplitude (480 samples / 4800 bytes of PCM16).
  const pcm = new Int16Array(480).fill(16384);
  queue.pushChunk(new Uint8Array(pcm.buffer));
  queue.pushChunk(new Uint8Array(pcm.buffer));
  expect(context.sources).toHaveLength(2);

  const buffers = context.sources.map(
    (source) => (source.buffer as { data: Float32Array; sampleRate: number }).data,
  );
  const rates = context.sources.map(
    (source) => (source.buffer as { data: Float32Array; sampleRate: number }).sampleRate,
  );
  expect(rates).toEqual([48000, 48000]);
  // First buffer fades in only at its start; its tail is full amplitude.
  expect(Math.abs(buffers[0]![0]!)).toBeLessThan(0.1);
  expect(buffers[0]![buffers[0]!.length - 1]).toBeGreaterThan(0.45);
  // Second buffer starts at full amplitude (no fade-out/fade-in dip) and is
  // scheduled immediately after the first at the exact boundary.
  expect(buffers[1]![0]).toBeGreaterThan(0.45);
  const firstStart = context.sources[0]!.start.mock.calls[0]![0] as number;
  const secondStart = context.sources[1]!.start.mock.calls[0]![0] as number;
  const firstDuration = (context.sources[0]!.buffer as { duration: number }).duration;
  expect(secondStart).toBeCloseTo(firstStart + firstDuration, 5);
});

it('schedules long replies beyond 30 seconds without silently dropping chunks', () => {
  const context = new FakeAudioContext();
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
  queue.beginSegment({ segmentId: 'long', kind: 'answer', sampleRate: 24_000 });
  // 40 chunks of 1 s each (24 kHz mono PCM16 = 48 000 bytes/s).
  const oneSecond = new Uint8Array(48_000);
  const chunkCount = 40;
  for (let i = 0; i < chunkCount; i++) queue.pushChunk(oneSecond);

  expect(context.createBufferSource).toHaveBeenCalledTimes(chunkCount);
  expect(activeSources(context)).toHaveLength(chunkCount);
  const starts = context.sources.map((source) => source.start.mock.calls[0]![0] as number);
  for (let i = 1; i < chunkCount; i++) {
    expect(starts[i]).toBeGreaterThanOrEqual(starts[i - 1]!);
  }
  expect(starts[chunkCount - 1]!).toBeGreaterThan(30);
});

it('signals playback backpressure at the high-water mark and resumes below the 1 s low-water mark', () => {
  const context = new FakeAudioContext();
  const states: boolean[] = [];
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext, {
    onBackpressure: (paused) => states.push(paused),
  });
  queue.beginSegment({ segmentId: 'long', kind: 'answer', sampleRate: 24_000 });
  const oneSecond = new Uint8Array(48_000);

  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  expect(states).toEqual([]);
  queue.pushChunk(oneSecond);
  expect(states).toEqual([true]);

  // 0.8 s ahead of playback is now below the raised 1 s low-water mark.
  context.currentTime = 2.2;
  const last = context.sources[context.sources.length - 1]!;
  last.onended?.();
  expect(states).toEqual([true, false]);

  // Flush while backpressured must also release the pause (barge-in/hangup).
  context.currentTime = 0;
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  expect(states).toEqual([true, false, true]);
  queue.flush();
  expect(states).toEqual([true, false, true, false]);
});

it('drops unstarted filler clips when an answer segment starts and keeps a sounding filler', () => {
  const context = new FakeAudioContext();
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
  const oneSecond = new Uint8Array(48_000);
  queue.beginSegment({ segmentId: 'f1', kind: 'filler', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  expect(activeSources(context)).toHaveLength(2);
  const sounding = context.sources[0]!;
  const unstarted = context.sources[1]!;

  context.currentTime = 0.5;
  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  expect(activeSources(context)).toHaveLength(1);
  expect(unstarted.stop).toHaveBeenCalledTimes(1);
  expect(sounding.stop).not.toHaveBeenCalled();

  queue.pushChunk(oneSecond);
  expect(activeSources(context)).toHaveLength(2);
  const answer = context.sources[context.sources.length - 1]!;
  expect(answer.start.mock.calls[0]![0] as number).toBeGreaterThanOrEqual(0.99);
});

it('only ends the segment matching endSegment and clears answer suppression on flush', () => {
  const context = new FakeAudioContext();
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
  const oneSecond = new Uint8Array(48_000);
  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  queue.endSegment('other');
  expect(queue.isBusy()).toBe(true);
  queue.endSegment('a1');
  expect(queue.isBusy()).toBe(false);

  queue.beginSegment({ segmentId: 'a2', kind: 'answer', sampleRate: 24_000 });
  queue.flush();
  queue.beginSegment({ segmentId: 'f1', kind: 'filler', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  expect(activeSources(context)).toHaveLength(1);
  expect(queue.isPlaying()).toBe(true);
});

it('interrupts the previous reply with a short fade when a new answer segment starts', () => {
  const context = new FakeAudioContext();
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
  const oneSecond = new Uint8Array(48_000);

  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  const sounding = context.sources[0]!;
  const unstarted = context.sources[1]!;
  const soundingGain = context.gains[1]!;
  expect(context.sources).toHaveLength(2);

  // New reply starts while a1 is still audible (t=0.5 of a 0.99 s second chunk
  // and a chunk scheduled at 0.99).
  context.currentTime = 0.5;
  queue.beginSegment({ segmentId: 'a2', kind: 'answer', sampleRate: 24_000 });
  expect(soundingGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, expect.any(Number));
  expect(sounding.stop).toHaveBeenCalledWith(expect.any(Number));
  expect(unstarted.stop).toHaveBeenCalledTimes(1);
  expect(unstarted.disconnect).toHaveBeenCalled();

  queue.pushChunk(oneSecond);
  const newSource = context.sources[context.sources.length - 1]!;
  const newStart = newSource.start.mock.calls[0]![0] as number;
  // The new reply starts right after the ~35 ms fade instead of queueing
  // behind the interrupted reply's remaining audio.
  expect(newStart).toBeGreaterThanOrEqual(0.5);
  expect(newStart).toBeLessThan(0.6);
  expect(activeSources(context)).toHaveLength(1);
});

it('lets a new turn filler cut off the previous reply audio tail', () => {
  const context = new FakeAudioContext();
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
  const oneSecond = new Uint8Array(48_000);

  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.endSegment('a1');
  const old = context.sources[0]!;
  context.currentTime = 0.3;

  queue.beginSegment({ segmentId: 'f1', kind: 'filler', sampleRate: 24_000 });
  expect(old.stop).toHaveBeenCalledWith(expect.any(Number));
  queue.pushChunk(oneSecond);
  const filler = context.sources[context.sources.length - 1]!;
  expect(filler.start.mock.calls[0]![0] as number).toBeGreaterThanOrEqual(0.3);
  expect(filler.start.mock.calls[0]![0] as number).toBeLessThan(0.4);
});

it('does not delay playback.idle until the original end of an interrupted reply', () => {
  vi.useFakeTimers();
  const context = new FakeAudioContext();
  const idles: Array<string | undefined> = [];
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext, {
    onIdle: (segmentId) => idles.push(segmentId),
  });
  const oneSecond = new Uint8Array(48_000);

  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  context.currentTime = 0.5;
  queue.beginSegment({ segmentId: 'a2', kind: 'answer', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.endSegment('a2');

  const answer = context.sources[context.sources.length - 1]!;
  const answerEnd =
    (answer.start.mock.calls[0]![0] as number) + (answer.buffer as { duration: number }).duration;
  context.currentTime = answerEnd;
  answer.onended?.();
  expect(idles).toEqual(['a2']);
});

it('delays playback.idle until the audible end includes base + output latency', () => {
  vi.useFakeTimers();
  const context = new FakeAudioContext();
  context.baseLatency = 0.02;
  context.outputLatency = 0.05;
  const idles: Array<string | undefined> = [];
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext, {
    onIdle: (segmentId) => idles.push(segmentId),
  });
  const oneSecond = new Uint8Array(48_000);

  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.endSegment('a1');
  const source = context.sources[0]!;
  context.currentTime = 1;
  source.onended?.();
  // Render finished at 1 s, but the tail is audible until 1 s + 70 ms.
  expect(idles).toEqual([]);
  expect(queue.isPlaying()).toBe(true);

  vi.advanceTimersByTime(69);
  expect(idles).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(idles).toEqual(['a1']);
  expect(queue.isPlaying()).toBe(false);
});

it('cancels the pending idle timer while held and resumes it on barge-in cancel', () => {
  vi.useFakeTimers();
  const context = new FakeAudioContext();
  context.outputLatency = 0.07;
  const idles: Array<string | undefined> = [];
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext, {
    onIdle: (segmentId) => idles.push(segmentId),
  });
  const oneSecond = new Uint8Array(48_000);

  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.endSegment('a1');
  context.currentTime = 1;
  context.sources[0]!.onended?.();

  queue.holdForBargeIn();
  vi.advanceTimersByTime(500);
  expect(idles).toEqual([]);
  expect(queue.isBusy()).toBe(true);

  queue.resumeFromBargeIn();
  vi.advanceTimersByTime(69);
  expect(idles).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(idles).toEqual(['a1']);
});

describe('soft barge-in hold and resume', () => {
  it('preserves the unplayed tail, buffers bytes and defers endSegment until barge_in.cancel', () => {
    const context = new FakeAudioContext();
    const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
    const oneSecond = new Uint8Array(48_000);

    queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
    queue.pushChunk(oneSecond);
    queue.pushChunk(oneSecond);
    expect(context.sources).toHaveLength(2);
    const first = context.sources[0]!;
    const second = context.sources[1]!;

    // Hold at 0.5 s into the first 1 s chunk: the 20 ms hold fade-out is
    // already heard, so ~0.48 s of chunk 1 and all of chunk 2 remain unplayed.
    context.currentTime = 0.5;
    queue.holdForBargeIn();
    // Idempotent second hold.
    queue.holdForBargeIn();
    expect(first.stop).toHaveBeenCalledWith(expect.any(Number));
    expect(second.stop).toHaveBeenCalledTimes(1);
    expect(queue.isBusy()).toBe(true);

    // In-flight raw bytes and audio.end are buffered/deferred while held.
    queue.pushChunk(oneSecond);
    queue.endSegment('a1');
    expect(context.createBufferSource).toHaveBeenCalledTimes(2);
    expect(queue.isBusy()).toBe(true);

    context.currentTime = 0.8;
    queue.resumeFromBargeIn();
    queue.resumeFromBargeIn();

    // Two retained tails (~0.48 s + 1 s) plus the buffered 1 s chunk.
    expect(context.createBufferSource).toHaveBeenCalledTimes(5);
    const firstTail = context.sources[2]!;
    const secondTail = context.sources[3]!;
    const bufferedChunk = context.sources[4]!;
    expect((firstTail.buffer as { duration: number }).duration).toBeCloseTo(0.48, 3);
    expect(firstTail.start).toHaveBeenCalledWith(0.8);
    // Short fade-in on the first resumed chunk.
    expect(Math.abs((firstTail.buffer as { data: Float32Array }).data[0]!)).toBeLessThan(0.1);
    expect(secondTail.start.mock.calls[0]![0] as number).toBeCloseTo(1.28, 3);
    expect(bufferedChunk.start.mock.calls[0]![0] as number).toBeCloseTo(2.28, 3);

    // The deferred endSegment ran after the buffered chunk was scheduled.
    queue.pushChunk(oneSecond);
    expect(context.createBufferSource).toHaveBeenCalledTimes(5);
    expect(queue.isPlaying()).toBe(true);
  });

  it('replays begin/chunk/end events buffered during a hold in arrival order', () => {
    const context = new FakeAudioContext();
    const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
    const oneSecondAt24k = new Uint8Array(48_000);
    const oneSecondAt16k = new Uint8Array(32_000);

    queue.beginSegment({ segmentId: 'f1', kind: 'filler', sampleRate: 24_000 });
    queue.pushChunk(oneSecondAt24k);
    context.currentTime = 0.2;
    queue.holdForBargeIn();

    // In-flight messages from before the server saw barge_in: more old filler
    // audio, its end, then a new answer segment with its own sample rate.
    queue.pushChunk(oneSecondAt24k);
    queue.endSegment('f1');
    queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 16_000 });
    queue.pushChunk(oneSecondAt16k);
    queue.endSegment('a1');
    expect(context.createBufferSource).toHaveBeenCalledTimes(1);

    queue.resumeFromBargeIn();
    expect(context.createBufferSource).toHaveBeenCalledTimes(4);
    const resumedTail = context.sources[1]!;
    const oldFiller = context.sources[2]!;
    const newAnswer = context.sources[3]!;
    expect((resumedTail.buffer as { duration: number }).duration).toBeCloseTo(0.78, 3);
    expect((oldFiller.buffer as { duration: number }).duration).toBeCloseTo(1, 3);
    expect((newAnswer.buffer as { duration: number }).duration).toBeCloseTo(1, 3);
    // The new segment's audio.end was replayed after its chunk (not before).
    queue.pushChunk(oneSecondAt16k);
    expect(context.createBufferSource).toHaveBeenCalledTimes(4);
  });

  it('drops the held state and buffered bytes when audio.flush accepts the barge-in', () => {
    const context = new FakeAudioContext();
    const idles: Array<string | undefined> = [];
    const queue = new VoicePlaybackQueue(context as unknown as AudioContext, {
      onIdle: (segmentId) => idles.push(segmentId),
    });
    const oneSecond = new Uint8Array(48_000);

    queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
    queue.pushChunk(oneSecond);
    context.currentTime = 0.2;
    queue.holdForBargeIn();
    queue.pushChunk(oneSecond);
    queue.endSegment('a1');

    queue.flush();

    expect(queue.isBusy()).toBe(false);
    expect(queue.isPlaying()).toBe(false);
    expect(idles).toEqual(['a1']);
    // Held tail/buffered bytes are gone: resuming and pushing do nothing.
    queue.resumeFromBargeIn();
    queue.pushChunk(oneSecond);
    expect(context.createBufferSource).toHaveBeenCalledTimes(1);
    expect(activeSources(context)).toHaveLength(0);
  });
});

describe('selective audio.flush(segmentId)', () => {
  it('clears only sources and state matching the segment id', () => {
    const context = new FakeAudioContext();
    const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
    const oneSecond = new Uint8Array(48_000);

    // A sounding filler plus a queued answer can coexist when the answer starts
    // before the filler finishes; selective flush must only drop the filler.
    queue.beginSegment({ segmentId: 'f1', kind: 'filler', sampleRate: 24_000 });
    queue.pushChunk(oneSecond);
    queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
    context.currentTime = 0.2;
    queue.pushChunk(oneSecond);
    const fillerSource = context.sources[0]!;
    const answerSource = context.sources[1]!;

    queue.flush('f1');
    expect(fillerSource.stop).toHaveBeenCalled();
    expect(answerSource.stop).not.toHaveBeenCalled();
    expect(queue.isBusy()).toBe(true);

    // Current segment state survived: chunks keep scheduling.
    queue.pushChunk(oneSecond);
    expect(context.createBufferSource).toHaveBeenCalledTimes(3);

    // Flushing the current segment clears its state and stops its sources.
    queue.flush('a1');
    expect(queue.isBusy()).toBe(false);
    queue.pushChunk(oneSecond);
    expect(context.createBufferSource).toHaveBeenCalledTimes(3);
  });

  it('cancels held state only when the flushed segment owns the held audio', () => {
    const context = new FakeAudioContext();
    const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
    const oneSecond = new Uint8Array(48_000);

    queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
    queue.pushChunk(oneSecond);
    context.currentTime = 0.2;
    queue.holdForBargeIn();
    queue.flush('other');
    expect(queue.isBusy()).toBe(true);
    queue.flush('a1');
    expect(queue.isBusy()).toBe(false);
  });
});

it('mutes output through a master gain while playback and idle keep advancing', () => {
  vi.useFakeTimers();
  const context = new FakeAudioContext();
  context.analyserData.fill(0.1);
  const idles: Array<string | undefined> = [];
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext, {
    onIdle: (segmentId) => idles.push(segmentId),
  });
  expect(queue.getOutputLevel()).toBeCloseTo(0.22, 2);
  const oneSecond = new Uint8Array(48_000);

  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);

  queue.setOutputMuted(true);
  expect(context.gains[0]!.gain.value).toBe(0);
  // The queue stays busy/audible for scheduling and the server sees the same
  // playback.idle transition as an unmuted reply.
  expect(queue.isBusy()).toBe(true);
  queue.pushChunk(oneSecond);
  queue.endSegment('a1');
  expect(context.createBufferSource).toHaveBeenCalledTimes(2);

  context.currentTime = 1;
  context.sources[0]!.onended?.();
  expect(idles).toEqual([]);
  context.currentTime = 2;
  context.sources[1]!.onended?.();
  expect(idles).toEqual(['a1']);

  queue.setOutputMuted(false);
  expect(context.gains[0]!.gain.value).toBe(1);
});

it('fades sounding sources out before stopping on flush and drops unstarted ones immediately', () => {
  const context = new FakeAudioContext();
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
  const oneSecond = new Uint8Array(48_000);
  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  const sounding = context.sources[0]!;
  const unstarted = context.sources[1]!;
  const gain = context.gains[1]!;
  context.currentTime = 0.5;

  queue.flush();
  expect(gain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, expect.any(Number));
  expect(sounding.stop).toHaveBeenCalledWith(expect.any(Number));
  expect(unstarted.stop).toHaveBeenCalledTimes(1);
});
