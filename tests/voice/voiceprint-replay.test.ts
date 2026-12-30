import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { VoiceDebugAudioRecorder } from '../../src/voice/debug-audio.js';
import { voiceSectionSchema } from '../../src/voice/config.js';
import { FillerAudioCache } from '../../src/voice/filler-cache.js';
import { VoiceCallSession, type VoiceCallSessionDeps } from '../../src/voice/session.js';
import type {
  StreamingSTTCallbacks,
  StreamingSTTOptions,
  StreamingSTTProvider,
  StreamingSTTSession,
} from '../../src/media-providers/stt/streaming.js';
import type { ServerVadSession } from '../../src/voice/vad/index.js';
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
} from '../../src/voice/types.js';
import type { VoiceprintGateVerdict } from '../../src/voice/voiceprint/index.js';

class FakeWs implements VoiceSocketLike {
  sent: Array<string | Buffer> = [];
  bufferedAmount = 0;
  send(data: string | Buffer): void {
    this.sent.push(data);
  }
  close(): void {}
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
  emitFinal(text: string, utteranceId = 'utt-1'): void {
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

class FakeTtsProvider implements TTSProvider {
  id = 'fake-tts';
  async synthesizeStream(
    textIterable: AsyncIterable<string>,
    _opts: TTSStreamOptions,
  ): Promise<TTSStream> {
    const cancel = vi.fn();
    const chunks: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]() {
        return (async function* () {
          for await (const part of textIterable) {
            if (cancel.mock.calls.length > 0) return;
            yield Buffer.from(`audio:${part}`);
          }
        })();
      },
    };
    return { chunks, cancel };
  }
}

class FakeTurnRunner implements VoiceTurnRunner {
  active = false;
  readonly requests: VoiceTurnRequest[] = [];
  startTurn = vi.fn(async (req: VoiceTurnRequest): Promise<VoiceTurnHandle> => {
    this.active = true;
    this.requests.push(req);
    return { turnId: `turn-${this.requests.length}`, done: new Promise<void>(() => {}) };
  });
  steer = vi.fn(async () => true);
  abort = vi.fn(async () => {
    this.active = false;
  });
  isTurnActive = vi.fn(async () => this.active);
}

const sessions: VoiceCallSession[] = [];
const dirs: string[] = [];

function makeSession(
  configOverrides: Record<string, unknown> = {},
  depsOverrides: Partial<VoiceCallSessionDeps> = {},
) {
  const config = voiceSectionSchema.parse({
    enabled: true,
    stt: { provider: 'fake-stt', model: 'fake-model' },
    ...configOverrides,
  });
  const ws = new FakeWs();
  const sttProvider = new FakeSttProvider();
  const ttsProvider = new FakeTtsProvider();
  const runner = new FakeTurnRunner();
  const dir = mkdtempSync(path.join(tmpdir(), 'oma-voiceprint-replay-'));
  dirs.push(dir);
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
    fillerCache: new FillerAudioCache({ baseDir: dir }),
    ...depsOverrides,
  });
  sessions.push(session);
  return { session, ws, sttProvider, runner };
}

async function startCall(session: VoiceCallSession): Promise<void> {
  await session.handleJson({
    type: 'call.start',
    protocol: 1,
    mode: 'cascade',
    inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
    outputFormat: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
  });
}

afterEach(async () => {
  for (const session of sessions) await session.dispose('test_cleanup');
  sessions.length = 0;
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows can hold handles briefly after dispose.
    }
  }
});

const ONE_SECOND_PCM = Buffer.alloc(32000, 1);
/** 1 s of "kept" owner audio the fake gate reports as verified-owner spans. */
const KEPT_PCM = Buffer.alloc(16000, 2);

function mixedVerdict(): VoiceprintGateVerdict {
  return {
    same: true,
    partial: true,
    score: 0.55,
    keepPcm16le: KEPT_PCM,
    windows: [
      { startMs: 0, endMs: 1000, same: true, score: 0.8 },
      { startMs: 1000, endMs: 2000, same: false, score: 0.1 },
    ],
  };
}

