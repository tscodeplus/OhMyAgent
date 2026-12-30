import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { voiceSectionSchema } from '../../src/voice/config.js';
import { FillerAudioCache } from '../../src/voice/filler-cache.js';
import { FILLER_CATALOG } from '../../src/voice/filler.js';

const PREWARMED_FILLER_KEY_COUNT = 2;
import { VoiceMetricsCollector } from '../../src/voice/metrics.js';
import type { VoiceEvalSample } from '../../src/voice/eval-samples.js';
import {
  matchQuestionAnswer,
  normalizeVoiceAnswerText,
  VoiceCallSession,
  type VoiceCallSessionDeps,
} from '../../src/voice/session.js';
import {
  markInitialSttError,
  type StreamingSTTCallbacks,
  type StreamingSTTOptions,
  type StreamingSTTProvider,
  type StreamingSTTSession,
} from '../../src/media-providers/stt/streaming.js';
import type {
  TTSProvider,
  TTSStream,
  TTSStreamOptions,
} from '../../src/media-providers/tts/types.js';
import type {
  VoiceSocketLike,
  VoiceTurnHandle,
  VoiceTurnRequest,
  VoiceTurnRunner,
  VoiceTurnTapEvent,
} from '../../src/voice/types.js';
import type { ServerVadSession } from '../../src/voice/vad/index.js';
import type {
  AudioIsolationProvider,
  AudioIsolationSession,
  AudioIsolationSessionOptions,
} from '../../src/voice/isolation/index.js';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeWs implements VoiceSocketLike {
  sent: Array<string | Buffer> = [];
  events: string[] = [];
  bufferedAmount = 0;
  closed?: { code?: number; reason?: string };

  send(data: string | Buffer): void {
    this.events.push('send');
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.events.push('close');
    this.closed = { code, reason };
  }

  json(): Array<Record<string, unknown>> {
    return this.sent
      .filter((item): item is string => typeof item === 'string')
      .map((item) => JSON.parse(item) as Record<string, unknown>);
  }

  binary(): Buffer[] {
    return this.sent.filter((item): item is Buffer => Buffer.isBuffer(item));
  }

  messagesOfType(type: string): Array<Record<string, unknown>> {
    return this.json().filter((msg) => msg.type === type);
  }
}

class FakeSttSession implements StreamingSTTSession {
  cb?: StreamingSTTCallbacks;
  pushed: Buffer[] = [];
  endUtterance = vi.fn();
  cancelUtterance = vi.fn();
  close = vi.fn(async () => {});

  pushPcm(frame: Buffer): void {
    this.pushed.push(frame);
  }

  emitPartial(text: string): void {
    this.cb?.onPartial?.(text);
  }

  emitFinal(text: string, utteranceId = 'utt-1'): void {
    this.cb?.onFinal?.(text, { utteranceId });
  }

  emitError(err: Error): void {
    this.cb?.onError?.(err);
  }
}

class FakeSttProvider implements StreamingSTTProvider {
  id = 'fake-stt';
  readonly session = new FakeSttSession();
  readonly openCalls: Array<{ opts: StreamingSTTOptions; cb: StreamingSTTCallbacks }> = [];
  openError?: Error;

  async open(opts: StreamingSTTOptions, cb: StreamingSTTCallbacks): Promise<StreamingSTTSession> {
    this.openCalls.push({ opts, cb });
    this.session.cb = cb;
    if (this.openError) throw this.openError;
    return this.session;
  }
}

interface RecordedTtsCall {
  text: string;
  opts: TTSStreamOptions;
  cancel: ReturnType<typeof vi.fn>;
}

class FakeTtsProvider implements TTSProvider {
  id = 'fake-tts';
  readonly calls: RecordedTtsCall[] = [];
  gate?: Promise<void>;
  gateResolve?: () => void;

  setGate(): void {
    let resolve!: () => void;
    this.gate = new Promise<void>((r) => {
      resolve = r;
    });
    this.gateResolve = resolve;
  }

  async synthesizeStream(
    textIterable: AsyncIterable<string>,
    opts: TTSStreamOptions,
  ): Promise<TTSStream> {
    const cancel = vi.fn();
    const call: RecordedTtsCall = { text: '', opts, cancel };
    this.calls.push(call);
    const provider = this;
    const chunks: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]() {
        return (async function* () {
          let full = '';
          let gated = false;
          for await (const part of textIterable) {
            full += part;
            call.text = full;
            if (cancel.mock.calls.length > 0) return;
            // Resolve the gate at first-audio time so a test can gate an
            // answer stream even after a prewarm opened it at turn start.
            const gate = provider.gate;
            if (gate && !gated) {
              gated = true;
              yield Buffer.from(`audio:${part}`);
              await gate;
              if (cancel.mock.calls.length > 0) return;
              yield Buffer.from(`audio2:${part}`);
            } else {
              yield Buffer.from(`audio:${part}`);
            }
          }
        })();
      },
    };
    return { chunks, cancel };
  }
}

function fakeFillerPcm(text: string): Buffer {
  const raw = Buffer.from(`pcm:${text}`);
  return raw.length % 2 === 0 ? raw : Buffer.concat([raw, Buffer.from([0])]);
}

/** Provider calls that actually received text (ignores idle answer prewarms). */
function callsWithText(provider: { calls: RecordedTtsCall[] }): RecordedTtsCall[] {
  return provider.calls.filter((call) => call.text.trim().length > 0);
}

class FakePcmTtsProvider implements TTSProvider {
  id = 'fake-tts';
  readonly calls: RecordedTtsCall[] = [];
  /** Throw on the first N synthesizeStream calls (prewarm failure tests). */
  failCalls = 0;
  private callCount = 0;

  async synthesizeStream(
    textIterable: AsyncIterable<string>,
    opts: TTSStreamOptions,
  ): Promise<TTSStream> {
    const cancel = vi.fn();
    const call: RecordedTtsCall = { text: '', opts, cancel };
    this.calls.push(call);
    this.callCount++;
    if (this.callCount <= this.failCalls) throw new Error('synthetic TTS failure');
    const chunks: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]() {
        return (async function* () {
          for await (const part of textIterable) {
            call.text += part;
            if (cancel.mock.calls.length > 0) return;
            yield fakeFillerPcm(part);
          }
        })();
      },
    };
    return { chunks, cancel };
  }
}

interface PendingTurn {
  turnId: string;
  req: VoiceTurnRequest;
  resolve: () => void;
  reject: (err: unknown) => void;
}

class FakeTurnRunner implements VoiceTurnRunner {
  active = false;
  startTurnError?: unknown;
  steerResult = true;
  resolveResult = true;
  turnSeq = 0;
  readonly requests: VoiceTurnRequest[] = [];
  readonly turns: PendingTurn[] = [];

  startTurn = vi.fn(async (req: VoiceTurnRequest): Promise<VoiceTurnHandle> => {
    if (this.startTurnError) throw this.startTurnError;
    this.active = true;
    this.turnSeq++;
    const turnId = `turn-${this.turnSeq}`;
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const done = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.requests.push(req);
    this.turns.push({ turnId, req, resolve, reject });
    return { turnId, done };
  });

  steer = vi.fn(
    async (
      _sessionId: string,
      _text: string,
      _clientMsgId?: string,
      _metadata?: Record<string, unknown>,
    ) => this.steerResult,
  );
  abort = vi.fn(async (_sessionId: string) => {
    this.active = false;
  });
  isTurnActive = vi.fn(async (_sessionId: string) => this.active);
  resolveUserQuestion = vi.fn(
    async (_sessionId: string, _requestId: string, _answer: string) => this.resolveResult,
  );

  emit(evt: VoiceTurnTapEvent, index = 0): void {
    this.turns[index]?.req.onEvent(evt);
  }

  finish(index = 0): void {
    this.active = false;
    this.turns[index]?.resolve();
  }

  fail(err: unknown, index = 0): void {
    this.active = false;
    this.turns[index]?.reject(err);
  }
}

const sessions: Array<VoiceCallSession> = [];
const fillerCacheDirs: string[] = [];

function makeFillerCacheDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ohmyagent-filler-cache-'));
  fillerCacheDirs.push(dir);
  return dir;
}

function makeConfig(overrides: Record<string, unknown> = {}) {
  return voiceSectionSchema.parse({
    enabled: true,
    stt: { provider: 'fake-stt', model: 'fake-model' },
    ...overrides,
  });
}

function makeSession(
  configOverrides: Record<string, unknown> = {},
  depsOverrides: Partial<VoiceCallSessionDeps> = {},
) {
  const config = makeConfig(configOverrides);
  const ws = new FakeWs();
  const sttProvider = new FakeSttProvider();
  const ttsProvider = new FakeTtsProvider();
  const runner = new FakeTurnRunner();
  const fillerCache =
    depsOverrides.fillerCache ?? new FillerAudioCache({ baseDir: makeFillerCacheDir() });
  const session = new VoiceCallSession({
    callId: 'call-1',
    projectId: 'proj-1',
    sessionId: 'sess-1',
    ws,
    config,
    sttProvider,
    ttsProvider,
    turnRunner: runner,
    sttProviderId: 'fake-stt',
    sttModel: 'fake-model',
    prewarmFiller: false,
    fillerCache,
    ...depsOverrides,
  });
  sessions.push(session);
  return { session, ws, sttProvider, ttsProvider, runner, config };
}

const INPUT_FORMAT = { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 };
const OUTPUT_FORMAT = { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 };

async function startCall(session: VoiceCallSession): Promise<void> {
  await session.handleJson({
    type: 'call.start',
    protocol: 1,
    mode: 'cascade',
    inputFormat: INPUT_FORMAT,
    outputFormat: OUTPUT_FORMAT,
  });
}

function settle(ms = 15): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Flush pending microtasks (e.g. the non-awaited text route chain). */
async function flushAsync(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeVad() {
  return {
    pushPcm: vi.fn(async () => []),
    reset: vi.fn(async () => {}),
    setMode: vi.fn(async (_mode: 'normal' | 'bargeIn') => {}),
    close: vi.fn(async () => {}),
  };
}

function makeFakeIsolation() {
  return {
    pushPcm: vi.fn(),
    close: vi.fn(async () => {}),
    getStats: vi.fn(() => ({
      provider: 'fake-isolation',
      framesIn: 0,
      framesOut: 0,
      bytesIn: 0,
      bytesOut: 0,
      degraded: false,
    })),
  };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions) {
    await session.dispose('test_cleanup');
  }
  sessions.length = 0;
  for (const dir of fillerCacheDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; Windows can hold handles briefly after dispose.
    }
  }
});

// ---------------------------------------------------------------------------
// Config schema
// ---------------------------------------------------------------------------

