/**
 * Retry / fallback wrappers for voice streaming providers.
 *
 * Provider implementations stay single-vendor and simple; this layer makes a
 * call survive a transient handshake/provider failure: try the primary once
 * more, then an optional configured fallback. Mid-stream TTS failures after
 * real audio was already emitted never replay the segment (which would repeat
 * spoken words): the text is already on screen and the queue reports the error.
 */

import {
  isInitialSttError,
  type StreamingSTTCallbacks,
  type StreamingSTTOptions,
  type StreamingSTTProvider,
  type StreamingSTTSession,
} from '../media-providers/stt/streaming.js';
import type { TTSProvider, TTSStream, TTSStreamOptions } from '../media-providers/tts/types.js';
import type { VoiceMetricsCollector } from './metrics.js';
import type { VoiceLogger } from './types.js';
import { adaptVoiceLogger } from './logging.js';

const RETRY_DELAY_MS = 120;
const MAX_RECONNECT_AUDIO_BYTES = 5 * 1024 * 1024;
const INITIAL_RECONNECT_BUDGET = 2;
const MIN_RECONNECT_BACKOFF_MS = 10;
const MAX_RECONNECT_BACKOFF_MS = 4_000;
const MAX_AUTO_RECONNECT_FAILURES = 4;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Sleep that wakes immediately when the signal aborts (cancellation). */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorFrom(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export interface ProviderResilienceOptions {
  fallback?: StreamingSTTProvider | TTSProvider;
  logger?: VoiceLogger;
  metrics?: VoiceMetricsCollector;
  /** Test hook: shortens the retry delay. */
  retryDelayMs?: number;
}

interface SttCandidate {
  provider: StreamingSTTProvider;
  id: string;
  fallback: boolean;
}

interface TtsCandidate {
  provider: TTSProvider;
  id: string;
  fallback: boolean;
}

/**
 * Resilient STT provider. `open()` returns a session proxy that:
 * - initial open: primary attempt 1, primary retry, then optional fallback;
 * - runtime provider error: reopen current provider once (which itself falls
 *   back on a second failure), queueing PCM captured during reconnect;
 * - exhausted budget / failed reopen: forwards `onError` once per outage and
 *   keeps buffering audio; later audio/endUtterance triggers bounded,
 *   coalesced, backoff-spaced recovery attempts until a session opens again.
 */
export function createResilientSTTProvider(
  primary: StreamingSTTProvider,
  options: ProviderResilienceOptions = {},
): StreamingSTTProvider {
  const fallback = options.fallback as StreamingSTTProvider | undefined;
  const candidates: SttCandidate[] = [
    { provider: primary, id: primary.id, fallback: false },
    ...(fallback ? [{ provider: fallback, id: fallback.id, fallback: true }] : []),
  ];
  const delayMs = Math.max(0, options.retryDelayMs ?? RETRY_DELAY_MS);
  options = { ...options, logger: adaptVoiceLogger(options.logger) };

  return {
    id: candidates.map((c) => c.id).join('+'),
    async open(opts, callbacks) {
      const proxy = new ResilientSttSession(candidates, opts, callbacks, {
        ...options,
        retryDelayMs: delayMs,
      });
      await proxy.start();
      return proxy;
    },
  };
}

class ResilientSttSession implements StreamingSTTSession {
  private active?: StreamingSTTSession;
  private activeIndex = 0;
  private closed = false;
  private reconnecting = false;
  private reconnectBudget = INITIAL_RECONNECT_BUDGET;
  private reconnectFailures = 0;
  private nextReconnectAt = 0;
  private outageNotified = false;
  private pendingRuntimeError?: Error;
  private reconnectTimer?: NodeJS.Timeout;
  private generation = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** An endUtterance() was issued and its provider final has not arrived yet. */
  private endPending = false;
  /** The active provider session already received endUtterance() for this utterance. */
  private endSentToActive = false;
  private lastPartial = '';
  private fallbackFinalSeq = 0;
  /** After a local fallback final, swallow a duplicate late provider final. */
  private suppressLateFinal = false;
  private replaying = false;
  private readonly delayMs: number;

  constructor(
    private readonly candidates: SttCandidate[],
    private readonly opts: StreamingSTTOptions,
    private readonly callbacks: StreamingSTTCallbacks,
    private readonly options: ProviderResilienceOptions,
  ) {
    this.delayMs = Math.max(0, options.retryDelayMs ?? RETRY_DELAY_MS);
  }

  async start(): Promise<void> {
    this.active = await this.openCandidate(0, 0);
  }

  private async openCandidate(index: number, attempt: number): Promise<StreamingSTTSession> {
    const candidate = this.candidates[index];
    if (!candidate) throw new Error('No STT provider candidates configured');
    const gen = ++this.generation;
    const wrapped: StreamingSTTCallbacks = {
      onPartial: (text) => {
        if (this.closed || gen !== this.generation) return;
        // A partial proves a live utterance; it is not a stale duplicate final.
        this.lastPartial = text;
        this.suppressLateFinal = false;
        this.callbacks.onPartial?.(text);
      },
      onFinal: (text, meta) => {
        if (this.closed || gen !== this.generation) return;
        if (this.suppressLateFinal && !this.endPending) {
          this.suppressLateFinal = false;
          return;
        }
        this.endPending = false;
        this.endSentToActive = false;
        this.lastPartial = '';
        this.suppressLateFinal = false;
        this.callbacks.onFinal(text, meta);
      },
      onOpen: () => {
        if (this.closed || gen !== this.generation) return;
        this.callbacks.onOpen?.();
      },
      onError: (err) => {
        if (this.closed || gen !== this.generation) return;
        const error = errorFrom(err);
        // Providers that resolve `open()` before their first session ack
        // surface initial auth/config errors here. They are fatal handshake
        // failures, not runtime outages: forward once for the caller to close
        // the call instead of entering the reconnect loop.
        if (isInitialSttError(error)) {
          this.callbacks.onError?.(error);
          return;
        }
        if (this.reconnecting) {
          this.pendingRuntimeError ??= error;
          return;
        }
        this.runReconnect(this.handleRuntimeError(error, index));
      },
    };
    try {
      const session = await candidate.provider.open(this.opts, wrapped);
      this.activeIndex = index;
      if (candidate.fallback) {
        this.options.metrics?.inc('asrFallbacks');
        this.options.logger?.warn?.('voice STT using fallback provider', {
          provider: candidate.id,
        });
      } else if (attempt > 0) {
        this.options.metrics?.inc('asrRetries');
        this.options.logger?.warn?.('voice STT open retried', { provider: candidate.id });
      }
      return session;
    } catch (err) {
      this.options.logger?.warn?.('voice STT open failed', {
        provider: candidate.id,
        attempt: attempt + 1,
        err: errorMessage(err),
      });
      this.options.metrics?.recordError('stt_open_failed');
      if (attempt === 0 && !candidate.fallback) {
        if (this.delayMs > 0) await sleep(this.delayMs);
        return this.openCandidate(index, attempt + 1);
      }
      if (index < this.candidates.length - 1) {
        if (!candidate.fallback) {
          this.options.logger?.warn?.('voice STT falling back', {
            from: candidate.id,
            to: this.candidates[index + 1]!.id,
          });
        }
        return this.openCandidate(index + 1, 0);
      }
      throw err;
    }
  }

  private runReconnect(task: Promise<void>): void {
    void task.catch((err: unknown) => {
      this.options.logger?.warn?.('voice STT reconnect task failed', {
        err: errorMessage(err),
      });
    });
  }

  private async handleRuntimeError(err: unknown, fromIndex: number): Promise<void> {
    if (this.closed || this.reconnecting) return;
    const error = errorFrom(err);
    this.reconnecting = true;
    // Invalidate callbacks from the session being replaced so late socket
    // events cannot trigger duplicate reconnects.
    this.generation++;
    this.options.logger?.warn?.('voice STT runtime error; reconnecting', {
      provider: this.candidates[fromIndex]?.id,
      err: errorMessage(error),
    });
    this.options.metrics?.recordError('stt_runtime_error');
    let deferredError: Error | undefined;
    try {
      const old = this.active;
      this.active = undefined;
      try {
        await old?.close();
      } catch {
        /* old socket already gone */
      }
      if (this.closed) return;
      if (this.reconnectBudget <= 0) {
        this.registerReconnectFailure(error);
        return;
      }
      this.reconnectBudget--;
      // If the failure came from the primary, retry it once (openCandidate
      // falls back on failure); if from fallback, try fallback once.
      const nextAttempt = fromIndex === 0 ? 1 : 0;
      deferredError = await this.attemptOpen(nextAttempt);
    } finally {
      this.finishReconnectAttempt(deferredError);
    }
  }

  private finishReconnectAttempt(deferredError: Error | undefined): void {
    this.reconnecting = false;
    if (this.closed) {
      this.pendingRuntimeError = undefined;
      return;
    }
    const nextError = deferredError ?? this.pendingRuntimeError;
    this.pendingRuntimeError = undefined;
    if (nextError) {
      this.runReconnect(this.handleRuntimeError(nextError, this.activeIndex));
      return;
    }
    if (this.active) {
      // Audio pushed in the tiny window between activation and clearing the
      // reconnecting flag must still reach the new session.
      const flushError = this.flushPending();
      if (flushError) {
        this.runReconnect(this.handleRuntimeError(flushError, this.activeIndex));
      }
      return;
    }
    this.schedulePendingReconnect();
  }

  /**
   * One bounded reopen attempt. Returns an error only when the new session
   * opened but replaying buffered audio failed immediately, so the caller can
   * retire it and try again without nesting reconnects.
   */
  private async attemptOpen(nextAttempt: number): Promise<Error | undefined> {
    if (this.closed) return undefined;
    if (this.delayMs > 0 && nextAttempt > 0) await sleep(this.delayMs);
    if (this.closed) return undefined;
    let session: StreamingSTTSession;
    try {
      session = await this.openCandidate(this.activeIndex, nextAttempt);
    } catch (reconnectErr) {
      if (!this.closed) this.registerReconnectFailure(reconnectErr);
      return undefined;
    }
    if (this.closed) {
      try {
        await session.close();
      } catch {
        /* closed while opening */
      }
      return undefined;
    }
    return this.activateSession(session);
  }

  private activateSession(session: StreamingSTTSession): Error | undefined {
    this.active = session;
    // A fresh provider session has not received the pending endUtterance.
    this.endSentToActive = false;
    this.clearReconnectTimer();
    const flushError = this.flushPending();
    // A session that immediately rejects replayed audio is not a successful
    // reconnect: keep the failure budget so replay failures stay bounded.
    if (flushError) return flushError;
    this.reconnectBudget = INITIAL_RECONNECT_BUDGET;
    this.reconnectFailures = 0;
    this.nextReconnectAt = 0;
    this.outageNotified = false;
    return undefined;
  }

  private registerReconnectFailure(errLike: unknown): void {
    if (this.closed) return;
    const err = errorFrom(errLike);
    this.active = undefined;
    this.reconnectFailures++;
    const base = this.delayMs > 0 ? this.delayMs : MIN_RECONNECT_BACKOFF_MS;
    const backoff = Math.min(
      MAX_RECONNECT_BACKOFF_MS,
      base * 2 ** Math.min(this.reconnectFailures - 1, 8),
    );
    this.nextReconnectAt = Date.now() + backoff;
    if (this.outageNotified) return;
    this.outageNotified = true;
    try {
      this.callbacks.onError?.(err);
    } catch (callbackErr) {
      this.options.logger?.warn?.('voice STT onError callback failed', {
        err: errorMessage(callbackErr),
      });
    }
  }

  private async lazyReconnect(): Promise<void> {
    if (this.closed || this.active || this.reconnecting) return;
    if (this.reconnectFailures >= MAX_AUTO_RECONNECT_FAILURES) return;
    this.reconnecting = true;
    let deferredError: Error | undefined;
    try {
      if (this.reconnectBudget > 0) this.reconnectBudget--;
      const nextAttempt = this.activeIndex === 0 ? 1 : 0;
      deferredError = await this.attemptOpen(nextAttempt);
    } finally {
      this.finishReconnectAttempt(deferredError);
    }
  }

  private maybeReconnect(): void {
    if (this.closed || this.active || this.reconnecting) return;
    if (this.reconnectFailures >= MAX_AUTO_RECONNECT_FAILURES) return;
    if (this.reconnectTimer) return;
    const wait = Math.max(0, this.nextReconnectAt - Date.now());
    if (wait > 0) {
      this.scheduleReconnectTimer(wait);
      return;
    }
    this.runReconnect(this.lazyReconnect());
  }

  private schedulePendingReconnect(): void {
    if (this.closed || this.active || this.reconnecting) return;
    if (this.pendingBytes === 0 && !this.endPending) return;
    if (this.reconnectFailures >= MAX_AUTO_RECONNECT_FAILURES) return;
    if (this.reconnectTimer) return;
    const wait = Math.max(0, this.nextReconnectAt - Date.now());
    this.scheduleReconnectTimer(wait);
  }

  private scheduleReconnectTimer(waitMs: number): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed || this.active || this.reconnecting) return;
      if (this.reconnectFailures >= MAX_AUTO_RECONNECT_FAILURES) return;
      this.runReconnect(this.lazyReconnect());
    }, waitMs);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  pushPcm(frame: Buffer): void {
    if (this.closed) return;
    if (!this.active || this.reconnecting) {
      if (this.pendingBytes + frame.length <= MAX_RECONNECT_AUDIO_BYTES) {
        this.pending.push(Buffer.from(frame));
        this.pendingBytes += frame.length;
      }
      this.maybeReconnect();
      return;
    }
    try {
      this.active.pushPcm(frame);
    } catch (err) {
      this.runReconnect(this.handleRuntimeError(err, this.activeIndex));
    }
  }

  private flushPending(): Error | undefined {
    if (!this.active || this.replaying) return undefined;
    this.replaying = true;
    try {
      const frames = this.pending;
      this.pending = [];
      this.pendingBytes = 0;
      for (let i = 0; i < frames.length; i++) {
        try {
          this.active.pushPcm(frames[i]!);
        } catch (err) {
          const remaining = frames.slice(i);
          this.pending = remaining;
          this.pendingBytes = remaining.reduce((sum, frame) => sum + frame.length, 0);
          return errorFrom(err);
        }
      }
      if (this.endPending && !this.endSentToActive) {
        if (frames.length === 0 && this.lastPartial.trim().length > 0) {
          // All audio for the ended utterance reached the retired provider but
          // its final was lost. A fresh session has no audio to finalize, so
          // report the last partial as the final instead of ending empty.
          const fallbackText = this.lastPartial;
          this.endPending = false;
          this.endSentToActive = false;
          this.lastPartial = '';
          this.suppressLateFinal = true;
          this.options.metrics?.inc('asrFallbacks');
          this.options.logger?.warn?.(
            'voice STT final missing after reconnect; using last partial',
            {
              chars: fallbackText.length,
            },
          );
          try {
            this.callbacks.onFinal(fallbackText, {
              utteranceId: `stt-fallback-${++this.fallbackFinalSeq}`,
            });
          } catch (callbackErr) {
            this.options.logger?.warn?.('voice STT onFinal callback failed', {
              err: errorMessage(callbackErr),
            });
          }
          return undefined;
        }
        // Re-send endUtterance after replaying audio; keep endPending set until
        // the provider final arrives so another outage can still recover it.
        this.endSentToActive = true;
        try {
          this.active.endUtterance();
        } catch (err) {
          this.endSentToActive = false;
          return errorFrom(err);
        }
      }
      return undefined;
    } finally {
      this.replaying = false;
    }
  }

  endUtterance(): void {
    if (this.closed) return;
    // The utterance is sealed from the caller's perspective even when we
    // forward endUtterance to a live session: the provider final is still
    // owed, and a runtime error before it must recover the final.
    this.endPending = true;
    this.endSentToActive = false;
    this.suppressLateFinal = false;
    if (!this.active || this.reconnecting) {
      this.maybeReconnect();
      return;
    }
    this.endSentToActive = true;
    try {
      this.active.endUtterance();
    } catch (err) {
      this.endSentToActive = false;
      this.runReconnect(this.handleRuntimeError(err, this.activeIndex));
    }
  }

  cancelUtterance(): void {
    this.pending = [];
    this.pendingBytes = 0;
    this.endPending = false;
    this.endSentToActive = false;
    this.lastPartial = '';
    this.suppressLateFinal = false;
    this.clearReconnectTimer();
    try {
      this.active?.cancelUtterance();
    } catch {
      /* nothing to cancel */
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pendingRuntimeError = undefined;
    this.clearReconnectTimer();
    this.pending = [];
    this.pendingBytes = 0;
    this.endPending = false;
    this.endSentToActive = false;
    this.lastPartial = '';
    this.suppressLateFinal = false;
    const session = this.active;
    this.active = undefined;
    try {
      await session?.close();
    } catch {
      /* already closed */
    }
  }
}