describe('VoiceCallSession voiceprint mixed-utterance replay', () => {
  it('replays only owner spans in client-VAD mode and routes the final turn', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => mixedVerdict());
    const { session, ws, sttProvider, runner } = makeSession(
      { isolation: { voiceprint: true } },
      { voiceprintGate: gate },
    );
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(ONE_SECOND_PCM);
    session.handleBinary(ONE_SECOND_PCM);
    sttProvider.session.emitPartial('机主的话 加上别人的话');
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    // The mixed utterance is cancelled, then the kept spans are replayed.
    expect(sttProvider.session.cancelUtterance).toHaveBeenCalledTimes(1);
    const replayed = sttProvider.session.pushed.filter((buf) => buf[0] === 2);
    const replayedBytes = replayed.reduce((sum, buf) => sum + buf.length, 0);
    expect(replayedBytes).toBe(KEPT_PCM.length);
    // Replay frames arrive at the STT interface's ~100 ms granularity.
    for (const frame of replayed) expect(frame.length).toBeLessThanOrEqual(3200);
    // The displayed partial of the cancelled utterance is cleared.
    expect(ws.messagesOfType('asr.partial').at(-1)?.text).toBe('');

    sttProvider.session.emitFinal('只有机主的话');
    await vi.waitFor(() => expect(runner.startTurn).toHaveBeenCalledTimes(1));
    expect(runner.requests[0]?.transcript).toBe('只有机主的话');
    expect(ws.messagesOfType('asr.final').map((m) => m.text)).toEqual(['只有机主的话']);
  });

  it('replays only owner spans in server-VAD mode and commits via the normal path', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => mixedVerdict());
    const vad = {
      pushPcm: vi.fn(async () => [] as Array<Record<string, unknown>>),
      reset: vi.fn(async () => {}),
      setMode: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      inProcess: true,
    };
    const { session, ws, sttProvider, runner } = makeSession(
      { vad: { location: 'server' }, isolation: { voiceprint: true } },
      {
        voiceprintGate: gate,
        vadSession: vad as unknown as ServerVadSession,
      },
    );
    await startCall(session);

    const transition = (type: 'speech.start' | 'speech.end') => ({
      type,
      timeMs: 100,
      probability: 0.9,
      ...(type === 'speech.end' ? { reason: 'silence' } : {}),
    });
    vad.pushPcm.mockImplementationOnce(async () => [transition('speech.start')]);
    session.handleBinary(ONE_SECOND_PCM);
    await vi.waitFor(() => expect(sttProvider.session.pushed.length).toBeGreaterThan(0));
    vad.pushPcm.mockImplementationOnce(async () => [transition('speech.end')]);
    session.handleBinary(ONE_SECOND_PCM);
    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));

    expect(sttProvider.session.cancelUtterance).toHaveBeenCalledTimes(1);
    const replayedBytes = sttProvider.session.pushed
      .filter((buf) => buf[0] === 2)
      .reduce((sum, buf) => sum + buf.length, 0);
    expect(replayedBytes).toBe(KEPT_PCM.length);
    // serverSttOpen is closed again after the replay commit.
    expect(ws.messagesOfType('speech.end').length).toBeGreaterThan(0);

    sttProvider.session.emitFinal('只有机主的话');
    await vi.waitFor(() => expect(runner.startTurn).toHaveBeenCalledTimes(1));
    expect(runner.requests[0]?.transcript).toBe('只有机主的话');
  });

  it('keeps the next utterance capture intact when a replay final arrives late', async () => {
    let resolveGate!: (verdict: VoiceprintGateVerdict) => void;
    const gate = vi.fn(() => {
      if (gate.mock.calls.length === 1) {
        return new Promise<VoiceprintGateVerdict>((resolve) => {
          resolveGate = resolve;
        });
      }
      return Promise.resolve({ same: true, score: 0.9 });
    });
    const debugDir = mkdtempSync(path.join(tmpdir(), 'oma-voiceprint-late-final-'));
    dirs.push(debugDir);
    const debugRecorder = new VoiceDebugAudioRecorder('call-1', debugDir);
    const vad = {
      pushPcm: vi.fn(async () => [] as Array<Record<string, unknown>>),
      reset: vi.fn(async () => {}),
      setMode: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      inProcess: true,
    };
    const { session, sttProvider } = makeSession(
      { vad: { location: 'server' }, isolation: { voiceprint: true } },
      {
        voiceprintGate: gate,
        vadSession: vad as unknown as ServerVadSession,
        debugRecorder,
      },
    );
    await startCall(session);
    const transition = (type: 'speech.start' | 'speech.end') => ({
      type,
      timeMs: 100,
      probability: 0.9,
      ...(type === 'speech.end' ? { reason: 'endpoint_silence' } : {}),
    });

    vad.pushPcm.mockImplementationOnce(async () => [transition('speech.start')]);
    session.handleBinary(Buffer.alloc(32000, 1));
    vad.pushPcm.mockImplementationOnce(async () => [transition('speech.end')]);
    session.handleBinary(Buffer.alloc(32000, 1));
    await vi.waitFor(() => expect(gate).toHaveBeenCalledTimes(1));

    resolveGate(mixedVerdict());
    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));

    // The next utterance starts recording before the replay's STT final lands.
    vad.pushPcm.mockImplementationOnce(async () => [transition('speech.start')]);
    session.handleBinary(Buffer.alloc(32000, 5));
    sttProvider.session.emitFinal('你好啊，能听到我说话。', 'replay-final');
    await new Promise((resolve) => setTimeout(resolve, 30));

    vad.pushPcm.mockImplementationOnce(async () => [transition('speech.end')]);
    session.handleBinary(Buffer.alloc(32000, 6));
    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(2));
    sttProvider.session.emitFinal('今天星期几。', 'next-final');

    const events = readFileSync(path.join(debugDir, 'call-1-events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type?: string; index?: number; durationMs?: number })
      .filter((event) => event.type === 'utterance');
    // The second utterance must keep its 320 ms pre-roll + 1 s live chunk
    // (1320 ms), not just the 320 ms recorded before the late replay final
    // called takeCapturedInputAudio().
    expect(events[1]?.index).toBe(1);
    expect(events[1]?.durationMs).toBeGreaterThan(1200);
  });

  it('keeps whole-utterance commit behavior for a non-partial verdict', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: true, score: 0.9 }));
    const { session, sttProvider, runner } = makeSession(
      { isolation: { voiceprint: true } },
      { voiceprintGate: gate },
    );
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(ONE_SECOND_PCM);
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();
    expect(sttProvider.session.pushed.filter((buf) => buf[0] === 2)).toHaveLength(0);

    sttProvider.session.emitFinal('全是机主的话');
    await vi.waitFor(() => expect(runner.startTurn).toHaveBeenCalledTimes(1));
  });
});
