/**
 * Serialized TTS playback queue for a voice call.
 *
 * One segment is synthesized and streamed at a time (answers, notices and
 * fillers never overlap). Cancels the active provider stream on flush/barge-in
 * and applies basic WebSocket backpressure via `bufferedAmount`.
 */

import type { TTSProvider } from '../media-providers/tts/types.js';
import type { AudioFormat, VoiceAudioKind, VoiceLogger, VoiceServerMessage } from './types.js';

export interface TtsQueueItem {
  kind: VoiceAudioKind;
  text: string;
  segmentId: string;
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
}

interface TtsStreamLike {
  chunks: AsyncIterable<Buffer>;
  cancel(): void;
}

const DEFAULT_HIGH_WATER_BYTES = 512 * 1024;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

async function* singleTextIterable(text: string): AsyncIterable<string> {
  yield text;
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

  private voice?: string;
  private sampleRate: number;
  private queue: TtsQueueItem[] = [];
  private active?: { item: TtsQueueItem; stream?: TtsStreamLike };
  private generation = 0;
  private pumpPromise?: Promise<void>;
  private disposed = false;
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

  isActive(): boolean {
    return Boolean(this.active) || this.queue.length > 0 || Boolean(this.pumpPromise);
  }

  enqueue(input: { kind: VoiceAudioKind; text: string; segmentId?: string }): string {
    const text = input.text.trim();
    const segmentId = input.segmentId ?? `seg-${input.kind}-${++this.segmentSeq}`;
    if (!text || this.disposed) return segmentId;
    if (input.kind === 'answer') this.dropFillers();
    this.queue.push({ kind: input.kind, text, segmentId });
    this.idleNotified = false;
    this.kick();
    return segmentId;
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
    const activeSegment = this.active?.item.segmentId;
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
    this.safeSendJson(
      activeSegment ? { type: 'audio.flush', segmentId: activeSegment } : { type: 'audio.flush' },
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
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
        this.safeSendJson({
          type: 'audio.start',
          segmentId: item.segmentId,
          kind: item.kind,
          format: this.format,
        });
        try {
          const result = await this.provider.synthesizeStream(singleTextIterable(item.text), {
            voice: this.voice,
            sampleRate: this.sampleRate,
            channels: 1,
            format: 'pcm_s16le',
          });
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
          for await (const rawChunk of stream.chunks) {
            if (this.disposed || gen !== this.generation) break;
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            if (chunk.length === 0) continue;
            const allowed = await this.waitForCapacity(gen);
            if (!allowed || this.disposed || gen !== this.generation) break;
            this.safeSendBinary(chunk);
          }
          if (!this.disposed && gen === this.generation) {
            this.safeSendJson({ type: 'audio.end', segmentId: item.segmentId });
          }
        } catch (err) {
          this.logger?.error?.('voice TTS segment failed', err);
          try {
            this.onError?.(err, item);
          } catch (cbErr) {
            this.logger?.warn?.('voice TTS error callback failed', cbErr);
          }
          if (!this.disposed && gen === this.generation) {
            this.safeSendJson({ type: 'audio.end', segmentId: item.segmentId });
          }
        } finally {
          if (this.active?.item.segmentId === item.segmentId) this.active = undefined;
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

  private async waitForCapacity(gen: number): Promise<boolean> {
    let waited = 0;
    for (;;) {
      if (this.disposed || gen !== this.generation) return false;
      const buffered = this.getBufferedAmount?.() ?? 0;
      if (buffered <= this.highWaterBytes) return true;
      if (buffered >= this.maxBytes || waited >= this.maxBackpressureWaitMs) {
        const segmentId = this.active?.item.segmentId;
        this.logger?.warn?.('voice TTS backpressure: dropping segment', {
          buffered,
          segmentId,
        });
        const stream = this.active?.stream;
        this.generation++;
        this.active = undefined;
        try {
          stream?.cancel();
        } catch {
          // ignore cancel failure
        }
        this.safeSendJson(segmentId ? { type: 'audio.flush', segmentId } : { type: 'audio.flush' });
        return false;
      }
      await sleep(this.pollIntervalMs);
      waited += this.pollIntervalMs;
    }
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
}
