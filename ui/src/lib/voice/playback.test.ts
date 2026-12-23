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
  sampleRate = 24_000;
  destination = {};
  sources: FakeSource[] = [];
  createBuffer = vi.fn((_channels: number, length: number, rate: number) => ({
    duration: length / rate,
    getChannelData: () => ({ set: () => {} }),
  }));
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
}

describe('VoicePlaybackQueue.isPlaying', () => {
  it('reports true while scheduled audio has not finished and false after it ends or is flushed', () => {
    const context = new FakeAudioContext();
    const queue = new VoicePlaybackQueue(context as unknown as AudioContext);
    expect(queue.isPlaying()).toBe(false);

    queue.beginSegment({ segmentId: 's1', kind: 'answer', sampleRate: 24_000 });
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
    expect(queue.activeSourceCount).toBe(0);
  });
});
