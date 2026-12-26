// ---------------------------------------------------------------------------
// Qwen (DashScope) ASR Realtime streaming STT adapter
// ---------------------------------------------------------------------------
// OpenAI-Realtime-style WebSocket protocol, used by Qwen3-ASR-Flash-Realtime
// (qwen3-asr-flash-realtime) and compatible Qwen realtime ASR models:
//   connect `wss://<domain>/api-ws/v1/realtime?model=<model>` with Bearer auth
//   -> {"type":"session.update","session":{modalities:["text"],
//        input_audio_format:"pcm", sample_rate:16000,
//        input_audio_transcription:{language:"zh"}, turn_detection:null}}
//   <- {"type":"session.created"} / {"type":"session.updated"}
//   -> {"type":"input_audio_buffer.append","audio":"<base64 PCM16LE>"}
//   -> {"type":"input_audio_buffer.commit"}        (manual endpointing)
//   -> {"type":"session.finish"}                   (one connection per utterance)
//   <- {"type":"conversation.item.input_audio_transcription.text",
//        "text":"confirmed prefix","stash":"tentative suffix"}
//   <- {"type":"conversation.item.input_audio_transcription.completed",
//        "transcript":"final text"}
//   <- {"type":"session.finished"}
//
// `src/voice/` does client-side VAD/endpointing and expects a stable session
// that can emit one final per utterance. Qwen's Manual mode ends the provider
// session with `session.finish`, so the adapter opens a fresh connection for
// the next utterance lazily (same lifecycle as the DashScope native adapter).

import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { resolveRealtimeEndpoint } from '../../realtime-endpoint.js';
import {
  markInitialSttError,
  type StreamingSTTCallbacks,
  type StreamingSTTOptions,
  type StreamingSTTProvider,
  type StreamingSTTProviderConfig,
  type StreamingSTTSession,
} from '../streaming.js';

const DEFAULT_OPEN_TIMEOUT_MS = 10_000;
// Qwen can take several seconds to finalize a committed utterance (especially
// the second+ on a reused session). 5s cut off valid finals and forced a
// reconnect; leave room for provider latency before recovering.
const DEFAULT_FINISH_TIMEOUT_MS = 12_000;
// Batch appended PCM into ~60 ms chunks: fewer JSON+base64 frames (about 16/s
// at 16 kHz) while keeping append cadence well under the 100 ms frame budget.
const DEFAULT_CHUNK_MS = 60;

interface SttConnection {
  ws: WebSocket;
  started: boolean;
  startSettled: boolean;
  resolveStart: () => void;
  rejectStart: (err: Error) => void;
  /** The current utterance's input_audio_buffer.commit was sent (awaiting final). */
  committed: boolean;
  /** Current utterance has sent at least one audio chunk to the provider. */
  sentAudio: boolean;
  finalEmitted: boolean;
  suppressOutput: boolean;
  failed: boolean;
  failureError?: Error;
  closed: boolean;
  startTimer?: NodeJS.Timeout;
  finishTimer?: NodeJS.Timeout;
}

export class QwenRealtimeSTTProvider implements StreamingSTTProvider {
  readonly id = 'qwen';

  constructor(private readonly config: StreamingSTTProviderConfig) {}

  async open(opts: StreamingSTTOptions, cb: StreamingSTTCallbacks): Promise<StreamingSTTSession> {
    const session = new QwenRealtimeSTTSession(this.config, opts, cb);
    await session.start();
    return session;
  }
}

class QwenRealtimeSTTSession implements StreamingSTTSession {
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly sampleRate: number;
  private readonly language: string | undefined;
  private readonly openTimeoutMs: number;
  private readonly finishTimeoutMs: number;
  private readonly chunkBytes: number;
  private readonly callbacks: StreamingSTTCallbacks;

