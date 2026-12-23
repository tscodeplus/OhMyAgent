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
});
