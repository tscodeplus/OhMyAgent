import { afterEach, describe, expect, it, vi } from 'vitest';
import { voiceSectionSchema } from '../../src/voice/config.js';
import { VoiceCallSession, type VoiceCallSessionDeps } from '../../src/voice/session.js';
import type { VoiceEvalSample } from '../../src/voice/eval-samples.js';
import { VoiceMetricsCollector } from '../../src/voice/metrics.js';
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
import type { ServerVadSession, VadTransition } from '../../src/voice/vad/index.js';

const INPUT = { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 };
const OUTPUT = { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 };
const sessions: VoiceCallSession[] = [];

class FakeWs implements VoiceSocketLike {
  sent: Array<string | Buffer> = [];
  bufferedAmount = 0;
  close(): void {}
  send(data: string | Buffer) {
    this.sent.push(data);
  }
  json(): Array<Record<string, unknown>> {
    return this.sent
      .filter((s): s is string => typeof s === 'string')
      .map((s) => JSON.parse(s) as Record<string, unknown>);
  }
  ofType(type: string) {
    return this.json().filter((m) => m.type === type);
  }
}

class FakeVad implements ServerVadSession {
  transitions: VadTransition[] = [];
  modes: string[] = [];
  resets = 0;
  closed = 0;
  queue(transition: VadTransition) {
    this.transitions.push(transition);
  }
  async pushPcm(_frame: Buffer): Promise<VadTransition[]> {
    return this.transitions.splice(0);
  }
  setMode(mode: 'normal' | 'bargeIn') {
    this.modes.push(mode);
  }
  reset() {
    this.resets++;
  }
  close() {
    this.closed++;
  }
}

class FakeSttSession implements StreamingSTTSession {
  cb?: StreamingSTTCallbacks;
  pushed: Buffer[] = [];
  endCalls = 0;
  cancelCalls = 0;
  close = vi.fn(async () => {});
  pushPcm(frame: Buffer) {
    this.pushed.push(Buffer.from(frame));
  }
  endUtterance() {
    this.endCalls++;
  }
  cancelUtterance() {
    this.cancelCalls++;
  }
  partial(text: string) {
    this.cb?.onPartial?.(text);
  }
  final(text: string, utteranceId = 'utt-x') {
    this.cb?.onFinal?.(text, { utteranceId });
  }
}

class FakeStt implements StreamingSTTProvider {
  id = 'fake-stt';
  session = new FakeSttSession();
  async open(_opts: StreamingSTTOptions, cb: StreamingSTTCallbacks) {
    this.session.cb = cb;
    return this.session;
  }
}

class FakeTts implements TTSProvider {
  id = 'fake-tts';
  calls: string[] = [];
  async synthesizeStream(text: AsyncIterable<string>, _opts: TTSStreamOptions): Promise<TTSStream> {
    this.calls.push('start');
    const chunks = (async function* () {
      for await (const part of text) yield Buffer.from(`audio:${part}`);
    })();
    return { chunks, cancel: vi.fn() };
  }
}

class FakeRunner implements VoiceTurnRunner {
  active = false;
  requests: VoiceTurnRequest[] = [];
  prewarm = vi.fn(async () => {});
  prefetch = vi.fn(async () => {});
  steer = vi.fn(
    async (
      _sessionId: string,
      _text: string,
      _clientMsgId?: string,
      _metadata?: Record<string, unknown>,
    ) => true,
  );
  abort = vi.fn(async () => {});
  isTurnActive = vi.fn(async () => this.active);
  resolveUserQuestion = vi.fn(async () => true);
  startTurn = vi.fn(async (req: VoiceTurnRequest): Promise<VoiceTurnHandle> => {
    this.active = true;
    this.requests.push(req);
    return { turnId: `turn-${this.requests.length}`, done: new Promise<void>(() => {}) };
  });
  emit(evt: VoiceTurnTapEvent) {
    this.requests[this.requests.length - 1]?.onEvent(evt);
  }
}

