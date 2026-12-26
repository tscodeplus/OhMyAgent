// ---------------------------------------------------------------------------
// DashScope realtime ASR streaming STT adapter
// ---------------------------------------------------------------------------
// Wire protocol (DashScope "paraformer-realtime-v2" style WebSocket APIs):
//   connect wss endpoint with `Authorization: Bearer <apiKey>`
//   -> {"header":{"action":"run-task","task_id":"...","streaming":"duplex"},
//       "payload":{"task_group":"audio","task":"asr","function":"recognition",
//                  "model":"...","parameters":{"format":"pcm","sample_rate":...,
//                  "language_hints":[...],"max_sentence_silence":...},"input":{}}}
//   <- {"header":{"event":"task-started",...}}
//   -> binary PCM16LE frames
//   <- {"header":{"event":"result-generated",...},
//       "payload":{"output":{"sentence":{"text":"...","sentence_end":false}}}}
//   -> {"header":{"action":"finish-task",...},"payload":{"input":{}}}
//   <- {"header":{"event":"task-finished",...}}
//
// Some deployments omit `task-finished` and simply close the socket after
// `finish-task`; a close after finish is treated as clean completion. Provider
// `sentence_end` results (driven by `max_sentence_silence`) are only internal
// silence boundaries: their text stays pending/partial and is finalized only
// on `finish-task` / task finish, so the provider can never split an utterance
// ahead of the call session's semantic endpoint or explicit `endUtterance`. A
// sealed utterance always reports exactly one final, including an explicit
// empty final when no text was recognized. A finish timeout with recognized
// text finalizes that text instead of dropping it; only an empty timeout is an
// error. `open()` resolves as soon as the socket is open and `run-task` has
// been sent (audio and `finish-task` stay buffered until `task-started`), and
// the next task is pre-opened in the background after a finish/cancellation
// so the following utterance does not pay another handshake round-trip.
// `src/voice/` only sees the stable StreamingSTTSession.

import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type {
  StreamingSTTCallbacks,
  StreamingSTTOptions,
  StreamingSTTProvider,
  StreamingSTTProviderConfig,
  StreamingSTTSession,
} from '../streaming.js';

const DEFAULT_ENDPOINT = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const DEFAULT_ENDPOINT_PATH = '/api-ws/v1/inference';
const DEFAULT_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_FINISH_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_SENTENCE_SILENCE_MS = 800;

const REGION_ENDPOINTS: Record<string, string> = {
  'cn-beijing': DEFAULT_ENDPOINT,
  beijing: DEFAULT_ENDPOINT,
  'china-beijing': DEFAULT_ENDPOINT,
  'ap-southeast-1': 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
  singapore: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
  intl: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
  international: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
};

interface TaskConnection {
  ws: WebSocket;
  taskId: string;
  /** `open()` promise resolved (socket open and run-task sent). */
  startSettled: boolean;
  /** Provider acknowledged the task with `task-started`. */
  started: boolean;
  resolveStart: () => void;
  rejectStart: (err: Error) => void;
  finishSent: boolean;
  failed: boolean;
  failureError?: Error;
  closed: boolean;
  suppressOutput: boolean;
  /** Pre-opened for the next utterance and not yet used by any audio/finish. */
  warm: boolean;
  startTimer?: NodeJS.Timeout;
  finishTimer?: NodeJS.Timeout;
}

export class DashScopeRealtimeSTTProvider implements StreamingSTTProvider {
  readonly id = 'dashscope';

  constructor(private readonly config: StreamingSTTProviderConfig) {}

  async open(opts: StreamingSTTOptions, cb: StreamingSTTCallbacks): Promise<StreamingSTTSession> {
    const session = new DashScopeRealtimeSTTSession(this.config, opts, cb);
    await session.start();
    return session;
  }
}

