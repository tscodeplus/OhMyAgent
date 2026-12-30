/**
 * Sliding-window voiceprint gate.
 *
 * The fallback gate used to verify a whole VAD utterance against the enrolled
 * owner print in one shot: a mixed utterance (owner plus an interloper) passed
 * as a whole. This module instead verifies short windows (default 1 s) and
 * reports which sample spans belong to the owner, so the call session can cut
 * interloper spans before the utterance reaches STT and only drop the whole
 * utterance when no window matches.
 *
 * Window anchoring follows the Alkove realtime pipeline's focus+print model
 * (per-window Timbre verification) but runs on the cascade path's captured
 * utterance after the endpoint, using the vendored `alkove-timbre-1.alk`
 * model that is already loaded for isolation/enrollment.
 *
 * Optional speaker-diarization refinement: when
 * `voice.isolation.diarize.enabled` and the sherpa sidecar exposes
 * `POST /diarize`, windows are anchored at diarization speaker-change
 * boundaries instead of a fixed grid; each window is still verified with
 * Timbre (cluster labels alone cannot name the owner). Diarization failures
 * fall back to the fixed grid.
 */

import { loadAlkove } from '../isolation/alkove.js';
import type { VoiceLogger } from '../types.js';
import { pcm16leToFloat32, VOICEPRINT_SAMPLE_RATE } from './audio.js';
import type { TimbreInstance } from './alkove-timbre.js';
import { diarizePcm16le, mergeDiarizeSpans } from './diarize.js';
import { isVoiceprintJson, type VoiceprintJson, type VoiceprintVerifyLevel } from './types.js';

/** Default verification window (the Alkove verify threshold tables start at 0.6 s). */
export const DEFAULT_GATE_WINDOW_MS = 1000;
/** Remainders shorter than this merge into the previous window before verification. */
export const DEFAULT_GATE_MIN_REMAINDER_MS = 500;
/** Long utterances verify in ≤6 s windows per span (matches the enrollment helper's cap). */
const MAX_VERIFY_SAMPLES = 6 * VOICEPRINT_SAMPLE_RATE;

export interface VoiceprintGateWindow {
  startMs: number;
  endMs: number;
  same: boolean;
  score: number;
  /** Which enrolled print accepted this window (when `same` is true). */
  print?: 'normal' | 'whisper';
}

/**
 * Gate verdict consumed by `VoiceCallSession`:
 * - `same: true` without `keepPcm16le` → the whole utterance is owner speech;
 *   commit as before.
 * - `same: true, partial: true` → mixed utterance; `keepPcm16le` holds only
 *   the owner spans and must be replayed to STT before the turn commits.
 * - `same: false` → no window matched; drop the utterance.
 */
export interface VoiceprintGateVerdict {
  same: boolean;
  score: number;
  partial?: boolean;
  keepPcm16le?: Buffer;
  windows?: VoiceprintGateWindow[];
}

export interface VoiceprintGateOptions {
  level?: VoiceprintVerifyLevel;
  /** Verification window length in ms; 0 verifies the whole utterance at once. */
  windowMs?: number;
  /** Trailing remainders shorter than this merge into the previous window. */
  minRemainderMs?: number;
  /** Optional speaker-diarization refinement (sherpa sidecar `/diarize`). */
  diarize?: {
    baseUrl: string;
    timeoutMs?: number;
    numSpeakers?: number;
  };
  /**
   * Optional second enrolled print recorded in the whisper domain. Active
   * windows are verified against it first (then the normal print); silent
   * windows are skipped so pauses never count as non-owner evidence.
   * Quiet windows also fall back to this print at the lenient level.
   */
  whisperPrint?: VoiceprintJson;
  /**
   * The utterance was acoustically classified as a pure whisper.
   * Verify it (trimmed to active speech, as one clip) against the whisper
   * print only; quiet clips may fall back to the normal print at lenient
   * level (headset mic response differs from the enrollment device). Loud
   * clips stay whisper-print-only; no window splitting. Ignored when
   * `whisperPrint` is absent or invalid.
   */
  whisperUtterance?: boolean;
  logger?: VoiceLogger;
}

