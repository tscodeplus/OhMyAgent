/**
 * Serialized TTS playback queue for a voice call.
 *
 * One segment is synthesized and streamed at a time (answers, notices and
 * fillers never overlap). Cancels the active provider stream on flush/barge-in
 * and applies basic WebSocket backpressure via `bufferedAmount`.
 */

import type { TTSProvider } from '../media-providers/tts/types.js';
import type { AudioFormat, VoiceAudioKind, VoiceLogger, VoiceServerMessage } from './types.js';
import { adaptVoiceLogger } from './logging.js';

/** A healthy lookahead pause drains in ~1.5 s; cap pathological waits. */
const LOOKAHEAD_PAUSE_DROP_MS = 15_000;
/** Pre-warmed streams that are never claimed are discarded after this TTL. */
const PREWARM_TTL_MS = 20_000;
/** Coalesce provider deltas into ~60 ms PCM frames after the first chunk. */
const COALESCE_TARGET_MS = 60;
const MIN_COALESCE_TARGET_BYTES = 480;

export interface TtsQueueItem {
  kind: VoiceAudioKind;
  text: string;
  segmentId: string;
  /** Present for a coalesced answer run: text chunks arrive while the stream is live. */
  textSource?: AsyncIterable<string>;
  /** Pre-synthesized PCM16LE audio (used for cached filler clips) to send without a provider task. */
  pcm?: Buffer;
}

export interface TtsQueueOptions {
  provider: TTSProvider;
  sendJson: (msg: VoiceServerMessage) => void;
  sendBinary: (chunk: Buffer) => void;
  getBufferedAmount?: () => number;
  voice?: string;
  sampleRate?: number;
  logger?: VoiceLogger;
  /** Pause reading when socket buffer exceeds this (default 512 KiB). */
  highWaterBytes?: number;
  /** Drop the segment and flush when this is exceeded (default 2 MiB). */
  maxBytes?: number;
  pollIntervalMs?: number;
  maxBackpressureWaitMs?: number;
  onError?: (error: unknown, item: TtsQueueItem) => void;
  onIdle?: () => void;
  /** Fired when audio.start is sent for an item. */
  onAudioStart?: (item: TtsQueueItem) => void;
  /** Fired once when the first binary audio chunk for an item is sent. */
  onFirstAudioChunk?: (item: TtsQueueItem) => void;
  /** Fired for every PCM chunk sent (used to archive reply audio for history). */
  onAudioChunk?: (chunk: Buffer, item: TtsQueueItem) => void;
  /** Fired with the full PCM of a live-synthesized filler (not cached clips). */
  onSynthesizedFiller?: (item: TtsQueueItem, pcm: Buffer) => void;
}

interface TtsStreamLike {
  chunks: AsyncIterable<Buffer>;
  cancel(): void;
}

const DEFAULT_HIGH_WATER_BYTES = 512 * 1024;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_CAPTURED_FILLER_BYTES = 2 * 1024 * 1024;

async function* singleTextIterable(text: string): AsyncIterable<string> {
  yield text;
}

/**
 * Push-fed text source for one coalesced answer segment. The provider keeps a
 * single streaming TTS task alive while clauses arrive from the agent; closing
 * the source lets the provider finish the task. This avoids a new WebSocket +
 * run-task handshake per clause.
 */
class PushableText implements AsyncIterable<string> {
  private readonly items: string[] = [];
  private waiter?: (result: IteratorResult<string>) => void;
  private closed = false;

  push(text: string): void {
    if (this.closed || !text) return;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: text, done: false });
      return;
    }
    this.items.push(text);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: undefined as unknown as string, done: true });
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: (): Promise<IteratorResult<string>> => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed)
          return Promise.resolve({ value: undefined as unknown as string, done: true });
        return new Promise<IteratorResult<string>>((resolve) => {
          this.waiter = resolve;
        });
      },
    };
  }
}

/**
 * Bridges a pre-warmed provider reader to the pump that eventually claims it.
 * Chunks (and a post-claim error) wait here until the answer segment starts.
 */
class ChunkBridge implements AsyncIterable<Buffer> {
  private readonly items: Buffer[] = [];
  private waiter?: {
    resolve: (result: IteratorResult<Buffer>) => void;
    reject: (err: unknown) => void;
  };
  private ended = false;
  private failure?: { err: unknown };

