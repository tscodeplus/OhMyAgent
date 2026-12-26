import { describe, expect, it } from 'vitest';
import {
  embedVoiceprintFromPcm16le,
  float32ToPcm16le,
  isVoiceprintJson,
  verifyVoiceprintAgainstAudio,
} from '../../src/voice/voiceprint/index.js';

function tone(seconds: number, freq = 180): Float32Array {
  const out = new Float32Array(Math.round(seconds * 16000));
  for (let i = 0; i < out.length; i++) {
    const s = Math.sin((2 * Math.PI * freq * i) / 16000) * 0.2;
    out[i] = s * (0.5 + 0.5 * Math.sin((2 * Math.PI * 4 * i) / 16000));
  }
  return out;
}

describe('Alkove Timbre voiceprint embedding (vendored WASM)', () => {
  it('embeds 16 kHz PCM into a valid VoiceprintJSON and verifies the same audio', async () => {
    const pcm = float32ToPcm16le(tone(3));
    const { print, seconds } = await embedVoiceprintFromPcm16le(pcm, 16000);
    expect(seconds).toBeCloseTo(3, 1);
    expect(isVoiceprintJson(print)).toBe(true);
    expect(print.model).toContain('alkove-timbre');
    expect(print.centers.length).toBeGreaterThan(0);

    const check = await verifyVoiceprintAgainstAudio(print, pcm, 16000, 'balanced');
    expect(check.same).toBe(true);
    expect(check.score).toBeGreaterThan(0.9);

    const shortCheck = await verifyVoiceprintAgainstAudio(
      print,
      float32ToPcm16le(tone(1)),
      16000,
      'balanced',
    );
    expect(Number.isFinite(shortCheck.score)).toBe(true);
  }, 20_000);
});
