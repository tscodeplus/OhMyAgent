import { describe, expect, it } from 'vitest';
import { AlkoveIsolationProvider } from '../../src/voice/isolation/index.js';

describe('Alkove Focus isolation provider', () => {
  it('streams 16 kHz PCM16 and preserves sample byte count on silence', async () => {
    const provider = new AlkoveIsolationProvider();
    await provider.prewarm?.();
    let outputBytes = 0;
    let outputChunks = 0;
    const session = await provider.createSession({
      sampleRate: 16000,
      onAudio: (pcm) => {
        outputBytes += pcm.length;
        outputChunks++;
      },
    });
    const input = Buffer.alloc(1280 * 8); // 8 x 40 ms silence chunks
    for (let i = 0; i < 8; i++) session.pushPcm(input.subarray(i * 1280, (i + 1) * 1280));
    await session.close();
    expect(outputChunks).toBeGreaterThan(0);
    expect(outputBytes).toBe(input.length);
    const stats = session.getStats?.();
    expect(stats?.provider).toBe('alkove');
    expect(stats?.framesIn).toBe(8);
    expect(stats?.degraded).toBe(false);
    await provider.dispose?.();
  }, 20_000);

  it('bypasses quiet frames and recovers model processing when speech returns', async () => {
    const provider = new AlkoveIsolationProvider();
    await provider.prewarm?.();
    const outputs: Buffer[] = [];
    const warnings: string[] = [];
    let outputBytes = 0;
    const session = await provider.createSession({
      sampleRate: 16000,
      quietBypassHangoverMs: 80,
      onAudio: (pcm) => {
        outputs.push(pcm);
        outputBytes += pcm.length;
      },
      logger: { warn: (message) => warnings.push(message) },
    });
    const silence = Buffer.alloc(1280);
    const speech = Buffer.alloc(1280);
    for (let i = 0; i < 640; i++) {
      speech.writeInt16LE(Math.round(0.3 * 32767 * Math.sin(i / 8)), i * 2);
    }
    const frames = [
      silence,
      silence,
      silence,
      speech,
      speech,
      speech,
      speech,
      silence,
      silence,
      silence,
      silence,
      speech,
      speech,
      speech,
      silence,
      silence,
    ];
    // Space pushes like realtime audio so the stream keeps up between chunks.
    for (const frame of frames) {
      session.pushPcm(Buffer.from(frame));
      await new Promise((resolve) => setTimeout(resolve, 45));
    }
    await session.close();

    const inputBytes = frames.length * 1280;
    expect(outputBytes).toBe(inputBytes);
    expect(outputs.length).toBeGreaterThan(0);
    expect(outputs.slice(0, 3).every((chunk) => chunk.equals(silence))).toBe(true);
    expect(warnings).toEqual([]);
    const stats = session.getStats?.();
    expect(stats?.framesIn).toBe(frames.length);
    expect(stats?.bytesIn).toBe(inputBytes);
    expect(stats?.bytesOut).toBe(inputBytes);
    expect(stats?.bypassedFrames).toBeGreaterThan(0);
    expect(stats?.bypassedBytes).toBe((stats?.bypassedFrames ?? 0) * 1280);
    expect(stats?.degraded).toBe(false);
    await provider.dispose?.();
  }, 20_000);
});