// ---------------------------------------------------------------------------
// TTS retry/fallback
// ---------------------------------------------------------------------------

/**
 * Replayable text source: every clause consumed by an attempt is recorded so
 * a handshake failure before the first audio chunk can retry/fallback with the
 * same text without losing clauses or repeating any spoken audio.
 */
class ReplayableText implements AsyncIterable<string> {
  private readonly buffer: string[] = [];
  private iterator?: AsyncIterator<string>;
  private done = false;

  constructor(private readonly source: AsyncIterable<string>) {}

  private async nextSource(): Promise<IteratorResult<string>> {
    if (this.done) return { value: undefined as unknown as string, done: true };
    if (!this.iterator) this.iterator = this.source[Symbol.asyncIterator]();
    const result = await this.iterator.next();
    if (result.done) {
      this.done = true;
      return result;
    }
    this.buffer.push(result.value);
    return result;
  }

  async *iterate(): AsyncGenerator<string> {
    let index = 0;
    while (index < this.buffer.length) {
      yield this.buffer[index]!;
      index++;
    }
    while (!this.done) {
      const result = await this.nextSource();
      if (result.done) return;
      yield this.buffer[index]!;
      index++;
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return this.iterate();
  }
}

function ttsAbortSignal(opts: TTSStreamOptions): AbortSignal | undefined {
  // The TTS stream contract exposes an optional AbortSignal for callers that
  // can cancel a handshake before synthesizeStream resolves.
  return (opts as TTSStreamOptions & { signal?: AbortSignal }).signal;
}

class ResilientTtsStream implements TTSStream {
  private canceled = false;
  private active?: TTSStream;
  private readonly replay: ReplayableText;
  private readonly signal?: AbortSignal;
  private abortListener?: () => void;
  private readonly sleepAbort = new AbortController();