describe('voice config schema', () => {
  it('parses {voice:{enabled:false}} with all defaults', () => {
    const wrapped = z.object({ voice: voiceSectionSchema });
    const parsed = wrapped.parse({ voice: { enabled: false } }).voice;
    expect(parsed).toMatchObject({
      enabled: false,
      mode: 'cascade',
      language: 'zh-CN',
      endpointSilenceMs: 500,
      minSpeechMs: 200,
      uplinkPrerollMs: 320,
      maxUtteranceMs: 60000,
      idleTimeoutSec: 120,
      maxCallSeconds: 1800,
      onHangup: 'continue',
      voiceModelRef: '',
      output: {
        filler: {
          enabled: true,
          firstDelayMs: 500,
          retryDelayMs: 1500,
          progressIntervalMs: 12000,
          maxPerTurn: 3,
          kinds: { thinking: true, tool: true, progress: true, retry: true },
        },
        maxSpeakChars: 400,
        speakQuestions: true,
        speakApprovalNotice: true,
        answerQuestionsByVoice: 'options',
      },
    });
    expect(parsed.stt).toBeUndefined();
    expect(parsed.tts).toBeUndefined();
  });

  it('accepts provider-neutral stt/tts sections and rejects invalid enums', () => {
    const parsed = voiceSectionSchema.parse({
      enabled: true,
      stt: { provider: 'any-adapter', model: 'any-model', region: 'any-region' },
      tts: { provider: 'any-tts', voice: 'v1' },
      onHangup: 'abort',
      output: { answerQuestionsByVoice: 'all' },
    });
    expect(parsed.stt).toMatchObject({ provider: 'any-adapter', model: 'any-model' });
    expect(parsed.tts).toMatchObject({ provider: 'any-tts', voice: 'v1', sampleRate: 24000 });
    expect(parsed.onHangup).toBe('abort');
    expect(parsed.output.answerQuestionsByVoice).toBe('all');
    expect(() => voiceSectionSchema.parse({ mode: 'realtime' })).toThrow();
    expect(() => voiceSectionSchema.parse({ onHangup: 'bogus' })).toThrow();
    expect(() => voiceSectionSchema.parse({ output: { answerQuestionsByVoice: 'x' } })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// call.start / protocol / audio input
// ---------------------------------------------------------------------------

describe('VoiceCallSession protocol', () => {
  it('call.start validates and opens STT, then sends ready', async () => {
    const { session, ws, sttProvider } = makeSession();
    await startCall(session);

    expect(sttProvider.openCalls).toHaveLength(1);
    expect(sttProvider.openCalls[0].opts).toEqual({
      model: 'fake-model',
      language: 'zh-CN',
      sampleRate: 16000,
      channels: 1,
    });
    expect(ws.json()).toEqual([
      {
        type: 'ready',
        callId: 'call-1',
        state: 'listening',
        inputFormat: INPUT_FORMAT,
        outputFormat: OUTPUT_FORMAT,
        vadLocation: 'client',
        uplinkMode: 'gated',
        ptt: true,
        isolation: 'off',
      },
    ]);
    expect(session.getState()).toBe('listening');
  });

  it('accepts playback.state flow control and rejects malformed fields', async () => {
    const { session, ws } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'playback.state', paused: true });
    await session.handleJson({ type: 'playback.state', paused: false });
    await session.handleJson({ type: 'playback.state', paused: 'yes' });
    expect(ws.messagesOfType('error')).toEqual([
      {
        type: 'error',
        code: 'invalid_message',
        message: 'playback.state requires a boolean paused field',
        recoverable: true,
      },
    ]);
  });

  it('rejects invalid call.start without opening STT and disposes the call', async () => {
    const badProtocol = makeSession();
    await badProtocol.session.handleJson({
      type: 'call.start',
      protocol: 2,
      mode: 'cascade',
      inputFormat: INPUT_FORMAT,
      outputFormat: OUTPUT_FORMAT,
    });
    const error = badProtocol.ws.messagesOfType('error')[0];
    expect(error?.code).toBe('invalid_message');
    expect(error?.recoverable).toBe(false);
    expect(badProtocol.sttProvider.openCalls).toHaveLength(0);
    expect(badProtocol.ws.messagesOfType('ready')).toHaveLength(0);
    expect(badProtocol.ws.messagesOfType('call.end')).toEqual([
      { type: 'call.end', reason: 'invalid_call_start' },
    ]);
    expect(badProtocol.ws.closed).toBeDefined();
    // Disposed: a later call.start cannot reuse the session or hold the slot.
    await badProtocol.session.handleJson({
      type: 'call.start',
      protocol: 1,
      mode: 'cascade',
      inputFormat: INPUT_FORMAT,
      outputFormat: OUTPUT_FORMAT,
    });
    expect(badProtocol.ws.messagesOfType('error')).toHaveLength(1);
    expect(badProtocol.sttProvider.openCalls).toHaveLength(0);

    const badMode = makeSession();
    await badMode.session.handleJson({
      type: 'call.start',
      protocol: 1,
      mode: 'realtime',
      inputFormat: INPUT_FORMAT,
      outputFormat: OUTPUT_FORMAT,
    });
    expect(badMode.ws.messagesOfType('error')[0]).toMatchObject({
      code: 'invalid_message',
      recoverable: false,
    });
    expect(badMode.ws.messagesOfType('call.end')[0]?.reason).toBe('invalid_call_start');
    expect(badMode.sttProvider.openCalls).toHaveLength(0);
  });

  it('sends an error if STT open fails and disposes the call', async () => {
    const { session, ws, sttProvider } = makeSession();
    sttProvider.openError = new Error('adapter unavailable');
    await startCall(session);
    expect(ws.messagesOfType('error')[0]).toMatchObject({
      code: 'asr_error',
      recoverable: false,
    });
    expect(ws.messagesOfType('call.end')[0]?.reason).toBe('stt_open_failed');
    expect(ws.closed).toBeDefined();
  });

  it('forwards binary PCM to STT only when started and not muted', async () => {
    const { session, sttProvider } = makeSession();
    const frame = Buffer.from([1, 2, 3, 4]);
    session.handleBinary(frame);
    expect(sttProvider.session.pushed).toHaveLength(0);

    await startCall(session);
    session.handleBinary(frame);
    expect(sttProvider.session.pushed).toHaveLength(1);

    await session.handleJson({ type: 'mute', muted: true });
    session.handleBinary(frame);
    expect(sttProvider.session.pushed).toHaveLength(1);

    await session.handleJson({ type: 'mute', muted: false });
    session.handleBinary(frame);
    expect(sttProvider.session.pushed).toHaveLength(2);
    expect(sttProvider.session.pushed[1]).toEqual(frame);

    await session.handleJson({ type: 'speech.end' });
    expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1);
  });

  it('forwards STT partial/error and ignores empty final', async () => {
    const { session, ws, sttProvider, runner } = makeSession();
    await startCall(session);
    sttProvider.session.emitPartial('你');
    expect(ws.messagesOfType('asr.partial')).toEqual([{ type: 'asr.partial', text: '你' }]);

    sttProvider.session.emitFinal('   ', 'utt-empty');
    await settle();
    expect(ws.messagesOfType('asr.final')).toHaveLength(0);
    expect(runner.startTurn).not.toHaveBeenCalled();

    sttProvider.session.emitError(new Error('ws disconnected'));
    expect(ws.messagesOfType('error')[0]).toMatchObject({
      code: 'asr_error',
      recoverable: true,
    });
  });
});

// ---------------------------------------------------------------------------
// Transcript routing
// ---------------------------------------------------------------------------

describe('VoiceCallSession routing', () => {
  it('STT final emits asr.final and starts a turn with metadata', async () => {
    const { session, ws, sttProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitFinal('  帮我查一下  ', 'utt-42');

    await vi.waitFor(() => expect(runner.startTurn).toHaveBeenCalledTimes(1));
    expect(ws.messagesOfType('asr.final')).toEqual([
      { type: 'asr.final', text: '帮我查一下', utteranceId: 'utt-42' },
    ]);
    const req = runner.requests[0];
    expect(req).toMatchObject({
      sessionId: 'sess-1',
      projectId: 'proj-1',
      callId: 'call-1',
      utteranceId: 'utt-42',
      transcript: '帮我查一下',
      sttProvider: 'fake-stt',
      sttModel: 'fake-model',
    });
    expect(typeof req.durationMs).toBe('number');
    expect(ws.messagesOfType('turn.start')).toEqual([
      { type: 'turn.start', turnId: 'turn-1', utteranceId: 'utt-42' },
    ]);
    expect(session.getState()).toBe('thinking');
    expect(ws.messagesOfType('state')).toContainEqual({ type: 'state', state: 'thinking' });

    runner.finish();
    await vi.waitFor(() => expect(session.getState()).toBe('listening'));
    expect(ws.messagesOfType('state')).toContainEqual({ type: 'state', state: 'listening' });
  });

  it('resets utterance duration after ignored empty/punctuation finals', async () => {
    for (const ignored of ['   ', '。！？']) {
      const { session, sttProvider, runner } = makeSession();
      await startCall(session);
      await session.handleJson({ type: 'speech.start' });
      await settle(120);
      sttProvider.session.emitFinal(ignored, 'utt-ignored');
      await settle(10);

      // The next utterance must measure from its own start, not accumulate
      // the ignored utterance's duration (which skews barge-in thresholds).
      await session.handleJson({ type: 'speech.start' });
      await settle(20);
      sttProvider.session.emitFinal('帮我查天气', 'utt-valid');
      await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
      const durationMs = runner.requests[0]?.durationMs;
      expect(typeof durationMs).toBe('number');
      expect(durationMs!).toBeLessThan(80);
    }
  });

  it('speaks a short not-heard notice for empty and too-short utterances without starting a turn', async () => {
    const { session, ws, sttProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    await settle(300);
    sttProvider.session.emitFinal('   ', 'utt-empty');
    await settle(20);
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(ws.messagesOfType('caption').some((m) => /没听清/.test(String(m.text)))).toBe(true);
    expect(ws.messagesOfType('state')).toContainEqual({ type: 'state', state: 'speaking' });

    await session.handleJson({ type: 'speech.start' });
    await settle(300);
    sttProvider.session.emitFinal('这', 'utt-short');
    await vi.waitFor(() => expect(ws.messagesOfType('asr.final')).toHaveLength(1));
    await settle(20);
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(
      ws.messagesOfType('caption').filter((m) => /没听清/.test(String(m.text))).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('does not send the not-heard notice for short noise blips or backchannels', async () => {
    const { session, ws, sttProvider, runner } = makeSession();
    await startCall(session);
    // Sub-250 ms noise blip: ignored silently as before.
    await session.handleJson({ type: 'speech.start' });
    await settle(40);
    sttProvider.session.emitFinal('   ', 'utt-blip');

    // A clear backchannel particle: still silent (not "I didn't catch that").
    await session.handleJson({ type: 'speech.start' });
    await settle(300);
    sttProvider.session.emitFinal('嗯', 'utt-backchannel');
    await settle(30);
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(ws.messagesOfType('caption').filter((m) => /没听清/.test(String(m.text)))).toHaveLength(
      0,
    );
  });

  it('keeps utterance ids unique per call when a provider restarts numbering after reconnect', async () => {
    const { session, ws, sttProvider, runner } = makeSession();
    await startCall(session);
    sttProvider.session.emitFinal('第一次', '1');
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    runner.finish();
    await vi.waitFor(() => expect(session.getState()).toBe('listening'));

    sttProvider.session.emitFinal('第二次', '1');
    await vi.waitFor(() => expect(runner.requests).toHaveLength(2));
    const ids = ws.messagesOfType('asr.final').map((msg) => msg.utteranceId);
    expect(ids[0]).toBe('1');
    expect(ids[1]).not.toBe('1');
    expect(typeof ids[1]).toBe('string');
    expect(runner.requests[1]?.utteranceId).toBe(ids[1]);
  });

  it('text message routes like a final transcript without asr.final', async () => {
    const { session, ws, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '打字输入' });
    await vi.waitFor(() => expect(runner.startTurn).toHaveBeenCalledTimes(1));

    expect(runner.requests[0].transcript).toBe('打字输入');
    expect(runner.requests[0].utteranceId).toBe('text-1');
    expect(ws.messagesOfType('asr.final')).toHaveLength(0);
    expect(ws.messagesOfType('turn.start')).toHaveLength(1);
  });

  it('aborts an active turn for every stop phrase and never starts a new turn', async () => {
    const { session, runner } = makeSession();
    await startCall(session);
    for (const [index, phrase] of ['停', '别说了', '取消', '算了', 'stop', 'cancel'].entries()) {
      runner.active = true;
      await session.handleJson({ type: 'text', text: phrase });
      await vi.waitFor(() => expect(runner.abort).toHaveBeenCalledTimes(index + 1));
    }
    expect(runner.abort.mock.calls.map((call) => call[0])).toEqual([
      'sess-1',
      'sess-1',
      'sess-1',
      'sess-1',
      'sess-1',
      'sess-1',
    ]);
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(runner.steer).not.toHaveBeenCalled();
    expect(session.getState()).toBe('listening');
  });

  it('steers an active turn instead of starting a new turn', async () => {
    const { session, runner } = makeSession();
    await startCall(session);
    runner.active = true;
    await session.handleJson({ type: 'text', text: '补充一下' });
    await vi.waitFor(() => expect(runner.steer).toHaveBeenCalledTimes(1));

    expect(runner.steer.mock.calls[0]).toEqual([
      'sess-1',
      '补充一下',
      'voice-call-1-text-1',
      {
        modality: 'voice',
        voiceTurnId: 'voice-call-1-text-1',
        voiceCallId: 'call-1',
        utteranceId: 'text-1',
        sttProvider: 'fake-stt',
        sttModel: 'fake-model',
      },
    ]);
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(runner.abort).not.toHaveBeenCalled();
  });

  it('falls back to steer on SessionBusyError, otherwise reports agent_error', async () => {
    const busy = makeSession();
    await startCall(busy.session);
    const busyErr = Object.assign(new Error('Session busy'), { name: 'SessionBusyError' });
    busy.runner.startTurnError = busyErr;
    await busy.session.handleJson({ type: 'text', text: '补充' });
    await vi.waitFor(() => expect(busy.runner.steer).toHaveBeenCalledTimes(1));
    expect(busy.runner.startTurn).toHaveBeenCalledTimes(1);
    expect(busy.runner.steer.mock.calls[0][3]).toMatchObject({
      modality: 'voice',
      voiceCallId: 'call-1',
      utteranceId: 'text-1',
    });
    expect(busy.ws.messagesOfType('turn.start')).toHaveLength(0);
    expect(busy.ws.messagesOfType('error')).toHaveLength(0);

    const failing = makeSession();
    await startCall(failing.session);
    failing.runner.startTurnError = new Error('agent exploded');
    await failing.session.handleJson({ type: 'text', text: '触发失败' });
    await vi.waitFor(() =>
      expect(failing.ws.messagesOfType('error').some((m) => m.code === 'agent_error')).toBe(true),
    );
    const error = failing.ws.messagesOfType('error')[0];
    expect(error).toMatchObject({ code: 'agent_error', recoverable: true });
    expect(failing.session.getState()).toBe('listening');
  });

  it('turn handle rejection sends recoverable agent_error and returns to listening', async () => {
    const { session, ws, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    runner.fail(new Error('boom'));
    await vi.waitFor(() =>
      expect(ws.messagesOfType('error').some((m) => m.code === 'agent_error')).toBe(true),
    );
    await vi.waitFor(() => expect(session.getState()).toBe('listening'));
  });
});

// ---------------------------------------------------------------------------
// Output policy integration / barge-in
// ---------------------------------------------------------------------------

describe('VoiceCallSession output & barge-in', () => {
  it('speaks sanitized answer clauses with captions and audio, never reasoning', async () => {
    const { session, ws, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'reasoning', data: 'internal thoughts' });
    req.onEvent({ type: 'text_delta', data: '**答案**，结束。' });
    // A real turn ends with `done`; clauses share one streaming TTS task and
    // `done` closes its push-fed text source.
    req.onEvent({ type: 'done' });

    await vi.waitFor(() => {
      expect(ttsProvider.calls.map((c) => c.text)).toEqual(['答案，结束。']);
    });
    expect(ttsProvider.calls[0].opts).toMatchObject({
      voice: undefined,
      sampleRate: 24000,
      channels: 1,
      format: 'pcm_s16le',
    });
    const captions = ws.messagesOfType('caption') as Array<{ text: string }>;
    expect(captions.map((c) => c.text)).toEqual(['答案，', '结束。']);
    const starts = ws.messagesOfType('audio.start');
    expect(starts.map((m) => m.kind)).toEqual(['answer']);
    expect(ws.binary().map((b) => b.toString())).toEqual(['audio:答案，', 'audio:结束。']);
    expect(ws.messagesOfType('audio.end')).toHaveLength(1);
    const allText = captions.map((c) => c.text).join('');
    expect(allText).not.toContain('internal');
    expect(allText).not.toContain('*');
    expect(ws.messagesOfType('state')).toContainEqual({ type: 'state', state: 'speaking' });

    runner.finish();
    await vi.waitFor(() => expect(session.getState()).toBe('listening'));
  });

  it('barge_in holds paused TTS, and an accepted interruption flushes while never aborting the turn', async () => {
    const { session, ws, ttsProvider, sttProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说的回答。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));

    await session.handleJson({ type: 'barge_in' });
    // Phase 1: hold only — nothing flushed/cancelled/reset yet.
    expect(ws.messagesOfType('barge_in.hold')).toHaveLength(1);
    expect(ws.messagesOfType('audio.flush')).toHaveLength(0);
    expect(ttsProvider.calls[0].cancel).not.toHaveBeenCalled();
    expect(session.getState()).toBe('speaking');

    // An accepted transcript commits the hold: old reply flushed and steered.
    sttProvider.session.emitFinal('帮我查一下明天的天气', 'utt-barge-accepted');
    await vi.waitFor(() => expect(ws.messagesOfType('audio.flush')).toHaveLength(1));
    expect(ws.messagesOfType('barge_in.cancel')).toHaveLength(0);
    expect(ttsProvider.calls[0].cancel).toHaveBeenCalled();
    expect(session.getState()).toBe('thinking');
    expect(runner.abort).not.toHaveBeenCalled();
    expect(runner.steer).toHaveBeenCalledTimes(1);
    ttsProvider.gateResolve?.();
    await settle();
    expect(runner.abort).not.toHaveBeenCalled();
  });

  it('speech.start while speaking enters the same two-phase barge-in path', async () => {
    const { session, ws, ttsProvider, sttProvider, runner } = makeSession({
      turnDetection: { interruptionMinDurationMs: 0 },
    });
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '回答内容。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));
    expect(session.getState()).toBe('speaking');

    await session.handleJson({ type: 'speech.start' });
    expect(ws.messagesOfType('barge_in.hold')).toHaveLength(1);
    expect(ws.messagesOfType('audio.flush')).toHaveLength(0);
    expect(session.getState()).toBe('speaking');

    sttProvider.session.emitFinal('帮我查一下明天的天气', 'utt-speech-barge');
    await vi.waitFor(() => expect(ws.messagesOfType('audio.flush')).toHaveLength(1));
    expect(ttsProvider.calls[0].cancel).toHaveBeenCalled();
    expect(runner.steer).toHaveBeenCalledTimes(1);
    expect(runner.abort).not.toHaveBeenCalled();
    ttsProvider.gateResolve?.();
    await settle();
  });

  it('holds speaking after TTS sends finish until the client reports playback.idle', async () => {
    const { session, ws, runner } = makeSession();
    await session.handleJson({
      type: 'call.start',
      protocol: 1,
      mode: 'cascade',
      inputFormat: INPUT_FORMAT,
      outputFormat: OUTPUT_FORMAT,
      playbackAck: true,
    });
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '你好。' });
    req.onEvent({ type: 'done' });
    runner.finish();
    await settle(30);

    // TTS finished sending, but the client has not drained its audible queue.
    expect(ws.messagesOfType('audio.end').length).toBeGreaterThan(0);
    expect(session.getState()).toBe('speaking');
    expect(ws.messagesOfType('state').at(-1)).toEqual({ type: 'state', state: 'speaking' });
    const segment = ws.messagesOfType('audio.start').at(-1) as { segmentId?: string };
    expect(segment.segmentId).toBeTruthy();

    // A stale idle naming an earlier segment must not release the hold.
    await session.handleJson({ type: 'playback.idle', segmentId: 'stale-segment' });
    await settle(20);
    expect(session.getState()).toBe('speaking');

    await session.handleJson({ type: 'playback.idle', segmentId: segment.segmentId });
    await vi.waitFor(() => expect(session.getState()).toBe('listening'));
  });

  it('flushes the previous reply audio when a new user turn starts', async () => {
    const { session, ws, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));
    // Agent turn finished, but the gated TTS tail is still streaming/playing.
    runner.finish();
    await settle(20);
    expect(session.getState()).toBe('speaking');
    const flushesBefore = ws.messagesOfType('audio.flush').length;

    await session.handleJson({ type: 'text', text: '第二个问题' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(2));
    expect(ws.messagesOfType('audio.flush').length).toBeGreaterThan(flushesBefore);
    expect(ttsProvider.calls[0]?.cancel).toHaveBeenCalled();
    ttsProvider.gateResolve?.();
    await settle();
    runner.finish(1);
  });
});

// ---------------------------------------------------------------------------
// Approvals & user questions
// ---------------------------------------------------------------------------

describe('VoiceCallSession approval & questions', () => {
  it('approval_required speaks a notice once and never resolves by voice', async () => {
    const { session, ws, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'approval_required', approvalId: 'a-1', risk: 'high' });
    expect(session.getState()).toBe('waiting_user');
    expect(ws.messagesOfType('state')).toContainEqual({ type: 'state', state: 'waiting_user' });

    await vi.waitFor(() => {
      expect(ws.messagesOfType('audio.start').some((m) => m.kind === 'notice')).toBe(true);
    });
    const notices = ws.messagesOfType('caption') as Array<{ text: string }>;
    expect(notices.some((c) => c.text.includes('确认'))).toBe(true);
    expect(notices.some((c) => c.text.includes('high'))).toBe(false);

    // Voice "同意" is not treated as approval: no steer, no abort, no new turn.
    await session.handleJson({ type: 'text', text: '同意' });
    expect(runner.steer).not.toHaveBeenCalled();
    expect(runner.abort).not.toHaveBeenCalled();
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);

    req.onEvent({ type: 'approval_resolved', approvalId: 'a-1' });
    expect(session.getState()).toBe('thinking');
    runner.finish();
    await vi.waitFor(() => expect(session.getState()).toBe('listening'));
  });

  it('maps a voice option answer to resolveUserQuestion without starting a new turn', async () => {
    const { session, ws, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    req.onEvent({ type: 'turn_start' });
    req.onEvent({
      type: 'user_question',
      requestId: 'q-1',
      question: '去哪里？',
      options: [
        { label: '北京', value: 'bj' },
        { label: '上海', value: 'sh' },
      ],
    });
    expect(session.getState()).toBe('waiting_user');
    await vi.waitFor(() => {
      expect(ws.messagesOfType('audio.start').some((m) => m.kind === 'notice')).toBe(true);
    });
    expect(
      (ws.messagesOfType('caption') as Array<{ text: string }>).some((c) =>
        c.text.includes('上海'),
      ),
    ).toBe(true);

    await session.handleJson({ type: 'text', text: '选第二个' });
    await vi.waitFor(() => expect(runner.resolveUserQuestion).toHaveBeenCalledTimes(1));
    expect(runner.resolveUserQuestion.mock.calls[0]).toEqual(['sess-1', 'q-1', 'sh']);
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    expect(runner.steer).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(
        (ws.messagesOfType('caption') as Array<{ text: string }>).some((c) =>
          c.text.includes('上海'),
        ),
      ).toBe(true);
    });
    await vi.waitFor(() => expect(session.getState()).toBe('thinking'));
    runner.finish();
  });

  it('ambiguous or unmatched answers stay on the question and never start a turn', async () => {
    const { session, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({
      type: 'user_question',
      requestId: 'q-2',
      question: '选哪个？',
      options: [
        { label: '北京', value: 'bj1' },
        { label: '北京', value: 'bj2' },
      ],
    });

    await session.handleJson({ type: 'text', text: '北京' });
    await vi.waitFor(() => expect(session.getState()).toBe('waiting_user'));
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);

    await session.handleJson({ type: 'text', text: '火星' });
    await flushAsync();
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);

    // Still able to answer with a letter once the prompt has been repeated.
    await session.handleJson({ type: 'text', text: 'A' });
    await vi.waitFor(() =>
      expect(runner.resolveUserQuestion).toHaveBeenCalledWith('sess-1', 'q-2', 'bj1'),
    );
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    runner.finish();
  });

  it('reports an expired question when resolveUserQuestion returns false', async () => {
    const { session, ws, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    runner.resolveResult = false;

    req.onEvent({ type: 'turn_start' });
    req.onEvent({
      type: 'user_question',
      requestId: 'q-old',
      question: '继续吗？',
      options: [{ label: '是', value: 'yes' }],
    });
    await session.handleJson({ type: 'text', text: 'A' });
    await vi.waitFor(() =>
      expect(runner.resolveUserQuestion).toHaveBeenCalledWith('sess-1', 'q-old', 'yes'),
    );
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(
        (ws.messagesOfType('caption') as Array<{ text: string }>).some((c) =>
          c.text.includes('过期'),
        ),
      ).toBe(true);
    });
    runner.finish();
  });

  it('answerQuestionsByVoice=all submits free text when the question has no options', async () => {
    const { session, runner } = makeSession({
      output: { answerQuestionsByVoice: 'all', speakQuestions: false },
    });
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({
      type: 'user_question',
      requestId: 'q-free',
      question: '你的名字？',
      options: [],
    });

    await session.handleJson({ type: 'text', text: '小明' });
    await vi.waitFor(() =>
      expect(runner.resolveUserQuestion).toHaveBeenCalledWith('sess-1', 'q-free', '小明'),
    );
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    runner.finish();
  });

  it('answerQuestionsByVoice=off routes the transcript as a normal utterance', async () => {
    const { session, runner } = makeSession({
      output: { answerQuestionsByVoice: 'off', speakQuestions: false },
    });
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({
      type: 'user_question',
      requestId: 'q-off',
      question: '选哪个？',
      options: [{ label: '是', value: 'yes' }],
    });
    runner.active = true;

    await session.handleJson({ type: 'text', text: 'A' });
    await vi.waitFor(() => expect(runner.steer).toHaveBeenCalledTimes(1));
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
    runner.finish();
  });
});