class DashScopeRealtimeSTTSession implements StreamingSTTSession {
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly sampleRate: number;
  private readonly languageHints: string[] | undefined;
  private readonly openTimeoutMs: number;
  private readonly finishTimeoutMs: number;
  private readonly maxSentenceSilenceMs: number;
  private readonly callbacks: StreamingSTTCallbacks;

  private conn: TaskConnection | null = null;
  private openingPromise: Promise<TaskConnection> | null = null;
  private pendingFrames: Buffer[] = [];
  private endAfterStart = false;
  private closed = false;
  private hasOpenedOnce = false;
  private closePromise: Promise<void> | null = null;
  private partialText = '';
  private finalizedText = '';
  private utteranceCounter = 0;

  constructor(
    config: StreamingSTTProviderConfig,
    opts: StreamingSTTOptions,
    cb: StreamingSTTCallbacks,
  ) {
    const apiKey = asNonEmptyString(config.apiKey);
    if (!apiKey) throw new Error('DashScope realtime STT requires an apiKey');
    const model = asNonEmptyString(opts.model) ?? asNonEmptyString(config.model);
    if (!model) throw new Error('DashScope realtime STT requires a model');
    const sampleRate = readPositiveNumber(opts.sampleRate) ?? readPositiveNumber(config.sampleRate);
    if (!sampleRate) throw new Error('DashScope realtime STT requires a positive sampleRate');
    if (opts.channels !== 1) {
      throw new Error('DashScope realtime STT supports only mono (channels: 1) audio');
    }

    this.callbacks = cb;
    this.endpoint = resolveEndpoint(config);
    this.apiKey = apiKey;
    this.model = model;
    this.sampleRate = sampleRate;
    this.languageHints = resolveLanguageHints(opts.language ?? asNonEmptyString(config.language));
    this.openTimeoutMs =
      readPositiveNumber(config.openTimeoutMs) ??
      readPositiveNumber(config.connectTimeoutMs) ??
      DEFAULT_OPEN_TIMEOUT_MS;
    this.finishTimeoutMs = readPositiveNumber(config.finishTimeoutMs) ?? DEFAULT_FINISH_TIMEOUT_MS;
    this.maxSentenceSilenceMs =
      readPositiveNumber(config.maxSentenceSilence) ??
      readPositiveNumber(config.max_sentence_silence) ??
      DEFAULT_MAX_SENTENCE_SILENCE_MS;
  }

  async start(): Promise<void> {
    await this.openTask(false);
  }

  pushPcm(frame: Buffer): void {
    if (this.closed || !Buffer.isBuffer(frame) || frame.length === 0) return;

    const task = this.conn;
    if (
      task &&
      !task.suppressOutput &&
      !task.failed &&
      task.started &&
      !task.finishSent &&
      task.ws.readyState === WebSocket.OPEN
    ) {
      task.warm = false;
      this.sendBinary(task, frame);
      return;
    }

    this.pendingFrames.push(frame);

    if (!task) {
      if (!this.openingPromise) this.startTaskInBackground(false);
      return;
    }
    // Any audio queued for this task makes it a real utterance task, not a
    // pre-opened warm handshake: later failures must surface as errors.
    task.warm = false;
    if (task.closed || task.suppressOutput || task.failed) {
      if (!this.openingPromise) this.startTaskInBackground(false);
      return;
    }
    // Frames arriving before task-started wait in pendingFrames and are flushed
    // by handleTaskStarted(); frames arriving while finish-task is in flight
    // wait for the pre-opened next task.
  }

