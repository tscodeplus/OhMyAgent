// ---------------------------------------------------------------------------
// Qwen (DashScope) TTS Realtime streaming TTS adapter
// ---------------------------------------------------------------------------
// OpenAI-Realtime-style WebSocket protocol used by Qwen3-TTS-Realtime
// (qwen3-tts-flash-realtime) and compatible Qwen realtime TTS models:
//   connect `wss://<domain>/api-ws/v1/realtime?model=<model>` with Bearer auth
//   <- {"type":"session.created", ...}
//   -> {"type":"session.update","session":{voice, mode:"commit",
//        language_type, response_format:"pcm", sample_rate}}
//   <- {"type":"session.updated", ...}
//   -> {"type":"input_text_buffer.append","text":"..."} + commit per clause
//   <- {"type":"response.audio.delta","delta":"<base64 PCM16LE>"}
//   <- {"type":"response.audio.done"} / response.done
//   -> {"type":"session.finish"} when the text stream ends
//   <- {"type":"session.finished"}
//
// Each clause is committed immediately in commit mode so the waterfall TTS
// queue receives audio as the model streams text. The adapter accepts both
// base64 JSON audio deltas and binary PCM frames defensively.

import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { resolveRealtimeEndpoint } from '../../realtime-endpoint.js';
import type { TTSProvider, TTSProviderConfig, TTSStream, TTSStreamOptions } from '../types.js';

const DEFAULT_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_FINISH_TIMEOUT_MS = 15_000;

interface QueueWaiter<T> {
  resolve: (result: IteratorResult<T>) => void;
  reject: (err: Error) => void;
}

class AsyncChunkQueue<T> {
  private items: T[] = [];
  private waiters: QueueWaiter<T>[] = [];
  private ended = false;
  private error: Error | null = null;

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  fail(err: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.error = err;
    this.items = [];
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter) waiter.reject(err);
    }
  }

  next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) {
      const value = this.items.shift() as T;
      return Promise.resolve({ value, done: false });
    }
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve({ value: undefined as unknown as T, done: true });
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

export class QwenRealtimeTTSProvider implements TTSProvider {
  readonly id = 'qwen';

  constructor(private readonly config: TTSProviderConfig) {}

  async synthesizeStream(text: AsyncIterable<string>, opts: TTSStreamOptions): Promise<TTSStream> {
    const signal = (opts as TTSStreamOptions & { signal?: AbortSignal }).signal;
    if (signal?.aborted) throw new Error('Qwen realtime TTS stream aborted');
    const task = new QwenRealtimeTTSTask(this.config, opts, text);
    await task.start();
    return task;
  }
}

class QwenRealtimeTTSTask implements TTSStream {
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly voice: string;
  private readonly sampleRate: number;
  private readonly languageType: string;
  private readonly speechRate: number | undefined;
  private readonly volume: number | undefined;
  private readonly pitchRate: number | undefined;
  private readonly openTimeoutMs: number;
  private readonly finishTimeoutMs: number;
  private readonly text: AsyncIterable<string>;
  private readonly signal: AbortSignal | undefined;
  private readonly queue = new AsyncChunkQueue<Buffer>();
  private readonly chunksIterable: AsyncIterable<Buffer>;
  private readonly startPromise: Promise<void>;
  private readonly bufferedText: string[] = [];

  private ws: WebSocket | null = null;
  private resolveStart!: () => void;
  private rejectStart!: (err: Error) => void;
  private startSettled = false;
  private updateSent = false;
  private acked = false;
  private textDone = false;
  private finishSent = false;
  private sentText = false;
  private canceled = false;
  private failed = false;
  private lastError: Error | null = null;
  private completed = false;
  private abortListener?: () => void;
  private startTimer?: NodeJS.Timeout;
  private ackTimer?: NodeJS.Timeout;
  private finishTimer?: NodeJS.Timeout;

