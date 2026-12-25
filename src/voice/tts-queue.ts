/**
 * Serialized TTS playback queue for a voice call.
 *
 * One segment is synthesized and streamed at a time (answers, notices and
 * fillers never overlap). Cancels the active provider stream on flush/barge-in
 * and applies basic WebSocket backpressure via `bufferedAmount`.
 */

import type { TTSProvider } from '../media-providers/tts/types.js';
import type { AudioFormat, VoiceAudioKind, VoiceLogger, VoiceServerMessage } from './types.js';

/** A healthy lookahead pause drains in ~1.5 s; cap pathological waits. */
const LOOKAHEAD_PAUSE_DROP_MS = 15_000;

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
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
  private active?: { item: TtsQueueItem; stream?: TtsStreamLike; started?: boolean };
  private generation = 0;
  private pumpPromise?: Promise<void>;
  private disposed = false;
  /** Client playback lookahead hit its high-water mark: stop sending PCM. */
  private playbackPaused = false;
  /** Segment that requested the pause (absent for legacy clients). */
  private playbackPausedSegment?: string;
  /** `lookahead` pauses never drop a reply; stalled contexts stay bounded. */
  private playbackPauseReason?: 'lookahead' | 'suspended';
  private idleNotified = true;
  private segmentSeq = 0;

  constructor(options: TtsQueueOptions) {
    this.provider = options.provider;
    this.sendJson = options.sendJson;
    this.sendBinary = options.sendBinary;
    this.getBufferedAmount = options.getBufferedAmount;
    this.voice = options.voice;
    this.sampleRate = options.sampleRate && options.sampleRate > 0 ? options.sampleRate : 24000;
    this.logger = options.logger;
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
    this.voice = voice;
  }

  setSampleRate(sampleRate?: number): void {
    if (sampleRate && sampleRate > 0) this.sampleRate = sampleRate;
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
    }
    this.queue.push({
      kind: input.kind,
      text,
      segmentId,
      ...(input.pcm && input.pcm.length > 0 ? { pcm: input.pcm } : {}),
    });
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
      const source = new PushableText();
      const item: TtsQueueItem = { kind: 'answer', text: '', segmentId, textSource: source };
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
      const stream = this.active.stream;
      this.active = undefined;
      try {
        stream?.cancel();
      } catch (err) {
        this.logger?.warn?.('voice TTS cancel failed', err);
      }
      this.safeSendJson({ type: 'audio.flush', segmentId });
    }
  }

  /** Barge-in / hangup: drop everything, cancel the active stream, tell the client. */
  flush(): void {
    this.closeAnswerSource();
    const activeSegment = this.active?.item.segmentId;
    this.generation++;
    const stream = this.active?.stream;
    this.active = undefined;
    this.queue = [];
    this.playbackPaused = false;
    this.playbackPausedSegment = undefined;
    this.playbackPauseReason = undefined;
    try {
      stream?.cancel();
    } catch (err) {
      this.logger?.warn?.('voice TTS cancel failed', err);
    }
    this.idleNotified = true;
    this.safeSendJson(
      activeSegment ? { type: 'audio.flush', segmentId: activeSegment } : { type: 'audio.flush' },
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.playbackPaused = false;
    this.playbackPausedSegment = undefined;
    this.playbackPauseReason = undefined;
    this.closeAnswerSource();
    this.generation++;
    const stream = this.active?.stream;
    this.active = undefined;
    this.queue = [];
    try {
      stream?.cancel();
    } catch (err) {
      this.logger?.warn?.('voice TTS cancel failed', err);
    }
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
        const item = this.queue.shift()!;
        const gen = this.generation;
        this.active = { item };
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
            if (!this.disposed && gen === this.generation) {
              this.safeSendJson({ type: 'audio.end', segmentId: item.segmentId });
            }
            continue;
          }
          const result = await this.provider.synthesizeStream(
            item.textSource ?? singleTextIterable(item.text),
            {
              voice: this.voice,
              sampleRate: this.sampleRate,
              channels: 1,
              format: 'pcm_s16le',
            },
          );
          const stream = result as unknown as TtsStreamLike;
          if (this.disposed || gen !== this.generation) {
            try {
              stream.cancel();
            } catch {
              // already canceled
            }
            continue;
          }
          this.active = { item, stream };
          const captureFiller = Boolean(
            this.onSynthesizedFiller && item.kind === 'filler' && !item.pcm,
          );
          const fillerChunks: Buffer[] = [];
          let fillerBytes = 0;
          let fillerOverflow = false;
          for await (const rawChunk of stream.chunks) {
            if (this.disposed || gen !== this.generation) break;
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            if (chunk.length === 0) continue;
            const allowed = await this.waitForCapacity(gen, item);
            if (!allowed || this.disposed || gen !== this.generation) break;
            announceStart();
            this.safeSendBinary(chunk);
            this.notifyAudioChunk(chunk, item);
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
              firstChunkSent = true;
              try {
                this.onFirstAudioChunk?.(item);
              } catch (cbErr) {
                this.logger?.warn?.('voice TTS first-audio callback failed', cbErr);
              }
            }
          }
          if (!this.disposed && gen === this.generation) {
            if (captureFiller && !fillerOverflow && fillerBytes > 0) {
              try {
                this.onSynthesizedFiller?.(item, Buffer.concat(fillerChunks, fillerBytes));
              } catch (cbErr) {
                this.logger?.warn?.('voice TTS filler cache callback failed', cbErr);
              }
            }
            this.safeSendJson({ type: 'audio.end', segmentId: item.segmentId });
          }
        } catch (err) {
          this.logger?.error?.('voice TTS segment failed', err);
          try {
            this.onError?.(err, item);
          } catch (cbErr) {
            this.logger?.warn?.('voice TTS error callback failed', cbErr);
          }
          this.closeAnswerSourceFor(item);
          if (!this.disposed && gen === this.generation) {
            this.safeSendJson({ type: 'audio.end', segmentId: item.segmentId });
          }
        } finally {
          if (this.active?.item.segmentId === item.segmentId) this.active = undefined;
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
    const stream = this.active?.stream;
    this.generation++;
    this.active = undefined;
    try {
      stream?.cancel();
    } catch (err) {
      this.logger?.warn?.('voice TTS cancel failed', err);
    }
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
