// ---------------------------------------------------------------------------
// SherpaLocal STT — streaming adapter for the on-device sherpa-onnx sidecar.
//
// The sidecar (native/sherpa-voice/sherpa-voice-sidecar.c, run under Termux
// runit as the `sherpa-voice` service) keeps a SenseVoice model resident.
// SenseVoice is non-streaming, so the final transcript always comes from
// POSTing the whole utterance to http://<sidecar>/stt on endUtterance().
//
// Optional partial results (config `partialMode`):
//   - `none` (default): no partials, final only — the original behaviour.
//   - `prefix`: periodically re-decode the growing utterance buffer with
//     SenseVoice (`/stt`) every `prefixPartialIntervalMs` (default 600 ms),
//     capped at `prefixMaxAudioMs` (default 8000 ms) so a long utterance does
//     not keep re-decoding. Cheap on this device (~0.16–0.22 load factor).
//   - `stream`: feed PCM deltas to the sidecar's streaming transducer model
//     (`/stt/stream`, online zipformer) every `streamPartialIntervalMs`
//     (default 200 ms) for low-cost partials; the final comes from SenseVoice
//     (two-pass, default) or from the streaming model itself when
//     `finalFrom: 'stream'`.
//
// cancelUtterance()/close() abort in-flight requests and discard the buffer
// (barge-in); a streaming session is released with a best-effort drop request.
// ---------------------------------------------------------------------------

import type {
  StreamingSTTCallbacks,
  StreamingSTTOptions,
  StreamingSTTProvider,
  StreamingSTTProviderConfig,
  StreamingSTTSession,
} from '../streaming.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8788';
const DEFAULT_SAMPLE_RATE = 16000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PREFIX_PARTIAL_INTERVAL_MS = 600;
const DEFAULT_PREFIX_MAX_AUDIO_MS = 8_000;
const DEFAULT_STREAM_PARTIAL_INTERVAL_MS = 200;

export type SherpaLocalPartialMode = 'none' | 'prefix' | 'stream';
export type SherpaLocalFinalFrom = 'sensevoice' | 'stream';