  endUtterance(): void {
    if (this.closed) return;
    const task = this.conn;

    // A sealed utterance with no audio must not consume the idle warm task:
    // emit the explicit empty final and keep the pre-opened handshake for the
    // next real utterance.
    if (task && task.warm && this.pendingFrames.length === 0 && !this.endAfterStart) {
      this.emitUtteranceFinal();
      return;
    }
    if (task && !task.suppressOutput && !task.failed && task.started && !task.finishSent) {
      task.warm = false;
      this.sendFinishTask(task);
      return;
    }
    if (this.openingPromise || (task && !task.started)) {
      // Task still starting: signal end as soon as task-started arrives.
      this.endAfterStart = true;
      return;
    }
    if (task && task.finishSent) {
      // The previous utterance is finishing; this end belongs to the next one.
      this.endAfterStart = true;
      return;
    }
    if (this.pendingFrames.length > 0) {
      this.endAfterStart = true;
      if (!task && !this.openingPromise) this.startTaskInBackground(false);
      return;
    }
    // No active task and no queued audio: seal an explicit empty utterance.
    this.emitUtteranceFinal();
  }

  cancelUtterance(): void {
    if (this.closed) return;
    this.clearUtteranceText();
    this.endAfterStart = false;
    this.pendingFrames = [];
    const task = this.conn;

    if (task) {
      task.suppressOutput = true;
      if (task.started && !task.finishSent && task.ws.readyState === WebSocket.OPEN) {
        this.sendJson(task, {
          header: { action: 'finish-task', task_id: task.taskId, streaming: 'duplex' },
          payload: { input: {} },
        });
      }
      this.retireTask(task, true);
    }
    // One task per connection; keep a warm handshake ready for the next speech.
    this.preopenNextTask();
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;

    this.closed = true;
    this.endAfterStart = false;
    this.pendingFrames = [];
    this.clearUtteranceText();

    const task = this.conn;
    this.conn = null;
    if (task) {
      this.clearTaskTimers(task);
      task.suppressOutput = true;
      if (!task.startSettled) {
        task.startSettled = true;
        task.rejectStart(new Error('DashScope realtime STT session closed before task started'));
      }
    }
    const opening = this.openingPromise;

    this.closePromise = (async () => {
      if (opening) {
        try {
          await opening;
        } catch {
          // The pending open rejects when the session is closed; expected.
        }
      }
      await this.closeSocketAndWait(task?.ws ?? null);
    })();
    return this.closePromise;
  }

  // -------------------------------------------------------------------
  // Connection / task lifecycle
  // -------------------------------------------------------------------

  private openTask(warm: boolean): Promise<TaskConnection> {
    if (this.closed) {
      return Promise.reject(new Error('DashScope realtime STT session is closed'));
    }
    if (this.openingPromise) return this.openingPromise;

    const run = async (): Promise<TaskConnection> => {
      try {
        return await this.createTaskConnection(warm);
      } finally {
        this.openingPromise = null;
      }
    };
    const promise = run();
    this.openingPromise = promise;
    return promise;
  }

  private startTaskInBackground(warm = false): void {
    if (this.closed || this.openingPromise) return;
    const promise = this.openTask(warm);
    promise.catch((err: unknown) => {
      if (this.closed) return;
      // Keep pendingFrames / endAfterStart: the next pushPcm retries the open
      // and flushes speech that arrived while the handshake failed. An idle
      // warm pre-open that fails during silence stays silent.
      if (warm && this.pendingFrames.length === 0 && !this.endAfterStart) return;
      this.emitError(toError(err));
    });
  }

  private preopenNextTask(): void {
    if (this.closed || this.conn) return;
    const opening = this.openingPromise;
    if (opening) {
      const openWarm = (): void => {
        if (this.closed || this.conn || this.openingPromise) return;
        this.startTaskInBackground(true);
      };
      opening.then(openWarm, openWarm);
      return;
    }
    this.startTaskInBackground(true);
  }

  private async createTaskConnection(warm: boolean): Promise<TaskConnection> {
    const taskId = `asr-${randomUUID()}`;
    const ws = new WebSocket(this.endpoint, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });

