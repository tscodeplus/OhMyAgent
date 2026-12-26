// ---------------------------------------------------------------------------
// DashScope CosyVoice / Qwen streaming TTS adapter
// ---------------------------------------------------------------------------
// Wire protocol (DashScope "CosyVoice v2 streaming" style WebSocket APIs):
//   connect wss endpoint with `Authorization: Bearer <apiKey>`
//   <- {"header":{"event":"task-started",...}}
//   -> {"header":{"action":"run-task","task_id":"...","streaming":"duplex"},
//       "payload":{"task_group":"audio","task":"tts","function":"SpeechSynthesizer",
//                  "model":"...","parameters":{"text_type":"PlainText",
//                  "voice":"...","format":"pcm","sample_rate":...},"input":{}}}
//   -> {"header":{"action":"continue-task","task_id":"...","streaming":"duplex"},
//       "payload":{"input":{"text":"..."}}}       (one per text chunk)
//   <- binary PCM16LE frames (some deployments wrap them as
//      {"header":{"event":"result-generated"},"payload":{"output":{"audio":"<base64>"}}})
//   -> {"header":{"action":"finish-task","task_id":"...","streaming":"duplex"},
//       "payload":{"input":{}}}
//   <- {"header":{"event":"task-finished",...}}
//
// Protocol details that vary between CosyVoice and Qwen TTS deployments are
// handled defensively: both binary audio frames and base64 `result-generated`
// audio are accepted, a socket close after `finish-task` counts as completion
// even without `task-finished`, and both open and completion have watchdogs so
// a stalled server can never leave the stream hanging. `format: "pcm"` is the
// DashScope wire value for 16-bit signed little-endian mono PCM; the adapter
// exposes it as `pcm_s16le` and passes `opts.sampleRate` through verbatim.
// Model and voice are taken from provider config/stream options; the adapter
// only owns the vendor default endpoint.

import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { TTSProvider, TTSProviderConfig, TTSStream, TTSStreamOptions } from '../types.js';

const DEFAULT_ENDPOINT = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const DEFAULT_ENDPOINT_PATH = '/api-ws/v1/inference';
const DEFAULT_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_FINISH_TIMEOUT_MS = 15_000;

const REGION_ENDPOINTS: Record<string, string> = {
  'cn-beijing': DEFAULT_ENDPOINT,
  beijing: DEFAULT_ENDPOINT,
  'china-beijing': DEFAULT_ENDPOINT,
  'ap-southeast-1': 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
  singapore: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
  intl: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
  international: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
};

export class DashScopeCosyVoiceTTSProvider implements TTSProvider {
  readonly id = 'dashscope';

  constructor(private readonly config: TTSProviderConfig) {}

  async synthesizeStream(text: AsyncIterable<string>, opts: TTSStreamOptions): Promise<TTSStream> {
    const signal = (opts as TTSStreamOptions & { signal?: AbortSignal }).signal;
    if (signal?.aborted) throw new Error('DashScope TTS stream aborted');
    const task = new DashScopeTTSTask(this.config, opts, text);
    await task.start();
    return task;
  }
}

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

class DashScopeTTSTask implements TTSStream {
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly voice: string | undefined;
  private readonly sampleRate: number;
  private readonly openTimeoutMs: number;
  private readonly finishTimeoutMs: number;
  private readonly text: AsyncIterable<string>;
  private readonly signal: AbortSignal | undefined;
  private readonly queue = new AsyncChunkQueue<Buffer>();
  private readonly chunksIterable: AsyncIterable<Buffer>;
  private readonly startPromise: Promise<void>;
  private readonly bufferedText: string[] = [];

  private ws: WebSocket | null = null;
  private taskId = '';
  private resolveStart!: () => void;
  private rejectStart!: (err: Error) => void;
  private startSettled = false;
  private acked = false;
  private textDone = false;
  private finishSent = false;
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
    if (!apiKey) throw new Error('DashScope TTS requires an apiKey');
    const model = asNonEmptyString(config.model);
    if (!model) throw new Error('DashScope TTS requires a model');
    const sampleRate = readPositiveNumber(opts.sampleRate) ?? readPositiveNumber(config.sampleRate);
    if (!sampleRate) throw new Error('DashScope TTS requires a positive sampleRate');
    if (opts.channels !== 1) {
      throw new Error('DashScope TTS supports only mono (channels: 1) output');
    }
    if (opts.format !== 'pcm_s16le') {
      throw new Error(`DashScope TTS supports only pcm_s16le output, got "${opts.format}"`);
    }