  constructor(config: TTSProviderConfig, opts: TTSStreamOptions, text: AsyncIterable<string>) {
    const apiKey = asNonEmptyString(config.apiKey);
    if (!apiKey) throw new Error('Qwen realtime TTS requires an apiKey');
    const model = asNonEmptyString(config.model);
    if (!model) throw new Error('Qwen realtime TTS requires a model');
    const voice = asNonEmptyString(opts.voice) ?? asNonEmptyString(config.voice);
    if (!voice) throw new Error('Qwen realtime TTS requires a voice');
    const sampleRate = readPositiveNumber(opts.sampleRate) ?? readPositiveNumber(config.sampleRate);
    if (!sampleRate) throw new Error('Qwen realtime TTS requires a positive sampleRate');
    if (opts.channels !== 1) {
      throw new Error('Qwen realtime TTS supports only mono (channels: 1) output');
    }
    if (opts.format !== 'pcm_s16le') {
      throw new Error(`Qwen realtime TTS supports only pcm_s16le output, got "${opts.format}"`);
    }

    this.apiKey = apiKey;
    this.model = model;
    this.voice = voice;
    this.sampleRate = sampleRate;
    this.endpoint = resolveRealtimeEndpoint(config, model);
    this.languageType = resolveLanguageType(config);
    this.speechRate = readFiniteNumber(config.speechRate ?? config.speech_rate);
    this.volume = readFiniteNumber(config.volume);
    this.pitchRate = readFiniteNumber(config.pitchRate ?? config.pitch_rate);
    this.text = text;
    this.signal = (opts as TTSStreamOptions & { signal?: AbortSignal }).signal;
    this.openTimeoutMs =
      readPositiveNumber(config.openTimeoutMs) ??
      readPositiveNumber(config.connectTimeoutMs) ??
      DEFAULT_OPEN_TIMEOUT_MS;
    this.finishTimeoutMs = readPositiveNumber(config.finishTimeoutMs) ?? DEFAULT_FINISH_TIMEOUT_MS;
    this.chunksIterable = this.createChunks();

    this.startPromise = new Promise<void>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });

    if (this.signal?.aborted) {
      this.canceled = true;
    } else if (this.signal) {
      this.abortListener = () => this.cancel();
      this.signal.addEventListener('abort', this.abortListener, { once: true });
    }
  }

  get chunks(): AsyncIterable<Buffer> {
    return this.chunksIterable;
  }

  async start(): Promise<void> {
    if (this.canceled) throw new Error('Qwen realtime TTS stream aborted');
    const ws = new WebSocket(this.endpoint, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'OpenAI-Beta': 'realtime=v1',
      },
    });
    this.ws = ws;

    ws.on('open', () => this.onSocketOpen());
    ws.on('message', (data, isBinary) => this.onSocketMessage(data, isBinary));
    ws.on('error', (err) => this.onSocketError(err));
    ws.on('unexpected-response', (_request, response) => {
      const status = response.statusCode ?? 'unknown';
      response.resume();
      this.fail(new Error(`Qwen realtime TTS handshake failed with HTTP ${status}`));
    });
    ws.on('close', (code, reason) => this.onSocketClose(code, reason.toString()));

    this.startTimer = setTimeout(() => {
      if (this.startSettled) return;
      this.fail(new Error(`Qwen realtime TTS open timed out after ${this.openTimeoutMs} ms`));
    }, this.openTimeoutMs);

    try {
      await this.startPromise;
    } catch (err) {
      this.clearTimers();
      this.detachAbortListener();
      this.closeSocket(true);
      throw toError(err);
    }

    // The task resolves once the socket is open and session.update has been
    // sent; session.updated ack and runtime failures surface through `chunks`.
    this.startTextPump();
  }

  cancel(): void {
    if (this.canceled || this.failed || this.completed) return;
    this.canceled = true;
    this.clearTimers();
    this.detachAbortListener();
    this.queue.end();
    if (!this.startSettled) {
      this.startSettled = true;
      this.rejectStart(new Error('Qwen realtime TTS stream cancelled'));
    }
    this.closeSocket(true);
  }

  // -------------------------------------------------------------------
  // Protocol / lifecycle
  // -------------------------------------------------------------------

  private createChunks(): AsyncIterable<Buffer> {
    const queue = this.queue;
    const cancel = (): void => this.cancel();
    return {
      [Symbol.asyncIterator]: () => {
        const generator = async function* (): AsyncGenerator<Buffer> {
          try {
            while (true) {
              const next = await queue.next();
              if (next.done) return;
              yield next.value;
            }
          } finally {
            cancel();
          }
        };
        return generator();
      },
    };
  }

  private startTextPump(): void {
    const run = async (): Promise<void> => {
      const iterator = this.text[Symbol.asyncIterator]();
      try {
        while (!this.shouldStopPump()) {
          const result = await iterator.next();
          if (result.done) break;
          if (this.shouldStopPump()) break;
          const value = result.value;
          if (typeof value !== 'string' || value.length === 0) continue;
          if (!this.acked) {
            this.bufferedText.push(value);
            continue;
          }
          if (!this.sendTextClause(value)) {
            this.fail(new Error('Qwen realtime TTS socket closed before text could be sent'));
            return;
          }
          this.sentText = true;
        }
        if (this.shouldStopPump()) return;
        this.textDone = true;
        this.maybeFinish();
      } catch (err) {
        this.fail(toError(err));
      } finally {
        if ((this.canceled || this.failed) && typeof iterator.return === 'function') {
          try {
            await iterator.return();
          } catch {
            // Source iterator cleanup is best-effort after abort.
          }
        }
      }
    };

    run().catch((err: unknown) => this.fail(toError(err)));
  }

  private maybeFinish(): void {
    if (this.finishSent || !this.acked || !this.textDone || this.shouldStopPump()) return;
    if (!this.sentText) {
      this.completeEmpty();
      return;
    }
    this.finishSent = true;
    const sent = this.sendJson({
      event_id: eventId(),
      type: 'session.finish',
    });
    if (!sent) {
      this.fail(new Error('Qwen realtime TTS socket closed before session.finish'));
      return;
    }
    this.armFinishTimer();
  }

  private completeEmpty(): void {
    if (this.canceled || this.failed || this.completed) return;
    this.completed = true;
    this.clearTimers();
    this.detachAbortListener();
    this.queue.end();
    this.closeSocket(true);
  }

  private shouldStopPump(): boolean {
    return this.canceled || this.failed || this.completed;
  }

  private sendTextClause(text: string): boolean {
    const append = this.sendJson({
      event_id: eventId(),
      type: 'input_text_buffer.append',
      text,
    });
    const commit = this.sendJson({
      event_id: eventId(),
      type: 'input_text_buffer.commit',
    });
    return append && commit;
  }

  private onSocketOpen(): void {
    if (this.canceled || this.failed || this.completed || this.updateSent) return;
    this.updateSent = true;
    const session: Record<string, unknown> = {
      voice: this.voice,
      mode: 'commit',
      language_type: this.languageType,
      response_format: 'pcm',
      sample_rate: this.sampleRate,
    };
    if (this.speechRate !== undefined) session.speech_rate = this.speechRate;
    if (this.volume !== undefined) session.volume = this.volume;
    if (this.pitchRate !== undefined) session.pitch_rate = this.pitchRate;

    const sent = this.sendJson({
      event_id: eventId(),
      type: 'session.update',
      session,
    });
    if (!sent) {
      this.fail(new Error('Qwen realtime TTS failed to send session.update'));
      return;
    }
    this.markOpened();
  }

  private onSocketMessage(data: WebSocket.RawData, isBinary: boolean): void {
    if (this.canceled || this.failed || this.completed) return;

    if (isBinary) {
      const chunk = toBuffer(data);
      if (chunk.length > 0) this.pushAudio(chunk);
      return;
    }

    const text = rawDataText(data);
    if (!text) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.fail(new Error('Qwen realtime TTS received malformed JSON message'));
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;
    const type = asString(msg.type);

    switch (type) {
      case 'session.created':
        break;
      case 'session.updated':
        this.markAcked();
        break;
      case 'response.audio.delta':
      case 'response.output_audio.delta':
        this.handleAudioDelta(msg);
        break;
      case 'response.audio.done':
      case 'response.output_audio.done':
      case 'response.done':
        // One response completes per committed clause; the overall stream
        // ends after session.finish -> session.finished.
        break;
      case 'session.finished':
        this.handleSessionFinished();
        break;
      case 'error':
        this.handleProviderError(msg);
        break;
      default:
        break;
    }
  }

  private markOpened(): void {
    if (this.startSettled) return;
    this.startSettled = true;
    this.clearStartTimer();
    this.armAckTimer();
    this.resolveStart();
  }

  private markAcked(): void {
    if (this.acked || this.shouldStopPump()) return;
    this.acked = true;
    this.clearAckTimer();
    const buffered = this.bufferedText.splice(0);
    for (const text of buffered) {
      if (this.shouldStopPump()) return;
      if (!this.sendTextClause(text)) {
        this.fail(new Error('Qwen realtime TTS socket closed before text could be sent'));
        return;
      }
      this.sentText = true;
    }
    this.maybeFinish();
  }

  private handleAudioDelta(msg: Record<string, unknown>): void {
    const delta =
      asString(msg.delta) ?? asString(msg.audio) ?? asString(asRecord(msg.part)?.audio) ?? '';
    if (!delta) return;
    const chunk = Buffer.from(delta, 'base64');
    if (chunk.length > 0) this.pushAudio(chunk);
  }

  private pushAudio(chunk: Buffer): void {
    if (this.canceled || this.failed || this.completed) return;
    this.queue.push(chunk);
    // Audio arriving after session.finish proves synthesis is still making
    // progress; refresh the completion watchdog like dashscope-cosyvoice.
    if (this.finishSent) this.armFinishTimer();
  }

  private handleSessionFinished(): void {
    if (this.canceled || this.failed || this.completed) return;
    this.completed = true;
    this.clearTimers();
    this.detachAbortListener();
    this.queue.end();
    this.closeSocket(false);
  }

  private handleProviderError(msg: Record<string, unknown>): void {
    const error = asRecord(msg.error);
    const code = asString(error?.code) ?? asString(error?.type) ?? 'provider_error';
    const message = asString(error?.message) ?? 'Qwen realtime TTS provider error';
    this.fail(new Error(`${code}: ${message}`));
  }

  private fail(errLike: unknown): void {
    if (this.canceled || this.failed || this.completed) return;
    const err = toError(errLike);
    this.failed = true;
    this.lastError = err;
    this.clearTimers();
    this.detachAbortListener();
    if (!this.startSettled) {
      this.startSettled = true;
      this.rejectStart(err);
    }
    this.queue.fail(err);
    this.closeSocket(true);
  }

  private onSocketError(err: Error): void {
    if (this.canceled || this.failed || this.completed) return;
    this.fail(new Error(`Qwen realtime TTS socket error: ${err.message}`));
  }

  private onSocketClose(code: number, reason: string): void {
    if (this.canceled || this.failed || this.completed) return;
    if (!this.startSettled) {
      this.fail(
        new Error(
          `Qwen realtime TTS connection closed before session.updated (code ${code}${reason ? `: ${reason}` : ''})`,
        ),
      );
      return;
    }
    if (this.finishSent) {
      // Some deployments close without a separate session.finished frame.
      this.completed = true;
      this.clearTimers();
      this.detachAbortListener();
      this.queue.end();
      return;
    }
    this.fail(
      new Error(
        `Qwen realtime TTS connection closed unexpectedly (code ${code}${reason ? `: ${reason}` : ''})`,
      ),
    );
  }

  private sendJson(payload: Record<string, unknown>): boolean {
    try {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private closeSocket(immediate: boolean): void {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try {
      if (immediate) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        }
      } else if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000);
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    } catch {
      try {
        ws.terminate();
      } catch {
        // Socket already torn down.
      }
    }
  }

  private armAckTimer(): void {
    this.clearAckTimer();
    this.ackTimer = setTimeout(() => {
      if (this.acked || this.canceled || this.failed || this.completed) return;
      this.fail(
        new Error(`Qwen realtime TTS session.updated timed out after ${this.openTimeoutMs} ms`),
      );
    }, this.openTimeoutMs);
  }

  private armFinishTimer(): void {
    this.clearFinishTimer();
    this.finishTimer = setTimeout(() => {
      if (this.canceled || this.failed || this.completed) return;
      this.fail(
        new Error(`Qwen realtime TTS task completion timed out after ${this.finishTimeoutMs} ms`),
      );
    }, this.finishTimeoutMs);
  }

  private clearStartTimer(): void {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
  }

  private clearAckTimer(): void {
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
    }
  }

  private clearFinishTimer(): void {
    if (this.finishTimer) {
      clearTimeout(this.finishTimer);
      this.finishTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearStartTimer();
    this.clearAckTimer();
    this.clearFinishTimer();
  }

  private detachAbortListener(): void {
    if (this.abortListener && this.signal) {
      this.signal.removeEventListener('abort', this.abortListener);
    }
    this.abortListener = undefined;
  }
}