  private conn: SttConnection | null = null;
  private openingPromise: Promise<SttConnection> | null = null;
  private pendingFrames: Buffer[] = [];
  private pcmParts: Buffer[] = [];
  private pcmBytes = 0;
  private endAfterStart = false;
  private closed = false;
  private hasOpenedOnce = false;
  private closePromise: Promise<void> | null = null;
  private partialText = '';
  private utteranceCounter = 0;

  constructor(
    config: StreamingSTTProviderConfig,
    opts: StreamingSTTOptions,
    cb: StreamingSTTCallbacks,
  ) {
    const apiKey = asNonEmptyString(config.apiKey);
    if (!apiKey) throw new Error('Qwen realtime STT requires an apiKey');
    const model = asNonEmptyString(opts.model) ?? asNonEmptyString(config.model);
    if (!model) throw new Error('Qwen realtime STT requires a model');
    const sampleRate = readPositiveNumber(opts.sampleRate) ?? readPositiveNumber(config.sampleRate);
    if (!sampleRate) throw new Error('Qwen realtime STT requires a positive sampleRate');
    if (opts.channels !== 1) {
      throw new Error('Qwen realtime STT supports only mono (channels: 1) audio');
    }
    const chunkMs = readPositiveNumber(config.chunkMs) ?? DEFAULT_CHUNK_MS;
    const chunkBytes = Math.max(2, Math.round((chunkMs / 1000) * sampleRate)) * 2;

    this.callbacks = cb;
    this.apiKey = apiKey;
    this.model = model;
    this.sampleRate = sampleRate;
    this.language = normalizeAsrLanguage(opts.language ?? asNonEmptyString(config.language));
    this.endpoint = resolveRealtimeEndpoint(config, model);
    this.openTimeoutMs =
      readPositiveNumber(config.openTimeoutMs) ??
      readPositiveNumber(config.connectTimeoutMs) ??
      DEFAULT_OPEN_TIMEOUT_MS;
    this.finishTimeoutMs = readPositiveNumber(config.finishTimeoutMs) ?? DEFAULT_FINISH_TIMEOUT_MS;
    this.chunkBytes = chunkBytes;
  }

  async start(): Promise<void> {
    await this.openConnection();
  }

  pushPcm(frame: Buffer): void {
    if (this.closed || !Buffer.isBuffer(frame) || frame.length === 0) return;

    const conn = this.conn;
    if (
      conn &&
      conn.started &&
      !conn.committed &&
      !conn.suppressOutput &&
      !conn.failed &&
      conn.ws.readyState === WebSocket.OPEN
    ) {
      this.appendFrame(conn, frame);
      return;
    }

    // Frames arriving before the provider session is ready, or while the
    // previous utterance's commit is awaiting its final, belong to the next
    // utterance and are flushed once the session is free.
    this.pendingFrames.push(frame);
    if (!conn && !this.openingPromise) this.startConnectionInBackground();
  }

  endUtterance(): void {
    if (this.closed) return;
    const conn = this.conn;

    if (conn && conn.started && !conn.committed && !conn.suppressOutput && !conn.failed) {
      this.flushPcm(conn);
      if (conn.failed || conn.suppressOutput) return;
      if (!conn.sentAudio) {
        // Nothing was sent for this utterance: stay idle on the persistent
        // session and still report one explicit empty final.
        this.clearPcmBuffer();
        this.partialText = '';
        this.emitFinal('', conn);
        return;
      }
      this.beginFinish(conn);
      return;
    }
    if (conn && conn.started && conn.committed) {
      // Previous utterance is still awaiting its final; queue this utterance's
      // end until that completes on the same persistent session.
      this.endAfterStart = true;
      return;
    }
    if (conn && !conn.started && !conn.failed) {
      // Connection still opening: finish as soon as session.updated arrives.
      this.endAfterStart = true;
      return;
    }
    if (this.openingPromise) {
      this.endAfterStart = true;
      return;
    }
    if (this.pendingFrames.length > 0 || this.pcmBytes > 0) {
      this.endAfterStart = true;
      this.startConnectionInBackground();
      return;
    }
    // Idle session with nothing buffered: the utterance is sealed anyway.
    this.partialText = '';
    this.emitFinal('');
  }

