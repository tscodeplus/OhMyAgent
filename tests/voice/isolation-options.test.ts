import { describe, expect, it, vi } from 'vitest';
import { AlkoveIsolationProvider } from '../../src/voice/isolation/index.js';

const alkoveMock = vi.hoisted(() => ({
  configure: vi.fn(),
  stream: vi.fn(),
}));

vi.mock('alkove', () => ({
  Alkove: {
    configure: alkoveMock.configure,
    stream: alkoveMock.stream,
  },
}));

describe('Alkove isolation options and queue bounds', () => {
  it('maps strength and filtered passthrough options onto Alkove.stream', async () => {
    const seen: Array<Record<string, unknown>> = [];
    alkoveMock.stream.mockImplementation(async function* (
      source: AsyncIterable<Float32Array>,
      options: Record<string, unknown>,
    ) {
      seen.push(options);
      for await (const frame of source) {
        yield { audio: frame };
      }
    });

    const provider = new AlkoveIsolationProvider();
    const outputs: Buffer[] = [];
    const session = await provider.createSession({
      sampleRate: 16000,
      strength: 0.8,
      voiceprint: 'vp-session',
      options: {
        focus: {
          strength: 0.2,
          lowPower: true,
          whispers: false,
          voiceprint: 'vp-nested',
        },
        cue: { confidence: 0.7, startSecs: 0.1, bogus: 42 },
        normalize: true,
        rate: 48000,
        signal: new AbortController().signal,
      },
      onAudio: (pcm) => outputs.push(pcm),
    });

    session.pushPcm(Buffer.alloc(1280));
    await session.close();

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      focus: {
        strength: 0.8,
        voiceprint: 'vp-nested',
        lowPower: true,
        whispers: false,
      },
      cue: { confidence: 0.7, startSecs: 0.1 },
      normalize: true,
      rate: 16000,
    });
    expect(outputs).toHaveLength(1);
  });

  it('degrades to raw PCM passthrough when the input queue overflows', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    alkoveMock.stream.mockImplementation(async function* (source: AsyncIterable<Float32Array>) {
      await gate;
      for await (const frame of source) {
        yield { audio: frame };
      }
    });

    const warnings: string[] = [];
    const outputs: Buffer[] = [];
    const provider = new AlkoveIsolationProvider();
    const session = await provider.createSession({
      sampleRate: 16000,
      onAudio: (pcm) => outputs.push(pcm),
      logger: { warn: (message) => warnings.push(message) },
    });

    const frame = Buffer.alloc(1280, 3); // 640 samples at 16 kHz
    const frames = 200; // 128,000 samples > 5 s (80,000 samples) bound
    for (let i = 0; i < frames; i++) session.pushPcm(frame);

    const stats = session.getStats?.();
    expect(stats?.degraded).toBe(true);
    expect(stats?.framesIn).toBe(frames);
    expect(warnings.some((message) => message.includes('overflow'))).toBe(true);
    // Queued audio was discarded rather than growing unbounded; the overflow
    // frame and subsequent frames passed through raw.
    expect(outputs.length).toBeGreaterThan(0);
    expect(outputs.length).toBeLessThan(frames);
    expect(outputs.every((out) => out.equals(frame))).toBe(true);

    release();
    await session.close();
    const afterClose = session.getStats?.();
    expect(afterClose?.framesOut).toBe(outputs.length);
    expect(afterClose?.degraded).toBe(true);
  });
});
