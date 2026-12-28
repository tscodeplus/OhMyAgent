// ---------------------------------------------------------------------------
// SherpaLocal TTS — streaming adapter for the on-device sherpa-onnx sidecar.
//
// Each clause from the input text async-iterable is POSTed to the resident
// sidecar (native/sherpa-voice/sherpa-voice-sidecar.c, run under Termux runit as
// the `sherpa-voice` service). The sidecar synthesizes with MeloTTS, resamples
// its native 44.1 kHz output to the requested PCM rate and streams mono
// PCM16LE back over chunked HTTP. cancel() (barge-in) aborts the fetch; the
// sidecar notices the closed connection and stops generation early.
// ---------------------------------------------------------------------------

import type { TTSProvider, TTSProviderConfig, TTSStream, TTSStreamOptions } from '../types.js';
import { normalizeChineseSpeech } from '../chinese-normalize.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8788';
const DEFAULT_SAMPLE_RATE = 24_000;

export function resolveSherpaLocalTTSBaseUrl(config: TTSProviderConfig): string {
  const raw = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
  return (raw || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

export function validateSherpaLocalTTSConfig(config: TTSProviderConfig): void {
  const baseUrl = resolveSherpaLocalTTSBaseUrl(config);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`sherpa-local TTS: invalid baseUrl "${baseUrl}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`sherpa-local TTS: baseUrl must be http(s), got "${url.protocol}"`);
  }
}

interface SherpaLocalTTSDeps {
  baseUrl: string;
  sampleRate: number;
  sid: number;
  speed: number;
  text: AsyncIterable<string>;
  signal?: AbortSignal;
}

export class SherpaLocalTTSProvider implements TTSProvider {
  readonly id = 'sherpa-local';
  // Whole-utterance on-device synthesis delivered as large chunks with blind
  // gaps between clauses; the playback queue avoids pause-stalling this source
  // by not gating reads on client playback-pause (see TtsQueue burst handling).
  readonly deliveryProfile = 'burst' as const;

  constructor(private readonly config: TTSProviderConfig) {}

  async synthesizeStream(text: AsyncIterable<string>, opts: TTSStreamOptions): Promise<TTSStream> {
    validateSherpaLocalTTSConfig(this.config);
    const signal = (opts as TTSStreamOptions & { signal?: AbortSignal }).signal;
    if (signal?.aborted) throw new Error('sherpa-local TTS stream aborted');
    const sampleRate = opts.sampleRate || this.config.sampleRate || DEFAULT_SAMPLE_RATE;

    // MeloTTS zh_en is single-speaker (sid 0). A numeric `sid` (or a numeric
    // voice id) is forwarded for future multi-speaker/Kokoro sidecars.
    const rawSid = this.config.sid ?? this.config.voice;
    const sid =
      typeof rawSid === 'number'
        ? rawSid
        : typeof rawSid === 'string' && /^\d+$/.test(rawSid.trim())
          ? Number(rawSid.trim())
          : 0;
    const speed = typeof this.config.speed === 'number' ? this.config.speed : 1.0;

    return new SherpaLocalTTSStream({
      baseUrl: resolveSherpaLocalTTSBaseUrl(this.config),
      sampleRate,
      sid,
      speed,
      text,
      signal,
    });
  }
}

class SherpaLocalTTSStream implements TTSStream {
  private canceled = false;
  private currentAc: AbortController | null = null;
  readonly chunks: AsyncIterable<Buffer>;

  constructor(private readonly deps: SherpaLocalTTSDeps) {
    const isCanceled = (): boolean => this.canceled;
    const self = this;

    this.chunks = {
      [Symbol.asyncIterator]: () => {
        const source = deps.text[Symbol.asyncIterator]();
        const signal = deps.signal;
        return (async function* (): AsyncGenerator<Buffer> {
          const onAbort = (): void => {
            self.cancel();
          };
          if (signal) {
            if (signal.aborted) self.cancel();
            else signal.addEventListener('abort', onAbort, { once: true });
          }
          try {
            while (!isCanceled()) {
              const next = await source.next();
              if (next.done) break;
              const clause = next.value;
              if (typeof clause !== 'string' || clause.length === 0) continue;
              if (isCanceled()) return;

              const ac = new AbortController();
              self.currentAc = ac;
              const url =
                `${deps.baseUrl}/tts?sr=${deps.sampleRate}` +
                `&sid=${deps.sid}&speed=${deps.speed}`;

              let res: Response;
              try {
                res = await fetch(url, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'text/plain; charset=utf-8',
                    Accept: 'audio/pcm',
                  },
                  // Local-frontend workarounds applied to TTS text only
                  // (captions are driven by policy events): spell calendar
                  // years digit-by-digit and correct known polyphone misreads.
                  body: normalizeChineseSpeech(clause),
                  signal: ac.signal,
                });
              } catch (err) {
                // Barge-in before response headers: clean stop, not a failure.
                if (isCanceled() || ac.signal.aborted) return;
                throw err;
              }

              if (!res.ok || !res.body) {
                const detail = await res.text().catch(() => '');
                throw new Error(
                  `sherpa-local TTS sidecar error ${res.status}: ${detail.slice(0, 200) || res.statusText}`,
                );
              }

              const reader = res.body.getReader();
              try {
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (isCanceled()) {
                    await reader.cancel().catch(() => undefined);
                    return;
                  }
                  if (value && value.length > 0) {
                    // Copy into a Node Buffer (the reader's chunk may be a
                    // reused/detached view); buf.set also sidesteps the
                    // Uint8Array<ArrayBuffer> generic mismatch.
                    const buf = Buffer.allocUnsafe(value.length);
                    buf.set(value);
                    yield buf;
                  }
                }
              } catch (err) {
                // Barge-in abort surfaces as a stream/AbortError after cancel();
                // that is the expected stop path, not a provider failure.
                if (isCanceled() || ac.signal.aborted) return;
                throw err;
              } finally {
                try {
                  reader.releaseLock();
                } catch {
                  // Lock already released on cancel/error.
                }
                if (self.currentAc === ac) self.currentAc = null;
              }
            }
          } finally {
            if (signal) signal.removeEventListener('abort', onAbort);
            if (isCanceled() && typeof source.return === 'function') {
              try {
                await source.return();
              } catch {
                // Source iterator cleanup is best-effort after cancel.
              }
            }
          }
        })();
      },
    };
  }

  cancel(): void {
    this.canceled = true;
    if (this.currentAc) {
      this.currentAc.abort();
      this.currentAc = null;
    }
  }
}