  cancelUtterance(): void {
    if (this.closed) return;
    this.partialText = '';
    this.endAfterStart = false;
    this.pendingFrames = [];
    this.clearPcmBuffer();
    const conn = this.conn;
    if (!conn) return;
    conn.suppressOutput = true;
    conn.finalEmitted = true;
    this.retireConnection(conn, true);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.endAfterStart = false;
    this.pendingFrames = [];
    this.clearPcmBuffer();
    this.partialText = '';

    const conn = this.conn;
    this.conn = null;
    const opening = this.openingPromise;
    if (conn) {
      this.clearTimers(conn);
      conn.suppressOutput = true;
      if (!conn.startSettled) {
        conn.startSettled = true;
        conn.rejectStart(new Error('Qwen realtime STT session closed before session updated'));
      }
      this.closeSocket(conn.ws);
    }

    this.closePromise = (async () => {
      if (opening) {
        try {
          await opening;
        } catch {
          // Pending open rejects when the socket closes; expected.
        }
      }
    })();
    return this.closePromise;
  }

  // -------------------------------------------------------------------
  // Connection / utterance lifecycle
  // -------------------------------------------------------------------

  private openConnection(): Promise<SttConnection> {
    if (this.closed) {
      return Promise.reject(new Error('Qwen realtime STT session is closed'));
    }
    if (this.openingPromise) return this.openingPromise;

    const promise = this.createConnection();
    this.openingPromise = promise;
    promise.then(
      () => {
        if (this.openingPromise === promise) this.openingPromise = null;
      },
      () => {
        if (this.openingPromise === promise) this.openingPromise = null;
      },
    );
    return promise;
  }

  private startConnectionInBackground(): void {
    if (this.closed || this.conn || this.openingPromise) return;
    const hadPending = this.pendingFrames.length > 0 || this.endAfterStart;
    const promise = this.openConnection();
    promise.then(
      (conn) => {
        if (this.closed) {
          this.retireConnection(conn, true);
          return;
        }
        if (!this.conn) this.conn = conn;
      },
      (err: unknown) => {
        const shouldReport = hadPending || this.pendingFrames.length > 0 || this.endAfterStart;
        if (this.closed) return;
        // Keep pendingFrames / endAfterStart: the next pushPcm retries the open
        // and flushes the speech that arrived while the handshake failed.
        if (!shouldReport) return;
        this.emitError(toError(err));
      },
    );
  }

