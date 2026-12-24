// ---------------------------------------------------------------------------
// SherpaLocal STT — streaming adapter for the on-device sherpa-onnx sidecar.
//
// The sidecar (native/sherpa-voice/sherpa-voice-sidecar.c, run under Termux
// runit as the `sherpa-voice` service) keeps a SenseVoice model resident.
// SenseVoice is non-streaming, so this session buffers PCM16LE frames between
// VAD endpoints and POSTs the whole utterance to http://<sidecar>/stt on
// endUtterance(). There are no partial results: the final transcript arrives
// via onFinal. cancelUtterance()/close() abort the in-flight request and discard
// the buffer (barge-in).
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

export function resolveSherpaLocalBaseUrl(config: StreamingSTTProviderConfig): string {
  const raw = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
  return (raw || DEFAULT_BASE_URL).replace(/\/+$/, '');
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
}

interface SherpaLocalSTTDeps {
  baseUrl: string;
  sampleRate: number;
  timeoutMs: number;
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
      callbacks: cb,
    };
    const session = new SherpaLocalSTTSession(deps);
    cb.onOpen?.();
    return session;
  }
}

class SherpaLocalSTTSession implements StreamingSTTSession {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private closed = false;
  private inFlight: AbortController | null = null;
  private utteranceCounter = 0;

  constructor(private readonly deps: SherpaLocalSTTDeps) {}

  pushPcm(frame: Buffer): void {
    if (this.closed || !frame || frame.length === 0) return;
    this.chunks.push(frame);
    this.bufferedBytes += frame.length;
  }

  endUtterance(): void {
    if (this.closed) return;
    if (this.bufferedBytes === 0) {
      this.chunks = [];
      return;
    }
    const pcm = Buffer.concat(this.chunks, this.bufferedBytes);
    this.chunks = [];
    this.bufferedBytes = 0;
    const utteranceId = `sherpa-${++this.utteranceCounter}-${Date.now()}`;

    // The session interface is event-driven (endUtterance is a sync void); the
    // async request is fired and failures are surfaced through onError, which
    // the resilient provider wrapper logs and uses for fallback. This mirrors
    // the `void task.catch(...)` pattern in src/voice/provider-fallback.ts.
    void this.transcribe(pcm, utteranceId).catch((err: unknown) => {
      this.deps.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
  }

  cancelUtterance(): void {
    this.chunks = [];
    this.bufferedBytes = 0;
    if (this.inFlight) {
      this.inFlight.abort();
      this.inFlight = null;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.chunks = [];
    this.bufferedBytes = 0;
    if (this.inFlight) {
      this.inFlight.abort();
      this.inFlight = null;
    }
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
      const url = `${this.deps.baseUrl}/stt?sr=${this.deps.sampleRate}`;
      // Copy into a fresh ArrayBuffer-backed view: Node's Buffer<ArrayBufferLike>
      // is not assignable to the global fetch BodyInit (SharedArrayBuffer generic).
      const bodyBytes = new Uint8Array(pcm.byteLength);
      bodyBytes.set(pcm);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Accept: 'text/plain' },
        body: bodyBytes,
        signal: ac.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(
          `sherpa-local STT sidecar error ${res.status}: ${detail.slice(0, 200) || res.statusText}`,
        );
      }
      const text = (await res.text()).trim();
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
