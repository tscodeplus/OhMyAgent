import { describe, expect, it } from 'vitest';
import { assessWhisperAudio, pcm16RmsDbfs } from '../../src/voice/voiceprint/whisper.js';

function noisePcm(samples: number, amplitude: number): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  let seed = 123456789;
  for (let i = 0; i < samples; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const value = ((seed / 0x7fffffff) * 2 - 1) * amplitude;
    pcm.writeInt16LE(Math.round(value), i * 2);
  }
  return pcm;
}

function tonePcm(samples: number, amplitude: number, hz = 180): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.sin((2 * Math.PI * hz * i) / 16000) * amplitude;
    pcm.writeInt16LE(Math.round(value), i * 2);
  }
  return pcm;
}

describe('assessWhisperAudio', () => {
  it('flags unvoiced noise as whisper-like', () => {
    const result = assessWhisperAudio(noisePcm(16000, 500), 16000);
    expect(result.likelyWhisper).toBe(true);
    expect(result.voicedFraction).toBeLessThan(0.2);
    expect(result.rmsDb).toBeCloseTo(-41, 0);
  });

  it('keeps voiced/periodic speech out of the whisper bypass', () => {
    for (const hz of [120, 180, 250]) {
      const result = assessWhisperAudio(tonePcm(16000, 500, hz), 16000);
      expect(result.likelyWhisper).toBe(false);
      expect(result.voicedFraction).toBeGreaterThan(0.5);
    }
  });

  it('does not let low-frequency hum dominate unvoiced whisper audio', () => {
    const noise = noisePcm(16000, 400);
    const hum = tonePcm(16000, 1500, 100);
    const mixed = Buffer.alloc(noise.length);
    for (let i = 0; i < mixed.length; i += 2) {
      const value = noise.readInt16LE(i) + hum.readInt16LE(i);
      mixed.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i);
    }
    const result = assessWhisperAudio(mixed, 16000);
    expect(result.voicedFraction).toBeLessThan(0.25);
    expect(result.likelyWhisper).toBe(true);
  });

  it('does not flag silent audio as whisper', () => {
    const result = assessWhisperAudio(Buffer.alloc(32000), 16000);
    expect(result.likelyWhisper).toBe(false);
    expect(result.activeFrames).toBe(0);
    expect(result.rmsDb).toBe(-Infinity);
  });

  it('reports PCM16 RMS in dBFS', () => {
    expect(pcm16RmsDbfs(Buffer.alloc(0))).toBe(-Infinity);
    expect(pcm16RmsDbfs(Buffer.alloc(4, 0))).toBe(-Infinity);
    expect(pcm16RmsDbfs(tonePcm(1600, 16384))).toBeCloseTo(-9.03, 0);
  });
});