  constructor(
    private readonly candidates: TtsCandidate[],
    text: AsyncIterable<string>,
    private readonly opts: TTSStreamOptions,
    private readonly options: ProviderResilienceOptions,
  ) {
    this.replay = new ReplayableText(text);
    this.signal = ttsAbortSignal(opts);
    if (this.signal) {
      if (this.signal.aborted) {
        this.canceled = true;
      } else {
        this.abortListener = () => this.cancel();
        this.signal.addEventListener('abort', this.abortListener, { once: true });
      }
    }
    this.chunks = {
      [Symbol.asyncIterator]: () => this.iterateCandidates()[Symbol.asyncIterator](),
    };
  }

  readonly chunks: AsyncIterable<Buffer>;

  private isCanceled(): boolean {
    return this.canceled || this.signal?.aborted === true;
  }

  private detachAbortListener(): void {
    if (this.abortListener && this.signal) {
      this.signal.removeEventListener('abort', this.abortListener);
    }
    this.abortListener = undefined;
  }

  private cancelUnderlying(stream: TTSStream): void {
    try {
      stream.cancel();
    } catch {
      /* already closed */
    }
  }

  private async *iterateCandidates(): AsyncGenerator<Buffer> {
    try {
      let lastErr: unknown;
      for (const candidate of this.candidates) {
        if (this.isCanceled()) return;
        const attempts = candidate.fallback ? 1 : 2;
        for (let attempt = 1; attempt <= attempts; attempt++) {
          if (this.isCanceled()) return;
          let yielded = false;
          let stream: TTSStream | undefined;
          try {
            stream = await candidate.provider.synthesizeStream(this.replay, this.opts);
            if (this.isCanceled()) {
              this.cancelUnderlying(stream);
              return;
            }
            this.active = stream;
            for await (const chunk of stream.chunks) {
              if (this.isCanceled()) {
                if (this.active === stream) {
                  this.cancelUnderlying(stream);
                  this.active = undefined;
                }
                return;
              }
              if (chunk.length > 0) {
                yielded = true;
                yield chunk;
              }
            }
            if (this.active === stream) this.active = undefined;
            return;
          } catch (err) {
            lastErr = err;
            if (stream && this.active === stream) {
              this.cancelUnderlying(stream);
            }
            this.active = undefined;
            if (this.isCanceled()) return;
            this.options.metrics?.recordError('tts_stream_failed');
            this.options.logger?.warn?.('voice TTS stream failed', {
              provider: candidate.id,
              attempt,
              yielded,
              err: errorMessage(err),
            });
            if (yielded) throw err;
            if (attempt < attempts) {
              if (!candidate.fallback) this.options.metrics?.inc('ttsRetries');
              if (this.isCanceled()) return;
              const delay = Math.max(0, this.options.retryDelayMs ?? RETRY_DELAY_MS);
              if (delay > 0) await abortableSleep(delay, this.sleepAbort.signal);
              if (this.isCanceled()) return;
              continue;
            }
            if (!candidate.fallback && this.candidates.length > 1) {
              if (this.isCanceled()) return;
              this.options.metrics?.inc('ttsFallbacks');
              this.options.logger?.warn?.('voice TTS falling back', {
                from: candidate.id,
                to: this.candidates[1]!.id,
              });
              break;
            }
          }
        }
      }
      if (this.isCanceled()) return;
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'TTS unavailable'));
    } finally {
      this.detachAbortListener();
    }
  }

  cancel(): void {
    this.canceled = true;
    this.detachAbortListener();
    this.sleepAbort.abort();
    const active = this.active;
    this.active = undefined;
    if (active) this.cancelUnderlying(active);
  }
}

export function createResilientTTSProvider(
  primary: TTSProvider,
  options: ProviderResilienceOptions = {},
): TTSProvider {
  const fallback = options.fallback as TTSProvider | undefined;
  const candidates: TtsCandidate[] = [
    { provider: primary, id: primary.id, fallback: false },
    ...(fallback ? [{ provider: fallback, id: fallback.id, fallback: true }] : []),
  ];
  options = { ...options, logger: adaptVoiceLogger(options.logger) };
  return {
    id: candidates.map((c) => c.id).join('+'),
    // Forward the primary's delivery profile so the playback queue applies
    // burst/jitter handling to the wrapped local engine. A fallback to a
    // steady cloud provider only happens on a pre-audio handshake failure;
    // the burst prebuffer is then a harmless short buffer.
    deliveryProfile: primary.deliveryProfile,
    async synthesizeStream(text, opts) {
      return new ResilientTtsStream(candidates, text, opts, options);
    },
  };
}