/**
 * Windows at or below this RMS are pauses/silence, not speaker mismatches.
 * Keeps trailing silence from rejecting an utterance or cutting owner speech.
 */
const SILENT_WINDOW_RMS_DBFS = -50;

/**
 * Headset/Bluetooth/ANC microphones often deliver speech 10-25 dB below a
 * phone mic, and Timbre similarity drops with level/SNR. Quiet windows fall
 * back from `balanced` to the model's own `lenient` threshold; loud windows
 * never relax. Explicit `lenient`/`strict` levels are respected as-is.
 */
const QUIET_LEVEL_FALLBACK_RMS_DBFS = -32;

export interface PlannedWindow {
  startSample: number;
  endSample: number;
}

/**
 * Split [0, totalSamples) into non-overlapping verification windows. A
 * trailing remainder shorter than `minRemainderSamples` is absorbed into the
 * previous window so no un-verifiable stub window is created.
 */
export function planUtteranceWindows(
  totalSamples: number,
  windowSamples: number,
  minRemainderSamples: number,
): PlannedWindow[] {
  if (totalSamples <= 0) return [];
  if (windowSamples <= 0 || totalSamples <= windowSamples) {
    return [{ startSample: 0, endSample: totalSamples }];
  }
  const windows: PlannedWindow[] = [];
  let start = 0;
  while (start < totalSamples) {
    let end = Math.min(start + windowSamples, totalSamples);
    const remainder = totalSamples - end;
    if (remainder > 0 && remainder < minRemainderSamples) end = totalSamples;
    windows.push({ startSample: start, endSample: end });
    start = end;
  }
  return windows;
}

/** Windows anchored at diarization span boundaries (grid inside each span). */
export function planSpanWindows(
  spans: Array<{ startSample: number; endSample: number }>,
  windowSamples: number,
  minRemainderSamples: number,
): PlannedWindow[] {
  const windows: PlannedWindow[] = [];
  for (const span of spans) {
    const length = span.endSample - span.startSample;
    if (length <= 0) continue;
    if (windowSamples <= 0 || length <= windowSamples) {
      windows.push({ startSample: span.startSample, endSample: span.endSample });
      continue;
    }
    let start = span.startSample;
    while (start < span.endSample) {
      let end = Math.min(start + windowSamples, span.endSample);
      const remainder = span.endSample - end;
      if (remainder > 0 && remainder < minRemainderSamples) end = span.endSample;
      windows.push({ startSample: start, endSample: end });
      start = end;
    }
  }
  return windows;
}

/**
 * Span-anchored windows plus grid windows over the regions no diarization
 * span covers (head/tail and between-span gaps). Diarizers occasionally miss
 * a span entirely; without gap windows a missed owner region would be cut
 * from the keep mask even though it would have verified. Each window is
 * verified independently, so gap windows cannot reduce precision — they only
 * restore recall for speech the diarizer dropped.
 */
export function planSpanWindowsWithGaps(
  spans: Array<{ startSample: number; endSample: number }>,
  totalSamples: number,
  windowSamples: number,
  minRemainderSamples: number,
): PlannedWindow[] {
  const windows = planSpanWindows(spans, windowSamples, minRemainderSamples);
  const sorted = [...spans].sort((a, b) => a.startSample - b.startSample);
  const gaps: Array<{ startSample: number; endSample: number }> = [];
  let cursor = 0;
  for (const span of sorted) {
    if (span.startSample > cursor) gaps.push({ startSample: cursor, endSample: span.startSample });
    cursor = Math.max(cursor, span.endSample);
  }
  if (cursor < totalSamples) gaps.push({ startSample: cursor, endSample: totalSamples });
  for (const gap of gaps) {
    if (gap.endSample - gap.startSample < minRemainderSamples) continue;
    windows.push(
      ...planUtteranceWindows(
        gap.endSample - gap.startSample,
        windowSamples,
        minRemainderSamples,
      ).map((w) => ({
        startSample: gap.startSample + w.startSample,
        endSample: gap.startSample + w.endSample,
      })),
    );
  }
  return windows.sort((a, b) => a.startSample - b.startSample);
}

