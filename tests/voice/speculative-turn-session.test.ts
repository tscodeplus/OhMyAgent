import { afterEach, describe, expect, it, vi } from 'vitest';
import { voiceSectionSchema } from '../../src/voice/config.js';
import { VoiceCallSession, type VoiceCallSessionDeps } from '../../src/voice/session.js';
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

class FakeWs implements VoiceSocketLike {
  sent: Array<string | Buffer> = [];
  bufferedAmount = 0;
  closed?: { code?: number; reason?: string };
  send(data: string | Buffer): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
  json(): Array<Record<string, unknown>> {
    return this.sent
      .filter((item): item is string => typeof item === 'string')
      .map((item) => JSON.parse(item) as Record<string, unknown>);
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
  emitFinal(text: string, utteranceId = 'provider-utt-1'): void {
    this.cb?.onFinal?.(text, { utteranceId });
  }
}

class FakeSttProvider implements StreamingSTTProvider {
  id = 'fake-stt';
  readonly session = new FakeSttSession();
  async open(_opts: StreamingSTTOptions, cb: StreamingSTTCallbacks): Promise<StreamingSTTSession> {
    this.session.cb = cb;
    return this.session;
  }
}

interface TtsCall {
  text: string;
  opts: TTSStreamOptions;
  cancel: ReturnType<typeof vi.fn>;
}

class FakeTtsProvider implements TTSProvider {
  id = 'fake-tts';
  readonly calls: TtsCall[] = [];
  async synthesizeStream(
    textIterable: AsyncIterable<string>,
    opts: TTSStreamOptions,
  ): Promise<TTSStream> {
    const cancel = vi.fn();
    const call: TtsCall = { text: '', opts, cancel };
    this.calls.push(call);
    const chunks: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]() {
        return (async function* () {
          for await (const part of textIterable) {
            call.text += part;
            if (cancel.mock.calls.length > 0) return;
            yield Buffer.from(`audio:${part}`);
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
  confirm: ReturnType<typeof vi.fn>;
  discard: ReturnType<typeof vi.fn>;
}

class FakeSpeculativeTurnRunner implements VoiceTurnRunner {
  active = false;
  startTurnError?: unknown;
  steerResult = true;
  confirmResult?: boolean | void;
  discardHook?: () => Promise<void>;
  turnSeq = 0;
  readonly requests: VoiceTurnRequest[] = [];
  readonly turns: PendingTurn[] = [];

  startTurn = vi.fn(async (req: VoiceTurnRequest): Promise<VoiceTurnHandle> => {
    if (this.startTurnError) throw this.startTurnError;
    this.active = true;
    const turnId = `turn-${++this.turnSeq}`;
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const done = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const confirm = vi.fn(async () => this.confirmResult);
    const discard = vi.fn(async () => {
      if (this.discardHook) await this.discardHook();
      // Mirror WebUIVoiceTurnRunner: discard marks cancellation and owns the
      // abort before cleanup.
      await this.abort(req.sessionId);
      this.active = false;
    });
    this.requests.push(req);
    this.turns.push({ turnId, req, resolve, reject, confirm, discard });
    return {
      turnId,
      done,
      ...(req.speculative ? { confirmSpeculative: confirm, discardSpeculative: discard } : {}),
    };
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
  resolveUserQuestion = vi.fn(async () => true);

  emit(evt: VoiceTurnTapEvent, index = this.turns.length - 1): void {
    this.turns[index]?.req.onEvent(evt);
  }

  finish(index = this.turns.length - 1): void {
    this.active = false;
    this.turns[index]?.resolve();
  }
}

const sessions: VoiceCallSession[] = [];

function makeSession(configOverrides: Record<string, unknown> = {}) {
  const config = voiceSectionSchema.parse({
    enabled: true,
    stt: { provider: 'fake-stt', model: 'fake-model' },
    latency: {
      speculativeTurn: true,
      speculativeDebounceMs: 40,
      speculativeMinChars: 4,
    },
    ...configOverrides,
  });
  const ws = new FakeWs();
  const sttProvider = new FakeSttProvider();
  const ttsProvider = new FakeTtsProvider();
  const runner = new FakeSpeculativeTurnRunner();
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

async function startSpeculative(
  ctx: ReturnType<typeof makeSession>,
  partial = '帮我查一下明天的天气',
): Promise<void> {
  ctx.sttProvider.session.emitPartial(partial);
  await settle(55);
  ctx.sttProvider.session.emitPartial(partial);
  await vi.waitFor(() => expect(ctx.runner.requests).toHaveLength(1));
  expect(ctx.runner.requests[0]?.speculative).toBe(true);
}

afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions) {
    await session.dispose('test_cleanup');
  }
  sessions.length = 0;
});

describe('VoiceCallSession speculative turns', () => {
  it('starts only after the same normalized partial repeats over the debounce', async () => {
    const ctx = makeSession();
    await startCall(ctx.session);

    ctx.sttProvider.session.emitPartial('帮我查一下明天天气');
    await settle(55);
    expect(ctx.runner.startTurn).not.toHaveBeenCalled();

    ctx.sttProvider.session.emitPartial('帮我查一下，明天天气。');
    await vi.waitFor(() => expect(ctx.runner.requests).toHaveLength(1));
    expect(ctx.runner.requests[0]).toMatchObject({
      transcript: '帮我查一下，明天天气。',
      speculative: true,
    });
    expect(ctx.runner.requests[0]?.utteranceId).toMatch(/^spec-/);
    expect(ctx.ws.messagesOfType('turn.start')).toHaveLength(0);
  });

  it('starts when a repeated partial has not yet elapsed the debounce, once the timer fires', async () => {
    const ctx = makeSession();
    await startCall(ctx.session);

    ctx.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(15);
    ctx.sttProvider.session.emitPartial('帮我查一下明天的天气');
    expect(ctx.runner.startTurn).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ctx.runner.requests).toHaveLength(1), { timeout: 500 });
    expect(ctx.runner.requests[0]?.speculative).toBe(true);
  });

  it('never starts speculative turns when disabled, muted, busy, pending approval, or too short', async () => {
    const defaulted = makeSession({
      latency: { speculativeDebounceMs: 10, speculativeMinChars: 4 },
    });
    await startCall(defaulted.session);
    defaulted.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(55);
    defaulted.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(30);
    expect(defaulted.runner.startTurn).not.toHaveBeenCalled();

    const disabled = makeSession({
      latency: { speculativeTurn: false, speculativeDebounceMs: 10, speculativeMinChars: 4 },
    });
    await startCall(disabled.session);
    disabled.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(55);
    disabled.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(30);
    expect(disabled.runner.startTurn).not.toHaveBeenCalled();

    const muted = makeSession();
    await startCall(muted.session);
    await muted.session.handleJson({ type: 'mute', muted: true });
    muted.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(55);
    muted.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(30);
    expect(muted.runner.startTurn).not.toHaveBeenCalled();

    const busy = makeSession();
    await startCall(busy.session);
    busy.runner.active = true;
    busy.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(55);
    busy.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(30);
    expect(busy.runner.startTurn).not.toHaveBeenCalled();
    expect(busy.ws.messagesOfType('error')).toHaveLength(0);

    const pending = makeSession();
    await startCall(pending.session);
    await pending.session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(pending.runner.turns).toHaveLength(1));
    pending.runner.emit({ type: 'turn_start' }, 0);
    pending.runner.emit({ type: 'approval_required', approvalId: 'a-1', risk: 'high' }, 0);
    pending.runner.finish(0);
    await vi.waitFor(() => expect(pending.session.getState()).toBe('waiting_user'));
    pending.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(55);
    pending.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(30);
    expect(pending.runner.turns).toHaveLength(1);

    const short = makeSession();
    await startCall(short.session);
    short.sttProvider.session.emitPartial('好的');
    await settle(55);
    short.sttProvider.session.emitPartial('好的');
    await settle(30);
    expect(short.runner.startTurn).not.toHaveBeenCalled();
  });

  it('adopts an equivalent final, sends turn.start once and flushes buffered output once', async () => {
    const ctx = makeSession();
    await startCall(ctx.session);
    await startSpeculative(ctx);

    const specTurn = ctx.runner.turns[0]!;
    ctx.runner.emit({ type: 'turn_start' }, 0);
    ctx.runner.emit({ type: 'text_delta', data: '好的，我查一下。' }, 0);
    await settle(20);

    // Buffered: nothing spoken/captioned/started before the final confirms it.
    expect(ctx.ttsProvider.calls).toHaveLength(0);
    expect(ctx.ws.messagesOfType('caption')).toHaveLength(0);
    expect(ctx.ws.messagesOfType('turn.start')).toHaveLength(0);
    expect(ctx.session.getState()).toBe('listening');

    ctx.sttProvider.session.emitFinal('帮我查一下明天的天气。', 'provider-final');
    await vi.waitFor(() => expect(specTurn.confirm).toHaveBeenCalledTimes(1));
    expect(specTurn.confirm.mock.calls[0]?.[0]).toBe('帮我查一下明天的天气。');

    await vi.waitFor(() => expect(ctx.ws.messagesOfType('turn.start')).toHaveLength(1));
    expect(ctx.ws.messagesOfType('turn.start')[0]).toEqual({
      type: 'turn.start',
      turnId: 'turn-1',
      utteranceId: ctx.runner.requests[0]?.utteranceId,
    });
    expect(ctx.ws.messagesOfType('asr.final')[0]).toMatchObject({
      text: '帮我查一下明天的天气。',
      utteranceId: ctx.runner.requests[0]?.utteranceId,
    });
    expect(ctx.runner.requests).toHaveLength(1);

    await vi.waitFor(() => expect(ctx.ttsProvider.calls).toHaveLength(1));
    expect(ctx.ttsProvider.calls[0]?.text).toBe('好的，我查一下。');
    expect(
      (ctx.ws.messagesOfType('caption') as Array<{ text: string }>).map((c) => c.text).join(''),
    ).toBe('好的，我查一下。');

    ctx.runner.emit({ type: 'done' }, 0);
    ctx.runner.finish(0);
    await vi.waitFor(() => expect(ctx.session.getState()).toBe('listening'));
    // One turn start, one request, one spoken answer.
    expect(ctx.runner.startTurn).toHaveBeenCalledTimes(1);
    expect(ctx.ws.messagesOfType('turn.start')).toHaveLength(1);
    expect(ctx.ttsProvider.calls).toHaveLength(1);
  });

  it('discards a materially changed final and starts one normal final turn without stale output', async () => {
    const ctx = makeSession();
    await startCall(ctx.session);
    await startSpeculative(ctx);

    const specTurn = ctx.runner.turns[0]!;
    ctx.runner.emit({ type: 'turn_start' }, 0);
    ctx.runner.emit({ type: 'text_delta', data: '旧回答。' }, 0);
    await settle(20);

    ctx.sttProvider.session.emitFinal('帮我查一下后天的天气', 'provider-final-2');
    await vi.waitFor(() => expect(ctx.runner.abort).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(specTurn.discard).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ctx.runner.turns).toHaveLength(2));

    const finalTurn = ctx.runner.turns[1]!;
    expect(finalTurn.turnId).toBe('turn-2');
    expect(ctx.runner.requests[1]?.transcript).toBe('帮我查一下后天的天气');
    expect(ctx.runner.requests[1]?.speculative).toBeUndefined();
    // Only the real final turn emits turn.start (never the speculative one,
    // and never a duplicate from the final).
    expect(ctx.ws.messagesOfType('turn.start')).toEqual([
      { type: 'turn.start', turnId: 'turn-2', utteranceId: finalTurn.req.utteranceId },
    ]);
    // Only an idle answer prewarm may exist; no speculative text was spoken.
    expect(ctx.ttsProvider.calls.filter((call) => call.text.length > 0)).toHaveLength(0);

    ctx.runner.emit({ type: 'turn_start' }, 1);
    ctx.runner.emit({ type: 'text_delta', data: '新回答。' }, 1);
    ctx.runner.emit({ type: 'done' }, 1);
    ctx.runner.finish(1);

    await vi.waitFor(() => expect(ctx.ttsProvider.calls).toHaveLength(1));
    expect(ctx.ttsProvider.calls[0]?.text).toBe('新回答。');
    const captions = (ctx.ws.messagesOfType('caption') as Array<{ text: string }>).map(
      (c) => c.text,
    );
    expect(captions.join('')).toContain('新回答');
    expect(captions.join('')).not.toContain('旧回答');
    expect(ctx.ws.messagesOfType('turn.start')).toEqual([
      { type: 'turn.start', turnId: 'turn-2', utteranceId: finalTurn.req.utteranceId },
    ]);
    expect(ctx.runner.startTurn).toHaveBeenCalledTimes(2);
  });

  it('discards on empty and punctuation-only finals with no turn start or audio', async () => {
    for (const finalText of ['   ', '。！？']) {
      const ctx = makeSession();
      await startCall(ctx.session);
      await startSpeculative(ctx);
      const specTurn = ctx.runner.turns[0]!;
      ctx.runner.emit({ type: 'turn_start' }, 0);
      ctx.runner.emit({ type: 'text_delta', data: '不应播报。' }, 0);

      ctx.sttProvider.session.emitFinal(finalText, 'provider-empty');
      await vi.waitFor(() => expect(specTurn.discard).toHaveBeenCalledTimes(1));
      await settle(20);

      expect(ctx.runner.startTurn).toHaveBeenCalledTimes(1);
      expect(ctx.ws.messagesOfType('turn.start')).toHaveLength(0);
      expect(ctx.ws.messagesOfType('asr.final')).toHaveLength(0);
      expect(ctx.ttsProvider.calls).toHaveLength(0);
      expect(ctx.session.getState()).toBe('listening');
      await ctx.session.dispose('cleanup');
    }
  });

  it('handles stop, control and backchannel finals without starting a new turn', async () => {
    // Stop final after a non-stop partial.
    const stop = makeSession();
    await startCall(stop.session);
    await startSpeculative(stop, '取消订单');
    stop.sttProvider.session.emitFinal('取消', 'provider-stop');
    await vi.waitFor(() => expect(stop.runner.turns[0]?.discard).toHaveBeenCalledTimes(1));
    await settle(20);
    expect(stop.runner.turns).toHaveLength(1);
    expect(stop.runner.abort).toHaveBeenCalledTimes(1);
    expect(stop.ttsProvider.calls).toHaveLength(0);
    expect(stop.session.getState()).toBe('listening');

    // Spoken mute final after a partial that is not itself a control command.
    const mute = makeSession();
    await startCall(mute.session);
    await startSpeculative(mute, '现在静音');
    mute.sttProvider.session.emitFinal('静音', 'provider-mute');
    await vi.waitFor(() => expect(mute.runner.turns[0]?.discard).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(mute.ws.messagesOfType('mute')).toEqual([{ type: 'mute', muted: true }]),
    );
    expect(mute.runner.turns).toHaveLength(1);
    expect(mute.ttsProvider.calls.every((c) => !c.text.includes('不应'))).toBe(true);

    // Backchannel final after a content partial.
    const back = makeSession();
    await startCall(back.session);
    await startSpeculative(back, '好的帮我查一下');
    back.sttProvider.session.emitFinal('好的', 'provider-backchannel');
    await vi.waitFor(() => expect(back.runner.turns[0]?.discard).toHaveBeenCalledTimes(1));
    await settle(20);
    expect(back.runner.turns).toHaveLength(1);
    expect(back.ttsProvider.calls).toHaveLength(0);
    expect(back.session.getState()).toBe('listening');
  });

  it('falls back to steer when confirmSpeculative reports the handle is not adoptable', async () => {
    const ctx = makeSession();
    await startCall(ctx.session);
    await startSpeculative(ctx);
    ctx.runner.confirmResult = false;
    const specTurn = ctx.runner.turns[0]!;
    ctx.runner.emit({ type: 'turn_start' }, 0);
    ctx.runner.emit({ type: 'text_delta', data: '不应播报。' }, 0);

    ctx.sttProvider.session.emitFinal('帮我查一下明天的天气。', 'provider-final');
    await vi.waitFor(() => expect(specTurn.confirm).toHaveBeenCalledTimes(1));
    // Not adopted: no stale error replay, no speculative turn.start; the
    // final routes through the active busy -> steer path with the full text.
    await vi.waitFor(() => expect(ctx.runner.steer).toHaveBeenCalledTimes(1));
    expect(ctx.runner.steer.mock.calls[0]?.[1]).toBe('帮我查一下明天的天气。');
    expect(ctx.ws.messagesOfType('turn.start')).toHaveLength(0);
    expect(ctx.ws.messagesOfType('error')).toHaveLength(0);
    expect(ctx.ttsProvider.calls.filter((call) => call.text.length > 0)).toHaveLength(0);
    // Clearing the unadoptable spec must not abort the winning turn.
    expect(specTurn.discard).not.toHaveBeenCalled();
  });

  it('serializes mute discard before a following final route', async () => {
    const ctx = makeSession();
    let releaseDiscard!: () => void;
    const discardGate = new Promise<void>((resolve) => {
      releaseDiscard = resolve;
    });
    ctx.runner.discardHook = async () => {
      await discardGate;
    };
    await startCall(ctx.session);
    await startSpeculative(ctx);
    const specTurn = ctx.runner.turns[0]!;
    ctx.runner.emit({ type: 'turn_start' }, 0);
    ctx.runner.emit({ type: 'text_delta', data: '旧回答。' }, 0);

    // Mute abandons the speculative partial; the final that arrives while the
    // discard cleanup is still pending must wait for it before starting.
    await ctx.session.handleJson({ type: 'mute', muted: true });
    ctx.sttProvider.session.emitFinal('帮我查一下后天的天气', 'provider-final-after-mute');
    await vi.waitFor(() => expect(specTurn.discard).toHaveBeenCalledTimes(1));
    await settle(25);
    expect(ctx.runner.requests).toHaveLength(1);
    expect(ctx.runner.steer).not.toHaveBeenCalled();

    releaseDiscard();
    await vi.waitFor(() => expect(ctx.runner.turns).toHaveLength(2));
    expect(ctx.runner.requests[1]?.transcript).toBe('帮我查一下后天的天气');
    expect(ctx.runner.requests[1]?.speculative).toBeUndefined();
    expect(ctx.ttsProvider.calls.filter((call) => call.text.length > 0)).toHaveLength(0);
  });

  it('keeps busy -> steer fallback for a final when a speculative start raced a busy session', async () => {
    const ctx = makeSession();
    await startCall(ctx.session);
    ctx.runner.startTurnError = Object.assign(new Error('Session busy'), {
      name: 'SessionBusyError',
    });
    ctx.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await settle(55);
    ctx.sttProvider.session.emitPartial('帮我查一下明天的天气');
    await vi.waitFor(() => expect(ctx.runner.startTurn).toHaveBeenCalledTimes(1));
    await settle(20);
    // The speculative start failed busy quietly; the final routes normally and
    // hits the same busy -> steer fallback.
    ctx.sttProvider.session.emitFinal('帮我查一下明天的天气', 'provider-final-busy');
    await vi.waitFor(() => expect(ctx.runner.steer).toHaveBeenCalledTimes(1));
    expect(ctx.runner.steer.mock.calls[0]?.[1]).toBe('帮我查一下明天的天气');
    expect(ctx.ws.messagesOfType('turn.start')).toHaveLength(0);
  });

  it('discards a speculative turn when typed input arrives before the final', async () => {
    const ctx = makeSession();
    await startCall(ctx.session);
    await startSpeculative(ctx);
    const specTurn = ctx.runner.turns[0]!;
    ctx.runner.emit({ type: 'turn_start' }, 0);
    ctx.runner.emit({ type: 'text_delta', data: '旧回答。' }, 0);

    await ctx.session.handleJson({ type: 'text', text: '取消' });
    await vi.waitFor(() => expect(specTurn.discard).toHaveBeenCalledTimes(1));
    expect(ctx.runner.turns).toHaveLength(1);
    expect(ctx.runner.steer).not.toHaveBeenCalled();
    expect(ctx.ttsProvider.calls).toHaveLength(0);
    expect(ctx.session.getState()).toBe('listening');
  });
});