// ---------------------------------------------------------------------------
// Timers & dispose
// ---------------------------------------------------------------------------

describe('VoiceCallSession timers & dispose', () => {
  it('maxUtteranceMs finalizes via endUtterance and is cleared on dispose', async () => {
    vi.useFakeTimers();
    const { session, sttProvider } = makeSession({ maxUtteranceMs: 1000 });
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    vi.advanceTimersByTime(999);
    expect(sttProvider.session.endUtterance).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1);

    await session.handleJson({ type: 'speech.start' });
    await session.dispose('hangup');
    vi.advanceTimersByTime(5000);
    expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1);
  });

  it('idleTimeoutSec disposes the call and sends call.end before close', async () => {
    vi.useFakeTimers();
    const { session, ws } = makeSession({ idleTimeoutSec: 2, maxCallSeconds: 60 });
    await startCall(session);
    await vi.advanceTimersByTimeAsync(1999);
    expect(ws.closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.messagesOfType('call.end')).toEqual([{ type: 'call.end', reason: 'idle_timeout' }]);
    expect(ws.closed?.code).toBe(1000);
    expect(ws.events.indexOf('close')).toBeGreaterThan(ws.events.lastIndexOf('send'));
  });

  it('maxCallSeconds disposes the call', async () => {
    vi.useFakeTimers();
    const { session, ws } = makeSession({ idleTimeoutSec: 0, maxCallSeconds: 3 });
    await startCall(session);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ws.messagesOfType('call.end')[0]?.reason).toBe('max_call_seconds');
  });

  it('dispose is idempotent, continues the turn on onHangup=continue', async () => {
    const { session, ws, sttProvider, runner } = makeSession({ onHangup: 'continue' });
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));

    await session.dispose('hangup');
    await session.dispose('again');
    await session.dispose('third');

    expect(sttProvider.session.close).toHaveBeenCalledTimes(1);
    expect(ws.messagesOfType('call.end')).toEqual([{ type: 'call.end', reason: 'hangup' }]);
    expect(ws.closed).toEqual({ code: 1000, reason: 'hangup' });
    expect(ws.events.indexOf('close')).toBeGreaterThan(ws.events.lastIndexOf('send'));
    expect(runner.abort).not.toHaveBeenCalled();
    // Turn continues in the background; its completion is ignored after dispose.
    runner.finish();
    await settle();
    expect(ws.messagesOfType('call.end')).toHaveLength(1);
  });

  it('dispose aborts an active turn when onHangup=abort', async () => {
    const { session, ws, runner } = makeSession({ onHangup: 'abort' });
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));

    await session.dispose('client_hangup');
    expect(runner.abort).toHaveBeenCalledWith('sess-1');
    expect(ws.messagesOfType('call.end')[0]?.reason).toBe('client_hangup');
  });

  it('call.end message disposes the call', async () => {
    const { session, ws, sttProvider } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'call.end' });
    expect(ws.messagesOfType('call.end')[0]?.reason).toBe('client_hangup');
    expect(sttProvider.session.close).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Reconnect / socket swap
// ---------------------------------------------------------------------------