    this.endpoint = resolveEndpoint(config);
    this.apiKey = apiKey;
    this.model = model;
    this.voice = asNonEmptyString(opts.voice) ?? asNonEmptyString(config.voice);
    this.sampleRate = sampleRate;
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
    if (this.canceled) throw new Error('DashScope TTS stream aborted');
    const ws = new WebSocket(this.endpoint, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    this.ws = ws;
    this.taskId = `tts-${randomUUID()}`;

    ws.on('open', () => this.onSocketOpen());
    ws.on('message', (data, isBinary) => this.onSocketMessage(data, isBinary));
    ws.on('error', (err) => this.onSocketError(err));
    ws.on('close', (code, reason) => this.onSocketClose(code, reason.toString()));

    this.startTimer = setTimeout(() => {
      if (this.startSettled) return;
      this.fail(new Error(`DashScope TTS open timed out after ${this.openTimeoutMs} ms`));
    }, this.openTimeoutMs);

    try {
      await this.startPromise;
    } catch (err) {
      this.clearTimers();
      this.detachAbortListener();
      this.closeSocket(true);
      throw toError(err);
    }

    // The task resolves once the socket is open and run-task has been sent;
    // task-started/session ack and runtime failures surface through `chunks`.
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
      this.rejectStart(new Error('DashScope TTS stream cancelled'));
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
          this.sendContinueTask(value);
          if (this.shouldStopPump()) break;
        }
        if (this.shouldStopPump()) return;
        this.textDone = true;
        this.maybeSendFinish();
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

  private maybeSendFinish(): void {
    if (this.finishSent || !this.acked || !this.textDone || this.shouldStopPump()) return;
    this.finishSent = true;
    const sent = this.sendJson({
      header: { action: 'finish-task', task_id: this.taskId, streaming: 'duplex' },
      payload: { input: {} },
    });
    if (!sent) {
      this.fail(new Error('DashScope TTS socket closed before finish-task could be sent'));
      return;
    }
    this.armFinishTimer();
  }

  private shouldStopPump(): boolean {
    return this.canceled || this.failed || this.completed;
  }

  private onSocketOpen(): void {
    if (this.canceled || this.failed || this.completed) return;
    const parameters: Record<string, unknown> = {
      text_type: 'PlainText',
      format: 'pcm',
      sample_rate: this.sampleRate,
    };
    if (this.voice) parameters.voice = this.voice;

    const sent = this.sendJson({
      header: { action: 'run-task', task_id: this.taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio',
        task: 'tts',
        function: 'SpeechSynthesizer',
        model: this.model,
        parameters,
        input: {},
      },
    });
    if (!sent) {
      this.fail(new Error('DashScope TTS failed to send run-task'));
      return;
    }
    this.markOpened();
  }

  private onSocketMessage(data: WebSocket.RawData, isBinary: boolean): void {
    if (this.canceled || this.failed || this.completed) return;

    if (isBinary) {
      const chunk = toBuffer(data);
      if (chunk.length > 0) this.pushAudio(chunk);
      this.markAcked();
      return;
    }

    const text = rawDataText(data);
    if (!text) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.fail(new Error('DashScope TTS received malformed JSON message'));
      return;
    }