export function resolveSherpaLocalBaseUrl(config: StreamingSTTProviderConfig): string {
  const raw = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
  return (raw || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function resolvePartialMode(config: StreamingSTTProviderConfig): SherpaLocalPartialMode {
  const raw = config.partialMode;
  if (raw === undefined || raw === null || raw === '') return 'none';
  if (raw === 'none' || raw === 'prefix' || raw === 'stream') return raw;
  throw new Error(
    `sherpa-local STT: invalid partialMode "${String(raw)}" (expected none | prefix | stream)`,
  );
}

function resolveFinalFrom(config: StreamingSTTProviderConfig): SherpaLocalFinalFrom {
  const raw = config.finalFrom;
  if (raw === undefined || raw === null || raw === '') return 'sensevoice';
  if (raw === 'sensevoice' || raw === 'stream') return raw;
  throw new Error(
    `sherpa-local STT: invalid finalFrom "${String(raw)}" (expected sensevoice | stream)`,
  );
}

function positiveInt(raw: unknown, fallback: number, min: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value >= min ? Math.round(value) : fallback;
}

export function validateSherpaLocalSTTConfig(config: StreamingSTTProviderConfig): void {
  const baseUrl = resolveSherpaLocalBaseUrl(config);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`sherpa-local STT: invalid baseUrl "${baseUrl}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`sherpa-local STT: baseUrl must be http(s), got "${url.protocol}"`);
  }
  resolvePartialMode(config);
  resolveFinalFrom(config);
}

interface SherpaLocalSTTDeps {
  baseUrl: string;
  sampleRate: number;
  timeoutMs: number;
  partialMode: SherpaLocalPartialMode;
  finalFrom: SherpaLocalFinalFrom;
  prefixPartialIntervalMs: number;
  prefixMaxAudioMs: number;
  streamPartialIntervalMs: number;
  callbacks: StreamingSTTCallbacks;
}

export class SherpaLocalSTTProvider implements StreamingSTTProvider {
  readonly id = 'sherpa-local';

  constructor(private readonly config: StreamingSTTProviderConfig) {}

  async open(opts: StreamingSTTOptions, cb: StreamingSTTCallbacks): Promise<StreamingSTTSession> {
    validateSherpaLocalSTTConfig(this.config);
    const timeoutRaw = Number(this.config.timeoutMs);
    const deps: SherpaLocalSTTDeps = {
      baseUrl: resolveSherpaLocalBaseUrl(this.config),
      sampleRate: opts.sampleRate || DEFAULT_SAMPLE_RATE,
      timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_TIMEOUT_MS,
      partialMode: resolvePartialMode(this.config),
      finalFrom: resolveFinalFrom(this.config),
      prefixPartialIntervalMs: positiveInt(
        this.config.prefixPartialIntervalMs,
        DEFAULT_PREFIX_PARTIAL_INTERVAL_MS,
        100,
      ),
      prefixMaxAudioMs: positiveInt(this.config.prefixMaxAudioMs, DEFAULT_PREFIX_MAX_AUDIO_MS, 500),
      streamPartialIntervalMs: positiveInt(
        this.config.streamPartialIntervalMs,
        DEFAULT_STREAM_PARTIAL_INTERVAL_MS,
        50,
      ),
      callbacks: cb,
    };
    const session = new SherpaLocalSTTSession(deps);
    cb.onOpen?.();
    return session;
  }
}

function toBody(buf: Buffer): Uint8Array<ArrayBuffer> {
  // Copy into a fresh ArrayBuffer-backed view: Node's Buffer is not assignable
  // to fetch's BodyInit (SharedArrayBuffer generic).
  const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
  out.set(buf);
  return out;
}

class SherpaLocalSTTSession implements StreamingSTTSession {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private closed = false;
  private inFlight: AbortController | null = null;
  private utteranceCounter = 0;

  // Per-utterance partial state (reset on end/cancel).
  private partialTimer?: ReturnType<typeof setInterval>;
  private partialAbort: AbortController | null = null;
  private partialBusy = false;
  private partialRun: Promise<void> | null = null;
  private partialInFlightEnd = 0;
  private uttId?: string;
  private partialEpoch = 0;
  private streamSent = 0;

  constructor(private readonly deps: SherpaLocalSTTDeps) {}

  pushPcm(frame: Buffer): void {
    if (this.closed || !frame || frame.length === 0) return;
    this.chunks.push(frame);
    this.bufferedBytes += frame.length;
    if (this.deps.partialMode !== 'none' && !this.partialTimer) this.startPartialLoop();
  }

  endUtterance(): void {
    if (this.closed) return;
    const mode = this.deps.partialMode;
    const uttId = this.uttId ?? `sherpa-${++this.utteranceCounter}-${Date.now()}`;
    const pcm = Buffer.concat(this.chunks, this.bufferedBytes);

    if (mode === 'stream') {
      // Stop new partial ticks. An in-flight delta request is NOT aborted: its
      // bytes count as already sent, and the final eof waits for it so the
      // sidecar sees the deltas in order before finalizing.
      this.clearPartialTimer();
      this.partialEpoch += 1;
      const sentBefore = Math.max(this.streamSent, this.partialBusy ? this.partialInFlightEnd : 0);
      const pending = this.partialRun;
      this.chunks = [];
      this.bufferedBytes = 0;
      this.uttId = undefined;
      this.streamSent = 0;
      this.partialInFlightEnd = 0;
      if (pcm.length === 0) {
        if (pending) void pending.catch(() => undefined);
        return;
      }
      const rest = pcm.subarray(Math.min(sentBefore, pcm.length));
      const streamFinal = (async (): Promise<string> => {
        if (pending) await pending.catch(() => undefined);
        return this.finishStream(uttId, rest);
      })();
      if (this.deps.finalFrom === 'stream') {
        void streamFinal
          .then((text) => {
            if (!this.closed) this.deps.callbacks.onFinal(text, { utteranceId: uttId });
          })
          .catch((err: unknown) => this.reportError(err));
      } else {
        // Two-pass: the streaming final only cleans up; SenseVoice decodes the
        // whole utterance for the authoritative final (runs concurrently with
        // the eof cleanup — different sidecar mutexes).
        void streamFinal.catch(() => undefined);
        void this.transcribe(pcm, uttId).catch((err: unknown) => this.reportError(err));
      }
      return;
    }

    this.stopPartialLoop();
    this.chunks = [];
    this.bufferedBytes = 0;
    this.uttId = undefined;
    this.streamSent = 0;
    if (pcm.length === 0) return;
    void this.transcribe(pcm, uttId).catch((err: unknown) => this.reportError(err));
  }

  cancelUtterance(): void {
    this.dropStream();
    this.stopPartialLoop();
    this.chunks = [];
    this.bufferedBytes = 0;
    this.uttId = undefined;
    this.streamSent = 0;
    if (this.inFlight) {
      this.inFlight.abort();
      this.inFlight = null;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.dropStream();
    this.stopPartialLoop();
    this.chunks = [];
    this.bufferedBytes = 0;
    this.uttId = undefined;
    this.streamSent = 0;
    if (this.inFlight) {
      this.inFlight.abort();
      this.inFlight = null;
    }
  }

  // -------------------------------------------------------------------------
  // Partial loops
  // -------------------------------------------------------------------------

  private startPartialLoop(): void {
    if (this.closed || this.partialTimer) return;
    this.uttId ??= `sherpa-${++this.utteranceCounter}-${Date.now()}`;
    const interval =
      this.deps.partialMode === 'prefix'
        ? this.deps.prefixPartialIntervalMs
        : this.deps.streamPartialIntervalMs;
    this.partialTimer = setInterval(() => {
      if (this.partialBusy) return;
      const run = this.partialTick().finally(() => {
        if (this.partialRun === run) this.partialRun = null;
      });
      this.partialRun = run;
    }, interval);
    this.partialTimer.unref?.();
  }

  private clearPartialTimer(): void {
    if (this.partialTimer) {
      clearInterval(this.partialTimer);
      this.partialTimer = undefined;
    }
  }

  private stopPartialLoop(): void {
    this.clearPartialTimer();
    if (this.partialAbort) {
      this.partialAbort.abort();
      this.partialAbort = null;
    }
    this.partialBusy = false;
    this.partialInFlightEnd = 0;
    this.partialEpoch += 1;
  }

  private async partialTick(): Promise<void> {
    if (this.closed || this.partialBusy || this.bufferedBytes === 0) return;
    if (!this.uttId) return;
    const epoch = this.partialEpoch;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.deps.timeoutMs);
    this.partialBusy = true;
    this.partialAbort = ac;
    try {
      if (this.deps.partialMode === 'prefix') {
        const all = Buffer.concat(this.chunks, this.bufferedBytes);
        const audioMs = (all.length / 2 / this.deps.sampleRate) * 1000;
        if (audioMs > this.deps.prefixMaxAudioMs) return;
        const text = await this.requestFullStt(all, ac.signal);
        this.emitPartialText(text, epoch);
      } else {
        const all = Buffer.concat(this.chunks, this.bufferedBytes);
        const delta = Buffer.from(all.subarray(this.streamSent));
        if (delta.length === 0) return;
        const id = this.uttId;
        const start = this.streamSent;
        this.partialInFlightEnd = start + delta.length;
        const res = await fetch(
          `${this.deps.baseUrl}/stt/stream?id=${encodeURIComponent(id)}&sr=${this.deps.sampleRate}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream', Accept: 'application/json' },
            body: toBody(delta),
            signal: ac.signal,
          },
        );
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          throw new Error(
            `sherpa-local STT stream error ${res.status}: ${detail.slice(0, 200) || res.statusText}`,
          );
        }
        const json = (await res.json()) as { text?: unknown };
        if (epoch === this.partialEpoch) this.streamSent = start + delta.length;
        if (typeof json.text === 'string') this.emitPartialText(json.text, epoch);
      }
    } catch {
      // Partial results are best-effort: a failed/in-flight-cancelled re-decode
      // or delta must never fail the utterance (the final still runs).
    } finally {
      clearTimeout(timer);
      if (this.partialAbort === ac) this.partialAbort = null;
      this.partialBusy = false;
      this.partialInFlightEnd = 0;
    }
  }

  private emitPartialText(raw: string, epoch: number): void {
    if (this.closed || epoch !== this.partialEpoch || !this.partialTimer) return;
    const text = raw.trim();
    if (!text) return;
    // Re-emit unchanged text on every tick: the session dedupes asr.partial
    // frames/metrics, but stable repetition is what the speculative-turn
    // stability window needs (two identical partials over debounceMs).
    this.deps.callbacks.onPartial?.(text);
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  /** POST the whole buffer to SenseVoice; caller owns the abort controller. */
  private async requestFullStt(pcm: Buffer, signal: AbortSignal): Promise<string> {
    const res = await fetch(`${this.deps.baseUrl}/stt?sr=${this.deps.sampleRate}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Accept: 'text/plain' },
      body: toBody(pcm),
      signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        `sherpa-local STT sidecar error ${res.status}: ${detail.slice(0, 200) || res.statusText}`,
      );
    }
    return (await res.text()).trim();
  }

  /** Finish the streaming session for `id` with the remaining PCM and read its final. */
  private async finishStream(id: string, rest: Buffer): Promise<string> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.deps.timeoutMs);
    try {
      const res = await fetch(
        `${this.deps.baseUrl}/stt/stream?id=${encodeURIComponent(id)}&sr=${this.deps.sampleRate}&eof=1`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', Accept: 'application/json' },
          body: toBody(rest),
          signal: ac.signal,
        },
      );
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(
          `sherpa-local STT stream final error ${res.status}: ${detail.slice(0, 200) || res.statusText}`,
        );
      }
      const json = (await res.json()) as { text?: unknown };
      return typeof json.text === 'string' ? json.text : '';
    } finally {
      clearTimeout(timer);
    }
  }

  private dropStream(): void {
    if (this.deps.partialMode !== 'stream') return;
    const id = this.uttId;
    if (!id) return;
    // Best-effort release of the sidecar's per-utterance stream state; its TTL
    // would reclaim it anyway.
    void fetch(`${this.deps.baseUrl}/stt/stream?id=${encodeURIComponent(id)}&drop=1`, {
      method: 'POST',
      signal: AbortSignal.timeout(2000),
    }).catch(() => undefined);
  }

  private reportError(err: unknown): void {
    if (this.closed) return;
    this.deps.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
  }

  private async transcribe(pcm: Buffer, utteranceId: string): Promise<void> {
    const ac = new AbortController();
    this.inFlight = ac;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, this.deps.timeoutMs);
    try {
      const text = await this.requestFullStt(pcm, ac.signal);
      if (this.closed) return;
      this.deps.callbacks.onFinal(text, { utteranceId });
    } catch (err) {
      // cancelUtterance()/close() abort the in-flight request intentionally.
      // That is a discard/hangup, not a provider outage: do not forward it to
      // onError (which would log a false failure or retry the discarded audio
      // on the cloud fallback). A timeout abort (timedOut) is a real failure
      // and is rethrown so the resilient wrapper can fall back.
      if (ac.signal.aborted && !timedOut) return;
      throw err;
    } finally {
      clearTimeout(timer);
      if (this.inFlight === ac) this.inFlight = null;
    }
  }
}
