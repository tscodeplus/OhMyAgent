/**
 * HTTP client for the sherpa-voice sidecar's offline speaker diarization
 * endpoint (`POST /diarize?sr=16000`).
 *
 * The sidecar (native/sherpa-voice/sherpa-voice-sidecar.c) runs sherpa-onnx
 * OfflineSpeakerDiarization (pyannote segmentation + speaker embedding +
 * fast clustering) on the same device; the gateway never ships audio off-box.
 * When the endpoint is absent (models not configured) every request fails fast
 * and the caller falls back to fixed-grid voiceprint windows.
 */

export interface DiarizeSegment {
  /** Start time in seconds (relative to the submitted utterance). */
  start: number;
  /** End time in seconds. */
  end: number;
  /** Cluster label produced by the diarizer. */
  speaker: number;
  /** Per-segment confidence in [-1, 1], or -2 when unavailable. */
  confidence?: number;
}

export interface DiarizeRequest {
  baseUrl: string;
  /** Raw mono PCM16LE audio. */
  pcm16le: Buffer;
  sampleRate: number;
  /** Request timeout in milliseconds. */
  timeoutMs: number;
  /** Known speaker count (0 = let the clusterer decide via threshold). */
  numSpeakers?: number;
  logger?: { warn?: (msg: string, err?: unknown) => void };
}

function parseSegments(value: unknown): DiarizeSegment[] {
  const rec = value as Record<string, unknown> | null;
  const raw = rec?.segments;
  if (!Array.isArray(raw)) throw new Error('diarize response missing "segments" array');
  const segments: DiarizeSegment[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const seg = entry as Record<string, unknown>;
    const start = typeof seg.start === 'number' ? seg.start : Number.NaN;
    const end = typeof seg.end === 'number' ? seg.end : Number.NaN;
    const speaker = typeof seg.speaker === 'number' ? seg.speaker : Number.NaN;
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(speaker)) continue;
    if (end <= start) continue;
    const confidence = typeof seg.confidence === 'number' ? seg.confidence : undefined;
    segments.push({ start, end, speaker, ...(confidence !== undefined ? { confidence } : {}) });
  }
  return segments;
}

/**
 * Diarize one utterance. Throws on any transport/protocol failure; the caller
 * is expected to fall back to fixed-window verification.
 */
export async function diarizePcm16le(req: DiarizeRequest): Promise<DiarizeSegment[]> {
  const url = new URL(`${req.baseUrl.replace(/\/+$/, '')}/diarize`);
  url.searchParams.set('sr', String(req.sampleRate || 16000));
  if (req.numSpeakers && req.numSpeakers > 0) {
    url.searchParams.set('speakers', String(req.numSpeakers));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(200, req.timeoutMs));
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(req.pcm16le),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 160);
      throw new Error(`diarize endpoint ${res.status}: ${detail || res.statusText}`);
    }
    const payload = (await res.json()) as unknown;
    const segments = parseSegments(payload);
    if (segments.length === 0) throw new Error('diarize returned no usable segments');
    return segments;
  } catch (err) {
    req.logger?.warn?.('voice diarization request failed; falling back to fixed windows', err);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export interface MergedSpan {
  startSample: number;
  endSample: number;
  speaker: number;
}

/**
 * Merge adjacent same-speaker segments into verification spans, snapping to
 * sample boundaries and dropping spans too short to verify meaningfully.
 * Gaps between spans (model-labeled non-speech) become their own boundary so
 * they are never attributed to either neighbor.
 */
export function mergeDiarizeSpans(
  segments: DiarizeSegment[],
  sampleRate: number,
  opts: { minSpanMs?: number; mergeGapMs?: number } = {},
): MergedSpan[] {
  const minSpanSamples = Math.round(((opts.minSpanMs ?? 350) * sampleRate) / 1000);
  const mergeGapSamples = Math.round(((opts.mergeGapMs ?? 250) * sampleRate) / 1000);
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const merged: MergedSpan[] = [];
  for (const seg of sorted) {
    const start = Math.max(0, Math.round(seg.start * sampleRate));
    const end = Math.round(seg.end * sampleRate);
    if (end <= start) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.speaker === seg.speaker && start - prev.endSample <= mergeGapSamples) {
      prev.endSample = end;
      continue;
    }
    merged.push({ startSample: start, endSample: end, speaker: seg.speaker });
  }
  return merged.filter((span) => span.endSample - span.startSample >= minSpanSamples);
}
