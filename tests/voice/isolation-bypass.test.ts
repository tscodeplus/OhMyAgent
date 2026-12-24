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
const FRAME_SAMPLES = FRAME_BYTES / 2;

function constantFrame(sample: number): Buffer {
  const frame = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_SAMPLES; i++) frame.writeInt16LE(sample, i * 2);
  return frame;
}

const flush = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Mock model output negates samples so processed vs bypassed frames are distinguishable. */
function negate(frame: Float32Array): Float32Array {
  const out = new Float32Array(frame.length);
  for (let i = 0; i < frame.length; i++) out[i] = -(frame[i] ?? 0);
  return out;
}

/**
 * Mock stream that yields the processed previous frame when the next arrives
 * (matching Alkove's lookahead tail) and emits the final frame at stream end.
 */
function mockLookaheadStream(inputFrames: Float32Array[]) {
  alkoveMock.stream.mockImplementation(async function* (source: AsyncIterable<Float32Array>) {
    let pending: Float32Array | null = null;
    for await (const frame of source) {
      inputFrames.push(Float32Array.from(frame));
      if (pending) yield { audio: negate(pending) };
      pending = frame;
    }
    if (pending) yield { audio: negate(pending) };
  });
}

/** Mock stream that processes each frame immediately. */
function mockImmediateStream(inputFrames: Float32Array[]) {
  alkoveMock.stream.mockImplementation(async function* (source: AsyncIterable<Float32Array>) {
    for await (const frame of source) {
      inputFrames.push(Float32Array.from(frame));
      yield { audio: negate(frame) };
    }
  });
}

async function pushAndSettle(
  session: Awaited<ReturnType<AlkoveIsolationProvider['createSession']>>,
  frame: Buffer,
): Promise<void> {
  session.pushPcm(frame);
  await flush();
}

