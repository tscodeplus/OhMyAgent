/**
 * Enrollment audio decoding for voiceprints.
 *
 * Accepts the two shapes the WebUI/settings flow can produce without adding a
 * native audio dependency:
 * - 16-bit PCM WAV (any sample rate, mono or stereo) — decoded, mixed to mono
 *   and linearly resampled to 16 kHz;
 * - raw PCM16LE (`pcm_s16le`) with an explicit sample rate.
 *
 * Anything else (compressed containers, unsupported bit depth, absurd sizes)
 * is rejected with a clear message instead of producing garbage embeddings.
 */

export const VOICEPRINT_SAMPLE_RATE = 16_000;
export const VOICEPRINT_MIN_MS = 1_500;
export const VOICEPRINT_MAX_MS = 30_000;
/** Reject absurd payloads before base64 decoding / WAV scanning. */
export const VOICEPRINT_MAX_AUDIO_BYTES = 8 * 1024 * 1024;

export interface DecodedEnrollmentAudio {
  /** Mono 16 kHz PCM16LE. */
  pcm16le: Buffer;
  sampleRate: number;
  durationMs: number;
}

function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const length = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(input.length - 1, lo + 1);
    const frac = pos - lo;
    const a = input[lo] ?? 0;
    const b = input[hi] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function pcm16leToFloat32(buffer: Buffer, channels = 1): Float32Array {
  const bytesPerFrame = 2 * channels;
  const frames = Math.floor(buffer.length / bytesPerFrame);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const offset = i * bytesPerFrame;
    if (channels === 1) {
      out[i] = buffer.readInt16LE(offset) / 32768;
    } else {
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) sum += buffer.readInt16LE(offset + ch * 2);
      out[i] = sum / channels / 32768;
    }
  }
  return out;
}

export function float32ToPcm16le(samples: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out.writeInt16LE(Math.round(clamped < 0 ? clamped * 32768 : clamped * 32767), i * 2);
  }
  return out;
}

interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  data: Buffer;
}

function parseWav(buffer: Buffer): WavInfo {
  if (buffer.length < 44) throw new Error('WAV audio is too short');
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Unsupported audio: expected RIFF/WAVE');
  }
  let offset = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bitsPerSample: number } | null =
    null;
  let data: Buffer | null = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(buffer.length, start + size);
    if (id === 'fmt ' && end - start >= 16) {
      let format = buffer.readUInt16LE(start);
      const channels = buffer.readUInt16LE(start + 2);
      const sampleRate = buffer.readUInt32LE(start + 4);
      const bitsPerSample = buffer.readUInt16LE(start + 14);
      // WAVE_FORMAT_EXTENSIBLE carries the real format in the SubFormat GUID.
      if (format === 0xfffe && end - start >= 40) format = buffer.readUInt16LE(start + 24);
      fmt = { format, channels, sampleRate, bitsPerSample };
    } else if (id === 'data') {
      data = buffer.subarray(start, end);
    }
    // RIFF chunks are word-aligned (odd sizes carry a pad byte).
    offset = start + size + (size % 2);
  }
  if (!fmt) throw new Error('WAV audio has no fmt chunk');
  if (!data || data.length === 0) throw new Error('WAV audio has no data chunk');
  if (fmt.format !== 1) {
    throw new Error(
      `Unsupported WAV encoding (format ${fmt.format}); use 16-bit PCM WAV or raw PCM16`,
    );
  }
  if (fmt.bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV bit depth ${fmt.bitsPerSample}; use 16-bit PCM WAV`);
  }
  if (fmt.channels < 1 || fmt.channels > 2) {
    throw new Error(`Unsupported WAV channel count ${fmt.channels}; use mono or stereo`);
  }
  if (!Number.isFinite(fmt.sampleRate) || fmt.sampleRate < 8_000 || fmt.sampleRate > 192_000) {
    throw new Error(`Unsupported WAV sample rate ${fmt.sampleRate}`);
  }
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, bitsPerSample: 16, data };
}

function finalizeEnrollment(samples: Float32Array, fromRate: number): DecodedEnrollmentAudio {
  const seconds = samples.length / fromRate;
  const durationMs = Math.round(seconds * 1000);
  if (durationMs < VOICEPRINT_MIN_MS) {
    throw new Error(
      `Enrollment audio is too short (${durationMs} ms); speak for at least ${Math.ceil(VOICEPRINT_MIN_MS / 1000)} seconds`,
    );
  }
  if (durationMs > VOICEPRINT_MAX_MS) {
    throw new Error(
      `Enrollment audio is too long (${durationMs} ms); keep it under ${VOICEPRINT_MAX_MS / 1000} seconds`,
    );
  }
  const resampled = resampleLinear(samples, fromRate, VOICEPRINT_SAMPLE_RATE);
  const pcm16le = float32ToPcm16le(resampled);
  return {
    pcm16le,
    sampleRate: VOICEPRINT_SAMPLE_RATE,
    durationMs: Math.round((resampled.length / VOICEPRINT_SAMPLE_RATE) * 1000),
  };
}

export function decodeEnrollmentWav(buffer: Buffer): DecodedEnrollmentAudio {
  if (buffer.length > VOICEPRINT_MAX_AUDIO_BYTES) {
    throw new Error('Enrollment audio is too large');
  }
  const info = parseWav(buffer);
  const frames = Math.floor(info.data.length / (2 * info.channels));
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const base = i * 2 * info.channels;
    let sum = 0;
    for (let ch = 0; ch < info.channels; ch++) {
      sum += info.data.readInt16LE(base + ch * 2);
    }
    mono[i] = sum / info.channels / 32768;
  }
  return finalizeEnrollment(mono, info.sampleRate);
}

export function decodeEnrollmentPcm16le(
  buffer: Buffer,
  sampleRate: number,
): DecodedEnrollmentAudio {
  if (buffer.length > VOICEPRINT_MAX_AUDIO_BYTES) {
    throw new Error('Enrollment audio is too large');
  }
  if (!Number.isFinite(sampleRate) || sampleRate < 8_000 || sampleRate > 96_000) {
    throw new Error(`Unsupported PCM sample rate ${sampleRate}`);
  }
  const evenLength = buffer.length - (buffer.length % 2);
  return finalizeEnrollment(pcm16leToFloat32(buffer.subarray(0, evenLength), 1), sampleRate);
}

export function decodeEnrollmentAudio(input: {
  format?: string;
  sampleRate?: number;
  buffer: Buffer;
}): DecodedEnrollmentAudio {
  const format = input.format === undefined ? 'wav' : String(input.format).toLowerCase();
  if (format === 'wav') return decodeEnrollmentWav(input.buffer);
  if (format === 'pcm_s16le' || format === 'pcm16' || format === 'raw') {
    return decodeEnrollmentPcm16le(input.buffer, input.sampleRate ?? VOICEPRINT_SAMPLE_RATE);
  }
  throw new Error(`Unsupported enrollment audio format "${String(input.format)}"`);
}