describe('VoiceCallSession reconnect', () => {
  it('keeps the call on socket drop and reattach preserves pending approval + running turn', async () => {
    const { session, ws, runner, sttProvider } = makeSession({ reconnectGraceMs: 5000 });
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    runner.emit({ type: 'turn_start' });
    runner.emit({ type: 'approval_required', requestId: 'approval-1' });
    await vi.waitFor(() => expect(session.getState()).toBe('waiting_user'));

    session.handleSocketDrop(ws, 'ws_close');
    expect(session.canReattach()).toBe(true);
    expect(sttProvider.session.close).not.toHaveBeenCalled();

    const nextWs = new FakeWs();
    expect(session.attachSocket(nextWs)).toBe(true);
    expect(ws.closed).toEqual({ code: 4001, reason: 'call_reassigned' });
    expect(nextWs.messagesOfType('ready')).toEqual([
      {
        type: 'ready',
        callId: 'call-1',
        state: 'waiting_user',
        inputFormat: INPUT_FORMAT,
        outputFormat: OUTPUT_FORMAT,
        vadLocation: 'client',
        uplinkMode: 'gated',
        ptt: true,
        isolation: 'off',
        resumed: true,
      },
    ]);
    expect(nextWs.messagesOfType('state')).toEqual([{ type: 'state', state: 'waiting_user' }]);
    expect(nextWs.binary()).toHaveLength(0);
    // Reconnect echo in call.start is accepted idempotently.
    await session.handleJson({
      type: 'call.start',
      protocol: 1,
      mode: 'cascade',
      inputFormat: INPUT_FORMAT,
      outputFormat: OUTPUT_FORMAT,
      callId: 'call-1',
    });
    expect(nextWs.messagesOfType('ready')).toHaveLength(1);
    expect(nextWs.messagesOfType('error')).toHaveLength(0);

    // Stale old socket drop/events must not dispose or mutate the reattached call.
    const jsonBefore = nextWs.json().length;
    session.handleSocketDrop(ws, 'ws_close');
    expect(nextWs.json()).toHaveLength(jsonBefore);
    expect(session.canReattach()).toBe(true);

    runner.emit({ type: 'approval_resolved', requestId: 'approval-1' });
    runner.emit({ type: 'text_delta', data: '继续回答。' });
    await vi.waitFor(() =>
      expect(
        nextWs
          .messagesOfType('caption')
          .some((m) => typeof m.text === 'string' && m.text.includes('继续回答')),
      ).toBe(true),
    );
    expect(runner.requests).toHaveLength(1);
    expect(session.getState()).toBe('speaking');
  });

  it('reattach resends the last caption and never replays already-sent audio', async () => {
    const { session, ws, runner, ttsProvider } = makeSession({ reconnectGraceMs: 5000 });
    await startCall(session);
    ttsProvider.setGate();
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    runner.emit({ type: 'turn_start' });
    runner.emit({ type: 'text_delta', data: '第一段。' });
    await vi.waitFor(() =>
      expect(
        ws
          .messagesOfType('caption')
          .some((m) => typeof m.text === 'string' && m.text.includes('第一段')),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));
    const oldBinaryCount = ws.binary().length;

    session.handleSocketDrop(ws, 'ws_close');
    const nextWs = new FakeWs();
    expect(session.attachSocket(nextWs)).toBe(true);
    // Already-sent PCM stays on the old socket; only the segment hint is fresh.
    expect(nextWs.binary()).toHaveLength(0);
    expect(
      nextWs
        .messagesOfType('caption')
        .some((m) => typeof m.text === 'string' && m.text.includes('第一段')),
    ).toBe(true);
    expect(ws.binary()).toHaveLength(oldBinaryCount);

    // Future audio from the still-running turn flows to the new socket only.
    // Close the answer run so the TtsQueue flush-coalescing remainder is sent.
    runner.emit({ type: 'done' });
    ttsProvider.gateResolve?.();
    await vi.waitFor(() => expect(nextWs.binary().length).toBeGreaterThan(0));
    expect(ws.binary()).toHaveLength(oldBinaryCount);
  });

  it('disposes on grace expiry and cancels the grace timer when reattached in time', async () => {
    vi.useFakeTimers();
    const expired = makeSession({ reconnectGraceMs: 2000, onHangup: 'abort' });
    await startCall(expired.session);
    await expired.session.handleJson({ type: 'text', text: '开始' });
    await flushAsync();
    expect(expired.runner.requests).toHaveLength(1);
    expired.session.handleSocketDrop(expired.ws, 'ws_close');
    expect(expired.session.canReattach()).toBe(true);
    await vi.advanceTimersByTimeAsync(1999);
    expect(expired.sttProvider.session.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(expired.sttProvider.session.close).toHaveBeenCalledTimes(1);
    expect(expired.runner.abort).toHaveBeenCalledWith('sess-1');
    expect(expired.session.canReattach()).toBe(false);

    const rescued = makeSession({ reconnectGraceMs: 2000 });
    await startCall(rescued.session);
    rescued.session.handleSocketDrop(rescued.ws, 'ws_close');
    await vi.advanceTimersByTimeAsync(1000);
    const nextWs = new FakeWs();
    expect(rescued.session.attachSocket(nextWs)).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rescued.sttProvider.session.close).not.toHaveBeenCalled();
    expect(rescued.session.canReattach()).toBe(true);
  });

  it('disposes immediately on socket drop when reconnectGraceMs is 0', async () => {
    const { session, ws, sttProvider } = makeSession({ reconnectGraceMs: 0 });
    await startCall(session);
    session.handleSocketDrop(ws, 'ws_close');
    await vi.waitFor(() => expect(sttProvider.session.close).toHaveBeenCalledTimes(1));
    expect(session.canReattach()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Option-answer matcher unit tests
// ---------------------------------------------------------------------------

describe('matchQuestionAnswer', () => {
  const options = [
    { label: '北京', value: 'bj' },
    { label: '上海', value: 'sh' },
    { label: '广州', value: 'gz' },
  ];

  it('normalizes fullwidth, case and punctuation/whitespace', () => {
    expect(normalizeVoiceAnswerText(' Ｂ， 上海！ ')).toBe('b上海');
    expect(normalizeVoiceAnswerText('Ａ')).toBe('a');
  });

  it('matches labels, values, letters, ordinals and English options', () => {
    expect(matchQuestionAnswer('北京', options)).toMatchObject({ status: 'matched', index: 0 });
    expect(matchQuestionAnswer('选北京吧', options)).toMatchObject({
      status: 'matched',
      index: 0,
    });
    expect(matchQuestionAnswer('bj', options)).toMatchObject({ status: 'matched', index: 0 });
    expect(matchQuestionAnswer('Ｂ', options)).toMatchObject({ status: 'matched', index: 1 });
    expect(matchQuestionAnswer('选 B', options)).toMatchObject({ status: 'matched', index: 1 });
    expect(matchQuestionAnswer('第一个', options)).toMatchObject({ status: 'matched', index: 0 });
    expect(matchQuestionAnswer('第2个', options)).toMatchObject({ status: 'matched', index: 1 });
    expect(matchQuestionAnswer('选项二', options)).toMatchObject({ status: 'matched', index: 1 });
    expect(matchQuestionAnswer('option 1', options)).toMatchObject({
      status: 'matched',
      index: 0,
    });
    expect(matchQuestionAnswer('option two', options)).toMatchObject({
      status: 'matched',
      index: 1,
    });
    expect(matchQuestionAnswer('the third', options)).toMatchObject({
      status: 'matched',
      index: 2,
    });
  });

  it('returns ambiguous for duplicate matches and unmatched otherwise', () => {
    expect(
      matchQuestionAnswer('北京', [
        { label: '北京', value: 'bj1' },
        { label: '北京', value: 'bj2' },
      ]),
    ).toMatchObject({ status: 'ambiguous' });
    expect(matchQuestionAnswer('火星', options)).toEqual({ status: 'unmatched' });
    expect(matchQuestionAnswer('第五个', options)).toEqual({ status: 'unmatched' });
    expect(matchQuestionAnswer('A', [])).toEqual({ status: 'unmatched' });
    expect(matchQuestionAnswer('   ', options)).toEqual({ status: 'unmatched' });
  });
});

describe('VoiceCallSession voice control commands', () => {
  it('mutes by spoken command, notifies the client, ignores audio and still speaks a notice', async () => {
    const { session, ws, sttProvider, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitFinal('静音', 'utt-mute');
    await vi.waitFor(() =>
      expect(ws.messagesOfType('mute')).toEqual([{ type: 'mute', muted: true }]),
    );
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(runner.steer).not.toHaveBeenCalled();
    expect(ws.messagesOfType('asr.final').at(-1)).toMatchObject({ text: '静音' });
    await vi.waitFor(() =>
      expect(ttsProvider.calls.some((c) => c.text.includes('已静音'))).toBe(true),
    );

    const pushedBefore = sttProvider.session.pushed.length;
    session.handleBinary(Buffer.from([1, 2]));
    expect(sttProvider.session.pushed).toHaveLength(pushedBefore);

    // Text control still works while muted (the mic path cannot hear audio).
    await session.handleJson({ type: 'text', text: '取消静音' });
    expect(ws.messagesOfType('mute').at(-1)).toEqual({ type: 'mute', muted: false });
    session.handleBinary(Buffer.from([3, 4]));
    expect(sttProvider.session.pushed).toHaveLength(pushedBefore + 1);
    expect(runner.startTurn).not.toHaveBeenCalled();
  });

  it('hangs up by spoken exit command without starting an agent turn', async () => {
    for (const phrase of ['退出', '退下吧', '退一下吧', '好，退下吧']) {
      const { session, ws, runner, sttProvider } = makeSession();
      await startCall(session);
      await session.handleJson({ type: 'speech.start' });
      sttProvider.session.emitFinal(phrase, 'utt-exit');
      await vi.waitFor(() =>
        expect(ws.messagesOfType('call.end')).toEqual([
          { type: 'call.end', reason: 'voice_command' },
        ]),
      );
      expect(runner.startTurn).not.toHaveBeenCalled();
      expect(runner.steer).not.toHaveBeenCalled();
      await session.dispose('cleanup');
    }
  });

  it('keeps 取消 as stop-intent and lets exit win while a question is pending', async () => {
    const { session, ws, runner, sttProvider } = makeSession();
    await startCall(session);
    runner.active = true;
    await session.handleJson({ type: 'text', text: '取消' });
    await vi.waitFor(() => expect(runner.abort).toHaveBeenCalledTimes(1));
    expect(ws.messagesOfType('call.end')).toHaveLength(0);

    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({
      type: 'user_question',
      requestId: 'q-exit',
      question: '选哪个？',
      options: [{ label: '北京', value: 'bj' }],
    });
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitFinal('退出语音', 'utt-exit');
    await vi.waitFor(() =>
      expect(ws.messagesOfType('call.end').at(-1)).toEqual({
        type: 'call.end',
        reason: 'voice_command',
      }),
    );
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
  });
});

describe('VoiceCallSession stop intent edge cases (review fixes)', () => {
  it('does not treat stop words embedded in normal speech as a stop command', async () => {
    const { session, runner } = makeSession();
    await startCall(session);
    runner.active = true;
    await session.handleJson({ type: 'text', text: '停车场在哪' });
    await session.handleJson({ type: 'text', text: '取消订单' });
    await vi.waitFor(() => expect(runner.steer).toHaveBeenCalledTimes(2));
    expect(runner.abort).not.toHaveBeenCalled();
  });

  it('allows a whole-utterance 取消 to abort while a user question is pending', async () => {
    const { session, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({
      type: 'user_question',
      requestId: 'q-cancel',
      question: '选哪个？',
      options: [{ label: '北京', value: 'bj' }],
    });
    expect(session.getState()).toBe('waiting_user');

    await session.handleJson({ type: 'text', text: '取消' });
    await vi.waitFor(() => expect(runner.abort).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(session.getState()).toBe('listening'));
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
  });
});

describe('VoiceCallSession approval consent edge cases (review fix)', () => {
  it('negated consent is steered instead of being swallowed', async () => {
    const { session, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'approval_required', approvalId: 'a-neg', risk: 'high' });
    expect(session.getState()).toBe('waiting_user');

    await session.handleJson({ type: 'text', text: '不同意' });
    await vi.waitFor(() => expect(runner.steer).toHaveBeenCalledTimes(1));
    expect(runner.steer.mock.calls[0][1]).toBe('不同意');
  });
});

describe('VoiceCallSession history audio capture', () => {
  it('archives the user utterance and spoken reply under the same voiceTurnId', async () => {
    const saved: Array<{
      sessionId: string;
      turnId: string;
      role: string;
      pcm16le: Buffer;
      sampleRate: number;
      channels?: number;
    }> = [];
    const audioHistory = {
      save: vi.fn(async (input: (typeof saved)[number]) => {
        saved.push(input);
      }),
    };
    const onAudioSaved = vi.fn();
    const { session, sttProvider, runner, ttsProvider } = makeSession(
      {},
      { audioHistory, onAudioSaved },
    );
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    const utterancePcm = Buffer.alloc(640, 3);
    session.handleBinary(utterancePcm);
    await session.handleJson({ type: 'speech.end' });
    sttProvider.session.emitFinal('查一下', 'utt-42');

    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    await vi.waitFor(() => expect(saved.some((item) => item.role === 'user')).toBe(true));
    const userSave = saved.find((item) => item.role === 'user');
    expect(userSave).toMatchObject({
      sessionId: 'sess-1',
      turnId: 'voice-call-1-utt-42',
      role: 'user',
      sampleRate: 16000,
      channels: 1,
    });
    expect(userSave?.pcm16le.equals(utterancePcm)).toBe(true);

    runner.emit({ type: 'turn_start' });
    runner.emit({ type: 'text_delta', data: '好的。' });
    runner.emit({ type: 'done' });
    runner.finish();

    await vi.waitFor(() => expect(saved.some((item) => item.role === 'assistant')).toBe(true));
    const replySave = saved.find((item) => item.role === 'assistant');
    expect(replySave).toMatchObject({
      sessionId: 'sess-1',
      turnId: 'voice-call-1-utt-42',
      role: 'assistant',
      sampleRate: 24000,
      channels: 1,
    });
    expect(replySave?.pcm16le.length).toBeGreaterThan(0);
    expect(ttsProvider.calls.length).toBeGreaterThan(0);
    await vi.waitFor(() =>
      expect(onAudioSaved.mock.calls.map((call) => call[0].role).sort()).toEqual([
        'assistant',
        'user',
      ]),
    );
  });

  it('starts the turn before a blocked user-clip save finishes and still notifies onAudioSaved', async () => {
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const saved: Array<{ sessionId: string; turnId: string; role: string }> = [];
    const audioHistory = {
      save: vi.fn(
        async (input: { sessionId: string; turnId: string; role: string }): Promise<void> => {
          await saveGate;
          saved.push(input);
        },
      ),
    };
    const onAudioSaved = vi.fn();
    const { session, sttProvider, runner } = makeSession(
      {},
      { audioHistory: audioHistory as never, onAudioSaved },
    );
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(Buffer.alloc(640, 5));
    await session.handleJson({ type: 'speech.end' });
    sttProvider.session.emitFinal('查一下', 'utt-deferred');

    // The turn starts while the deferred clip save is still blocked on disk.
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    await vi.waitFor(() => expect(audioHistory.save).toHaveBeenCalledTimes(1));
    expect(saved).toHaveLength(0);
    expect(onAudioSaved).not.toHaveBeenCalled();

    releaseSave();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({
      sessionId: 'sess-1',
      turnId: 'voice-call-1-utt-deferred',
      role: 'user',
    });
    await vi.waitFor(() =>
      expect(onAudioSaved).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        turnId: 'voice-call-1-utt-deferred',
        role: 'user',
      }),
    );
  });
});

describe('VoiceCallSession filler kinds', () => {
  it('skips thinking prewarm and still emits tool filler when thinking is disabled', async () => {
    const { session, ttsProvider, ws, runner } = makeSession(
      { output: { filler: { kinds: { thinking: false } } } },
      { prewarmFiller: true },
    );
    await startCall(session);
    // Thinking prewarm is disabled; only the two most likely enabled keys are
    // prewarmed (the first two tool keys: tool_search + tool_shell).
    await vi.waitFor(() => expect(ttsProvider.calls).toHaveLength(PREWARMED_FILLER_KEY_COUNT));
    expect(ttsProvider.calls.some((c) => c.text.includes('想一下'))).toBe(false);

    await session.handleJson({ type: 'text', text: '查一下' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    runner.emit({ type: 'turn_start' });
    await settle(650); // past firstDelayMs (500) — thinking filler must stay silent
    expect(ws.messagesOfType('audio.start').some((m) => m.kind === 'filler')).toBe(false);

    runner.emit({ type: 'tool_call_start', toolName: 'bash' });
    await vi.waitFor(
      () => expect(ws.messagesOfType('audio.start').some((m) => m.kind === 'filler')).toBe(true),
      { timeout: 1500 },
    );
    expect(ttsProvider.calls.some((c) => c.text.includes('我调工具处理一下'))).toBe(true);
  });
});

describe('VoiceCallSession filler prewarm (latency optimization)', () => {
  it('prewarms cached fillers with the call.start voice override', async () => {
    const { session, ttsProvider } = makeSession(
      { tts: { provider: 'fake-tts', model: 'fake-model', voice: 'config-voice' } },
      { prewarmFiller: true },
    );
    await session.handleJson({
      type: 'call.start',
      protocol: 1,
      mode: 'cascade',
      inputFormat: INPUT_FORMAT,
      outputFormat: OUTPUT_FORMAT,
      voice: 'override-voice',
    });
    await vi.waitFor(() => expect(ttsProvider.calls).toHaveLength(PREWARMED_FILLER_KEY_COUNT));
    expect(ttsProvider.calls.every((call) => call.opts.voice === 'override-voice')).toBe(true);
  });

  it('uses pre-synthesized filler PCM without starting a second provider task', async () => {
    const { session, ttsProvider, ws, runner } = makeSession({}, { prewarmFiller: true });
    await startCall(session);
    // Two prewarmed clips: thinking then the first enabled tool key (tool_search).
    await vi.waitFor(() => expect(ttsProvider.calls).toHaveLength(PREWARMED_FILLER_KEY_COUNT));
    expect(ttsProvider.calls[0].text).toBe('收到');
    const prewarmedCallCount = ttsProvider.calls.length;
    await settle(20);

    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    runner.emit({ type: 'turn_start' });
    await vi.waitFor(
      () => expect(ws.messagesOfType('audio.start').some((m) => m.kind === 'filler')).toBe(true),
      { timeout: 1500 },
    );
    await vi.waitFor(() => expect(ws.binary().map((b) => b.toString())).toContain('audio:收到'));
    await vi.waitFor(() => expect(ttsProvider.calls).toHaveLength(prewarmedCallCount + 1));
    expect(callsWithText(ttsProvider)).toHaveLength(prewarmedCallCount);
    expect(ttsProvider.calls.filter((call) => call.text.length === 0)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// call.start lifecycle cleanup (review fixes)
// ---------------------------------------------------------------------------

describe('VoiceCallSession call.start lifecycle cleanup', () => {
  it('closes a VAD session created while the socket was disposing', async () => {
    const gate = deferred<ServerVadSession>();
    const vad = makeFakeVad();
    const factory = vi.fn(() => gate.promise);
    const { session, ws, sttProvider } = makeSession(
      { vad: { location: 'server' } },
      { vadSessionFactory: factory },
    );

    const startPromise = startCall(session);
    await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(1));
    await session.dispose('client_hangup');
    gate.resolve(vad as unknown as ServerVadSession);
    await startPromise;

    expect(vad.close).toHaveBeenCalledTimes(1);
    // STT now opens eagerly in parallel with VAD/isolation setup; the late
    // session must be closed instead of leaked.
    expect(sttProvider.openCalls).toHaveLength(1);
    await vi.waitFor(() => expect(sttProvider.session.close).toHaveBeenCalledTimes(1));
    expect(ws.messagesOfType('ready')).toHaveLength(0);
    expect(ws.messagesOfType('call.end')[0]?.reason).toBe('client_hangup');
  });

  it('closes a VAD session and an isolation session created while disposing', async () => {
    const isolationGate = deferred<AudioIsolationSession>();
    const vad = makeFakeVad();
    const isolation = makeFakeIsolation();
    const createSession = vi.fn(() => isolationGate.promise);
    const isolationProvider = {
      id: 'fake-isolation',
      createSession,
    } as unknown as AudioIsolationProvider;
    const { session, ws, sttProvider } = makeSession(
      { vad: { location: 'server' }, isolation: { enabled: true, location: 'server' } },
      {
        vadSessionFactory: async () => vad as unknown as ServerVadSession,
        isolationProvider,
      },
    );

    const startPromise = startCall(session);
    await vi.waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    await session.dispose('client_hangup');
    isolationGate.resolve(isolation as unknown as AudioIsolationSession);
    await startPromise;

    expect(vad.close).toHaveBeenCalledTimes(1);
    expect(isolation.close).toHaveBeenCalledTimes(1);
    expect(sttProvider.openCalls).toHaveLength(1);
    await vi.waitFor(() => expect(sttProvider.session.close).toHaveBeenCalledTimes(1));
    expect(ws.messagesOfType('ready')).toHaveLength(0);
  });

  it('does not open STT when disposed during the VAD reset await', async () => {
    const resetGate = deferred<void>();
    const vad = {
      ...makeFakeVad(),
      reset: vi.fn(() => resetGate.promise),
    };
    const { session, ws, sttProvider } = makeSession(
      { vad: { location: 'server' } },
      { vadSession: vad as unknown as ServerVadSession },
    );

    const startPromise = startCall(session);
    await vi.waitFor(() => expect(vad.reset).toHaveBeenCalledTimes(1));
    await session.dispose('client_hangup');
    resetGate.resolve(undefined);
    await startPromise;

    expect(sttProvider.openCalls).toHaveLength(1);
    await vi.waitFor(() => expect(sttProvider.session.close).toHaveBeenCalledTimes(1));
    expect(ws.messagesOfType('ready')).toHaveLength(0);
    expect(vad.setMode).not.toHaveBeenCalled();
    expect(vad.close).toHaveBeenCalledTimes(1);
  });

  it('passes isolation strength and options from config to createSession', async () => {
    const isolation = makeFakeIsolation();
    const createSession = vi.fn(
      async (_opts: AudioIsolationSessionOptions) => isolation as unknown as AudioIsolationSession,
    );
    const isolationProvider = {
      id: 'fake-isolation',
      createSession,
    } as unknown as AudioIsolationProvider;
    const { session, ws } = makeSession(
      {
        isolation: {
          enabled: true,
          location: 'server',
          provider: 'alkove',
          strength: 0.75,
          quietBypass: false,
          quietBypassThresholdDbfs: -48,
          quietBypassHangoverMs: 160,
          options: { model: 'm1', noiseGate: true },
        },
      },
      { isolationProvider },
    );

    await startCall(session);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0][0]).toMatchObject({
      sampleRate: 16000,
      language: 'zh-CN',
      strength: 0.75,
      quietBypass: false,
      quietBypassThresholdDbfs: -48,
      quietBypassHangoverMs: 160,
      options: { model: 'm1', noiseGate: true },
    });
    expect(ws.messagesOfType('ready')[0]?.isolation).toBe('server');
  });

  it('passes an enrolled owner voiceprint to isolation createSession', async () => {
    const isolation = makeFakeIsolation();
    const createSession = vi.fn(
      async (_opts: AudioIsolationSessionOptions) => isolation as unknown as AudioIsolationSession,
    );
    const isolationProvider = {
      id: 'fake-isolation',
      createSession,
    } as unknown as AudioIsolationProvider;
    const print = {
      alkove: 'voiceprint' as const,
      model: 'alkove-timbre-1@test',
      source: 'raw' as const,
      centers: [{ embedding: [0.1, 0.2], id: [0.3, 0.4], seconds: 6 }],
    };
    const gate = vi.fn(async () => ({ same: true, score: 0.95 }));
    const { session } = makeSession(
      { isolation: { enabled: true, location: 'server', provider: 'alkove', voiceprint: true } },
      { isolationProvider, voiceprint: print, voiceprintGate: gate },
    );

    await startCall(session);
    expect(createSession.mock.calls[0]?.[0]).toMatchObject({ voiceprint: print });
  });
});

// ---------------------------------------------------------------------------
// Cross-channel steer refusal / state restoration (review fixes)
// ---------------------------------------------------------------------------

describe('VoiceCallSession cross-channel steer refusal', () => {
  it('surfaces busy, restores listening and re-arms the idle timer when steer is refused', async () => {
    vi.useFakeTimers();
    const { session, ws, runner, ttsProvider } = makeSession({ idleTimeoutSec: 1 });
    await startCall(session);
    runner.active = true;
    runner.steerResult = false;
    ttsProvider.setGate();

    await session.handleJson({ type: 'text', text: '补充一下' });
    await flushAsync();

    expect(runner.steer).toHaveBeenCalledTimes(1);
    // The audible busy notice transitions to speaking while it plays.
    expect(session.getState()).toBe('speaking');
    expect(
      ws
        .messagesOfType('caption')
        .some((m) => m.text === '当前有其他任务正在进行，请等它完成后再试，或者直接打字。'),
    ).toBe(true);
    expect(
      ws.messagesOfType('error').some((m) => m.code === 'busy' && m.recoverable === true),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.messagesOfType('call.end')[0]?.reason).toBe('idle_timeout');
    ttsProvider.gateResolve?.();
    await flushAsync();
  });

  it('restores listening/idle timer when SessionBusy fallback steer is refused', async () => {
    vi.useFakeTimers();
    const { session, ws, runner, ttsProvider } = makeSession({ idleTimeoutSec: 1 });
    await startCall(session);
    runner.active = false;
    runner.steerResult = false;
    runner.startTurnError = Object.assign(new Error('Session busy'), {
      name: 'SessionBusyError',
    });
    ttsProvider.setGate();

    await session.handleJson({ type: 'text', text: '补充一下' });
    await flushAsync();

    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    expect(runner.steer).toHaveBeenCalledTimes(1);
    expect(session.getState()).toBe('speaking');
    expect(
      ws
        .messagesOfType('caption')
        .some((m) => m.text === '当前有其他任务正在进行，请等它完成后再试，或者直接打字。'),
    ).toBe(true);
    expect(ws.messagesOfType('error').some((m) => m.code === 'busy')).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.messagesOfType('call.end')[0]?.reason).toBe('idle_timeout');
    ttsProvider.gateResolve?.();
    await flushAsync();
  });
});

// ---------------------------------------------------------------------------
// Barge-in / backchannel ordering & interruption thresholds (review fixes)
// ---------------------------------------------------------------------------

describe('VoiceCallSession barge-in ordering', () => {
  it('answers a pending question with a backchannel-like label during a barge-in', async () => {
    const { session, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({
      type: 'user_question',
      requestId: 'q-backchannel',
      question: '确认吗？',
      options: [{ label: '好的', value: 'yes' }],
    });
    await session.handleJson({ type: 'barge_in' });

    await session.handleJson({ type: 'text', text: '好的' });
    await vi.waitFor(() =>
      expect(runner.resolveUserQuestion).toHaveBeenCalledWith('sess-1', 'q-backchannel', 'yes'),
    );

    expect(runner.steer).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    runner.finish();
  });

  it('keeps stop intent winning during a pending approval and barge-in', async () => {
    const { session, runner, sttProvider } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitFinal('开始', 'utt-start');
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'approval_required', approvalId: 'a-stop', risk: 'high' });
    await session.handleJson({ type: 'barge_in' });

    await session.handleJson({ type: 'text', text: '取消' });
    await vi.waitFor(() => expect(runner.abort).toHaveBeenCalledTimes(1));

    expect(runner.steer).not.toHaveBeenCalled();
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
  });

  it('treats approval backchannels as reminder-only and never steers or rejects approval', async () => {
    const { session, ws, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'approval_required', approvalId: 'a-backchannel', risk: 'high' });
    const captionsBefore = ws.messagesOfType('caption').length;

    await session.handleJson({ type: 'text', text: '好的' });
    await session.handleJson({ type: 'text', text: '可以' });
    await vi.waitFor(() =>
      expect(ws.messagesOfType('caption').length).toBeGreaterThanOrEqual(captionsBefore + 2),
    );

    expect(runner.steer).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    runner.finish();
  });

  it('suppresses the old turn remaining text once a mid-turn barge-in is accepted by a steer', async () => {
    const { session, ws, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));
    const binaryBefore = ws.binary().length;

    await session.handleJson({ type: 'barge_in' });
    expect(ws.messagesOfType('barge_in.hold')).toHaveLength(1);
    expect(ws.messagesOfType('audio.flush')).toHaveLength(0);

    // While the hold is pending the old turn keeps streaming into the paused
    // queue, but no further audio is sent to the client.
    req.onEvent({ type: 'text_delta', data: '旧的剩余内容。' });
    await settle(30);
    expect(ws.binary().length).toBe(binaryBefore);
    expect(ttsProvider.calls).toHaveLength(1);
    expect(session.getState()).toBe('speaking');

    // An accepted steer is the new input boundary: it commits the hold, flushes
    // every old clause and lets only the new reply speak.
    await session.handleJson({ type: 'text', text: '帮我查一下明天的天气' });
    await vi.waitFor(() => expect(runner.steer).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(session.getState()).toBe('thinking'));
    expect(ws.messagesOfType('audio.flush').length).toBeGreaterThan(0);
    expect(ttsProvider.calls[0].cancel).toHaveBeenCalled();
    // Release the gated old provider stream so its canceled pump can settle.
    ttsProvider.gateResolve?.();
    await settle(20);
    req.onEvent({ type: 'text_delta', data: '新的回答。' });
    await vi.waitFor(() => expect(ttsProvider.calls.length).toBeGreaterThan(1));
    await vi.waitFor(() => expect(ttsProvider.calls.at(-1)?.text).toContain('新的回答'));
    // The old reply clause captured while held is flushed, not synthesized.
    expect(ttsProvider.calls.some((c) => c.text.includes('旧的剩余内容'))).toBe(false);
    ttsProvider.gateResolve?.();
    await settle();
  });

  it('resumes the paused old reply on an empty final without flushing', async () => {
    const { session, ws, sttProvider, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));
    const binaryBefore = ws.binary().length;

    await session.handleJson({ type: 'barge_in' });
    expect(ws.messagesOfType('barge_in.hold')).toHaveLength(1);
    expect(ws.messagesOfType('audio.flush')).toHaveLength(0);

    // Empty final (cough/noise): no interruption accepted, so the paused reply
    // resumes and its provider stream is never flushed/cancelled.
    sttProvider.session.emitFinal('   ', 'utt-noise');
    await vi.waitFor(() => expect(ws.messagesOfType('barge_in.cancel')).toHaveLength(1));
    expect(ws.messagesOfType('audio.flush')).toHaveLength(0);
    expect(ttsProvider.calls[0].cancel).not.toHaveBeenCalled();
    expect(session.getState()).toBe('speaking');

    // Finish the old reply so the coalesced resumed audio reaches the client.
    req.onEvent({ type: 'done' });
    ttsProvider.gateResolve?.();
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(binaryBefore));
    expect(ttsProvider.calls).toHaveLength(1);
    expect(runner.abort).not.toHaveBeenCalled();
    await settle();
  });

  it('tracks barge-in during the TTS tail after the turn finished and drops backchannels', async () => {
    const { session, ws, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));
    expect(session.getState()).toBe('speaking');

    // The agent turn finishes while the TTS tail still plays.
    runner.finish();
    await settle(20);
    expect(session.getState()).toBe('speaking');

    await session.handleJson({ type: 'barge_in' });
    expect(ws.messagesOfType('barge_in.hold')).toHaveLength(1);
    expect(ws.messagesOfType('audio.flush')).toHaveLength(0);
    expect(session.getState()).toBe('speaking');

    // A backchannel final rejects the pending barge-in: the old reply resumes
    // and no new turn/steer happens.
    await session.handleJson({ type: 'text', text: '嗯' });
    await vi.waitFor(() => expect(ws.messagesOfType('barge_in.cancel')).toHaveLength(1));
    expect(ws.messagesOfType('audio.flush')).toHaveLength(0);
    expect(session.getState()).toBe('speaking');
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    expect(runner.steer).not.toHaveBeenCalled();
    ttsProvider.gateResolve?.();
    await settle();
  });

  it('clears the barge-in window once a valid new turn starts so later backchannels are not dropped', async () => {
    const { session, ws, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));
    runner.finish();
    await settle(20);

    // Barge-in during the TTS tail, then a real new utterance.
    await session.handleJson({ type: 'barge_in' });
    await session.handleJson({ type: 'text', text: '帮我查一下明天的天气' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(2));
    expect(session.getState()).toBe('thinking');

    // A backchannel right after the new turn started must be treated as normal
    // in-turn input (steered), not discarded against the previous barge-in.
    await session.handleJson({ type: 'text', text: '嗯' });
    await vi.waitFor(() => expect(runner.steer).toHaveBeenCalledTimes(1));
    expect(runner.steer.mock.calls[0]![1]).toBe('嗯');
    ttsProvider.gateResolve?.();
    await settle();
  });

  it('makes a refused cross-channel steer audibly announce the busy state', async () => {
    const { session, ws, runner } = makeSession();
    await startCall(session);
    runner.active = true;
    runner.steerResult = false;

    await session.handleJson({ type: 'text', text: '补充一下' });
    await settle(10);

    expect(
      ws.messagesOfType('error').some((m) => m.code === 'busy' && m.recoverable === true),
    ).toBe(true);
    // The busy explanation is enqueued as a spoken notice (not silent UI-only).
    expect(
      ws
        .messagesOfType('caption')
        .some((m) => m.text === '当前有其他任务正在进行，请等它完成后再试，或者直接打字。'),
    ).toBe(true);
    expect(ws.messagesOfType('audio.start').some((m) => m.kind === 'notice')).toBe(true);
    expect(session.getState()).not.toBe('speaking');
  });

  it('sends a non-recoverable error and disposes the call on initial STT handshake failure', async () => {
    const { session, ws, sttProvider } = makeSession();
    await startCall(session);
    sttProvider.session.emitError(markInitialSttError(new Error('InvalidApiKey: bad key')));
    await settle(20);

    expect(ws.messagesOfType('error')).toContainEqual({
      type: 'error',
      code: 'asr_error',
      message: 'InvalidApiKey: bad key',
      recoverable: false,
    });
    expect(ws.messagesOfType('call.end')[0]?.reason).toBe('stt_open_failed');
    expect(ws.closed).toBeDefined();
  });

  it('applies interruptionMinDurationMs / interruptionMinChars thresholds to barge-in final transcripts', async () => {
    const bargeFinal = async (
      config: Record<string, unknown>,
      text: string,
    ): Promise<ReturnType<typeof makeSession>> => {
      const ctx = makeSession(config);
      await startCall(ctx.session);
      await ctx.session.handleJson({ type: 'text', text: '开始' });
      await vi.waitFor(() => expect(ctx.runner.requests).toHaveLength(1));
      const req = ctx.runner.requests[0];
      ctx.ttsProvider.setGate();
      req.onEvent({ type: 'turn_start' });
      req.onEvent({ type: 'text_delta', data: '回答。' });
      await vi.waitFor(() => expect(ctx.ws.binary().length).toBeGreaterThan(0));
      await ctx.session.handleJson({ type: 'speech.start' });
      await settle(5);
      ctx.sttProvider.session.emitFinal(text, 'utt-barge');
      await settle(30);
      return ctx;
    };

    const tooShortDuration = await bargeFinal(
      { turnDetection: { interruptionMinDurationMs: 1000 } },
      '等一下',
    );
    expect(tooShortDuration.runner.steer).not.toHaveBeenCalled();
    expect(tooShortDuration.runner.startTurn).toHaveBeenCalledTimes(1);
    tooShortDuration.ttsProvider.gateResolve?.();
    await settle();

    const tooFewChars = await bargeFinal(
      { turnDetection: { interruptionMinDurationMs: 0, interruptionMinChars: 5 } },
      '等一下',
    );
    expect(tooFewChars.runner.steer).not.toHaveBeenCalled();
    tooFewChars.ttsProvider.gateResolve?.();
    await settle();

    const accepted = await bargeFinal(
      { turnDetection: { interruptionMinDurationMs: 0, interruptionMinChars: 2 } },
      '等一下',
    );
    expect(accepted.runner.steer).toHaveBeenCalledTimes(1);
    expect(accepted.runner.steer.mock.calls[0][1]).toBe('等一下');
    accepted.ttsProvider.gateResolve?.();
    await settle();
  });

  it('records VAD average inference time in the turn-timing histogram', async () => {
    const metrics = new VoiceMetricsCollector();
    const vad = {
      ...makeFakeVad(),
      getStats: vi.fn(() => ({
        backend: 'native' as const,
        frames: 42,
        avgInferenceMs: 0.75,
        lastInferenceMs: 0.5,
        cpuUserMs: 1,
        cpuSystemMs: 1,
        rssBytes: 1,
        errors: 0,
      })),
    };
    const { session, ws, runner, ttsProvider } = makeSession(
      { vad: { location: 'server' } },
      { metrics, vadSession: vad as unknown as ServerVadSession },
    );
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '回答。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));

    const histogram = metrics.snapshot().histograms.vadFrameInferenceMs;
    expect(histogram.count).toBeGreaterThan(0);
    expect(histogram.avg).toBe(0.75);
    ttsProvider.gateResolve?.();
    await settle();
  });

  it('applies adaptive content checks and records ignored barge-in samples', async () => {
    const samples: VoiceEvalSample[] = [];
    const metrics = new VoiceMetricsCollector();
    const { session, ws, runner, ttsProvider, sttProvider } = makeSession(
      {
        turnDetection: {
          interruptionMinDurationMs: 0,
          interruptionMinChars: 2,
          adaptiveInterruption: true,
          evalSamplesEnabled: true,
          evalSampleLimit: 10,
        },
      },
      {
        metrics,
        evalSamples: {
          record: (sample) => {
            samples.push(sample);
            return true;
          },
        },
      },
    );
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '回答。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));
    await session.handleJson({ type: 'speech.start' });
    await settle(5);
    sttProvider.session.emitFinal('嗯那个', 'utt-adaptive');
    await settle(30);

    expect(runner.steer).not.toHaveBeenCalled();
    expect(metrics.snapshot().counters.falseBargeIns).toBe(1);
    expect(metrics.snapshot().counters.evalSamplesRecorded).toBe(1);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      kind: 'barge_in_ignored',
      outcome: 'ignored',
      reason: 'low_content',
      text: '嗯那个',
      adaptive: true,
      fillerOnly: true,
      contentStrength: 0,
    });
    ttsProvider.gateResolve?.();
    await settle();
  });

  it('records accepted barge-in samples for tuning', async () => {
    const samples: VoiceEvalSample[] = [];
    const { session, ws, runner, ttsProvider, sttProvider } = makeSession(
      {
        turnDetection: {
          interruptionMinDurationMs: 0,
          interruptionMinChars: 2,
          adaptiveInterruption: true,
          evalSamplesEnabled: true,
          evalSampleLimit: 10,
        },
      },
      {
        evalSamples: {
          record: (sample) => {
            samples.push(sample);
            return true;
          },
        },
      },
    );
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '回答。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));
    await session.handleJson({ type: 'speech.start' });
    await settle(5);
    sttProvider.session.emitFinal('帮我查一下天气', 'utt-barge-accepted');
    await settle(30);

    expect(runner.steer).toHaveBeenCalledTimes(1);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      kind: 'barge_in_accepted',
      outcome: 'accepted',
      reason: 'accepted',
      text: '帮我查一下天气',
      adaptive: true,
    });
    ttsProvider.gateResolve?.();
    await settle();
  });
});

