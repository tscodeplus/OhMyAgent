/**
 * Alkove Timbre voiceprint embedding + verification for enrollment and gating.
 *
 * Uses the same vendored Alkove model assets as the Focus isolation layer
 * (`loadAlkove` configures the required native addon plus focus + cue +
 * timbre once).
 * Nothing here downloads from Hugging Face or ships a second speaker model:
 * `alkove-timbre-1.alk` is already loaded for Focus.
 */

import { loadAlkove } from '../isolation/alkove.js';
import { float32ToPcm16le, pcm16leToFloat32, VOICEPRINT_SAMPLE_RATE } from './audio.js';
import { isVoiceprintJson, type VoiceprintJson, type VoiceprintVerifyLevel } from './types.js';

export interface TimbreInstance {
  embed(pcm: Float32Array, source?: string): Promise<{ toJSON(): unknown }>;
  verify(
    a: unknown,
    b: unknown,
    opts?: { level?: VoiceprintVerifyLevel },
  ): { same: boolean; score: number };
}

interface AlkoveVoiceprintModule {
  Timbre?: { create(): Promise<TimbreInstance> };
  Voiceprint?: { fromJSON(json: unknown): unknown };
}

let cachedTimbre: Promise<TimbreInstance> | undefined;

async function getTimbre(): Promise<TimbreInstance> {
  if (!cachedTimbre) {
    cachedTimbre = (async () => {
      const mod = (await loadAlkove()) as unknown as AlkoveVoiceprintModule;
      if (!mod.Timbre?.create) {
        throw new Error('Alkove Timbre API is unavailable in this alkove build');
      }
      return mod.Timbre.create();
    })();
    try {
      return await cachedTimbre;
    } catch (err) {
      cachedTimbre = undefined;
      throw err;
    }
  }
  return cachedTimbre;
}

function resampleTo16k(samples: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === VOICEPRINT_SAMPLE_RATE || samples.length === 0) return samples;
  const ratio = sampleRate / VOICEPRINT_SAMPLE_RATE;
  const length = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(samples.length - 1, lo + 1);
    const frac = pos - lo;
    const a = samples[lo] ?? 0;
    const b = samples[hi] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/**
 * Turn 16 kHz PCM16LE speech into an Alkove `VoiceprintJSON`. `seconds` is
 * derived from the embedded audio length for profile metadata.
 */
export async function embedVoiceprintFromPcm16le(
  pcm16le: Buffer,
  sampleRate = VOICEPRINT_SAMPLE_RATE,
): Promise<{ print: VoiceprintJson; seconds: number; pcm16le?: Buffer }> {
  const samples = resampleTo16k(pcm16leToFloat32(pcm16le), sampleRate);
  const seconds = samples.length / VOICEPRINT_SAMPLE_RATE;
  if (samples.length === 0) throw new Error('Enrollment audio is empty');
  const timbre = await getTimbre();
  const vp = await timbre.embed(samples);
  const json = vp.toJSON();
  if (!isVoiceprintJson(json)) {
    throw new Error('Alkove Timbre returned an invalid voiceprint');
  }
  return { print: json, seconds: Math.round(seconds * 100) / 100 };
}

/**
 * Compare one utterance (PCM16LE at `sampleRate`) against an enrolled print.
 * Uses Alkove's duration-aware verify threshold (`level`).
 */
export async function verifyVoiceprintAgainstAudio(
  print: VoiceprintJson,
  pcm16le: Buffer,
  sampleRate = VOICEPRINT_SAMPLE_RATE,
  level: VoiceprintVerifyLevel = 'balanced',
): Promise<{ same: boolean; score: number }> {
  const mod = (await loadAlkove()) as unknown as AlkoveVoiceprintModule;
  if (!mod.Voiceprint?.fromJSON) {
    throw new Error('Alkove Voiceprint API is unavailable in this alkove build');
  }
  const enrolled = mod.Voiceprint.fromJSON(print);
  if (!enrolled) throw new Error('Stored voiceprint is incompatible with the current Timbre model');
  const normalized = resampleTo16k(pcm16leToFloat32(pcm16le), sampleRate);
  if (normalized.length === 0) return { same: false, score: 0 };
  // Verification only needs a representative window; embedding a 60 s
  // utterance would dominate endpoint latency on Termux. Use the most recent
  // 6 s of speech (which is all of shorter utterances).
  const maxSamples = 6 * VOICEPRINT_SAMPLE_RATE;
  const samples =
    normalized.length > maxSamples
      ? normalized.subarray(normalized.length - maxSamples)
      : normalized;
  const timbre = await getTimbre();
  const heard = await timbre.embed(samples);
  return timbre.verify(enrolled, heard, { level });
}

/** Test/helper: expose resampling without re-implementing it in scripts. */
export function normalizeSpeechPcm16le(pcm16le: Buffer, sampleRate: number): Buffer {
  return float32ToPcm16le(resampleTo16k(pcm16leToFloat32(pcm16le), sampleRate));
}
