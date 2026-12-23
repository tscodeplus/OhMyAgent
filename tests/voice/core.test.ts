import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { voiceSectionSchema } from '../../src/voice/config.js';
import {
  matchQuestionAnswer,
  normalizeVoiceAnswerText,
  VoiceCallSession,
  type VoiceCallSessionDeps,
} from '../../src/voice/session.js';
import type {
  StreamingSTTCallbacks,
  StreamingSTTOptions,
  StreamingSTTProvider,
  StreamingSTTSession,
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
    const gate = this.gate;
    const chunks: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]() {
        return (async function* () {
          let full = '';
          let gated = false;
          for await (const part of textIterable) {
            full += part;
            call.text = full;
            if (cancel.mock.calls.length > 0) return;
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

afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions) {
    await session.dispose('test_cleanup');
  }
  sessions.length = 0;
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
      realtimeTimeouts: {
        connectMs: 10000,
        idleMs: 120000,
        maxSessionMs: 1800000,
        firstResponseMs: 8000,
        responseMs: 30000,
      },
      output: {
        filler: {
          enabled: true,
          firstDelayMs: 500,
          progressIntervalMs: 12000,
          maxPerTurn: 3,
          kinds: { thinking: true, tool: true, progress: true, retry: true },
        },
        maxSpeakChars: 400,
        speakQuestions: true,
        speakApprovalNotice: true,
        answerQuestionsByVoice: 'options',
        voiceApproval: false,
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

  it('rejects invalid call.start without opening STT', async () => {
    const { session, ws, sttProvider } = makeSession();
    await session.handleJson({
      type: 'call.start',
      protocol: 2,
      mode: 'cascade',
      inputFormat: INPUT_FORMAT,
      outputFormat: OUTPUT_FORMAT,
    });
    const error = ws.messagesOfType('error')[0];
    expect(error?.code).toBe('invalid_message');
    expect(error?.recoverable).toBe(false);
    expect(sttProvider.openCalls).toHaveLength(0);
    expect(ws.messagesOfType('ready')).toHaveLength(0);

    await session.handleJson({
      type: 'call.start',
      protocol: 1,
      mode: 'realtime',
      inputFormat: INPUT_FORMAT,
      outputFormat: OUTPUT_FORMAT,
    });
    expect(ws.messagesOfType('error')).toHaveLength(2);
    expect(sttProvider.openCalls).toHaveLength(0);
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

  it('text message routes like a final transcript without asr.final', async () => {
    const { session, ws, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '打字输入' });

    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    expect(runner.requests[0].transcript).toBe('打字输入');
    expect(runner.requests[0].utteranceId).toBe('text-1');
    expect(ws.messagesOfType('asr.final')).toHaveLength(0);
    expect(ws.messagesOfType('turn.start')).toHaveLength(1);
  });

  it('aborts an active turn for every stop phrase and never starts a new turn', async () => {
    const { session, runner } = makeSession();
    await startCall(session);
    for (const phrase of ['停', '别说了', '取消', '算了', 'stop', 'cancel']) {
      runner.active = true;
      await session.handleJson({ type: 'text', text: phrase });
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

    expect(runner.steer).toHaveBeenCalledTimes(1);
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
    expect(busy.runner.startTurn).toHaveBeenCalledTimes(1);
    expect(busy.runner.steer).toHaveBeenCalledTimes(1);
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
    expect(ttsProvider.calls[0].opts).toEqual({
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

  it('barge_in cancels TTS, sends audio.flush, returns to listening and never aborts the turn', async () => {
    const { session, ws, ttsProvider, runner } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0];

    ttsProvider.setGate();
    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '正在说的回答。' });
    await vi.waitFor(() => expect(ws.binary().length).toBeGreaterThan(0));

    await session.handleJson({ type: 'barge_in' });
    expect(ttsProvider.calls[0].cancel).toHaveBeenCalled();
    expect(ws.messagesOfType('audio.flush')).toHaveLength(1);
    expect(ws.messagesOfType('state').at(-1)).toEqual({ type: 'state', state: 'listening' });
    expect(session.getState()).toBe('listening');
    expect(runner.abort).not.toHaveBeenCalled();
    await Promise.resolve();
    ttsProvider.gateResolve?.();
    await settle();
    expect(runner.abort).not.toHaveBeenCalled();
  });

  it('speech.start while speaking triggers the same barge-in path', async () => {
    const { session, ws, ttsProvider, runner } = makeSession();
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
    expect(session.getState()).toBe('listening');
    expect(ws.messagesOfType('audio.flush')).toHaveLength(1);
    expect(ttsProvider.calls[0].cancel).toHaveBeenCalled();
    expect(runner.abort).not.toHaveBeenCalled();
    ttsProvider.gateResolve?.();
    await settle();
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
    expect(runner.resolveUserQuestion).toHaveBeenCalledTimes(1);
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
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(session.getState()).toBe('waiting_user'));

    await session.handleJson({ type: 'text', text: '火星' });
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);

    // Still able to answer with a letter once the prompt has been repeated.
    await session.handleJson({ type: 'text', text: 'A' });
    expect(runner.resolveUserQuestion).toHaveBeenCalledWith('sess-1', 'q-2', 'bj1');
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

    expect(runner.resolveUserQuestion).toHaveBeenCalledWith('sess-1', 'q-old', 'yes');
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
    expect(runner.resolveUserQuestion).toHaveBeenCalledWith('sess-1', 'q-free', '小明');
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
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
    expect(runner.steer).toHaveBeenCalledTimes(1);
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
    const { session, ws, runner, sttProvider } = makeSession();
    await startCall(session);
    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitFinal('退出', 'utt-exit');
    await vi.waitFor(() =>
      expect(ws.messagesOfType('call.end')).toEqual([
        { type: 'call.end', reason: 'voice_command' },
      ]),
    );
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(runner.steer).not.toHaveBeenCalled();
  });

  it('keeps 取消 as stop-intent and lets exit win while a question is pending', async () => {
    const { session, ws, runner, sttProvider } = makeSession();
    await startCall(session);
    runner.active = true;
    await session.handleJson({ type: 'text', text: '取消' });
    expect(runner.abort).toHaveBeenCalledTimes(1);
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
    expect(runner.abort).not.toHaveBeenCalled();
    expect(runner.steer).toHaveBeenCalledTimes(2);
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
    expect(runner.abort).toHaveBeenCalledTimes(1);
    expect(runner.resolveUserQuestion).not.toHaveBeenCalled();
    expect(session.getState()).toBe('listening');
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
    expect(runner.steer).toHaveBeenCalledTimes(1);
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
    sttProvider.session.emitFinal('你好', 'utt-42');

    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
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
});

describe('VoiceCallSession filler kinds', () => {
  it('skips thinking prewarm and still emits tool filler when thinking is disabled', async () => {
    const { session, ttsProvider, ws, runner } = makeSession(
      { output: { filler: { kinds: { thinking: false } } } },
      { prewarmFiller: true },
    );
    await startCall(session);
    await settle(20);
    // Thinking prewarm is disabled, but the other filler categories are
    // prewarmed (one phrase per key: 4 tool keys + progress + retry).
    expect(ttsProvider.calls).toHaveLength(6);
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
    expect(ttsProvider.calls.some((c) => c.text.includes('执行'))).toBe(true);
  });
});

describe('VoiceCallSession filler prewarm (latency optimization)', () => {
  it('uses pre-synthesized filler PCM without starting a second provider task', async () => {
    const { session, ttsProvider, ws, runner } = makeSession({}, { prewarmFiller: true });
    await startCall(session);
    // One prewarmed clip per filler key: thinking + 4 tool keys + progress + retry = 7.
    await vi.waitFor(() => expect(ttsProvider.calls).toHaveLength(7));
    expect(ttsProvider.calls[0].text).toBe('嗯，我想一下');
    const prewarmedCallCount = ttsProvider.calls.length;
    await settle(20);

    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    runner.emit({ type: 'turn_start' });
    await vi.waitFor(
      () => expect(ws.messagesOfType('audio.start').some((m) => m.kind === 'filler')).toBe(true),
      { timeout: 1500 },
    );
    await vi.waitFor(() =>
      expect(ws.binary().map((b) => b.toString())).toContain('audio:嗯，我想一下'),
    );
    expect(ttsProvider.calls).toHaveLength(prewarmedCallCount);
  });
});