    let resolveStart!: () => void;
    let rejectStart!: (err: Error) => void;
    const startPromise = new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });

    const task: TaskConnection = {
      ws,
      taskId,
      started: false,
      startSettled: false,
      resolveStart,
      rejectStart,
      finishSent: false,
      failed: false,
      closed: false,
      suppressOutput: false,
      warm,
    };
    this.conn = task;

    ws.on('open', () => this.onTaskOpen(task));
    ws.on('message', (data, isBinary) => this.onTaskMessage(task, data, isBinary));
    ws.on('error', (err) => this.handleTaskError(task, err));
    ws.on('close', (code, reason) => this.handleTaskClose(task, code, reason.toString()));

    task.startTimer = setTimeout(() => {
      if (task.started || this.closed) return;
      this.handleTaskError(
        task,
        new Error(`DashScope realtime STT task-started timed out after ${this.openTimeoutMs} ms`),
      );
    }, this.openTimeoutMs);

    try {
      await startPromise;
    } catch (err) {
      this.clearTaskTimers(task);
      if (this.conn === task) this.conn = null;
      task.suppressOutput = true;
      this.closeSocket(task.ws);
      throw toError(err);
    }

    if (this.closed) {
      this.retireTask(task, true);
      throw new Error('DashScope realtime STT session was closed while opening');
    }
    if (task.failed || task.suppressOutput) {
      throw task.failureError ?? new Error('DashScope realtime STT task failed while opening');
    }

    // The call can advertise `ready` once the socket is open and run-task has
    // been sent; audio and finish-task buffer until `task-started` arrives.
    if (!this.hasOpenedOnce) {
      this.hasOpenedOnce = true;
      try {
        this.callbacks.onOpen?.();
      } catch (err) {
        this.emitError(toError(err));
      }
    }
    return task;
  }

  private onTaskOpen(task: TaskConnection): void {
    if (this.closed || task.failed || task.closed || task.suppressOutput) return;
    const sent = this.sendJson(task, this.buildRunTaskPayload(task));
    if (!sent) {
      if (!task.failed) {
        this.handleTaskError(task, new Error('DashScope realtime STT failed to send run-task'));
      }
      return;
    }
    if (!task.startSettled) {
      task.startSettled = true;
      task.resolveStart();
    }
  }

  private buildRunTaskPayload(task: TaskConnection): Record<string, unknown> {
    const parameters: Record<string, unknown> = {
      format: 'pcm',
      sample_rate: this.sampleRate,
      max_sentence_silence: this.maxSentenceSilenceMs,
    };
    if (this.languageHints && this.languageHints.length > 0) {
      parameters.language_hints = this.languageHints;
    }
    return {
      header: { action: 'run-task', task_id: task.taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio',
        task: 'asr',
        function: 'recognition',
        model: this.model,
        parameters,
        input: {},
      },
    };
  }

  private sendFinishTask(task: TaskConnection): void {
    if (task.finishSent || task.suppressOutput || task.failed) return;
    task.finishSent = true;
    task.warm = false;
    const sent = this.sendJson(task, {
      header: { action: 'finish-task', task_id: task.taskId, streaming: 'duplex' },
      payload: { input: {} },
    });
    if (!sent) {
      // If sendJson failed by throwing, handleTaskError already surfaced the
      // outage error; do not also fabricate an empty final.
      if (!task.failed) this.completeTaskUtterance();
      this.retireTask(task, true);
      this.maybeReopen();
      return;
    }

    this.clearFinishTimer(task);
    task.finishTimer = setTimeout(() => {
      if (this.closed || task.closed || task.suppressOutput || task.failed) return;
      const combined = `${this.finalizedText}${this.partialText}`;
      if (combined.trim().length > 0) {
        // The cloud model finalized slowly but produced text: seal the
        // utterance with it instead of dropping the whole turn as an error.
        this.emitUtteranceFinal();
        this.retireTask(task, true);
        this.preopenNextTask();
        return;
      }
      this.handleTaskError(
        task,
        new Error(`DashScope realtime STT finish timed out after ${this.finishTimeoutMs} ms`),
      );
    }, this.finishTimeoutMs);
  }

  private retireTask(task: TaskConnection, closeSocket: boolean): void {
    task.suppressOutput = true;
    this.clearTaskTimers(task);
    if (!task.startSettled) {
      task.startSettled = true;
      task.rejectStart(new Error('DashScope realtime STT task retired before task started'));
    }
    this.clearUtteranceText();
    if (this.conn === task) this.conn = null;
    if (closeSocket) this.closeSocket(task.ws);
  }

  private maybeReopen(): void {
    if (this.closed || this.pendingFrames.length === 0) return;
    if (this.conn || this.openingPromise) return;
    this.startTaskInBackground(false);
  }

  private flushPendingFrames(task: TaskConnection): void {
    if (!task.started || task.finishSent) return;
    while (this.pendingFrames.length > 0) {
      const frame = this.pendingFrames.shift();
      if (!frame || frame.length === 0) continue;
      if (
        task.failed ||
        task.suppressOutput ||
        task.finishSent ||
        task.ws.readyState !== WebSocket.OPEN
      ) {
        this.pendingFrames.unshift(frame);
        return;
      }
      task.warm = false;
      this.sendBinary(task, frame);
    }
  }

  // -------------------------------------------------------------------
  // WebSocket handling
  // -------------------------------------------------------------------

  private onTaskMessage(task: TaskConnection, data: WebSocket.RawData, isBinary: boolean): void {
    if (this.closed || task.closed || task.suppressOutput || task.failed) return;
    if (isBinary) return;

    const text = rawDataText(data);
    if (!text) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      const err = new Error('DashScope realtime STT received malformed JSON message');
      if (task.started) this.emitError(err);
      else this.handleTaskError(task, err);
      return;
    }

    const msg = asRecord(parsed);
    const header = asRecord(msg?.header);
    const event = asString(header?.event);
    switch (event) {
      case 'task-started':
        this.handleTaskStarted(task);
        break;
      case 'result-generated':
        this.handleResultGenerated(msg);
        break;
      case 'task-finished':
        this.handleTaskFinished(task);
        break;
      case 'task-failed':
        this.handleTaskFailed(task, msg);
        break;
      default:
        break;
    }
  }

  private handleTaskStarted(task: TaskConnection): void {
    if (task.started || task.closed || task.failed || task.suppressOutput) return;
    task.started = true;
    this.clearStartTimer(task);
    this.flushPendingFrames(task);
    if (task.failed || task.suppressOutput || task.closed) return;
    if (this.endAfterStart) {
      this.endAfterStart = false;
      this.sendFinishTask(task);
    }
  }

  private handleResultGenerated(msg: Record<string, unknown> | undefined): void {
    if (this.closed) return;
    const payload = asRecord(msg?.payload);
    const output = asRecord(payload?.output);
    const sentence = asRecord(output?.sentence);
    if (!sentence) return;

    const text = asString(sentence.text);
    if (text === undefined) return;
    const sentenceEnd = sentence.sentence_end === true || sentence.sentence_end === 'true';

    if (sentenceEnd) {
      // Provider sentence_end is only an internal silence boundary
      // (max_sentence_silence). Keep the sentence text pending so it cannot
      // finalize the utterance ahead of the session's semantic endpoint or
      // explicit endUtterance / task finish.
      this.finalizedText += text;
      this.partialText = '';
      if (text.length > 0) this.emitPartial(this.finalizedText);
      return;
    }

    if (text.length === 0) return;
    this.partialText = text;
    this.emitPartial(`${this.finalizedText}${text}`);
  }

  private handleTaskFinished(task: TaskConnection): void {
    if (this.closed || task.failed || task.closed || task.suppressOutput) return;
    if (!task.started) {
      this.handleTaskError(task, new Error('DashScope realtime STT task finished before starting'));
      return;
    }
    this.clearTaskTimers(task);
    this.completeTaskUtterance();
    this.retireTask(task, true);
    this.preopenNextTask();
  }

  private handleTaskFailed(task: TaskConnection, msg: Record<string, unknown> | undefined): void {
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
    const err = new Error(
      `DashScope realtime STT task failed${code ? ` (${code})` : ''}: ${message}`,
    );
    this.handleTaskError(task, err);
  }

  private handleTaskError(task: TaskConnection, errorLike: unknown): void {
    if (task.closed || task.failed || task.suppressOutput) return;
    const err = toError(errorLike);
    task.failed = true;
    task.failureError = err;
    task.suppressOutput = true;
    this.clearTaskTimers(task);
    if (this.conn === task) this.conn = null;
    const idleWarm = task.warm && this.pendingFrames.length === 0 && !this.endAfterStart;

    if (!task.startSettled) {
      task.startSettled = true;
      task.rejectStart(err);
      if (!this.closed) this.closeSocket(task.ws);
      return;
    }

    this.clearUtteranceText();
    if (task.started) this.pendingFrames = [];
    if (this.closed) {
      this.closeSocket(task.ws);
      return;
    }
    this.closeSocket(task.ws);
    // open() already resolved for this task; handshake/runtime failures after
    // that are runtime errors, except for an idle pre-opened task during
    // silence (swallowed until the next pushPcm retries).
    if (idleWarm) return;
    this.emitError(err);
  }

  private handleTaskClose(task: TaskConnection, code: number, reason: string): void {
    if (task.closed) return;
    task.closed = true;
    this.clearTaskTimers(task);
    if (this.conn === task) this.conn = null;

    if (this.closed || task.failed) return;
    if (task.suppressOutput) {
      if (!task.startSettled) {
        task.startSettled = true;
        task.rejectStart(new Error('DashScope realtime STT task retired before task started'));
      }
      return;
    }

    const reasonSuffix = reason ? `: ${reason}` : '';
    if (!task.startSettled) {
      const err = new Error(
        `DashScope realtime STT connection closed before task started (code ${code}${reasonSuffix})`,
      );
      task.startSettled = true;
      task.suppressOutput = true;
      task.rejectStart(err);
      return;
    }
    if (!task.started) {
      task.suppressOutput = true;
      const idleWarm = task.warm && this.pendingFrames.length === 0 && !this.endAfterStart;
      this.clearUtteranceText();
      if (idleWarm) return;
      this.emitError(
        new Error(
          `DashScope realtime STT connection closed before task started (code ${code}${reasonSuffix})`,
        ),
      );
      return;
    }

    if (task.finishSent) {
      // Some deployments close after finish-task without task-finished.
      task.suppressOutput = true;
      this.completeTaskUtterance();
      this.preopenNextTask();
      return;
    }

    task.suppressOutput = true;
    const idleWarm = task.warm && this.pendingFrames.length === 0 && !this.endAfterStart;
    this.clearUtteranceText();
    if (idleWarm) return;
    this.pendingFrames = [];
    this.emitError(
      new Error(`DashScope realtime STT connection closed unexpectedly (code ${code})`),
    );
  }

  // -------------------------------------------------------------------
  // Callbacks / socket helpers
  // -------------------------------------------------------------------

  private clearUtteranceText(): void {
    this.partialText = '';
    this.finalizedText = '';
  }

  /**
   * Seal the current provider task utterance and emit one final (empty or
   * text). Also flushes a queued empty end for the next utterance when no
   * audio is pending for it.
   */
  private completeTaskUtterance(): void {
    this.emitUtteranceFinal();
    if (this.endAfterStart && this.pendingFrames.length === 0) {
      this.endAfterStart = false;
      this.emitUtteranceFinal();
    }
  }

  private emitUtteranceFinal(): void {
    const combined = `${this.finalizedText}${this.partialText}`;
    this.clearUtteranceText();
    if (this.closed) return;
    const text = combined.trim().length > 0 ? combined : '';
    const utteranceId = String(++this.utteranceCounter);
    this.emitFinal(text, utteranceId);
  }

  private emitPartial(text: string): void {
    if (this.closed) return;
    try {
      this.callbacks.onPartial?.(text);
    } catch (err) {
      this.emitError(toError(err));
    }
  }

  private emitFinal(text: string, utteranceId: string): void {
    if (this.closed) return;
    try {
      this.callbacks.onFinal(text, { utteranceId });
    } catch (err) {
      this.emitError(toError(err));
    }
  }

  private emitError(err: Error): void {
    if (this.closed) return;
    try {
      this.callbacks.onError?.(err);
    } catch {
      // A callback exception must not escape the WebSocket event handler.
    }
  }

  private sendJson(task: TaskConnection, payload: Record<string, unknown>): boolean {
    if (task.ws.readyState !== WebSocket.OPEN) return false;
    try {
      task.ws.send(JSON.stringify(payload), (err?: Error) => {
        if (err) this.handleTaskError(task, err);
      });
      return true;
    } catch (err) {
      this.handleTaskError(task, err);
      return false;
    }
  }

  private sendBinary(task: TaskConnection, frame: Buffer): void {
    if (task.ws.readyState !== WebSocket.OPEN) return;
    try {
      task.ws.send(frame, (err?: Error) => {
        if (err) this.handleTaskError(task, err);
      });
    } catch (err) {
      this.handleTaskError(task, err);
    }
  }

  private closeSocket(ws: WebSocket): void {
    try {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000);
      else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
    } catch {
      try {
        ws.terminate();
      } catch {
        // Socket already torn down.
      }
    }
  }

  private closeSocketAndWait(ws: WebSocket | null): Promise<void> {
    if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        ws.off('close', finish);
        resolve();
      };
      ws.once('close', finish);
      timer = setTimeout(() => {
        if (settled) return;
        try {
          ws.terminate();
        } catch {
          // Already closed.
        }
        finish();
      }, 1_000);
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close(1000);
        else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      } catch {
        try {
          ws.terminate();
        } catch {
          // Already closed.
        }
        finish();
      }
    });
  }

  private clearStartTimer(task: TaskConnection): void {
    if (task.startTimer) {
      clearTimeout(task.startTimer);
      task.startTimer = undefined;
    }
  }

  private clearFinishTimer(task: TaskConnection): void {
    if (task.finishTimer) {
      clearTimeout(task.finishTimer);
      task.finishTimer = undefined;
    }
  }

  private clearTaskTimers(task: TaskConnection): void {
    this.clearStartTimer(task);
    this.clearFinishTimer(task);
  }
}