/** Active-speech frame floor used to trim pure-whisper clips before verify. */
const ACTIVE_TRIM_RMS_DBFS = -55;
const ACTIVE_TRIM_FRAME_MS = 32;
const ACTIVE_TRIM_PAD_MS = 100;

/**
 * Trim leading/trailing silence so pauses around a pure whisper don't dilute
 * its embedding. Internal gaps are deliberately kept: the utterance still
 * reaches STT unchanged, and a whole-clip verify handles short pauses.
 */
function trimActiveSpeech(samples: Float32Array): Float32Array {
  if (samples.length === 0) return samples;
  const frame = Math.round((VOICEPRINT_SAMPLE_RATE * ACTIVE_TRIM_FRAME_MS) / 1000);
  if (frame <= 0 || samples.length < frame) return samples;
  const threshold = 10 ** (ACTIVE_TRIM_RMS_DBFS / 20);
  let first = -1;
  let last = -1;
  for (let offset = 0; offset + frame <= samples.length; offset += frame) {
    let energy = 0;
    for (let i = offset; i < offset + frame; i += 1) {
      const value = samples[i]!;
      energy += value * value;
    }
    if (Math.sqrt(energy / frame) >= threshold) {
      if (first < 0) first = offset;
      last = offset;
    }
  }
  if (first < 0) return samples;
  const pad = Math.round((VOICEPRINT_SAMPLE_RATE * ACTIVE_TRIM_PAD_MS) / 1000);
  const start = Math.max(0, first - pad);
  const end = Math.min(samples.length, last + frame + pad);
  return samples.subarray(start, end);
}

function floatRmsDbfs(samples: Float32Array): number {
  if (samples.length === 0) return -Infinity;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / samples.length);
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

function resampleTo16k(samples: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === VOICEPRINT_SAMPLE_RATE || sampleRate <= 0 || samples.length === 0) {
    return samples;
  }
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

/** Concatenate the verified-owner windows back into one PCM16LE buffer. */
export function assembleKeepPcm16le(
  windows: PlannedWindow[],
  verdicts: VoiceprintGateWindow[],
  pcm16le: Buffer,
): Buffer | undefined {
  const kept = windows.filter((_, index) => verdicts[index]?.same === true);
  if (kept.length === 0) return undefined;
  const bytesPerSample = 2;
  const pieces = kept.map((window) => {
    const startByte = window.startSample * bytesPerSample;
    const endByte = Math.min(window.endSample * bytesPerSample, pcm16le.length);
    return pcm16le.subarray(startByte, endByte);
  });
  return Buffer.concat(pieces);
}

/**
 * Verify one utterance's PCM against the enrolled owner print, window by
 * window. Model errors propagate — the call session fails open on them.
 */