  private async createConnection(): Promise<SttConnection> {
    const ws = new WebSocket(this.endpoint, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'OpenAI-Beta': 'realtime=v1',
      },
    });

    let resolveStart!: () => void;
    let rejectStart!: (err: Error) => void;
    const startPromise = new Promise<void>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });

    const conn: SttConnection = {
      ws,
      started: false,
      startSettled: false,
      resolveStart,
      rejectStart,
      committed: false,
      sentAudio: false,
      finalEmitted: false,
      suppressOutput: false,
      failed: false,
      closed: false,
    };
    this.conn = conn;

    ws.on('open', () => this.onConnectionOpen(conn));
    ws.on('message', (data, isBinary) => this.onConnectionMessage(conn, data, isBinary));
    ws.on('error', (err) => this.handleConnectionError(conn, err));
    ws.on('unexpected-response', (_request, response) => {
      const status = response.statusCode ?? 'unknown';
      response.resume();
      this.handleConnectionError(
        conn,
        new Error(`Qwen realtime STT handshake failed with HTTP ${status}`),
      );
    });
    ws.on('close', (code, reason) => this.handleConnectionClose(conn, code, reason.toString()));

    conn.startTimer = setTimeout(() => {
      if (conn.started || this.closed) return;
      this.handleConnectionError(
        conn,
        new Error(`Qwen realtime STT session.updated timed out after ${this.openTimeoutMs} ms`),
      );
    }, this.openTimeoutMs);

    try {
      await startPromise;
    } catch (err) {
      this.clearTimers(conn);
      if (this.conn === conn) this.conn = null;
      conn.suppressOutput = true;
      this.closeSocket(ws);
      throw toError(err);
    }

    if (this.closed) {
      this.retireConnection(conn, true);
      throw new Error('Qwen realtime STT session was closed while opening');
    }
    if (conn.failed || conn.suppressOutput) {
      throw conn.failureError ?? new Error('Qwen realtime STT session failed while opening');
    }

    // The call can advertise `ready` as soon as the WebSocket is open and
    // session.update has been sent; audio buffers inside the adapter until
    // the provider acknowledges with session.updated. This removes a full
    // provider round-trip from click-to-call latency without dropping speech.
    if (!this.hasOpenedOnce) {
      this.hasOpenedOnce = true;
      try {
        this.callbacks.onOpen?.();
      } catch (err) {
        this.emitError(toError(err));
      }
    }
    return conn;
  }

  private onConnectionOpen(conn: SttConnection): void {
    if (this.closed || conn.failed || conn.closed || conn.suppressOutput) return;
    const session: Record<string, unknown> = {
      modalities: ['text'],
      input_audio_format: 'pcm',
      sample_rate: this.sampleRate,
      // Client-side VAD owns endpointing in the voice pipeline.
      turn_detection: null,
    };
    if (this.language) session.input_audio_transcription = { language: this.language };
    const sent = this.sendJson(conn, {
      event_id: eventId(),
      type: 'session.update',
      session,
    });
    if (!sent) {
      this.handleConnectionError(
        conn,
        new Error('Qwen realtime STT failed to send session.update'),
      );
      return;
    }
    if (!conn.startSettled) {
      conn.startSettled = true;
      conn.resolveStart();
    }
  }

  private beginFinish(conn: SttConnection): void {
    if (conn.committed || conn.suppressOutput || conn.failed) return;
    // Flush any trailing partial chunk before committing this utterance.
    this.flushPcm(conn);
    if (conn.failed || conn.suppressOutput) return;
    if (!conn.sentAudio) {
      this.clearPcmBuffer();
      this.partialText = '';
      this.emitFinal('', conn);
      return;
    }
    conn.committed = true;
    const commit = this.sendJson(conn, {
      event_id: eventId(),
      type: 'input_audio_buffer.commit',
    });
    if (!commit) {
      this.handleConnectionError(
        conn,
        new Error('Qwen realtime STT socket closed before input_audio_buffer.commit could be sent'),
      );
      return;
    }
    // Qwen supports multiple committed utterances on one WebSocket session.
    // Keep the connection open for the next utterance; session.finish is only
    // an end-of-session operation, not per-utterance.
    this.clearFinishTimer(conn);
    conn.finishTimer = setTimeout(() => {
      if (this.closed || conn.closed || conn.suppressOutput || conn.failed) return;
      // The provider never finalized the commit. Preserve the turn with the
      // best available transcript, retire this stale socket, and let the next
      // utterance open a fresh connection (pending frames survive retirement).
      const fallback = conn.committed ? this.partialText.trim() : '';
      this.partialText = '';
      this.clearFinishTimer(conn);
      conn.committed = false;
      conn.sentAudio = false;
      this.emitFinal(fallback, conn);
      this.retireConnection(conn, true);
    }, this.finishTimeoutMs);
  }

  private retireConnection(conn: SttConnection, closeSocket: boolean): void {
    conn.suppressOutput = true;
    this.clearTimers(conn);
    this.partialText = '';
    if (this.conn === conn) this.conn = null;
    if (!conn.startSettled) {
      conn.startSettled = true;
      conn.rejectStart(new Error('Qwen realtime STT connection retired before starting'));
    }
    if (closeSocket) this.closeSocket(conn.ws);
    this.clearPcmBuffer();
    this.maybeStartNext();
  }

  private maybeStartNext(): void {
    if (this.closed || this.conn || this.openingPromise) return;
    if (this.pendingFrames.length === 0 && !this.endAfterStart) return;
    this.startConnectionInBackground();
  }

  private appendFrame(conn: SttConnection, frame: Buffer): void {
    conn.finalEmitted = false;
    this.pcmParts.push(frame);
    this.pcmBytes += frame.length;
    if (this.pcmBytes >= this.chunkBytes) this.flushPcm(conn);
  }

  private flushPcm(conn: SttConnection): void {
    if (
      conn.committed ||
      conn.suppressOutput ||
      conn.failed ||
      conn.closed ||
      conn.ws.readyState !== WebSocket.OPEN ||
      this.pcmBytes === 0
    ) {
      return;
    }
    const pcm = Buffer.concat(this.pcmParts, this.pcmBytes);
    this.clearPcmBuffer();
    const sent = this.sendJson(conn, {
      event_id: eventId(),
      type: 'input_audio_buffer.append',
      audio: pcm.toString('base64'),
    });
    if (sent) conn.sentAudio = true;
    if (!sent) {
      this.handleConnectionError(
        conn,
        new Error('Qwen realtime STT socket closed before audio could be sent'),
      );
    }
  }

  private clearPcmBuffer(): void {
    this.pcmParts = [];
    this.pcmBytes = 0;
  }

  private flushPendingFrames(conn: SttConnection): void {
    if (!conn.started) return;
    while (this.pendingFrames.length > 0) {
      const frame = this.pendingFrames.shift();
      if (!frame || frame.length === 0) continue;
      if (
        conn.failed ||
        conn.suppressOutput ||
        conn.committed ||
        conn.ws.readyState !== WebSocket.OPEN
      ) {
        this.pendingFrames.unshift(frame);
        return;
      }
      this.appendFrame(conn, frame);
    }
  }

  // -------------------------------------------------------------------
  // Provider events
  // -------------------------------------------------------------------

  private onConnectionMessage(
    conn: SttConnection,
    data: WebSocket.RawData,
    isBinary: boolean,
  ): void {
    if (this.closed || conn.closed || conn.suppressOutput || conn.failed) {
      return;
    }
    if (isBinary) return;

    const text = rawDataText(data);
    if (!text) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      const err = new Error('Qwen realtime STT received malformed JSON message');
      if (conn.started) this.emitError(err);
      else this.handleConnectionError(conn, err);
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;
    const type = asString(msg.type);

    switch (type) {
      case 'session.created':
        // The session.update was already sent on open; session.updated is the
        // configuration acknowledgement we wait for.
        break;
      case 'session.updated':
        this.handleSessionUpdated(conn);
        break;
      case 'conversation.item.input_audio_transcription.text':
        this.handleTranscriptionText(msg);
        break;
      case 'conversation.item.input_audio_transcription.delta':
        this.handleTranscriptionDelta(msg);
        break;
      case 'conversation.item.input_audio_transcription.completed':
        this.handleTranscriptionCompleted(conn, msg);
        break;
      case 'conversation.item.input_audio_transcription.failed':
        this.handleTranscriptionFailed(conn, msg);
        break;
      case 'error':
        this.handleProviderError(conn, msg);
        break;
      case 'session.finished':
        this.handleSessionFinished(conn);
        break;
      default:
        break;
    }
  }

  private handleSessionUpdated(conn: SttConnection): void {
    if (conn.started) return;
    conn.started = true;
    if (!conn.startSettled) {
      conn.startSettled = true;
      conn.resolveStart();
    }
    this.clearStartTimer(conn);
    this.flushPendingFrames(conn);
    if (this.endAfterStart) {
      this.endAfterStart = false;
      this.beginFinish(conn);
    }
  }

  private handleTranscriptionText(msg: Record<string, unknown>): void {
    const confirmed = asString(msg.text) ?? '';
    const stash = asString(msg.stash) ?? '';
    const text = `${confirmed}${stash}`;
    if (text.length === 0) return;
    this.partialText = text;
    this.emitPartial(text);
  }

  private handleTranscriptionDelta(msg: Record<string, unknown>): void {
    const delta = asString(msg.delta) ?? asString(msg.text) ?? '';
    if (delta.length === 0) return;
    this.partialText += delta;
    this.emitPartial(this.partialText);
  }

  private handleTranscriptionCompleted(conn: SttConnection, msg: Record<string, unknown>): void {
    // A duplicate completed frame for an utterance already sealed is ignored.
    if (conn.finalEmitted) return;
    const transcript = asString(msg.transcript) ?? this.partialText;
    const trimmed = transcript.trim();
    this.partialText = '';
    this.clearFinishTimer(conn);
    conn.committed = false;
    conn.sentAudio = false;
    // Every committed utterance reports exactly one final, including an
    // explicit empty final when the provider produced no text.
    this.emitFinal(trimmed, conn);
    if (this.closed || conn.failed || conn.suppressOutput) return;
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    // Flush speech that arrived while this final was pending on the same conn.
    if (this.pendingFrames.length > 0) this.flushPendingFrames(conn);
    if (this.endAfterStart) {
      this.endAfterStart = false;
      this.beginFinish(conn);
    }
  }

  private handleTranscriptionFailed(conn: SttConnection, msg: Record<string, unknown>): void {
    const error = asRecord(msg.error);
    const code = asString(error?.code) ?? asString(error?.type) ?? 'transcription_failed';
    const message = asString(error?.message) ?? 'Qwen realtime STT transcription failed';
    this.handleConnectionError(conn, new Error(`${code}: ${message}`));
  }

  private handleProviderError(conn: SttConnection, msg: Record<string, unknown>): void {
    const error = asRecord(msg.error);
    const code = asString(error?.code) ?? asString(error?.type) ?? 'provider_error';
    const message = asString(error?.message) ?? 'Qwen realtime STT provider error';
    this.handleConnectionError(conn, new Error(`${code}: ${message}`));
  }

  private handleSessionFinished(conn: SttConnection): void {
    // We never send session.finish per utterance; an unsolicited finish means
    // the provider ended the session. Emit any committed fallback and reopen
    // lazily on the next pushPcm.
    const fallback = conn.committed ? this.partialText.trim() : '';
    this.partialText = '';
    if (conn.committed && !conn.finalEmitted) {
      this.emitFinal(fallback, conn);
    }
    this.retireConnection(conn, true);
  }

  // -------------------------------------------------------------------
  // Socket errors / cleanup
  // -------------------------------------------------------------------

  private handleConnectionError(conn: SttConnection, errLike: unknown): void {
    if (this.closed || conn.closed) return;
    const err = toError(errLike);
    conn.failed = true;
    conn.failureError = err;
    this.clearTimers(conn);
    // A retired connection's partial transcript must never leak into the
    // next utterance on a fresh connection.
    this.partialText = '';
    if (this.conn === conn) this.conn = null;
    const wasStarted = conn.started;
    if (!conn.startSettled) {
      conn.startSettled = true;
      conn.rejectStart(err);
      conn.suppressOutput = true;
      this.closeSocket(conn.ws);
      this.clearPcmBuffer();
      return;
    }
    if (!conn.suppressOutput) {
      conn.suppressOutput = true;
      // open() already resolved on WebSocket open to keep startup fast; an
      // error before session.updated is still an initial handshake failure.
      this.emitError(wasStarted ? err : markInitialSttError(err));
    }
    this.closeSocket(conn.ws);
    this.clearPcmBuffer();
    if (wasStarted) this.maybeStartNext();
  }

  private handleConnectionClose(conn: SttConnection, code: number, reason: string): void {
    conn.closed = true;
    if (this.closed) return;
    this.partialText = '';
    const wasStarted = conn.started;
    const hadActiveUtterance = conn.committed || conn.sentAudio || this.pcmBytes > 0;
    if (!conn.startSettled) {
      conn.startSettled = true;
      conn.rejectStart(
        new Error(
          `Qwen realtime STT connection closed before session.updated (code ${code}${reason ? `: ${reason}` : ''})`,
        ),
      );
      if (this.conn === conn) this.conn = null;
      this.clearTimers(conn);
      this.clearPcmBuffer();
      return;
    }
    if (this.conn === conn) this.conn = null;
    this.clearTimers(conn);
    this.clearPcmBuffer();
    if (conn.suppressOutput || conn.failed) {
      if (wasStarted) this.maybeStartNext();
      return;
    }
    conn.suppressOutput = true;
    const failedBeforeSessionReady = !wasStarted;
    if (failedBeforeSessionReady || hadActiveUtterance) {
      const error = new Error(
        failedBeforeSessionReady
          ? `Qwen realtime STT connection closed before session.updated (code ${code}${reason ? `: ${reason}` : ''})`
          : `Qwen realtime STT connection closed unexpectedly (code ${code}${reason ? `: ${reason}` : ''})`,
      );
      this.emitError(failedBeforeSessionReady ? markInitialSttError(error) : error);
    }
    if (wasStarted) this.maybeStartNext();
  }

  private sendJson(conn: SttConnection, payload: Record<string, unknown>): boolean {
    try {
      if (conn.ws.readyState !== WebSocket.OPEN) return false;
      conn.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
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
        // Already closed.
      }
    }
  }

  private emitPartial(text: string): void {
    try {
      this.callbacks.onPartial?.(text);
    } catch (err) {
      this.emitError(toError(err));
    }
  }

  private emitFinal(text: string, conn: SttConnection | null = null): void {
    if (this.closed) return;
    if (conn) {
      if (conn.failed || conn.suppressOutput) return;
      conn.finalEmitted = true;
    }
    const utteranceId = String(++this.utteranceCounter);
    try {
      this.callbacks.onFinal(text, { utteranceId });
    } catch (err) {
      this.emitError(toError(err));
    }
  }

  private emitError(err: Error): void {
    try {
      this.callbacks.onError?.(err);
    } catch {
      // Callback errors cannot break the adapter.
    }
  }

  private clearStartTimer(conn: SttConnection): void {
    if (conn.startTimer) {
      clearTimeout(conn.startTimer);
      conn.startTimer = undefined;
    }
  }

  private clearFinishTimer(conn: SttConnection): void {
    if (conn.finishTimer) {
      clearTimeout(conn.finishTimer);
      conn.finishTimer = undefined;
    }
  }

  private clearTimers(conn: SttConnection): void {
    this.clearStartTimer(conn);
    this.clearFinishTimer(conn);
  }
}

