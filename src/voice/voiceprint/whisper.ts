/**
 * Tiny server-side whisper-vs-voiced speech discriminator.
 *
 * Alkove's `speech.whisper` diag can stay active across other voices, so it is
 * not sufficient on its own to exempt an utterance from owner-voiceprint
 * verification. Real whispers are unvoiced (no glottal periodicity), while
 * normal/distant human speech keeps pitch periodicity. This lightweight
 * autocorrelation check decides whether the captured utterance actually looks
 * like whisper audio; it never uses the network or a model.
 */

export interface WhisperAudioAssessment {
  /** True when active frames are mostly unvoiced (whisper-like). */
  likelyWhisper: boolean;
  /** Fraction of active frames with a strong pitch autocorrelation peak. */
  voicedFraction: number;
  activeFrames: number;
  rmsDb: number;
}

const FRAME_MS = 32;
const MIN_PITCH_HZ = 60;
const MAX_PITCH_HZ = 400;
const ACTIVE_RMS_DBFS = -55;
const VOICED_CORRELATION = 0.55;
const MAX_WHISPER_VOICED_FRACTION = 0.25;
/** High-pass pre-emphasis suppresses low-frequency hum that fakes periodicity. */
const PRE_EMPHASIS = 0.97;
const MAX_ANALYZED_FRAMES = 64;

export function pcm16RmsDbfs(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return -Infinity;
  let sumSquares = 0;
  for (let i = 0; i < samples; i++) {
    const value = pcm.readInt16LE(i * 2) / 32768;
    sumSquares += value * value;
  }
  const rms = Math.sqrt(sumSquares / samples);
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

export function assessWhisperAudio(pcm16le: Buffer, sampleRate = 16000): WhisperAudioAssessment {
  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 16000;
  const rmsDb = pcm16RmsDbfs(pcm16le);
  const totalSamples = Math.floor(pcm16le.length / 2);
  if (totalSamples < 64) {
    return { likelyWhisper: false, voicedFraction: 0, activeFrames: 0, rmsDb };
  }
  // Downsample by ~2 for speed; 8 kHz is plenty for 60–400 Hz pitch periodicity.
  const stride = rate > 12000 ? 2 : 1;
  const samples = new Float32Array(Math.floor(totalSamples / stride));
  for (let i = 0; i < samples.length; i++) {
    let sum = 0;
    for (let k = 0; k < stride; k++) {
      const idx = i * stride + k;
      if (idx < totalSamples) sum += pcm16le.readInt16LE(idx * 2) / 32768;
    }
    samples[i] = sum / stride;
  }
  const emphasized = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const prev = i > 0 ? samples[i - 1]! : 0;
    emphasized[i] = samples[i]! - PRE_EMPHASIS * prev;
  }
  const effectiveRate = rate / stride;
  const frameLen = Math.max(64, Math.round((effectiveRate * FRAME_MS) / 1000));
  const minLag = Math.max(2, Math.floor(effectiveRate / MAX_PITCH_HZ));
  const maxLag = Math.max(
    minLag + 1,
    Math.min(frameLen - 1, Math.ceil(effectiveRate / MIN_PITCH_HZ)),
  );
  const activeEnergy = frameLen * 10 ** (ACTIVE_RMS_DBFS / 10);

  const activeOffsets: number[] = [];
  for (let off = 0; off + frameLen <= samples.length; off += frameLen) {
    let energy = 0;
    for (let i = off; i < off + frameLen; i++) {
      const value = samples[i]!;
      energy += value * value;
    }
    if (energy >= activeEnergy) activeOffsets.push(off);
  }
  if (activeOffsets.length === 0) {
    return { likelyWhisper: false, voicedFraction: 0, activeFrames: 0, rmsDb };
  }

  // Cap the work on long utterances by sampling frames evenly across the clip.
  const count = Math.min(activeOffsets.length, MAX_ANALYZED_FRAMES);
  const strideFrames = activeOffsets.length / count;
  let voiced = 0;
  for (let n = 0; n < count; n++) {
    const off = activeOffsets[Math.floor(n * strideFrames)]!;
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      const end = frameLen - lag;
      let cross = 0;
      let energyFirst = 0;
      let energyLag = 0;
      for (let i = 0; i < end; i++) {
        const a = emphasized[off + i]!;
        const b = emphasized[off + i + lag]!;
        cross += a * b;
        energyFirst += a * a;
        energyLag += b * b;
      }
      const denom = Math.sqrt(energyFirst * energyLag);
      const corr = denom > 0 ? cross / denom : 0;
      if (corr > best) best = corr;
    }
    if (best >= VOICED_CORRELATION) voiced++;
  }
  const voicedFraction = voiced / count;
  return {
    likelyWhisper: voicedFraction < MAX_WHISPER_VOICED_FRACTION,
    voicedFraction,
    activeFrames: activeOffsets.length,
    rmsDb,
  };
}