export async function evaluateVoiceprintGate(
  print: VoiceprintJson,
  pcm16le: Buffer,
  sampleRate: number,
  opts: VoiceprintGateOptions = {},
): Promise<VoiceprintGateVerdict> {
  if (!isVoiceprintJson(print)) throw new Error('voiceprint gate: invalid enrolled print');
  const level = opts.level ?? 'balanced';
  const windowMs = Math.max(0, opts.windowMs ?? DEFAULT_GATE_WINDOW_MS);
  const minRemainderMs = Math.max(0, opts.minRemainderMs ?? DEFAULT_GATE_MIN_REMAINDER_MS);

  const normalized = resampleTo16k(pcm16leToFloat32(pcm16le), sampleRate);
  if (normalized.length === 0) return { same: false, score: 0 };

  const windowSamples = windowMs > 0 ? Math.round((windowMs * VOICEPRINT_SAMPLE_RATE) / 1000) : 0;
  const minRemainderSamples = Math.round((minRemainderMs * VOICEPRINT_SAMPLE_RATE) / 1000);

  let windows: PlannedWindow[];
  let viaDiarize = false;
  if (opts.diarize && windowSamples > 0 && normalized.length > windowSamples) {
    try {
      const segments = await diarizePcm16le({
        baseUrl: opts.diarize.baseUrl,
        pcm16le,
        sampleRate: VOICEPRINT_SAMPLE_RATE,
        timeoutMs: opts.diarize.timeoutMs ?? 2500,
        ...(opts.diarize.numSpeakers ? { numSpeakers: opts.diarize.numSpeakers } : {}),
        logger: opts.logger,
      });
      const spans = mergeDiarizeSpans(segments, VOICEPRINT_SAMPLE_RATE);
      if (spans.length > 0) {
        windows = planSpanWindowsWithGaps(
          spans,
          normalized.length,
          windowSamples,
          minRemainderSamples,
        );
        viaDiarize = true;
      } else {
        windows = planUtteranceWindows(normalized.length, windowSamples, minRemainderSamples);
      }
    } catch {
      windows = planUtteranceWindows(normalized.length, windowSamples, minRemainderSamples);
    }
  } else {
    windows = planUtteranceWindows(normalized.length, windowSamples, minRemainderSamples);
  }
  if (windows.length === 0) return { same: false, score: 0 };

  const mod = (await loadAlkove(opts.logger)) as {
    Voiceprint?: { fromJSON(json: unknown): unknown };
    Timbre?: { create(): Promise<TimbreInstance> };
  };
  if (!mod.Voiceprint?.fromJSON || !mod.Timbre?.create) {
    throw new Error('voiceprint gate: Alkove Voiceprint/Timbre API unavailable');
  }
  const enrolled = mod.Voiceprint.fromJSON(print);
  if (!enrolled) {
    throw new Error(
      'voiceprint gate: enrolled print is incompatible with the loaded Timbre model; re-enroll the owner voice',
    );
  }
  let enrolledWhisper: unknown;
  if (opts.whisperPrint) {
    if (isVoiceprintJson(opts.whisperPrint)) {
      enrolledWhisper = mod.Voiceprint.fromJSON(opts.whisperPrint);
      if (!enrolledWhisper) {
        opts.logger?.warn?.(
          'voiceprint gate: whisper print incompatible with Timbre model; re-enroll whisper voice',
        );
      }
    } else {
      opts.logger?.warn?.('voiceprint gate: ignoring invalid whisper print');
    }
  }
  const timbre = await mod.Timbre.create();
  const durationMs = Math.round((normalized.length / VOICEPRINT_SAMPLE_RATE) * 1000);
  const verifyAdaptive = (
    enrolledPrint: unknown,
    heardPrint: unknown,
    quiet: boolean,
  ): { same: boolean; score: number } => {
    const primary = timbre.verify(enrolledPrint, heardPrint, { level });
    if (primary.same || level !== 'balanced' || !quiet) return primary;
    const relaxed = timbre.verify(enrolledPrint, heardPrint, { level: 'lenient' });
    return relaxed.same || relaxed.score > primary.score ? relaxed : primary;
  };

  if (opts.whisperUtterance && enrolledWhisper) {
    try {
      const active = trimActiveSpeech(normalized);
      const clipped =
        active.length > MAX_VERIFY_SAMPLES
          ? active.subarray(active.length - MAX_VERIFY_SAMPLES)
          : active;
      const heard = await timbre.embed(clipped);
      const quiet = floatRmsDbfs(clipped) <= QUIET_LEVEL_FALLBACK_RMS_DBFS;
      const whisper = verifyAdaptive(enrolledWhisper, heard, quiet);
      let verdict: { same: boolean; score: number } = whisper;
      let print: 'whisper' | 'normal' | undefined = whisper.same ? 'whisper' : undefined;
      if (!whisper.same && quiet) {
        const normal = verifyAdaptive(enrolled, heard, quiet);
        if (normal.same || normal.score > verdict.score) {
          verdict = normal;
          if (normal.same) print = 'normal';
        }
      }
      const activeMs = Math.round((clipped.length / VOICEPRINT_SAMPLE_RATE) * 1000);
      opts.logger?.debug?.('voiceprint gate: pure whisper verified against whisper print', {
        same: verdict.same,
        score: Math.round(verdict.score * 1000) / 1000,
        durationMs,
        activeMs,
        ...(print ? { print } : {}),
      });
      return {
        same: verdict.same,
        score: verdict.score,
        windows: [
          {
            startMs: 0,
            endMs: durationMs,
            same: verdict.same,
            score: verdict.score,
            ...(print ? { print } : {}),
          },
        ],
      };
    } catch (err) {
      // Model faults fail open, matching the window-level path.
      opts.logger?.warn?.('voiceprint gate whisper verify failed; accepting utterance', err);
      return {
        same: true,
        score: 0,
        windows: [{ startMs: 0, endMs: durationMs, same: true, score: 0 }],
      };
    }
  }

  const verdictPromises = windows.map(async (window): Promise<VoiceprintGateWindow> => {
    const start = window.startSample;
    const end = Math.min(window.endSample, normalized.length);
    let chunk = normalized.subarray(start, end);
    if (chunk.length > MAX_VERIFY_SAMPLES) {
      chunk = chunk.subarray(chunk.length - MAX_VERIFY_SAMPLES);
    }
    const startMs = Math.round((window.startSample / VOICEPRINT_SAMPLE_RATE) * 1000);
    const endMs = Math.round((window.endSample / VOICEPRINT_SAMPLE_RATE) * 1000);
    try {
      const rmsDb = floatRmsDbfs(chunk);
      if (rmsDb <= SILENT_WINDOW_RMS_DBFS) {
        return { startMs, endMs, same: true, score: 0 };
      }
      const quiet = rmsDb <= QUIET_LEVEL_FALLBACK_RMS_DBFS;
      const heard = await timbre.embed(chunk);
      if (enrolledWhisper) {
        const whisper = verifyAdaptive(enrolledWhisper, heard, quiet);
        if (whisper.same) {
          return { startMs, endMs, same: true, score: whisper.score, print: 'whisper' };
        }
        const normal = verifyAdaptive(enrolled, heard, quiet);
        if (normal.same) {
          return { startMs, endMs, same: true, score: normal.score, print: 'normal' };
        }
        return {
          startMs,
          endMs,
          same: false,
          score: Math.max(normal.score, whisper.score),
        };
      }
      const normal = verifyAdaptive(enrolled, heard, quiet);
      if (normal.same) {
        return { startMs, endMs, same: true, score: normal.score, print: 'normal' };
      }
      return { startMs, endMs, same: false, score: normal.score };
    } catch (err) {
      // A failed window fails open like a failed whole-utterance verify.
      opts.logger?.warn?.('voiceprint gate window verify failed; accepting window', err);
      return {
        startMs,
        endMs,
        same: true,
        score: 0,
      };
    }
  });
  const verdicts = await Promise.all(verdictPromises);

  const sameCount = verdicts.filter((v) => v.same).length;
  const whisperKept = verdicts.filter((v) => v.same && v.print === 'whisper').length;
  const scores = verdicts.map((v) => v.score).filter((s) => Number.isFinite(s));
  const meanScore = scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const logPayload = {
    windows: verdicts.length,
    same: sameCount,
    ...(whisperKept > 0 ? { whisperKept } : {}),
    ...(viaDiarize ? { anchoring: 'diarize' } : {}),
  };

  if (sameCount === verdicts.length) {
    opts.logger?.debug?.('voiceprint gate: all windows match owner', logPayload);
    return { same: true, score: meanScore, windows: verdicts };
  }
  if (sameCount === 0) {
    opts.logger?.debug?.('voiceprint gate: no window matches owner', logPayload);
    return { same: false, score: meanScore, windows: verdicts };
  }
  const keepPcm16le = assembleKeepPcm16le(windows, verdicts, pcm16le);
  opts.logger?.info?.('voiceprint gate: mixed utterance; replaying owner spans', {
    ...logPayload,
    ...(keepPcm16le ? { keepMs: Math.round((keepPcm16le.length / 2 / sampleRate) * 1000) } : {}),
  });
  if (!keepPcm16le || keepPcm16le.length === 0) {
    return { same: false, score: meanScore, windows: verdicts };
  }
  return {
    same: true,
    partial: true,
    score: meanScore,
    keepPcm16le,
    windows: verdicts,
  };
}