// ---------------------------------------------------------------------------
// Config validation (eagerly checked by the voice gateway before opening a call)
// ---------------------------------------------------------------------------

export function validateQwenRealtimeSTTConfig(config: StreamingSTTProviderConfig): void {
  const apiKey = asNonEmptyString(config.apiKey);
  if (!apiKey) throw new Error('Qwen realtime STT requires an apiKey');
  const model = asNonEmptyString(config.model);
  if (!model) throw new Error('Qwen realtime STT requires a model');
  const configuredSampleRate: unknown = config.sampleRate;
  if (
    configuredSampleRate !== undefined &&
    configuredSampleRate !== null &&
    configuredSampleRate !== '' &&
    readPositiveNumber(configuredSampleRate) === undefined
  ) {
    throw new Error('Qwen realtime STT requires a positive sampleRate');
  }
  resolveRealtimeEndpoint(config, model);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeAsrLanguage(language: string | undefined): string | undefined {
  if (!language) return undefined;
  const lower = language.trim().toLowerCase();
  if (!lower || lower === 'auto') return undefined;
  if (lower.startsWith('zh')) return 'zh';
  if (lower.startsWith('yue')) return 'yue';
  if (lower.startsWith('en')) return 'en';
  return lower.split(/[-_]/)[0];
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