    const msg = asRecord(parsed);
    const header = asRecord(msg?.header);
    const event = asString(header?.event);
    switch (event) {
      case 'task-started':
        this.markAcked();
        break;
      case 'result-generated':
        this.handleResultGenerated(msg);
        break;
      case 'task-finished':
        this.complete();
        break;
      case 'task-failed':
        this.handleTaskFailed(msg);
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
      this.sendContinueTask(text);
    }
    this.maybeSendFinish();
  }

  private handleResultGenerated(msg: Record<string, unknown> | undefined): void {
    const payload = asRecord(msg?.payload);
    const output = asRecord(payload?.output);
    if (!output) return;
    const audio = asString(output.audio);
    if (!audio) return;
    const chunk = Buffer.from(audio, 'base64');
    if (chunk.length > 0) {
      this.pushAudio(chunk);
      this.markAcked();
    }
  }

  private pushAudio(chunk: Buffer): void {
    if (this.canceled || this.failed || this.completed) return;
    this.queue.push(chunk);
    if (this.finishSent) this.armFinishTimer();
  }

  private sendContinueTask(text: string): void {
    const sent = this.sendJson({
      header: { action: 'continue-task', task_id: this.taskId, streaming: 'duplex' },
      payload: { input: { text } },
    });
    if (!sent) this.fail(new Error('DashScope TTS socket closed while sending text'));
  }

  private handleTaskFailed(msg: Record<string, unknown> | undefined): void {
    const header = asRecord(msg?.header);
    const payload = asRecord(msg?.payload);
    const code =
      asString(header?.error_code) ??
      asString(header?.code) ??
      asString(payload?.error_code) ??
      asString(payload?.code);
    const message =
      asString(header?.error_message) ??
      asString(header?.message) ??
      asString(payload?.error_message) ??
      asString(payload?.message) ??
      'unknown error';
    this.fail(new Error(`DashScope TTS task failed${code ? ` (${code})` : ''}: ${message}`));
  }

  private complete(): void {
    if (this.canceled || this.failed || this.completed) return;
    if (!this.startSettled) {
      this.fail(new Error('DashScope TTS task finished before starting'));
      return;
    }
    this.completed = true;
    this.clearTimers();
    this.detachAbortListener();
    this.queue.end();
    this.closeSocket(false);
  }

  private fail(errorLike: unknown): void {
    if (this.canceled || this.failed || this.completed) return;
    const err = toError(errorLike);
    this.failed = true;
    this.lastError = err;
    this.clearTimers();
    this.detachAbortListener();
    this.closeSocket(true);
    if (!this.startSettled) {
      this.startSettled = true;
      this.rejectStart(err);
      return;
    }
    this.queue.fail(err);
  }

  private onSocketError(errorLike: unknown): void {
    if (this.canceled || this.failed || this.completed) return;
    this.fail(toError(errorLike));
  }

  private onSocketClose(code: number, reason: string): void {
    if (this.canceled || this.failed || this.completed) return;
    const reasonSuffix = reason ? `: ${reason}` : '';
    if (!this.startSettled) {
      this.fail(
        new Error(
          `DashScope TTS connection closed before task started (code ${code}${reasonSuffix})`,
        ),
      );
      return;
    }
    if (this.finishSent) {
      // Some deployments close after finish-task without task-finished.
      this.complete();
      return;
    }
    this.fail(new Error(`DashScope TTS connection closed before task finished (code ${code})`));
  }

  private sendJson(payload: Record<string, unknown>): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload), (err?: Error) => {
        if (err) this.fail(err);
      });
      return true;
    } catch (err) {
      this.fail(err);
      return false;
    }
  }

  private closeSocket(abort: boolean): void {
    const ws = this.ws;
    if (!ws) return;
    try {
      if (ws.readyState === WebSocket.CLOSED) return;
      if (abort) {
        ws.terminate();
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
      this.fail(new Error(`DashScope TTS task-started timed out after ${this.openTimeoutMs} ms`));
    }, this.openTimeoutMs);
  }

  private armFinishTimer(): void {
    this.clearFinishTimer();
    this.finishTimer = setTimeout(() => {
      if (this.canceled || this.failed || this.completed) return;
      this.fail(
        new Error(`DashScope TTS task completion timed out after ${this.finishTimeoutMs} ms`),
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

export function validateDashScopeCosyVoiceTTSConfig(config: TTSProviderConfig): void {
  const apiKey = asNonEmptyString(config.apiKey);
  if (!apiKey) throw new Error('DashScope TTS requires an apiKey');
  const model = asNonEmptyString(config.model);
  if (!model) throw new Error('DashScope TTS requires a model');
  const configuredSampleRate: unknown = config.sampleRate;
  if (
    configuredSampleRate !== undefined &&
    configuredSampleRate !== null &&
    configuredSampleRate !== '' &&
    readPositiveNumber(configuredSampleRate) === undefined
  ) {
    throw new Error('DashScope TTS requires a positive sampleRate');
  }
  resolveEndpoint(config);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveEndpoint(config: TTSProviderConfig): string {
  const baseUrl = asNonEmptyString(config.baseUrl);
  if (baseUrl) return normalizeEndpointUrl(baseUrl);

  const region = asNonEmptyString(config.region);
  if (region) {
    if (/^(wss?|https?):\/\//i.test(region)) return normalizeEndpointUrl(region);
    const mapped = REGION_ENDPOINTS[region.toLowerCase()];
    if (mapped) return mapped;
    throw new Error(
      `Unsupported DashScope region "${region}". Configure baseUrl to use a custom endpoint.`,
    );
  }
  return DEFAULT_ENDPOINT;
}

function normalizeEndpointUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid DashScope endpoint URL: ${raw}`);
  }
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error(`DashScope endpoint must be a WebSocket URL: ${raw}`);
  }
  if (url.pathname === '' || url.pathname === '/') url.pathname = DEFAULT_ENDPOINT_PATH;
  return url.toString();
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
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : NaN;
  return Number.isFinite(num) && num > 0 ? num : undefined;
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