  push(chunk: Buffer): void {
    if (this.ended) return;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter.resolve({ value: chunk, done: false });
      return;
    }
    this.items.push(chunk);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter.resolve({ value: undefined as unknown as Buffer, done: true });
    }
  }

  fail(err: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = { err };
    this.items.length = 0;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter.reject(err);
    }
  }

  next(): Promise<IteratorResult<Buffer>> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve({ value: item, done: false });
    if (this.failure) return Promise.reject(this.failure.err);
    if (this.ended) return Promise.resolve({ value: undefined as unknown as Buffer, done: true });
    return new Promise<IteratorResult<Buffer>>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<Buffer> {
    return { next: () => this.next() };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

type PrewarmKind = 'answer' | 'notice';

interface PreparedTtsStream {
  slot: PrewarmKind;
  source: PushableText;
  abort: AbortController;
  bridge: ChunkBridge;
  stream?: TtsStreamLike;
  claimed: boolean;
  canceled: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveTtsItem {
  item: TtsQueueItem;
  stream?: TtsStreamLike;
  abort?: AbortController;
  prepared?: PreparedTtsStream;
  started?: boolean;
}

export class TtsQueue {
  private readonly provider: TTSProvider;
  private readonly sendJson: (msg: VoiceServerMessage) => void;
  private readonly sendBinary: (chunk: Buffer) => void;
  private readonly getBufferedAmount?: () => number;
  private readonly logger?: VoiceLogger;
  private readonly highWaterBytes: number;
  private readonly maxBytes: number;
  private readonly pollIntervalMs: number;
  private readonly maxBackpressureWaitMs: number;
  private readonly onError?: (error: unknown, item: TtsQueueItem) => void;
  private readonly onIdle?: () => void;
  private readonly onAudioStart?: (item: TtsQueueItem) => void;
  private readonly onFirstAudioChunk?: (item: TtsQueueItem) => void;
  private readonly onAudioChunk?: (chunk: Buffer, item: TtsQueueItem) => void;
  private readonly onSynthesizedFiller?: (item: TtsQueueItem, pcm: Buffer) => void;

  private voice?: string;
  private sampleRate: number;
  private queue: TtsQueueItem[] = [];
  private answerSource?: { source: PushableText; item: TtsQueueItem };
  private active?: ActiveTtsItem;
  private generation = 0;
  private pumpPromise?: Promise<void>;
  private disposed = false;
  /** Client playback lookahead hit its high-water mark: stop sending PCM. */
  private playbackPaused = false;
  /** Segment that requested the pause (absent for legacy clients). */
  private playbackPausedSegment?: string;
  /** `lookahead` pauses never drop a reply; stalled contexts stay bounded. */
  private playbackPauseReason?: 'lookahead' | 'suspended';
  /** Two-phase barge-in: hold playback without tearing down the reply. */
  private heldForBargeIn = false;
  private holdWaiters: Array<() => void> = [];
  /** Pre-opened answer stream awaiting the first answer clause. */
  private prepared?: PreparedTtsStream;
  /** Pre-opened notice stream awaiting the next notice (independent slot). */
  private preparedNotice?: PreparedTtsStream;
  private preparedItems = new WeakMap<TtsQueueItem, PreparedTtsStream>();
  private idleNotified = true;
  private segmentSeq = 0;

  constructor(options: TtsQueueOptions) {
    this.provider = options.provider;
    this.sendJson = options.sendJson;
    this.sendBinary = options.sendBinary;
    this.getBufferedAmount = options.getBufferedAmount;
    this.voice = options.voice;
    this.sampleRate = options.sampleRate && options.sampleRate > 0 ? options.sampleRate : 24000;
    this.logger = adaptVoiceLogger(options.logger);
    this.highWaterBytes = options.highWaterBytes ?? DEFAULT_HIGH_WATER_BYTES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.pollIntervalMs = options.pollIntervalMs ?? 16;
    this.maxBackpressureWaitMs = options.maxBackpressureWaitMs ?? 30_000;
    this.onError = options.onError;
    this.onIdle = options.onIdle;
    this.onAudioStart = options.onAudioStart;
    this.onFirstAudioChunk = options.onFirstAudioChunk;
    this.onAudioChunk = options.onAudioChunk;
    this.onSynthesizedFiller = options.onSynthesizedFiller;
  }

  get format(): AudioFormat {
    return { encoding: 'pcm_s16le', sampleRate: this.sampleRate, channels: 1 };
  }

  setVoice(voice?: string): void {
    if (voice === this.voice) return;
    this.voice = voice;
    this.cancelUnusedPrepared();
  }

  setSampleRate(sampleRate?: number): void {
    if (!sampleRate || sampleRate <= 0 || sampleRate === this.sampleRate) return;
    this.sampleRate = sampleRate;
    this.cancelUnusedPrepared();
  }

  /** Pause/resume PCM output based on browser playback lookahead. */
  setPlaybackPaused(
    paused: boolean,
    opts: { segmentId?: string; reason?: 'lookahead' | 'suspended' } = {},
  ): void {
    if (paused) {
      this.playbackPaused = true;
      this.playbackPausedSegment = opts.segmentId;
      this.playbackPauseReason = opts.reason;
      return;
    }
    // Ignore a stale unpause that names a different segment than the one that
    // paused us, unless it is the segment currently streaming.
    const named = opts.segmentId;
    const activeSegment = this.active?.item.segmentId;
    if (
      named &&
      this.playbackPausedSegment &&
      named !== this.playbackPausedSegment &&
      named !== activeSegment
    ) {
      return;
    }
    this.playbackPaused = false;
    this.playbackPausedSegment = undefined;
    this.playbackPauseReason = undefined;
  }

  /** True when the client's pause hint applies to this queue item. */
  private isPlaybackPausedFor(item: TtsQueueItem): boolean {
    if (!this.playbackPaused) return false;
    if (this.playbackPausedSegment === undefined) return true;
    return this.playbackPausedSegment === item.segmentId;
  }

  /**
   * Two-phase barge-in, phase 1: stop sending audio and starting new items
   * while the interruption is assessed. The active provider stream, open
   * answer run and pending handshakes stay intact so a rejected interruption
   * can resume playback (see {@link resumeFromBargeIn}).
   */
  pauseForBargeIn(): void {
    if (this.disposed) return;
    this.heldForBargeIn = true;
  }

  /** Two-phase barge-in, phase 2 (rejected): resume held playback and handshakes. */
  resumeFromBargeIn(): void {
    if (!this.heldForBargeIn && this.holdWaiters.length === 0) return;
    this.releaseBargeInHold();
  }

  private waitUntilUnheld(): Promise<void> {
    if (!this.heldForBargeIn) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.holdWaiters.push(resolve);
    });
  }

  private releaseBargeInHold(): void {
    this.heldForBargeIn = false;
    const waiters = this.holdWaiters;
    this.holdWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /**
   * Pre-open a TTS stream for the next answer run while the LLM is still
   * thinking. The first iterator pull starts the provider handshake so the
   * first answer clause only pays the remaining first-audio latency.
   */
  prewarm(): void {
    if (this.disposed || this.hasActiveAnswer()) return;
    // Idempotent within a turn/pre-open window: a second turn_start callback
    // must not cancel and re-open the handshake that is already in flight.
    this.startPrewarm('answer');
  }

  /**
   * Pre-open a stream for the next notice (dialogue narration / quick ack).
   * Independent from the answer prewarm slot; the first notice claims it
   * instead of paying a fresh provider handshake.
   */
  prewarmNotice(): void {
    if (this.disposed) return;
    this.startPrewarm('notice');
  }

  private startPrewarm(slot: PrewarmKind): void {
    const current = this.preparedFor(slot);
    if (current && !current.canceled && !current.claimed) return;
    if (current) this.cancelPrepared(current);
    const source = new PushableText();
    const abort = new AbortController();
    const bridge = new ChunkBridge();
    const prepared: PreparedTtsStream = {
      slot,
      source,
      abort,
      bridge,
      claimed: false,
      canceled: false,
    };
    this.setPrepared(slot, prepared);
    const logPrefix = slot === 'answer' ? 'voice TTS prewarm' : 'voice TTS notice prewarm';
    const timer = setTimeout(() => {
      if (this.preparedFor(slot) !== prepared) return;
      this.logger?.debug?.(`${logPrefix} expired`);
      this.cancelPrepared(prepared);
    }, PREWARM_TTL_MS);
    timer.unref?.();
    prepared.timer = timer;
    this.runPrewarm(prepared, logPrefix).catch((err: unknown) => {
      if (prepared.canceled || this.disposed) return;
      if (prepared.claimed) {
        prepared.bridge.fail(err);
        return;
      }
      this.logger?.debug?.(`${logPrefix} failed`, err);
      this.cancelPrepared(prepared);
    });
  }

  private preparedFor(slot: PrewarmKind): PreparedTtsStream | undefined {
    return slot === 'answer' ? this.prepared : this.preparedNotice;
  }

  private setPrepared(slot: PrewarmKind, prepared: PreparedTtsStream | undefined): void {
    if (slot === 'answer') this.prepared = prepared;
    else this.preparedNotice = prepared;
  }

  private async runPrewarm(prepared: PreparedTtsStream, logPrefix: string): Promise<void> {
    const stream = (await this.provider.synthesizeStream(prepared.source, {
      voice: this.voice,
      sampleRate: this.sampleRate,
      channels: 1,
      format: 'pcm_s16le',
      signal: prepared.abort.signal,
    })) as unknown as TtsStreamLike;
    if (prepared.canceled || this.disposed) {
      try {
        stream.cancel();
      } catch {
        // already canceled
      }
      return;
    }
    prepared.stream = stream;
    const iterator = stream.chunks[Symbol.asyncIterator]();
    for (;;) {
      // The first `next()` runs immediately after the provider returns the
      // stream, which starts a wrapped resilient stream's handshake while the
      // answer or notice text is still being generated.
      const result = await iterator.next();
      if (prepared.canceled || this.disposed) return;
      if (result.done) {
        if (prepared.claimed) {
          prepared.bridge.end();
        } else {
          this.logger?.debug?.(`${logPrefix} stream ended before claim`);
          this.cancelPrepared(prepared);
        }
        return;
      }
      const chunk = Buffer.isBuffer(result.value) ? result.value : Buffer.from(result.value);
      if (chunk.length > 0) prepared.bridge.push(chunk);
    }
  }

  private takePrepared(slot: PrewarmKind): PreparedTtsStream | undefined {
    const prepared = this.preparedFor(slot);
    if (!prepared) return undefined;
    this.setPrepared(slot, undefined);
    if (prepared.canceled) return undefined;
    prepared.claimed = true;
    if (prepared.timer) {
      clearTimeout(prepared.timer);
      prepared.timer = undefined;
    }
    return prepared;
  }

  private cancelPrepared(prepared: PreparedTtsStream): void {
    if (prepared.timer) {
      clearTimeout(prepared.timer);
      prepared.timer = undefined;
    }
    if (prepared.canceled) return;
    prepared.canceled = true;
    if (this.preparedFor(prepared.slot) === prepared) this.setPrepared(prepared.slot, undefined);
    prepared.source.close();
    try {
      prepared.abort.abort();
    } catch (err) {
      this.logger?.warn?.('voice TTS abort failed', err);
    }
    const stream = prepared.stream;
    prepared.stream = undefined;
    if (stream) {
      try {
        stream.cancel();
      } catch (err) {
        this.logger?.warn?.('voice TTS cancel failed', err);
      }
    }
    prepared.bridge.end();
  }

  private cancelUnusedPrepared(slot?: PrewarmKind): void {
    if (!slot || slot === 'answer') {
      const prepared = this.prepared;
      if (prepared) this.cancelPrepared(prepared);
    }
    if (!slot || slot === 'notice') {
      const prepared = this.preparedNotice;
      if (prepared) this.cancelPrepared(prepared);
    }
  }

  /** Cancel prepared streams attached to queued items (never started yet). */
  private cancelQueuedPrepared(): void {
    for (const item of this.queue) {
      const prepared = this.preparedItems.get(item);
      if (prepared) {
        this.preparedItems.delete(item);
        this.cancelPrepared(prepared);
      }
    }
  }

  /** Cancel/abort the active item's pending handshake or live stream. */
  private cancelActive(): void {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    this.preparedItems.delete(active.item);
    if (active.prepared) {
      this.cancelPrepared(active.prepared);
      return;
    }
    if (!active.stream) {
      try {
        active.abort?.abort();
      } catch (err) {
        this.logger?.warn?.('voice TTS abort failed', err);
      }
    }
    const stream = active.stream;
    try {
      stream?.cancel();
    } catch (err) {
      this.logger?.warn?.('voice TTS cancel failed', err);
    }
  }

  /**
   * A reattached socket starts with a fresh playback queue: clear stale
   * backpressure and re-announce the in-flight segment (never its already-sent
   * PCM) so future chunks are associated with a segment on the new client.
   */
  notifySocketReattached(): void {
    if (this.disposed) return;
    this.playbackPaused = false;
    this.playbackPausedSegment = undefined;
    this.playbackPauseReason = undefined;
    const active = this.active;
    if (!active?.started) return;
    this.safeSendJson({
      type: 'audio.start',
      segmentId: active.item.segmentId,
      kind: active.item.kind,
      format: this.format,
    });
  }

  isActive(): boolean {
    return (
      Boolean(this.active) ||
      this.queue.length > 0 ||
      Boolean(this.pumpPromise) ||
      Boolean(this.answerSource)
    );
  }

  enqueue(input: { kind: VoiceAudioKind; text: string; segmentId?: string; pcm?: Buffer }): string {
    const text = input.text.trim();
    const segmentId = input.segmentId ?? `seg-${input.kind}-${++this.segmentSeq}`;
    if (!text || this.disposed) return segmentId;
    const pcm = input.pcm && input.pcm.length > 0 ? input.pcm : undefined;
    let prepared: PreparedTtsStream | undefined;
    if (input.kind === 'filler') {
      // Fillers are only meaningful before answer audio starts. Dropping a
      // late filler keeps an open streaming answer run intact; closing its
      // text source here would cut the answer TTS task short mid-answer.
      if (this.hasActiveAnswer()) {
        this.logger?.debug?.('voice TTS dropping filler during answer', { segmentId });
        return segmentId;
      }
    } else if (input.kind === 'answer') {
      this.dropFillers();
    } else {
      // A notice closes an open answer run so ordering is kept (the provider
      // finishes the answer task before the notice starts, and later answer
      // clauses open a fresh run).
      this.closeAnswerSource();
      // Claim a pre-opened notice stream so a short notice skips the provider
      // handshake; cached clips never touch the provider at all.
      if (input.kind === 'notice' && !pcm) prepared = this.takePrepared('notice');
    }
    const item: TtsQueueItem = {
      kind: input.kind,
      text,
      segmentId,
      ...(pcm ? { pcm } : {}),
    };
    if (prepared) {
      item.textSource = prepared.source;
      this.preparedItems.set(item, prepared);
      // A notice is a complete utterance: push its text and close the source
      // so the provider finishes the pre-opened task after synthesizing it.
      prepared.source.push(text);
      prepared.source.close();
    }
    this.queue.push(item);
    this.idleNotified = false;
    this.kick();
    return segmentId;
  }

  /** True while an answer run is open (streaming or queued/active). */
  private hasActiveAnswer(): boolean {
    return (
      Boolean(this.answerSource) ||
      this.active?.item.kind === 'answer' ||
      this.queue.some((item) => item.kind === 'answer')
    );
  }

  /**
   * Append a spoken answer clause. Consecutive clauses share one provider
   * stream (one WebSocket/run-task) until {@link endAnswer}, a notice/filler or
   * a flush closes the run. `segmentId` is used for the run's audio.start/end
   * when it opens; later clauses keep their own caption text in the session.
   */
  enqueueAnswer(input: { text: string; segmentId?: string }): string {
    const text = input.text.trim();
    const segmentId = input.segmentId ?? `seg-answer-${++this.segmentSeq}`;
    if (!text || this.disposed) return segmentId;
    this.dropFillers();
    if (!this.answerSource || this.answerSource.source.isClosed()) {
      const prepared = this.takePrepared('answer');
      const source = prepared?.source ?? new PushableText();
      const item: TtsQueueItem = { kind: 'answer', text: '', segmentId, textSource: source };
      if (prepared) this.preparedItems.set(item, prepared);
      this.answerSource = { source, item };
      source.push(text);
      this.queue.push(item);
      this.idleNotified = false;
      this.kick();
      return segmentId;
    }
    this.answerSource.source.push(text);
    return segmentId;
  }

  /** End the current coalesced answer run (turn done/error/aborted). */
  endAnswer(): void {
    const open = this.answerSource;
    if (!open) return;
    this.answerSource = undefined;
    open.source.close();
  }

  /**
   * Drop an unused pre-warmed stream (turn finished before the first answer,
   * or a dialogue notice was cancelled before it started). Defaults to the
   * answer slot; pass `'notice'` to cancel only the notice slot.
   */
  cancelPrewarm(kind: PrewarmKind = 'answer'): void {
    this.cancelUnusedPrepared(kind);
  }

  private closeAnswerSource(): void {
    const open = this.answerSource;
    if (!open) return;
    this.answerSource = undefined;
    open.source.close();
  }

  /** Close and clear the answer text source only when it belongs to `item`. */
  private closeAnswerSourceFor(item: TtsQueueItem): void {
    if (this.answerSource?.item !== item) return;
    const open = this.answerSource;
    this.answerSource = undefined;
    open.source.close();
    item.textSource = undefined;
  }

  /** Answer text arrived: drop queued fillers (and cancel a filler playout). */
  dropFillers(): void {
    if (this.queue.some((item) => item.kind === 'filler')) {
      this.queue = this.queue.filter((item) => item.kind !== 'filler');
    }
    if (this.active?.item.kind === 'filler') {
      const segmentId = this.active.item.segmentId;
      this.generation++;
      this.cancelActive();
      this.safeSendJson({ type: 'audio.flush', segmentId });
    }
  }

  /** Barge-in / hangup: drop everything, cancel the active stream, tell the client. */
  flush(): void {
    this.releaseBargeInHold();
    this.closeAnswerSource();
    this.generation++;
    this.cancelActive();
    this.cancelQueuedPrepared();
    this.cancelUnusedPrepared();
    this.queue = [];
    this.playbackPaused = false;
    this.playbackPausedSegment = undefined;
    this.playbackPauseReason = undefined;
    this.idleNotified = true;
    this.safeSendJson({ type: 'audio.flush' });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseBargeInHold();
    this.playbackPaused = false;
    this.playbackPausedSegment = undefined;
    this.playbackPauseReason = undefined;
    this.closeAnswerSource();
    this.generation++;
    this.cancelActive();
    this.cancelQueuedPrepared();
    this.cancelUnusedPrepared();
    this.queue = [];
    this.idleNotified = true;
  }

  /** Resolves when the current queue has drained (used by tests and shutdown). */
  async drain(): Promise<void> {
    while (this.pumpPromise) {
      await this.pumpPromise;
    }
  }

  private kick(): void {
    if (this.disposed || this.pumpPromise || this.queue.length === 0) return;
    this.pumpPromise = this.pump();
  }

  private async pump(): Promise<void> {
    // Always yield once so `this.pumpPromise` assignment completes before the
    // finally block clears it (a provider can throw synchronously).
    await Promise.resolve();
    try {
      while (this.queue.length > 0 && !this.disposed) {
        if (this.heldForBargeIn) {
          await this.waitUntilUnheld();
          continue;
        }
        const item = this.queue.shift()!;
        const gen = this.generation;
        this.active = { item };
        let controller: AbortController | undefined;
        // Do not send `audio.start` (and mark the client playback busy) until
        // the provider actually yields audio. A slow WS handshake / first
        // chunk must not block the user's mic uplink or barge-in detection.
        let segmentStarted = false;
        const announceStart = (): void => {
          if (segmentStarted) return;
          segmentStarted = true;
          if (this.active?.item === item) this.active.started = true;
          this.safeSendJson({
            type: 'audio.start',
            segmentId: item.segmentId,
            kind: item.kind,
            format: this.format,
          });
          try {
            this.onAudioStart?.(item);
          } catch (cbErr) {
            this.logger?.warn?.('voice TTS audio.start callback failed', cbErr);
          }
        };
        let firstChunkSent = false;
        try {
          if (item.pcm && item.pcm.length > 0) {
            // Cached filler clip: stream it without opening a provider task.
            const cached = item.pcm;
            const chunkBytes = 8000;
            for (let offset = 0; offset < cached.length; offset += chunkBytes) {
              if (this.disposed || gen !== this.generation) break;
              const allowed = await this.waitForCapacity(gen, item);
              if (!allowed || this.disposed || gen !== this.generation) break;
              const cachedChunk = cached.subarray(
                offset,
                Math.min(cached.length, offset + chunkBytes),
              );
              announceStart();
              this.safeSendBinary(cachedChunk);
              this.notifyAudioChunk(cachedChunk, item);
              if (!firstChunkSent) {
                firstChunkSent = true;
                try {
                  this.onFirstAudioChunk?.(item);
                } catch (cbErr) {
                  this.logger?.warn?.('voice TTS first-audio callback failed', cbErr);
                }
              }
            }
            if (await this.waitForRelease(gen)) {
              this.safeSendJson({ type: 'audio.end', segmentId: item.segmentId });
            }
            continue;
          }
          const prepared = this.preparedItems.get(item);
          let chunks: AsyncIterable<Buffer>;
          if (prepared) {
            this.preparedItems.delete(item);
            controller = prepared.abort;
            this.active = {
              item,
              ...(prepared.stream ? { stream: prepared.stream } : {}),
              abort: controller,
              prepared,
            };
            chunks = prepared.bridge;
          } else {
            controller = new AbortController();
            this.active = { item, abort: controller };
            const result = await this.provider.synthesizeStream(
              item.textSource ?? singleTextIterable(item.text),
              {
                voice: this.voice,
                sampleRate: this.sampleRate,
                channels: 1,
                format: 'pcm_s16le',
                signal: controller.signal,
              },
            );
            const stream = result as unknown as TtsStreamLike;
            if (this.disposed || gen !== this.generation || controller.signal.aborted) {
              try {
                stream.cancel();
              } catch {
                // already canceled
              }
              continue;
            }
            this.active = { item, stream, abort: controller };
            chunks = stream.chunks;
          }
          const captureFiller = Boolean(
            this.onSynthesizedFiller && item.kind === 'filler' && !item.pcm,
          );
          const fillerChunks: Buffer[] = [];
          let fillerBytes = 0;
          let fillerOverflow = false;
          const targetBytes = Math.max(
            MIN_COALESCE_TARGET_BYTES,
            Math.round(this.sampleRate * 2 * (COALESCE_TARGET_MS / 1000)),
          );
          let coalesced: Buffer[] = [];
          let coalescedBytes = 0;
          const sendAudio = (chunk: Buffer): void => {
            announceStart();
            this.safeSendBinary(chunk);
            this.notifyAudioChunk(chunk, item);
            if (!firstChunkSent) {
              firstChunkSent = true;
              try {
                this.onFirstAudioChunk?.(item);
              } catch (cbErr) {
                this.logger?.warn?.('voice TTS first-audio callback failed', cbErr);
              }
            }
          };
          for await (const rawChunk of chunks) {
            if (this.disposed || gen !== this.generation) {
              coalesced = [];
              coalescedBytes = 0;
              break;
            }
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            if (chunk.length === 0) continue;
            const allowed = await this.waitForCapacity(gen, item);
            if (!allowed || this.disposed || gen !== this.generation) {
              coalesced = [];
              coalescedBytes = 0;
              break;
            }
            if (captureFiller) {
              if (fillerBytes + chunk.length > MAX_CAPTURED_FILLER_BYTES) {
                fillerOverflow = true;
                fillerChunks.length = 0;
              } else {
                const copy = Buffer.from(chunk);
                fillerChunks.push(copy);
                fillerBytes += copy.length;
              }
            }
            if (!firstChunkSent) {
              // First audio goes out immediately for lowest time-to-first-audio.
              sendAudio(chunk);
            } else {
              coalesced.push(chunk);
              coalescedBytes += chunk.length;
              if (coalescedBytes >= targetBytes) {
                const merged = Buffer.concat(coalesced, coalescedBytes);
                coalesced = [];
                coalescedBytes = 0;
                sendAudio(merged);
              }
            }
          }
          if (this.disposed || gen !== this.generation) continue;
          if (!(await this.waitForRelease(gen))) continue;
          if (coalescedBytes > 0) {
            const remainder = Buffer.concat(coalesced, coalescedBytes);
            coalesced = [];
            coalescedBytes = 0;
            sendAudio(remainder);
          }
          if (captureFiller && !fillerOverflow && fillerBytes > 0) {
            try {
              this.onSynthesizedFiller?.(item, Buffer.concat(fillerChunks, fillerBytes));
            } catch (cbErr) {
              this.logger?.warn?.('voice TTS filler cache callback failed', cbErr);
            }
          }
          this.safeSendJson({ type: 'audio.end', segmentId: item.segmentId });
        } catch (err) {
          const aborted = controller?.signal.aborted === true;
          if (!this.disposed && gen === this.generation && !aborted) {
            this.logger?.error?.('voice TTS segment failed', err);
            try {
              this.onError?.(err, item);
            } catch (cbErr) {
              this.logger?.warn?.('voice TTS error callback failed', cbErr);
            }
            this.closeAnswerSourceFor(item);
            if (await this.waitForRelease(gen)) {
              this.safeSendJson({ type: 'audio.end', segmentId: item.segmentId });
            }
          }
        } finally {
          this.preparedItems.delete(item);
          if (this.active?.item === item) this.active = undefined;
          this.closeAnswerSourceFor(item);
        }
      }
    } catch (err) {
      this.logger?.error?.('voice TTS pump failed', err);
    } finally {
      this.pumpPromise = undefined;
      if (this.disposed) return;
      if (this.queue.length > 0) {
        this.kick();
      } else if (!this.idleNotified) {
        this.idleNotified = true;
        try {
          this.onIdle?.();
        } catch (err) {
          this.logger?.warn?.('voice TTS idle callback failed', err);
        }
      }
    }
  }

  /** Resolves true once a barge-in hold is released and the item is still live. */
  private async waitForRelease(gen: number): Promise<boolean> {
    while (this.heldForBargeIn && !this.disposed && gen === this.generation) {
      await this.waitUntilUnheld();
    }
    return !this.disposed && gen === this.generation;
  }

  private async waitForCapacity(gen: number, item: TtsQueueItem): Promise<boolean> {
    let waited = 0;
    let lookaheadWaited = 0;
    // Bursty local engines must not be paused by client playback high-water:
    // pausing provider reads stalls their whole-utterance synthesis and
    // guarantees a multi-second gap on resume (underrun crackle on iOS PWA).
    // For them, ignore playbackPaused and rely on socket bufferedAmount flow
    // control; steady cloud providers keep the original playback-pause gate.
    const honorPlaybackPaused = this.provider.deliveryProfile !== 'burst';
    for (;;) {
      if (this.disposed || gen !== this.generation) return false;
      if (this.heldForBargeIn) {
        await this.waitUntilUnheld();
        continue;
      }
      if (this.isPlaybackPausedFor(item) && honorPlaybackPaused) {
        // Healthy lookahead pauses are flow control, not a broken client: the
        // browser drains ahead and unpauses within seconds, so never drop a
        // reply for them. Suspended/legacy pauses stay bounded.
        if (this.playbackPauseReason !== 'lookahead') {
          // An abandoned/paused client must not stall the provider stream
          // forever: paused time counts against the same backpressure budget.
          if (waited >= this.maxBackpressureWaitMs) {
            return this.dropBackpressureSegment(0, true);
          }
          waited += this.pollIntervalMs;
        } else {
          // A healthy lookahead pause drains in ~1.5 s; a much longer one
          // means a suspended/frozen client we were not told about. Keep the
          // segment bounded instead of stalling the turn forever.
          if (lookaheadWaited >= LOOKAHEAD_PAUSE_DROP_MS) {
            return this.dropBackpressureSegment(0, true);
          }
          lookaheadWaited += this.pollIntervalMs;
        }
        await sleep(this.pollIntervalMs);
        continue;
      }
      const buffered = this.getBufferedAmount?.() ?? 0;
      if (buffered <= this.highWaterBytes) return true;
      if (buffered >= this.maxBytes || waited >= this.maxBackpressureWaitMs) {
        return this.dropBackpressureSegment(buffered, false);
      }
      await sleep(this.pollIntervalMs);
      waited += this.pollIntervalMs;
    }
  }

  private dropBackpressureSegment(buffered: number, paused: boolean): false {
    const segmentId = this.active?.item.segmentId;
    this.logger?.warn?.('voice TTS backpressure: dropping segment', {
      buffered,
      segmentId,
      ...(paused ? { paused: true } : {}),
    });
    this.generation++;
    this.cancelActive();
    this.safeSendJson(segmentId ? { type: 'audio.flush', segmentId } : { type: 'audio.flush' });
    return false;
  }

  private safeSendJson(msg: VoiceServerMessage): void {
    try {
      this.sendJson(msg);
    } catch (err) {
      this.logger?.warn?.('voice TTS json send failed', err);
    }
  }

  private safeSendBinary(chunk: Buffer): void {
    try {
      this.sendBinary(chunk);
    } catch (err) {
      this.logger?.warn?.('voice TTS binary send failed', err);
    }
  }

  private notifyAudioChunk(chunk: Buffer, item: TtsQueueItem): void {
    try {
      this.onAudioChunk?.(chunk, item);
    } catch (err) {
      this.logger?.warn?.('voice TTS audio chunk callback failed', err);
    }
  }
}
