import { describe, expect, it, vi } from 'vitest';
import { VoicePlaybackQueue } from './playback';

interface FakeSource {
  buffer: unknown;
  onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

class FakeAudioContext {
  currentTime = 0;
  sampleRate = 48_000;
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
  createBufferSource = vi.fn(() => {
    const source: FakeSource = {
      buffer: null,
      onended: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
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
    expect(queue.activeSourceCount).toBe(0);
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
  expect(queue.activeSourceCount).toBe(chunkCount);
  const starts = context.sources.map((source) => source.start.mock.calls[0]![0] as number);
  for (let i = 1; i < chunkCount; i++) {
    expect(starts[i]).toBeGreaterThanOrEqual(starts[i - 1]!);
  }
  expect(starts[chunkCount - 1]!).toBeGreaterThan(30);
});

it('signals playback backpressure at the high-water mark and resumes after draining', () => {
  const context = new FakeAudioContext();
  const states: boolean[] = [];
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext, {
    onBackpressure: (paused) => states.push(paused),
  });
  queue.beginSegment({ segmentId: 'long', kind: 'answer', sampleRate: 24_000 });
  const oneSecond = new Uint8Array(48_000);

  queue.pushChunk(oneSecond);
  expect(queue.isBackpressured).toBe(false);
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  expect(queue.isBackpressured).toBe(true);
  expect(states).toEqual([true]);

  // As playback drains below the low-water mark, resume the server pump.
  context.currentTime = 2.6;
  const last = context.sources[context.sources.length - 1]!;
  last.onended?.();
  expect(queue.isBackpressured).toBe(false);
  expect(states).toEqual([true, false]);

  // Flush while backpressured must also release the pause (barge-in/hangup).
  context.currentTime = 0;
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  expect(queue.isBackpressured).toBe(true);
  queue.flush();
  expect(queue.isBackpressured).toBe(false);
  expect(states).toEqual([true, false, true, false]);
});

it('drops unstarted filler clips when an answer segment starts and keeps a sounding filler', () => {
  const context = new FakeAudioContext();
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
  const oneSecond = new Uint8Array(48_000);
  queue.beginSegment({ segmentId: 'f1', kind: 'filler', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  expect(queue.activeSourceCount).toBe(2);
  const sounding = context.sources[0]!;
  const unstarted = context.sources[1]!;

  context.currentTime = 0.5;
  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  expect(queue.activeSourceCount).toBe(1);
  expect(unstarted.stop).toHaveBeenCalledTimes(1);
  expect(sounding.stop).not.toHaveBeenCalled();

  queue.pushChunk(oneSecond);
  expect(queue.activeSourceCount).toBe(2);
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
  expect(queue.activeSourceCount).toBe(1);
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
  const soundingGain = context.gains[0]!;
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
  expect(queue.activeSourceCount).toBe(1);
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

it('reports playback idle once the queue fully drains and names segments in backpressure hints', () => {
  const context = new FakeAudioContext();
  const idles: Array<string | undefined> = [];
  const hints: Array<{ paused: boolean; segmentId?: string }> = [];
  const queue = new VoicePlaybackQueue(context as unknown as AudioContext, {
    onIdle: (segmentId) => idles.push(segmentId),
    onBackpressure: (paused, segmentId) => hints.push({ paused, segmentId }),
  });
  const oneSecond = new Uint8Array(48_000);

  queue.beginSegment({ segmentId: 'a1', kind: 'answer', sampleRate: 24_000 });
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  queue.pushChunk(oneSecond);
  expect(hints).toContainEqual({ paused: true, segmentId: 'a1' });
  queue.endSegment('a1');
  expect(idles).toHaveLength(0);

  for (const source of context.sources) {
    source.onended?.();
  }
  expect(idles).toEqual(['a1']);
  // No duplicate idle notifications while already idle.
  queue.flush();
  expect(idles).toHaveLength(1);
});
