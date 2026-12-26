import { beforeEach, describe, expect, it, vi } from 'vitest';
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

const FRAME_BYTES = 1280; // 40 ms at 16 kHz PCM16LE

function speechFrame(): Buffer {
  return Buffer.alloc(FRAME_BYTES, 3);
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Alkove isolation non-bypass buffering bound', () => {
  beforeEach(() => {
    alkoveMock.configure.mockClear();
    alkoveMock.stream.mockReset();
  });

  it('degrades early on model backlog when model consumes input but never yields output', async () => {
    const consumed: Float32Array[] = [];
    alkoveMock.stream.mockImplementation(async function* (source: AsyncIterable<Float32Array>) {
      for await (const frame of source) {
        consumed.push(Float32Array.from(frame));
        // Model is consuming input while inference output stalls.
      }
    });

    const outputs: Buffer[] = [];
    const warnings: string[] = [];
    const provider = new AlkoveIsolationProvider();
    const session = await provider.createSession({
      sampleRate: 16000,
      quietBypass: false,
      onAudio: (pcm) => outputs.push(Buffer.from(pcm)),
      logger: { warn: (message) => warnings.push(message) },
    });

    const frame = speechFrame();
    const frames = 130;
    // Yield between pushes so the input queue drains into the model; the
    // unreceived model output still grows past the small backlog bound.
    for (let i = 0; i < frames; i++) {
      session.pushPcm(Buffer.from(frame));
      await yieldToEventLoop();
    }

    // Only the small backlog window reached the model before degrading; the
    // pending raw tail is spliced in order and every frame is preserved.
    expect(consumed.length).toBeGreaterThan(0);
    expect(consumed.length).toBeLessThanOrEqual(3);
    expect(warnings.some((message) => message.includes('backlog'))).toBe(true);
    expect(warnings.some((message) => message.includes('overflow'))).toBe(false);
    expect(outputs).toHaveLength(frames);
    expect(outputs.every((pcm) => pcm.equals(frame))).toBe(true);
    expect(session.getStats?.()).toMatchObject({
      framesIn: frames,
      framesOut: outputs.length,
      bytesIn: FRAME_BYTES * frames,
      bytesOut: FRAME_BYTES * outputs.length,
      degraded: true,
      degradeReason: 'backlog',
    });

    await session.close();
  });

  it('bounds close() when the model stream never settles and forwards the pending tail raw', async () => {
    let releaseHang!: () => void;
    const hang = new Promise<void>((resolve) => {
      releaseHang = resolve;
    });
    const consumed: Float32Array[] = [];
    alkoveMock.stream.mockImplementation(async function* (source: AsyncIterable<Float32Array>) {
      for await (const frame of source) {
        consumed.push(Float32Array.from(frame));
      }
      await hang;
    });

    const outputs: Buffer[] = [];
    const warnings: string[] = [];
    const provider = new AlkoveIsolationProvider();
    const session = await provider.createSession({
      sampleRate: 16000,
      quietBypass: false,
      onAudio: (pcm) => outputs.push(Buffer.from(pcm)),
      logger: { warn: (message) => warnings.push(message) },
    });

    const frame = speechFrame();
    session.pushPcm(Buffer.from(frame));
    await yieldToEventLoop();
    expect(consumed).toHaveLength(1);
    expect(outputs).toHaveLength(0);

    const started = Date.now();
    await session.close();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(2000);
    expect(warnings.some((message) => message.includes('timed out'))).toBe(true);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.equals(frame)).toBe(true);
    expect(session.getStats?.()).toMatchObject({
      framesIn: 1,
      framesOut: 1,
      degraded: true,
      degradeReason: 'close_timeout',
    });

    releaseHang();
    await yieldToEventLoop();
  });
});