// ---------------------------------------------------------------------------
// Persistent filler audio cache (§15.1)
// ---------------------------------------------------------------------------

const THINKING_ONLY_FILLER = {
  output: {
    filler: {
      firstDelayMs: 10,
      kinds: { tool: false, progress: false, retry: false },
    },
  },
};

function startCallWithVoice(session: VoiceCallSession, voice: string): Promise<void> {
  return session.handleJson({
    type: 'call.start',
    protocol: 1,
    mode: 'cascade',
    inputFormat: INPUT_FORMAT,
    outputFormat: OUTPUT_FORMAT,
    voice,
  });
}

async function triggerThinkingFiller(ctx: ReturnType<typeof makeSession>): Promise<void> {
  await ctx.session.handleJson({ type: 'text', text: '开始' });
  await vi.waitFor(() => expect(ctx.runner.requests).toHaveLength(1));
  ctx.runner.emit({ type: 'turn_start' });
  await vi.waitFor(
    () => expect(ctx.ws.messagesOfType('audio.start').some((m) => m.kind === 'filler')).toBe(true),
    { timeout: 1500 },
  );
}

describe('VoiceCallSession persistent filler cache', () => {
  it('persists prewarmed clips and reuses them across calls without TTS', async () => {
    const baseDir = makeFillerCacheDir();
    const voiceConfig = {
      tts: { provider: 'fake-tts', model: 'fake-model', voice: 'speaker-a' },
      output: { filler: { firstDelayMs: 10 } },
    };
    const firstTts = new FakePcmTtsProvider();
    const first = makeSession(voiceConfig, {
      prewarmFiller: true,
      fillerCache: new FillerAudioCache({ baseDir }),
      ttsProvider: firstTts,
    });
    await startCall(first.session);
    await vi.waitFor(() => expect(firstTts.calls).toHaveLength(PREWARMED_FILLER_KEY_COUNT));
    await vi.waitFor(() =>
      expect(readdirSync(baseDir).filter((name) => name.endsWith('.pcm'))).toHaveLength(
        PREWARMED_FILLER_KEY_COUNT,
      ),
    );
    expect(readdirSync(baseDir).some((name) => name.endsWith('.tmp'))).toBe(false);
    await first.session.dispose('test_call_ended');

    const secondTts = new FakePcmTtsProvider();
    const second = makeSession(voiceConfig, {
      prewarmFiller: true,
      fillerCache: new FillerAudioCache({ baseDir }),
      ttsProvider: secondTts,
    });
    await startCall(second.session);
    await settle(30);
    expect(callsWithText(secondTts)).toHaveLength(0);

    await triggerThinkingFiller(second);
    await vi.waitFor(() =>
      expect(second.ws.binary().some((buf) => buf.equals(fakeFillerPcm('收到')))).toBe(true),
    );
    expect(callsWithText(secondTts)).toHaveLength(0);
  });

  it('re-synthesizes when live provider, model, sampleRate or effective voice changes', async () => {
    const baseDir = makeFillerCacheDir();
    const baseConfig = {
      tts: { provider: 'fake-tts', model: 'model-a', voice: 'voice-a', sampleRate: 24000 },
      ...THINKING_ONLY_FILLER,
    };
    const newCache = () => new FillerAudioCache({ baseDir });

    const p1 = new FakePcmTtsProvider();
    const s1 = makeSession(baseConfig, {
      prewarmFiller: true,
      fillerCache: newCache(),
      ttsProvider: p1,
    });
    await startCall(s1.session);
    await vi.waitFor(() => expect(p1.calls).toHaveLength(1));
    await vi.waitFor(() => expect(readdirSync(baseDir)).toHaveLength(1));

    const pSame = new FakePcmTtsProvider();
    const same = makeSession(baseConfig, {
      prewarmFiller: true,
      fillerCache: newCache(),
      ttsProvider: pSame,
    });
    await startCall(same.session);
    await settle(30);
    expect(pSame.calls).toHaveLength(0);

    const pModel = new FakePcmTtsProvider();
    const model = makeSession(
      { ...baseConfig, tts: { ...baseConfig.tts, model: 'model-b' } },
      { prewarmFiller: true, fillerCache: newCache(), ttsProvider: pModel },
    );
    await startCall(model.session);
    await vi.waitFor(() => expect(pModel.calls).toHaveLength(1));

    const pProvider = new FakePcmTtsProvider();
    const provider = makeSession(
      { ...baseConfig, tts: { ...baseConfig.tts, provider: 'other-tts' } },
      { prewarmFiller: true, fillerCache: newCache(), ttsProvider: pProvider },
    );
    await startCall(provider.session);
    await vi.waitFor(() => expect(pProvider.calls).toHaveLength(1));

    const pRate = new FakePcmTtsProvider();
    const rate = makeSession(
      { ...baseConfig, tts: { ...baseConfig.tts, sampleRate: 16000 } },
      { prewarmFiller: true, fillerCache: newCache(), ttsProvider: pRate },
    );
    await startCall(rate.session);
    await vi.waitFor(() => expect(pRate.calls).toHaveLength(1));
    expect(pRate.calls[0].opts.sampleRate).toBe(16000);

    const pVoice = new FakePcmTtsProvider();
    const voice = makeSession(baseConfig, {
      prewarmFiller: true,
      fillerCache: newCache(),
      ttsProvider: pVoice,
    });
    await startCallWithVoice(voice.session, 'voice-b');
    await vi.waitFor(() => expect(pVoice.calls).toHaveLength(1));
    expect(pVoice.calls[0].opts.voice).toBe('voice-b');

    await vi.waitFor(() =>
      expect(readdirSync(baseDir).filter((name) => name.endsWith('.pcm'))).toHaveLength(5),
    );
  });

  it('removes a corrupt cache clip, re-synthesizes it and keeps the call healthy', async () => {
    const baseDir = makeFillerCacheDir();
    const cache = new FillerAudioCache({ baseDir });
    const key = {
      provider: 'fake-tts',
      model: 'model-a',
      voice: 'voice-a',
      text: '收到',
      format: 'pcm_s16le',
      sampleRate: 24000,
    };
    const filePath = cache.filePath(key);
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(filePath, Buffer.from([1, 2, 3])); // odd-length corrupt PCM

    const tts = new FakePcmTtsProvider();
    const ctx = makeSession(
      {
        tts: { provider: 'fake-tts', model: 'model-a', voice: 'voice-a', sampleRate: 24000 },
        ...THINKING_ONLY_FILLER,
      },
      { prewarmFiller: true, fillerCache: cache, ttsProvider: tts },
    );
    await startCall(ctx.session);
    await vi.waitFor(() => expect(callsWithText(tts)).toHaveLength(1));
    await vi.waitFor(() => expect(readFileSync(filePath).equals(fakeFillerPcm('收到'))).toBe(true));
    await triggerThinkingFiller(ctx);
    await vi.waitFor(() =>
      expect(ctx.ws.binary().some((buf) => buf.equals(fakeFillerPcm('收到')))).toBe(true),
    );
    expect(callsWithText(tts)).toHaveLength(1);
    expect(ctx.ws.messagesOfType('call.end')).toHaveLength(0);
  });

  it('keeps working when the cache path cannot be read or written', async () => {
    const parent = makeFillerCacheDir();
    const blockedDir = path.join(parent, 'blocked-by-file');
    writeFileSync(blockedDir, 'not a directory');
    const tts = new FakePcmTtsProvider();
    const ctx = makeSession(
      {
        tts: { provider: 'fake-tts', model: 'model-a', voice: 'voice-a', sampleRate: 24000 },
        ...THINKING_ONLY_FILLER,
      },
      {
        prewarmFiller: true,
        fillerCache: new FillerAudioCache({ baseDir: blockedDir }),
        ttsProvider: tts,
      },
    );
    await startCall(ctx.session);
    await vi.waitFor(() => expect(callsWithText(tts)).toHaveLength(1));
    await triggerThinkingFiller(ctx);
    await vi.waitFor(() =>
      expect(ctx.ws.binary().some((buf) => buf.equals(fakeFillerPcm('收到')))).toBe(true),
    );
    expect(callsWithText(tts)).toHaveLength(1);
    expect(ctx.ws.messagesOfType('error')).toHaveLength(0);
    expect(ctx.ws.messagesOfType('call.end')).toHaveLength(0);
  });

  it('falls back to live synthesis after a prewarm TTS failure without failing the call', async () => {
    const baseDir = makeFillerCacheDir();
    const tts = new FakePcmTtsProvider();
    tts.failCalls = 1;
    const ctx = makeSession(
      {
        tts: { provider: 'fake-tts', model: 'model-a', voice: 'voice-a', sampleRate: 24000 },
        ...THINKING_ONLY_FILLER,
      },
      {
        prewarmFiller: true,
        fillerCache: new FillerAudioCache({ baseDir }),
        ttsProvider: tts,
      },
    );
    await startCall(ctx.session);
    await vi.waitFor(() => expect(tts.calls).toHaveLength(1));
    await settle(30);
    expect(readdirSync(baseDir)).toEqual([]);
    expect(ctx.ws.messagesOfType('ready')).toHaveLength(1);
    expect(ctx.ws.messagesOfType('call.end')).toHaveLength(0);

    await triggerThinkingFiller(ctx);
    await vi.waitFor(() =>
      expect(ctx.ws.binary().some((buf) => buf.equals(fakeFillerPcm('收到')))).toBe(true),
    );
    expect(callsWithText(tts).map((call) => call.text)).toEqual(['收到']);
    expect(ctx.ws.messagesOfType('call.end')).toHaveLength(0);
  });

  it('rotates a new call with fillerSeed and reuses the live-synthesized variant later', async () => {
    const baseDir = makeFillerCacheDir();
    const config = {
      tts: { provider: 'fake-tts', model: 'fake-model', voice: 'speaker-a' },
      ...THINKING_ONLY_FILLER,
    };
    const phrase = FILLER_CATALOG['zh-CN'].thinking[1]!;
    const firstTts = new FakePcmTtsProvider();
    const first = makeSession(config, {
      prewarmFiller: false,
      fillerSeed: 1,
      fillerCache: new FillerAudioCache({ baseDir }),
      ttsProvider: firstTts,
    });
    await startCall(first.session);
    await triggerThinkingFiller(first);
    await vi.waitFor(() =>
      expect(first.ws.binary().some((buf) => buf.equals(fakeFillerPcm(phrase)))).toBe(true),
    );
    expect(callsWithText(firstTts)).toHaveLength(1);
    expect(callsWithText(firstTts)[0]?.text).toBe(phrase);
    await vi.waitFor(() =>
      expect(readdirSync(baseDir).filter((name) => name.endsWith('.pcm'))).toHaveLength(1),
    );
    await first.session.dispose('test_call_ended');

    const secondTts = new FakePcmTtsProvider();
    const second = makeSession(config, {
      prewarmFiller: false,
      fillerSeed: 1,
      fillerCache: new FillerAudioCache({ baseDir }),
      ttsProvider: secondTts,
    });
    await startCall(second.session);
    await triggerThinkingFiller(second);
    await vi.waitFor(() =>
      expect(second.ws.binary().some((buf) => buf.equals(fakeFillerPcm(phrase)))).toBe(true),
    );
    expect(callsWithText(secondTts)).toHaveLength(0);
  });

  it('persists a live-synthesized filler clip and reuses it on later calls', async () => {
    const baseDir = makeFillerCacheDir();
    const config = {
      tts: { provider: 'fake-tts', model: 'fake-model', voice: 'speaker-a' },
      ...THINKING_ONLY_FILLER,
    };
    const firstTts = new FakePcmTtsProvider();
    const first = makeSession(config, {
      prewarmFiller: false,
      fillerCache: new FillerAudioCache({ baseDir }),
      ttsProvider: firstTts,
    });
    await startCall(first.session);
    await triggerThinkingFiller(first);
    await vi.waitFor(() =>
      expect(first.ws.binary().some((buf) => buf.equals(fakeFillerPcm('收到')))).toBe(true),
    );
    expect(callsWithText(firstTts)).toHaveLength(1);
    await vi.waitFor(() =>
      expect(readdirSync(baseDir).filter((name) => name.endsWith('.pcm'))).toHaveLength(1),
    );
    await first.session.dispose('test_call_ended');

    const secondTts = new FakePcmTtsProvider();
    const second = makeSession(config, {
      prewarmFiller: true,
      fillerCache: new FillerAudioCache({ baseDir }),
      ttsProvider: secondTts,
    });
    await startCall(second.session);
    await settle(30);
    expect(callsWithText(secondTts)).toHaveLength(0);
    await triggerThinkingFiller(second);
    await vi.waitFor(() =>
      expect(second.ws.binary().some((buf) => buf.equals(fakeFillerPcm('收到')))).toBe(true),
    );
    expect(callsWithText(secondTts)).toHaveLength(0);
  });

  it('preloads every cached catalog phrase for an enabled filler key', async () => {
    const baseDir = makeFillerCacheDir();
    const cache = new FillerAudioCache({ baseDir });
    const config = {
      tts: { provider: 'fake-tts', model: 'model-a', voice: 'voice-a', sampleRate: 24000 },
      ...THINKING_ONLY_FILLER,
    };
    const phrases = FILLER_CATALOG['zh-CN'].thinking;
    for (const text of phrases) {
      expect(
        cache.store(
          {
            provider: 'fake-tts',
            model: 'model-a',
            voice: 'voice-a',
            text,
            format: 'pcm_s16le',
            sampleRate: 24000,
          },
          fakeFillerPcm(text),
        ),
      ).toBe(true);
    }
    const tts = new FakePcmTtsProvider();
    const ctx = makeSession(config, {
      prewarmFiller: true,
      fillerCache: cache,
      ttsProvider: tts,
    });
    await startCall(ctx.session);
    await settle(30);
    expect(tts.calls).toHaveLength(0);
    const session = ctx.session as unknown as {
      getCachedFiller(text: string): Buffer | undefined;
    };
    for (const text of phrases) {
      expect(session.getCachedFiller(text)).toEqual(fakeFillerPcm(text));
    }
  });

  it('does not cache answer or user audio', async () => {
    const baseDir = makeFillerCacheDir();
    const tts = new FakePcmTtsProvider();
    const ctx = makeSession(
      {
        tts: { provider: 'fake-tts', model: 'model-a', voice: 'voice-a' },
        output: { filler: { enabled: false } },
      },
      {
        prewarmFiller: false,
        fillerCache: new FillerAudioCache({ baseDir }),
        ttsProvider: tts,
      },
    );
    await startCall(ctx.session);
    // User audio frame goes through STT only.
    ctx.session.handleBinary(Buffer.alloc(640, 7));
    await ctx.session.handleJson({ type: 'text', text: '查一下' });
    await vi.waitFor(() => expect(ctx.runner.requests).toHaveLength(1));
    ctx.runner.emit({ type: 'turn_start' });
    ctx.runner.emit({ type: 'text_delta', data: '回答。' });
    ctx.runner.emit({ type: 'done' });
    ctx.runner.finish();
    await vi.waitFor(() =>
      expect(ctx.ws.messagesOfType('audio.start').some((m) => m.kind === 'answer')).toBe(true),
    );
    await vi.waitFor(() => expect(ctx.ws.messagesOfType('audio.end').length).toBeGreaterThan(0));
    expect(existsSync(baseDir) ? readdirSync(baseDir) : []).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Barge-in hold watchdog / playback-idle guard / final salvage / startup latency
// ---------------------------------------------------------------------------

describe('VoiceCallSession two-phase barge-in lifecycle', () => {
  it('watchdog cancels a pending barge-in after ~8s and resumes the old reply', async () => {
    vi.useFakeTimers();
    const { session, ws, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await flushAsync();
    expect(runner.requests).toHaveLength(1);
    const req = runner.requests[0];

    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说。' });
    await flushAsync(30);
    expect(ttsProvider.calls).toHaveLength(1);
    expect(session.getState()).toBe('speaking');

    await session.handleJson({ type: 'barge_in' });
    expect(ws.messagesOfType('barge_in.hold')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(7999);
    expect(ws.messagesOfType('barge_in.cancel')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.messagesOfType('barge_in.cancel')).toHaveLength(1);
    expect(ws.messagesOfType('audio.flush')).toHaveLength(0);
    expect(ttsProvider.calls[0].cancel).not.toHaveBeenCalled();
    expect(session.getState()).toBe('speaking');
    ttsProvider.gateResolve?.();
    await flushAsync();
  });

  it('clears a pending barge-in hold when the active turn is aborted', async () => {
    const { session, ws, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));

    await session.handleJson({ type: 'barge_in' });
    expect(ws.messagesOfType('barge_in.hold')).toHaveLength(1);
    runner.emit({ type: 'error', error: 'Aborted' }, 0);
    await settle(10);
    expect(ws.messagesOfType('audio.flush').length).toBeGreaterThan(0);

    // The stale hold must not block a fresh onset behind pendingBargeIn.
    await session.handleJson({ type: 'barge_in' });
    expect(ws.messagesOfType('barge_in.hold')).toHaveLength(2);
    ttsProvider.gateResolve?.();
    await settle();
  });

  it('ignores playback.idle while a barge-in hold is pending and honors it after cancel', async () => {
    const { session, ws, sttProvider, runner } = makeSession();
    await session.handleJson({
      type: 'call.start',
      protocol: 1,
      mode: 'cascade',
      inputFormat: INPUT_FORMAT,
      outputFormat: OUTPUT_FORMAT,
      playbackAck: true,
    });
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '你好。' });
    req.onEvent({ type: 'done' });
    runner.finish();
    await settle(30);
    expect(session.getState()).toBe('speaking');
    const segment = ws.messagesOfType('audio.start').at(-1) as { segmentId?: string };
    expect(segment.segmentId).toBeTruthy();

    await session.handleJson({ type: 'barge_in' });
    expect(ws.messagesOfType('barge_in.hold')).toHaveLength(1);
    // The client paused/drained its buffer during the hold; this must not end
    // the interrupted reply while the interruption is still undecided.
    await session.handleJson({ type: 'playback.idle', segmentId: segment.segmentId });
    await settle(20);
    expect(session.getState()).toBe('speaking');

    sttProvider.session.emitFinal('   ', 'utt-empty-during-hold');
    await vi.waitFor(() => expect(ws.messagesOfType('barge_in.cancel')).toHaveLength(1));
    expect(session.getState()).toBe('speaking');
    // After the hold is cancelled, a fresh playback.idle ends the reply.
    await session.handleJson({ type: 'playback.idle', segmentId: segment.segmentId });
    await vi.waitFor(() => expect(session.getState()).toBe('listening'));
  });

  it('cancels a pending barge-in hold on mute without flushing the resumed reply', async () => {
    const { session, ws, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];
    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));

    await session.handleJson({ type: 'barge_in' });
    await session.handleJson({ type: 'mute', muted: true });
    expect(ws.messagesOfType('barge_in.cancel')).toHaveLength(1);
    expect(ws.messagesOfType('audio.flush')).toHaveLength(0);
    expect(ttsProvider.calls[0].cancel).not.toHaveBeenCalled();
    ttsProvider.gateResolve?.();
    await settle();
  });
});

describe('VoiceCallSession awaiting-final salvage (B3/B2 session fallback)', () => {
  it('routes the last partial as final exactly once when STT errors after endUtterance', async () => {
    const { session, ws, sttProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitPartial('帮我查一下天气');
    await session.handleJson({ type: 'speech.end' });
    expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1);

    sttProvider.session.emitError(new Error('ws disconnected'));
    await vi.waitFor(() => expect(runner.startTurn).toHaveBeenCalledTimes(1));
    expect(runner.requests[0].transcript).toBe('帮我查一下天气');
    expect(ws.messagesOfType('asr.final').map((m) => m.text)).toEqual(['帮我查一下天气']);
    expect(ws.messagesOfType('error')).toHaveLength(0);

    // A late provider final recovered by the resilient wrapper for the same
    // utterance must not route a second turn.
    sttProvider.session.emitFinal('帮我查一下天气', 'late-provider-final');
    await settle(20);
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    expect(ws.messagesOfType('asr.final')).toHaveLength(1);

    // Duplicate errors cannot route a second final/turn for the same utterance.
    sttProvider.session.emitError(new Error('ws disconnected again'));
    await settle(20);
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    expect(ws.messagesOfType('asr.final')).toHaveLength(1);
    expect(ws.messagesOfType('error')).toHaveLength(1);
    expect(ws.messagesOfType('error')[0]).toMatchObject({ code: 'asr_error', recoverable: true });

    // A new utterance clears the late-final guard and routes normally.
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitFinal('第二句话', 'utt-second');
    await vi.waitFor(() => expect(runner.steer).toHaveBeenCalledTimes(1));
    expect(runner.steer.mock.calls[0]![1]).toBe('第二句话');
  });

  it('salvages the last partial as final when the provider final watchdog expires', async () => {
    vi.useFakeTimers();
    const { session, ws, sttProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitPartial('帮我查一下天气');
    await session.handleJson({ type: 'speech.end' });
    await flushAsync();
    expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1);
    expect(runner.startTurn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(12_999);
    expect(runner.startTurn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync(30);
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    expect(runner.requests[0].transcript).toBe('帮我查一下天气');
    expect(ws.messagesOfType('asr.final')).toHaveLength(1);
    expect(ws.messagesOfType('asr.final')[0]).toMatchObject({ text: '帮我查一下天气' });
  });

  it('does not salvage the previous utterance after a new utterance has opened', async () => {
    vi.useFakeTimers();
    const { session, ws, sttProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitPartial('第一句话');
    await session.handleJson({ type: 'speech.end' });
    await flushAsync();
    expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1);

    // U2 opens before U1's provider final/watchdog; U1's fallback must not fire
    // into U2 and consume its capture/timer.
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitPartial('第二句话');
    await vi.advanceTimersByTimeAsync(13_000);
    await flushAsync(30);
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(ws.messagesOfType('asr.final')).toHaveLength(0);

    await session.handleJson({ type: 'speech.end' });
    sttProvider.session.emitFinal('第二句话', 'u2-provider-final');
    await vi.waitFor(() => expect(runner.startTurn).toHaveBeenCalledTimes(1));
    expect(runner.requests[0]?.transcript).toBe('第二句话');
    expect(ws.messagesOfType('asr.final').map((m) => m.text)).toEqual(['第二句话']);
  });

  it('clears the awaiting-final state on mute so a later error is only a recoverable error', async () => {
    const { session, ws, sttProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitPartial('帮我查一下天气');
    await session.handleJson({ type: 'speech.end' });
    expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1);

    await session.handleJson({ type: 'mute', muted: true });
    sttProvider.session.emitError(new Error('ws disconnected'));
    await settle(20);
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(ws.messagesOfType('asr.final')).toHaveLength(0);
    expect(ws.messagesOfType('error')[0]).toMatchObject({ code: 'asr_error', recoverable: true });
  });
});

describe('VoiceCallSession startup latency fixes (L2/L4/L8)', () => {
  it('runs server VAD reset/setMode concurrently with the STT open handshake', async () => {
    const openGate = deferred<StreamingSTTSession>();
    const open = vi.fn(async () => openGate.promise);
    const sttProvider = { id: 'deferred-stt', open } as unknown as StreamingSTTProvider;
    const baseVad = makeFakeVad();
    const reset = vi.fn(async () => {});
    const setMode = vi.fn(async (_mode: 'normal' | 'bargeIn') => {});
    const ctx = makeSession(
      { vad: { location: 'server' } },
      {
        sttProvider,
        vadSession: { ...baseVad, reset, setMode } as unknown as ServerVadSession,
      },
    );

    const startPromise = startCall(ctx.session);
    // VAD setup completes while the STT handshake is still pending.
    await vi.waitFor(() => expect(setMode).toHaveBeenCalledWith('normal'));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(ctx.ws.messagesOfType('ready')).toHaveLength(0);

    const sttSession = new FakeSttSession();
    openGate.resolve(sttSession);
    await startPromise;
    expect(ctx.ws.messagesOfType('ready')).toHaveLength(1);
  });

  it('sends ready without waiting for the async filler cache preload', async () => {
    const baseDir = makeFillerCacheDir();
    const cache = new FillerAudioCache({ baseDir });
    const loadGate = deferred<Awaited<ReturnType<FillerAudioCache['loadManyAsync']>>>();
    const spy = vi.spyOn(cache, 'loadManyAsync').mockReturnValue(loadGate.promise);
    const ctx = makeSession({}, { fillerCache: cache, prewarmFiller: false });

    await startCall(ctx.session);
    expect(ctx.ws.messagesOfType('ready')).toHaveLength(1);
    expect(spy).toHaveBeenCalled();
    loadGate.resolve([]);
    await flushAsync();
  });

  it('prewarms the phrase matching this call fillerSeed so the first filler is cached', async () => {
    const baseDir = makeFillerCacheDir();
    const phrase = FILLER_CATALOG['zh-CN'].thinking[1]!;
    const tts = new FakePcmTtsProvider();
    const ctx = makeSession(
      {
        tts: { provider: 'fake-tts', model: 'fake-model', voice: 'speaker-a' },
        ...THINKING_ONLY_FILLER,
      },
      {
        prewarmFiller: true,
        fillerSeed: 1,
        fillerCache: new FillerAudioCache({ baseDir }),
        ttsProvider: tts,
      },
    );
    await startCall(ctx.session);
    await vi.waitFor(() => expect(callsWithText(tts)).toHaveLength(1));
    expect(callsWithText(tts)[0]?.text).toBe(phrase);

    await triggerThinkingFiller(ctx);
    await vi.waitFor(() =>
      expect(ctx.ws.binary().some((buf) => buf.equals(fakeFillerPcm(phrase)))).toBe(true),
    );
    expect(callsWithText(tts)).toHaveLength(1);
  });

  it('stops queued filler prewarm at the first turn start but lets the in-progress clip finish', async () => {
    const { session, ws, ttsProvider, runner } = makeSession(
      { output: { filler: { firstDelayMs: 10 } } },
      { prewarmFiller: true },
    );
    ttsProvider.setGate();
    await startCall(session);
    await vi.waitFor(() => expect(callsWithText(ttsProvider)).toHaveLength(1));
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));

    // The first prewarm clip is still in progress; releasing it must not start
    // the queued second key because the first turn already began.
    ttsProvider.gateResolve?.();
    await settle(30);
    expect(callsWithText(ttsProvider)).toHaveLength(1);
    expect(callsWithText(ttsProvider)[0]?.text).toBe('收到');
    expect(ws.messagesOfType('error')).toHaveLength(0);
  });

  it('bounds a hanging isolation close during dispose and keeps disposing', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const isolation = makeFakeIsolation();
    isolation.close = vi.fn(() => new Promise<void>(() => {}));
    const isolationProvider = {
      id: 'fake-isolation',
      createSession: vi.fn(async () => isolation as unknown as AudioIsolationSession),
    } as unknown as AudioIsolationProvider;
    const { session, ws, sttProvider } = makeSession(
      { isolation: { enabled: true, location: 'server' } },
      { isolationProvider, logger: { warn } },
    );
    await startCall(session);

    const disposePromise = session.dispose('client_hangup');
    await flushAsync();
    expect(isolation.close).toHaveBeenCalledTimes(1);
    expect(ws.messagesOfType('call.end')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1199);
    expect(ws.messagesOfType('call.end')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await disposePromise;

    expect(ws.messagesOfType('call.end')[0]?.reason).toBe('client_hangup');
    expect(sttProvider.session.close).toHaveBeenCalledTimes(1);
    expect(
      warn.mock.calls.some((call) => String(call[0]).includes('isolation close timed out')),
    ).toBe(true);
  });
});