function makeCall(
  configOverrides: Record<string, unknown> = {},
  depsOverrides: Partial<VoiceCallSessionDeps> = {},
) {
  const config = voiceSectionSchema.parse({
    enabled: true,
    stt: { provider: 'fake-stt', model: 'm' },
    tts: { provider: 'fake-tts', model: 'm' },
    vad: { location: 'server', endpointSilenceMs: 300 },
    // Keep the semantic wait budget strictly above both acoustic endpoint
    // values (new config validation); 500 - 300 = 200ms wait budget.
    endpointSilenceMs: 300,
    turnDetection: { maxEndpointSilenceMs: 500 },
    latency: { prewarmRuntime: true, prefetchOnPartial: true, prewarmFillers: false },
    ...configOverrides,
  });
  const ws = new FakeWs();
  const vad = new FakeVad();
  const stt = new FakeStt();
  const tts = new FakeTts();
  const runner = new FakeRunner();
  const metrics = new VoiceMetricsCollector();
  const session = new VoiceCallSession({
    callId: 'call-v',
    projectId: 'proj',
    sessionId: 'sess',
    ws,
    config,
    sttProvider: stt,
    ttsProvider: tts,
    turnRunner: runner,
    sttProviderId: 'fake-stt',
    sttModel: 'm',
    prewarmFiller: false,
    vadSession: vad,
    metrics,
    ...depsOverrides,
  });
  sessions.push(session);
  return { session, ws, vad, stt, tts, runner, metrics, config };
}

async function start(session: VoiceCallSession): Promise<void> {
  await session.handleJson({
    type: 'call.start',
    protocol: 1,
    mode: 'cascade',
    inputFormat: INPUT,
    outputFormat: OUTPUT,
  });
}

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(async () => {
  for (const s of sessions) await s.dispose('cleanup');
  sessions.length = 0;
});

