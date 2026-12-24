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
const MAX_BOUNDED_FRAMES = 125; // 5 s at 640 samples/frame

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

  it('degrades when the model consumes input but never yields output', async () => {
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
    // retained output segments (not the input queue) must hit the bound.
    for (let i = 0; i < frames; i++) {
      session.pushPcm(Buffer.from(frame));
      await yieldToEventLoop();
    }

    expect(consumed.length).toBeGreaterThanOrEqual(MAX_BOUNDED_FRAMES - 5);
    expect(warnings.some((message) => message.includes('overflow'))).toBe(true);
    expect(outputs.length).toBeGreaterThan(0);
    expect(outputs.length).toBeLessThan(frames);
    expect(outputs.every((pcm) => pcm.equals(frame))).toBe(true);
    expect(session.getStats?.()).toMatchObject({
      framesIn: frames,
      framesOut: outputs.length,
      bytesIn: FRAME_BYTES * frames,
      bytesOut: FRAME_BYTES * outputs.length,
      degraded: true,
    });

    await session.close();
  });
});