// ---------------------------------------------------------------------------
// Config validation (eagerly checked by the voice gateway before opening a call)
// ---------------------------------------------------------------------------

export function validateQwenRealtimeTTSConfig(config: TTSProviderConfig): void {
  const apiKey = asNonEmptyString(config.apiKey);
  if (!apiKey) throw new Error('Qwen realtime TTS requires an apiKey');
  const model = asNonEmptyString(config.model);
  if (!model) throw new Error('Qwen realtime TTS requires a model');
  // `voice` is optional in config: the WebSocket call.start frame may supply
  // it (and the task constructor validates the effective voice at synthesis).
  const configuredSampleRate: unknown = config.sampleRate;
  if (
    configuredSampleRate !== undefined &&
    configuredSampleRate !== null &&
    configuredSampleRate !== '' &&
    readPositiveNumber(configuredSampleRate) === undefined
  ) {
    throw new Error('Qwen realtime TTS requires a positive sampleRate');
  }
  resolveRealtimeEndpoint(config, model);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveLanguageType(config: TTSProviderConfig): string {
  const configured =
    asNonEmptyString(config.languageType) ??
    asNonEmptyString(config.language_type) ??
    asNonEmptyString(config.language);
  if (!configured) return 'Auto';
  const lower = configured.toLowerCase();
  if (lower === 'auto') return 'Auto';
  if (lower.startsWith('zh') || lower === 'chinese') return 'Chinese';
  if (lower.startsWith('en') || lower === 'english') return 'English';
  if (lower.startsWith('ja') || lower === 'japanese') return 'Japanese';
  if (lower.startsWith('ko') || lower === 'korean') return 'Korean';
  if (lower.startsWith('de') || lower === 'german') return 'German';
  if (lower.startsWith('it') || lower === 'italian') return 'Italian';
  if (lower.startsWith('pt') || lower === 'portuguese') return 'Portuguese';
  if (lower.startsWith('es') || lower === 'spanish') return 'Spanish';
  if (lower.startsWith('fr') || lower === 'french') return 'French';
  if (lower.startsWith('ru') || lower === 'russian') return 'Russian';
  return configured;
}

function eventId(): string {
  return `event_${randomUUID()}`;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readPositiveNumber(value: unknown): number | undefined {
  const num = readFiniteNumber(value);
  return num !== undefined && num > 0 ? num : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : NaN;
  return Number.isFinite(num) ? num : undefined;
}

function rawDataText(raw: WebSocket.RawData): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  return raw.toString('utf8');
}

function toBuffer(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  return Buffer.from(String(raw));
}

function toError(errorLike: unknown): Error {
  return errorLike instanceof Error ? errorLike : new Error(String(errorLike));
}