describe('server VAD mode', () => {
  it('advertises server/continuous ready, warms runtime, and ignores client speech hints', async () => {
    const { session, ws, vad, stt, runner } = makeCall();
    await start(session);
    expect(ws.ofType('ready')[0]).toMatchObject({
      vadLocation: 'server',
      uplinkMode: 'continuous',
      ptt: true,
      isolation: 'off',
    });
    await tick();
    expect(runner.prewarm).toHaveBeenCalledTimes(1);

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.pushed).toHaveLength(0);

    vad.queue({
      type: 'speech.start',
      timeMs: 128,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(ws.ofType('speech.start')).toHaveLength(1);
    expect(ws.ofType('speech.start')[0]).toMatchObject({ source: 'server-vad' });
    // Pre-roll ring + onset frame were flushed to STT once.
    expect(stt.session.pushed).toHaveLength(2);

    await session.handleJson({ type: 'speech.end' });
    expect(stt.session.endCalls).toBe(0); // client hint ignored in server mode
  });

  it('routes one turn after server speech.end + STT final and supports semantic wait', async () => {
    const { session, ws, vad, stt, runner } = makeCall();
    await start(session);
    vad.queue({
      type: 'speech.start',
      timeMs: 100,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    stt.session.partial('我想查一下然后');
    expect(ws.ofType('asr.partial')).toHaveLength(1);
    expect(runner.prefetch).toHaveBeenCalledWith('sess', '我想查一下然后');

    vad.queue({
      type: 'speech.end',
      timeMs: 800,
      probability: 0.1,
      mode: 'normal',
      reason: 'endpoint_silence',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    // Incomplete trailing connector delays the STT endpoint finalization.
    expect(stt.session.endCalls).toBe(0);
    await tick(240);
    expect(stt.session.endCalls).toBe(1);

    stt.session.final('我想查一下然后帮我看看天气');
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    expect(runner.requests[0]?.transcript).toBe('我想查一下然后帮我看看天气');
    expect(ws.ofType('asr.final')).toHaveLength(1);
  });

  it('keeps one utterance when speech resumes during the semantic endpoint wait', async () => {
    const { session, stt, vad, ws } = makeCall();
    await start(session);
    vad.queue({
      type: 'speech.start',
      timeMs: 100,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    stt.session.partial('我想查一下然后');

    vad.queue({
      type: 'speech.end',
      timeMs: 800,
      probability: 0.1,
      mode: 'normal',
      reason: 'endpoint_silence',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.endCalls).toBe(0);

    // The speaker resumes before maxEndpointSilenceMs: cancel the pending
    // endpoint and keep streaming into the same STT utterance instead of
    // splitting the sentence into two turns.
    vad.queue({
      type: 'speech.start',
      timeMs: 500,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick(260);
    expect(stt.session.endCalls).toBe(0);
    expect(stt.session.pushed.length).toBeGreaterThanOrEqual(3);
    expect(ws.ofType('speech.start').length).toBe(2);
    expect(ws.ofType('speech.end')).toHaveLength(1);
  });

  it('does not let a late final from the previous utterance close the next one', async () => {
    const { session, vad, stt, ws, runner } = makeCall();
    await start(session);
    vad.queue({
      type: 'speech.start',
      timeMs: 100,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    stt.session.partial('第一句');
    vad.queue({
      type: 'speech.end',
      timeMs: 400,
      probability: 0.1,
      mode: 'normal',
      reason: 'endpoint_silence',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.endCalls).toBe(1);

    // The next utterance starts while the provider final for the first is still
    // in flight; it must keep streaming and finalize independently.
    vad.queue({
      type: 'speech.start',
      timeMs: 900,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    const pushedAfterSecondStart = stt.session.pushed.length;
    stt.session.final('第一句', '1');
    await tick();
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.pushed.length).toBeGreaterThan(pushedAfterSecondStart);

    stt.session.partial('第二句');
    vad.queue({
      type: 'speech.end',
      timeMs: 1200,
      probability: 0.1,
      mode: 'normal',
      reason: 'endpoint_silence',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.endCalls).toBe(2);
    stt.session.final('第二句', '2');
    await tick();
    expect(ws.ofType('asr.final').map((msg) => msg.text)).toEqual(['第一句', '第二句']);
    expect(runner.requests).toHaveLength(1);
    expect(runner.steer).toHaveBeenCalledTimes(1);
  });

  it('supports push-to-talk start/end in server mode and mutes cancel pending speech', async () => {
    const { session, ws, vad, stt, runner, metrics } = makeCall();
    await start(session);
    await session.handleJson({ type: 'ptt.start' });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.pushed).toHaveLength(1);
    expect(ws.ofType('speech.start').at(-1)).toMatchObject({ source: 'ptt' });
    await session.handleJson({ type: 'ptt.end' });
    expect(stt.session.endCalls).toBe(1);
    expect(ws.ofType('speech.end').at(-1)).toMatchObject({ source: 'ptt' });
    expect(vad.modes).toContain('normal');
    stt.session.final('你好');
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    expect(metrics.snapshot().counters.pttUtterances).toBe(1);

    await session.handleJson({ type: 'ptt.start' });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    await session.handleJson({ type: 'mute', muted: true });
    await tick();
    expect(stt.session.cancelCalls).toBe(1);
    // Client button state is authoritative, so mute is not echoed to the client;
    // further audio while muted must not reach STT/VAD.
    const pushedBefore = stt.session.pushed.length;
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.pushed).toHaveLength(pushedBefore);
  });

  it('uses configured vad.prerollMs for the server pre-roll ring', async () => {
    const { session, vad, stt } = makeCall({ vad: { location: 'server', prerollMs: 80 } });
    await start(session);
    // 5 frames x 1280 bytes (40 ms each) buffered before onset.
    for (let i = 0; i < 5; i += 1) session.handleBinary(Buffer.alloc(1280, i + 1));
    await tick();
    vad.queue({
      type: 'speech.start',
      timeMs: 200,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280, 9));
    await tick();
    // 80 ms pre-roll at 16 kHz PCM16 = 2560 bytes = the newest 2 frames
    // (latest frame + onset frame).
    expect(stt.session.pushed).toHaveLength(2);
    expect(stt.session.pushed.reduce((total, frame) => total + frame.length, 0)).toBe(2560);
    expect(stt.session.pushed.at(-1)?.[0]).toBe(9);
  });

  it('retains audio awaiting a lagging VAD chain so an onset burst keeps its first frames', async () => {
    const { session, vad, stt, ws } = makeCall();
    await start(session);
    const held: Array<(transitions: VadTransition[]) => void> = [];
    vad.pushPcm = () =>
      new Promise<VadTransition[]>((resolve) => {
        held.push(resolve);
      });
    // A 1.2 s burst arrives before VAD has run on any of it (e.g. isolation
    // draining a backlog on Termux). 30 x 40 ms frames with distinct bytes.
    const frames = Array.from({ length: 30 }, (_, i) => Buffer.alloc(1280, i + 1));
    for (const frame of frames) session.handleBinary(frame);
    await tick(0);
    // The first queued frame is processed late and confirms onset on itself.
    expect(held).toHaveLength(1);
    held.shift()!([
      {
        type: 'speech.start',
        timeMs: 128,
        probability: 0.9,
        mode: 'normal',
        reason: 'min_speech',
      },
    ]);
    await tick();
    expect(ws.ofType('speech.start')).toHaveLength(1);
    // Every frame from the onset chunk onward is flushed to STT instead of
    // only the newest 320 ms (8 frames) already sitting in the old ring.
    expect(stt.session.pushed).toHaveLength(frames.length);
    expect(stt.session.pushed[0]?.[0]).toBe(1);
    expect(stt.session.pushed.at(-1)?.[0]).toBe(30);
    // Drain the rest of the deferred VAD chain cleanly.
    for (let i = 0; i < frames.length + 2 && held.length > 0; i += 1) {
      held.shift()!([]);
      await tick(0);
    }
  });

  it('limits a PTT onset to the newest pre-roll while server VAD is still behind', async () => {
    const { session, vad, stt, ws } = makeCall();
    await start(session);
    const held: Array<(transitions: VadTransition[]) => void> = [];
    vad.pushPcm = () =>
      new Promise<VadTransition[]>((resolve) => {
        held.push(resolve);
      });
    // 30 pending 40 ms frames before the button press; only the 320 ms tail
    // (8 frames) may join the PTT utterance, not the whole VAD backlog.
    const frames = Array.from({ length: 30 }, (_, i) => Buffer.alloc(1280, i + 1));
    for (const frame of frames) session.handleBinary(frame);
    await tick(0);
    await session.handleJson({ type: 'ptt.start' });
    expect(ws.ofType('speech.start').at(-1)).toMatchObject({ source: 'ptt' });
    expect(stt.session.pushed).toHaveLength(8);
    expect(stt.session.pushed[0]?.[0]).toBe(23);
    expect(stt.session.pushed.at(-1)?.[0]).toBe(30);
    await session.handleJson({ type: 'ptt.end' });
    expect(stt.session.endCalls).toBe(1);
    for (let i = 0; i < frames.length + 4 && held.length > 0; i += 1) {
      held.shift()!([]);
      await tick(0);
    }
  });

  it('resets a held PTT when the socket drops and reattaches so ptt.start works again', async () => {
    const { session, ws, stt, runner } = makeCall({ reconnectGraceMs: 5000 });
    await start(session);
    await session.handleJson({ type: 'ptt.start' });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.pushed).toHaveLength(1);
    expect(ws.ofType('speech.start').at(-1)).toMatchObject({ source: 'ptt' });

    // Socket drops while PTT is held: the missing ptt.end must not leave the
    // server stuck ignoring VAD/PTT.
    session.handleSocketDrop(ws, 'network_drop');
    expect(stt.session.cancelCalls).toBe(1);

    const reattached = new FakeWs();
    expect(session.attachSocket(reattached)).toBe(true);
    expect(reattached.ofType('ready')[0]).toMatchObject({ resumed: true });

    await session.handleJson({ type: 'ptt.start' });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(reattached.ofType('speech.start').at(-1)).toMatchObject({ source: 'ptt' });
    expect(stt.session.pushed.length).toBeGreaterThan(1);

    await session.handleJson({ type: 'ptt.end' });
    expect(stt.session.endCalls).toBe(1);
    expect(reattached.ofType('speech.end').at(-1)).toMatchObject({ source: 'ptt' });
    stt.session.final('你好');
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
  });

  it('finalizes a server utterance on maxUtteranceMs and captures the next utterance', async () => {
    const { session, vad, stt, ws } = makeCall({ maxUtteranceMs: 40 });
    await start(session);
    vad.queue({
      type: 'speech.start',
      timeMs: 100,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    const pushedFirst = stt.session.pushed.length;
    expect(pushedFirst).toBeGreaterThan(0);
    stt.session.partial('第一句');

    // maxUtteranceMs forces finalization through the server finalize path.
    await tick(80);
    expect(stt.session.endCalls).toBe(1);

    // A late VAD end for the finalized utterance must not end it a second time.
    vad.queue({
      type: 'speech.end',
      timeMs: 400,
      probability: 0.1,
      mode: 'normal',
      reason: 'endpoint_silence',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.endCalls).toBe(1);

    // Next server VAD utterance opens cleanly and streams captured audio.
    vad.queue({
      type: 'speech.start',
      timeMs: 900,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280, 7));
    await tick();
    expect(ws.ofType('speech.start')).toHaveLength(2);
    expect(stt.session.pushed.length).toBeGreaterThan(pushedFirst);

    stt.session.final('第一句', '1');
    await tick();
  });

  it('advertises continuous uplink for server VAD even if config carries gated', async () => {
    const parsed = voiceSectionSchema.parse({
      enabled: true,
      stt: { provider: 'fake-stt', model: 'm' },
      tts: { provider: 'fake-tts', model: 'm' },
      vad: { location: 'server' },
      latency: { prewarmFillers: false },
    });
    const config = { ...parsed, uplinkMode: 'gated' as const };
    const ws = new FakeWs();
    const vad = new FakeVad();
    const stt = new FakeStt();
    const tts = new FakeTts();
    const runner = new FakeRunner();
    const session = new VoiceCallSession({
      callId: 'call-gated',
      projectId: 'proj',
      sessionId: 'sess',
      ws,
      config,
      sttProvider: stt,
      ttsProvider: tts,
      turnRunner: runner,
      prewarmFiller: false,
      vadSession: vad,
    });
    sessions.push(session);

    await start(session);
    expect(ws.ofType('ready')[0]).toMatchObject({
      vadLocation: 'server',
      uplinkMode: 'continuous',
    });
  });

  it('does not let a pure backchannel barge-in steer the active turn', async () => {
    const samples: VoiceEvalSample[] = [];
    const { session, ws, vad, stt, runner, metrics } = makeCall(
      {
        turnDetection: {
          maxEndpointSilenceMs: 500,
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
    await start(session);
    // Start a turn normally.
    vad.queue({
      type: 'speech.start',
      timeMs: 100,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    vad.queue({
      type: 'speech.end',
      timeMs: 400,
      probability: 0.1,
      mode: 'normal',
      reason: 'endpoint_silence',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    stt.session.final('查天气');
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    runner.active = true;
    runner.emit({ type: 'turn_start' });
    runner.emit({ type: 'text_delta', delta: '好的。' });
    await tick();
    expect(session.getState()).toBe('speaking');

    // Server-side barge-in onset only pauses TTS (two-phase hold) while the
    // transcript is assessed; nothing is flushed yet.
    vad.queue({
      type: 'speech.start',
      timeMs: 900,
      probability: 0.9,
      mode: 'bargeIn',
      reason: 'barge_in_confirmed',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(ws.ofType('barge_in.hold')).toHaveLength(1);
    expect(ws.ofType('audio.flush')).toHaveLength(0);
    expect(ws.ofType('speech.start').at(-1)).toMatchObject({ source: 'server-vad' });
    expect(session.getState()).toBe('speaking');

    // Pure backchannel final within the false-interruption window is ignored:
    // the pending hold is cancelled and the old reply resumes.
    stt.session.final('嗯');
    await tick(30);
    expect(ws.ofType('barge_in.cancel')).toHaveLength(1);
    expect(ws.ofType('audio.flush')).toHaveLength(0);
    expect(session.getState()).toBe('speaking');
    expect(runner.requests).toHaveLength(1);
    expect(runner.steer).not.toHaveBeenCalled();
    expect(metrics.snapshot().counters.falseBargeIns).toBe(1);
    expect(metrics.snapshot().counters.evalSamplesRecorded).toBe(1);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      kind: 'barge_in_ignored',
      outcome: 'ignored',
      reason: 'backchannel',
      text: '嗯',
      vadLocation: 'server',
    });
  });

  it('records semantic max-wait metrics and samples when the wait budget expires', async () => {
    const samples: VoiceEvalSample[] = [];
    const { session, vad, stt, metrics } = makeCall(
      {
        turnDetection: {
          maxEndpointSilenceMs: 500,
          evalSamplesEnabled: true,
          evalSampleLimit: 10,
          evalSampleMaxChars: 120,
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
    await start(session);
    vad.queue({
      type: 'speech.start',
      timeMs: 100,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    stt.session.partial('我想查一下然后');
    vad.queue({
      type: 'speech.end',
      timeMs: 800,
      probability: 0.1,
      mode: 'normal',
      reason: 'endpoint_silence',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(stt.session.endCalls).toBe(0);
    await tick(240);
    expect(stt.session.endCalls).toBe(1);
    expect(metrics.snapshot().counters.semanticMaxWaits).toBe(1);
    expect(metrics.snapshot().histograms.semanticEndpointWaitMs.count).toBe(1);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      kind: 'semantic_max_wait',
      reason: 'incomplete_connector',
      cause: 'timer',
      text: '我想查一下然后',
      language: 'zh-CN',
      vadLocation: 'server',
      maxEndpointSilenceMs: 500,
    });
  });

  it('commits an accepted server-VAD barge-in and flushes the old reply', async () => {
    const { session, ws, vad, stt, runner } = makeCall({
      turnDetection: { maxEndpointSilenceMs: 500, interruptionMinDurationMs: 0 },
    });
    await start(session);
    vad.queue({
      type: 'speech.start',
      timeMs: 100,
      probability: 0.9,
      mode: 'normal',
      reason: 'min_speech',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    vad.queue({
      type: 'speech.end',
      timeMs: 400,
      probability: 0.1,
      mode: 'normal',
      reason: 'endpoint_silence',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    stt.session.final('查天气');
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    runner.emit({ type: 'turn_start' });
    runner.emit({ type: 'text_delta', delta: '好的。' });
    await tick();
    expect(session.getState()).toBe('speaking');

    vad.queue({
      type: 'speech.start',
      timeMs: 900,
      probability: 0.9,
      mode: 'bargeIn',
      reason: 'barge_in_confirmed',
    });
    session.handleBinary(Buffer.alloc(1280));
    await tick();
    expect(ws.ofType('barge_in.hold')).toHaveLength(1);
    expect(ws.ofType('audio.flush')).toHaveLength(0);

    stt.session.final('帮我查一下天气', 'utt-barge');
    await vi.waitFor(() => expect(ws.ofType('audio.flush').length).toBeGreaterThan(0));
    expect(runner.steer).toHaveBeenCalledTimes(1);
    expect(runner.steer.mock.calls[0]?.[1]).toBe('帮我查一下天气');
    expect(ws.ofType('barge_in.cancel')).toHaveLength(0);
    await tick();
    expect(session.getState()).toBe('thinking');
  });

  it('processes native-sync VAD frames synchronously without backlog drops', async () => {
    const vad = new FakeVad();
    let syncCalls = 0;
    const pushPcmSync = vi.fn((_frame: Buffer): VadTransition[] => {
      syncCalls++;
      return syncCalls === 1
        ? [
            {
              type: 'speech.start',
              timeMs: 32,
              probability: 0.9,
              mode: 'normal',
              reason: 'min_speech',
            },
          ]
        : [];
    });
    const asyncPush = vi.spyOn(vad, 'pushPcm');
    Object.assign(vad, { syncInference: true, pushPcmSync });
    const metrics = new VoiceMetricsCollector();
    const { session, ws, stt } = makeCall(
      { turnDetection: { maxEndpointSilenceMs: 500 } },
      { vadSession: vad as unknown as ServerVadSession, metrics },
    );
    await start(session);
    const frames = Array.from({ length: 24 }, (_, i) => Buffer.alloc(1280, i + 1));
    for (const frame of frames) session.handleBinary(frame);
    expect(pushPcmSync).toHaveBeenCalledTimes(24);
    expect(asyncPush).not.toHaveBeenCalled();
    expect(metrics.snapshot().errors.vad_backlog_full).toBeUndefined();
    // The onset transition is delivered in the same tick; all 24 frames,
    // including those before/after the onset, reach STT without drops.
    expect(ws.ofType('speech.start')).toHaveLength(1);
    expect(stt.session.pushed.map((f) => f[0])).toEqual(frames.map((f) => f[0]));
  });

  it('bounds the VAD chain backlog while keeping preroll and STT audio intact', async () => {
    const firstGate = deferred<void>();
    const pushFrames: Buffer[] = [];
    const vad = new FakeVad();
    vad.pushPcm = vi.fn(async (frame: Buffer): Promise<VadTransition[]> => {
      pushFrames.push(frame);
      if (pushFrames.length === 1) {
        await firstGate.promise;
        return [
          {
            type: 'speech.start',
            timeMs: 100,
            probability: 0.9,
            mode: 'normal',
            reason: 'min_speech',
          } as VadTransition,
        ];
      }
      return [];
    });
    const metrics = new VoiceMetricsCollector();
    const warn = vi.fn();
    const { session, ws, stt } = makeCall(
      { turnDetection: { maxEndpointSilenceMs: 500 } },
      { vadSession: vad as unknown as ServerVadSession, metrics, logger: { warn } },
    );
    await start(session);
    const frames = Array.from({ length: 16 }, (_, i) => Buffer.alloc(1280, i + 1));
    for (const frame of frames) session.handleBinary(frame);
    // 12 frames are already pending in the VAD chain; the rest skip VAD.
    await tick();
    expect(pushFrames).toHaveLength(1);
    expect(metrics.snapshot().errors.vad_backlog_full).toBe(1);

    firstGate.resolve();
    await vi.waitFor(() => expect(ws.ofType('speech.start')).toHaveLength(1));
    // All 16 frames are replayed from the preroll ring to STT, including the
    // frames skipped for VAD: STT audio is unaffected.
    expect(stt.session.pushed).toHaveLength(16);
    expect(stt.session.pushed.map((f) => f[0])).toEqual(frames.map((f) => f[0]));
    await vi.waitFor(() => expect(pushFrames).toHaveLength(12));
    expect(warn).toHaveBeenCalled();
  });
});

describe('server VAD fallback and metrics', () => {
  it('falls back to client VAD when the server VAD factory fails', async () => {
    const ws = new FakeWs();
    const stt = new FakeStt();
    const tts = new FakeTts();
    const runner = new FakeRunner();
    const metrics = new VoiceMetricsCollector();
    const session = new VoiceCallSession({
      callId: 'call-f',
      projectId: 'p',
      sessionId: 's',
      ws,
      config: voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'fake-stt', model: 'm' },
        tts: { provider: 'fake-tts', model: 'm' },
        vad: { location: 'server' },
      }),
      sttProvider: stt,
      ttsProvider: tts,
      turnRunner: runner,
      prewarmFiller: false,
      vadSessionFactory: async () => {
        throw new Error('onnx unavailable');
      },
      metrics,
    });
    sessions.push(session);
    await start(session);
    expect(ws.ofType('ready')[0]).toMatchObject({
      vadLocation: 'client',
      uplinkMode: 'gated',
    });
    expect(metrics.snapshot().errors.vad_unavailable).toBe(1);
    await tick();
  });
});