// ---------------------------------------------------------------------------
// Config validation (eagerly checked by the voice gateway before opening a call)
// ---------------------------------------------------------------------------

export function validateDashScopeRealtimeSTTConfig(config: StreamingSTTProviderConfig): void {
  const apiKey = asNonEmptyString(config.apiKey);
  if (!apiKey) throw new Error('DashScope realtime STT requires an apiKey');
  const model = asNonEmptyString(config.model);
  if (!model) throw new Error('DashScope realtime STT requires a model');
  const configuredSampleRate: unknown = config.sampleRate;
  if (
    configuredSampleRate !== undefined &&
    configuredSampleRate !== null &&
    configuredSampleRate !== '' &&
    readPositiveNumber(configuredSampleRate) === undefined
  ) {
    throw new Error('DashScope realtime STT requires a positive sampleRate');
  }
  resolveEndpoint(config);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveEndpoint(config: StreamingSTTProviderConfig): string {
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

function resolveLanguageHints(language: string | undefined): string[] | undefined {
  if (!language) return undefined;
  const pieces = language
    .split(/[,;\s]+/)
    .map((piece) => piece.trim().toLowerCase())
    .filter((piece) => piece.length > 0 && piece !== 'auto');
  if (pieces.length === 0) return undefined;
  const hints = pieces.map((piece) => piece.split(/[-_]/)[0]).filter((piece) => piece.length > 0);
  return [...new Set(hints)];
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

function toError(errorLike: unknown): Error {
  return errorLike instanceof Error ? errorLike : new Error(String(errorLike));
}