describe('Alkove quiet-environment isolation bypass', () => {
  beforeEach(() => {
    alkoveMock.configure.mockClear();
    alkoveMock.stream.mockReset();
  });

  it('skips model inference for quiet frames, forwards raw PCM in order, and keeps stats coherent', async () => {
    const inputFrames: Float32Array[] = [];
    mockImmediateStream(inputFrames);
    const outputs: Buffer[] = [];
    const warnings: string[] = [];
    const provider = new AlkoveIsolationProvider();
    const session = await provider.createSession({
      sampleRate: 16000,
      quietBypassHangoverMs: 80,
      onAudio: (pcm) => outputs.push(pcm),
      logger: { warn: (message) => warnings.push(message) },
    });
    const quiet = constantFrame(10); // ~-70 dBFS, clearly quiet
    for (let i = 0; i < 8; i++) session.pushPcm(Buffer.from(quiet));
    await session.close();

    expect(alkoveMock.stream).toHaveBeenCalledTimes(1);
    expect(inputFrames).toHaveLength(0);
    expect(outputs).toHaveLength(8);
    expect(outputs.every((out) => out.equals(quiet))).toBe(true);
    expect(warnings).toEqual([]);
    const stats = session.getStats?.();
    expect(stats).toMatchObject({
      provider: 'alkove',
      framesIn: 8,
      framesOut: 8,
      bytesIn: FRAME_BYTES * 8,
      bytesOut: FRAME_BYTES * 8,
      bypassedFrames: 8,
      bypassedBytes: FRAME_BYTES * 8,
      degraded: false,
    });
  });

  it('preserves order across silence -> speech -> hangover -> silence -> speech transitions', async () => {
    const inputFrames: Float32Array[] = [];
    mockImmediateStream(inputFrames);
    const outputs: Buffer[] = [];
    const provider = new AlkoveIsolationProvider();
    const session = await provider.createSession({
      sampleRate: 16000,
      quietBypassHangoverMs: 80,
      onAudio: (pcm) => outputs.push(pcm),
    });
    const quiet = constantFrame(10);
    const speech = constantFrame(8192);

    // 2 quiet (initial bypass), 2 speech, 5 quiet (2 kept as hangover + 3 bypass),
    // 2 speech, 1 quiet (kept as hangover, processed).
    const inputs = [
      quiet,
      quiet,
      speech,
      speech,
      quiet,
      quiet,
      quiet,
      quiet,
      quiet,
      speech,
      speech,
      quiet,
    ];
    for (const frame of inputs) await pushAndSettle(session, Buffer.from(frame));
    await session.close();

    expect(inputFrames).toHaveLength(7); // 2 + 2 + 2 + 1 processed frames
    expect(outputs).toHaveLength(inputs.length);
    const outputSamples = outputs.map((pcm) => pcm.readInt16LE(0));
    // Bypass frames pass through raw (+10); processed frames are negated by the mock.
    expect(outputSamples).toEqual([
      10, 10, -8192, -8192, -10, -10, 10, 10, 10, -8192, -8192, -10,
    ]);
    const totalBytes = outputs.reduce((sum, pcm) => sum + pcm.length, 0);
    expect(totalBytes).toBe(FRAME_BYTES * inputs.length);
    const stats = session.getStats?.();
    expect(stats).toMatchObject({
      framesIn: inputs.length,
      framesOut: inputs.length,
      bytesIn: FRAME_BYTES * inputs.length,
      bytesOut: FRAME_BYTES * inputs.length,
      bypassedFrames: 5,
      bypassedBytes: FRAME_BYTES * 5,
      degraded: false,
    });
  });

  it('splices the small pending model tail raw and recovers processed speech without loss or duplication', async () => {
    const inputFrames: Float32Array[] = [];
    mockLookaheadStream(inputFrames);
    const outputs: Buffer[] = [];
    const warnings: string[] = [];
    const provider = new AlkoveIsolationProvider();
    const session = await provider.createSession({
      sampleRate: 16000,
      quietBypassHangoverMs: 80,
      onAudio: (pcm) => outputs.push(pcm),
      logger: { warn: (message) => warnings.push(message) },
    });
    const quiet = constantFrame(10);
    const speech = constantFrame(8192);

    // Q(initial bypass), L1, L2, S1/S2(processed hangover), S3(bypass -> splice S2 tail), L3(recovery).
    const inputs = [quiet, speech, speech, quiet, quiet, quiet, speech];
    for (const frame of inputs) await pushAndSettle(session, Buffer.from(frame));
    await session.close();

    expect(inputFrames).toHaveLength(5); // Q and S3 bypassed; S2 tail was spliced raw
    expect(warnings).toEqual([]);
    expect(outputs).toHaveLength(inputs.length);
    expect(outputs.map((pcm) => pcm.readInt16LE(0))).toEqual([
      10, -8192, -8192, -10, 10, 10, -8192,
    ]);
    const totalBytes = outputs.reduce((sum, pcm) => sum + pcm.length, 0);
    expect(totalBytes).toBe(FRAME_BYTES * inputs.length);
    const stats = session.getStats?.();
    expect(stats).toMatchObject({
      framesIn: inputs.length,
      framesOut: inputs.length,
      bytesIn: FRAME_BYTES * inputs.length,
      bytesOut: FRAME_BYTES * inputs.length,
      bypassedFrames: 2,
      bypassedBytes: FRAME_BYTES * 2,
      degraded: false,
    });
  });

  it('can be disabled and keeps quiet frames on the model when quietBypass is false', async () => {
    const inputFrames: Float32Array[] = [];
    mockImmediateStream(inputFrames);
    const outputs: Buffer[] = [];
    const provider = new AlkoveIsolationProvider();
    const session = await provider.createSession({
      sampleRate: 16000,
      quietBypass: false,
      onAudio: (pcm) => outputs.push(pcm),
    });
    const quiet = constantFrame(10);
    await pushAndSettle(session, Buffer.from(quiet));
    await pushAndSettle(session, Buffer.from(quiet));
    await session.close();

    expect(inputFrames).toHaveLength(2);
    expect(outputs.map((pcm) => pcm.readInt16LE(0))).toEqual([-10, -10]);
    expect(session.getStats?.()).toMatchObject({
      framesIn: 2,
      framesOut: 2,
      bypassedFrames: 0,
      bypassedBytes: 0,
      degraded: false,
    });
  });

  it('respects a conservative custom quiet threshold', async () => {
    const inputFrames: Float32Array[] = [];
    mockImmediateStream(inputFrames);
    const outputs: Buffer[] = [];
    const provider = new AlkoveIsolationProvider();
    const session = await provider.createSession({
      sampleRate: 16000,
      quietBypassThresholdDbfs: -80,
      onAudio: (pcm) => outputs.push(pcm),
    });
    // ~-70 dBFS is quiet for the default (-55) but above the stricter -80 threshold.
    const lowNoise = constantFrame(10);
    await pushAndSettle(session, Buffer.from(lowNoise));
    await session.close();

    expect(inputFrames).toHaveLength(1);
    expect(outputs.map((pcm) => pcm.readInt16LE(0))).toEqual([-10]);
    expect(session.getStats?.()?.bypassedFrames).toBe(0);
  });

  it('degrades to ordered raw passthrough on stream failure without stalling later bypass frames', async () => {
    alkoveMock.stream.mockImplementation(async function* (source: AsyncIterable<Float32Array>) {
      for await (const _frame of source) {
        throw new Error('model boom');
      }
    });
    const outputs: Buffer[] = [];
    const warnings: string[] = [];
    const provider = new AlkoveIsolationProvider();
    const session = await provider.createSession({
      sampleRate: 16000,
      onAudio: (pcm) => outputs.push(pcm),
      logger: { warn: (message) => warnings.push(message) },
    });
    const quiet = constantFrame(10);
    const speech = constantFrame(8192);

    await pushAndSettle(session, Buffer.from(quiet)); // initial bypass raw
    await pushAndSettle(session, Buffer.from(speech)); // starts/feed stream -> failure
    await pushAndSettle(session, Buffer.from(quiet));
    await pushAndSettle(session, Buffer.from(quiet));
    await session.close();

    expect(warnings.some((message) => message.includes('stream failed'))).toBe(true);
    // Quiet bypass before failure was emitted; the failed speech frame cannot be
    // recovered (existing degraded behavior); subsequent frames pass through raw in order.
    expect(outputs.map((pcm) => pcm.readInt16LE(0))).toEqual([10, 10, 10]);
    const stats = session.getStats?.();
    expect(stats).toMatchObject({
      framesIn: 4,
      framesOut: 3,
      bytesIn: FRAME_BYTES * 4,
      bytesOut: FRAME_BYTES * 3,
      bypassedFrames: 1,
      bypassedBytes: FRAME_BYTES,
      degraded: true,
    });
  });
});
