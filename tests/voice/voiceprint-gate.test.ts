import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

async function flushAsync(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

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
  const dir = mkdtempSync(path.join(tmpdir(), 'oma-voiceprint-gate-'));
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

function pcmAtAmplitude(samples: number, amplitude: number): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(amplitude, i * 2);
  return pcm;
}

/** Deterministic unvoiced noise in PCM16LE (whisper-like). */
function noisePcm(samples: number, amplitude: number): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  let seed = 123456789;
  for (let i = 0; i < samples; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const value = ((seed / 0x7fffffff) * 2 - 1) * amplitude;
    pcm.writeInt16LE(Math.round(value), i * 2);
  }
  return pcm;
}

/** Deterministic voiced tone in PCM16LE (non-whisper speech-like periodicity). */
function tonePcm(samples: number, amplitude: number, hz = 180): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.sin((2 * Math.PI * hz * i) / 16000) * amplitude;
    pcm.writeInt16LE(Math.round(value), i * 2);
  }
  return pcm;
}

function passThroughIsolation(whispering: boolean) {
  return {
    id: 'fake-isolation',
    async createSession(opts: { onAudio: (pcm: Buffer) => void }) {
      return {
        pushPcm(frame: Buffer) {
          opts.onAudio(frame);
        },
        async close() {},
        isWhispering: () => whispering,
      };
    },
  };
}

describe('VoiceCallSession voiceprint fallback gate', () => {
  it('drops a non-owner utterance before committing STT when verify returns false', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: false, score: 0.21 }));
    const { session, ws, sttProvider, runner } = makeSession({}, { voiceprintGate: gate });
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    sttProvider.session.emitPartial('背景的人在说话');
    session.handleBinary(ONE_SECOND_PCM);
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.cancelUtterance).toHaveBeenCalledTimes(1));
    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls[0]?.[0]).toBeInstanceOf(Buffer);
    expect(sttProvider.session.endUtterance).not.toHaveBeenCalled();
    expect(runner.startTurn).not.toHaveBeenCalled();
    expect(ws.messagesOfType('asr.final')).toHaveLength(0);
    // Any displayed partial is cleared on rejection.
    expect(ws.messagesOfType('asr.partial').at(-1)?.text).toBe('');
  });

  it('skips verification while isolation reports whisper pass-through', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: false, score: 0.1 }));
    const { session, sttProvider } = makeSession(
      {},
      { voiceprintGate: gate, isolationProvider: passThroughIsolation(true) },
    );
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(noisePcm(16000, 500)); // ~ -41 dBFS unvoiced noise
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    expect(gate).not.toHaveBeenCalled();
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();
  });

  it('routes pure whispers through the whisper gate when a whisper print is available', async () => {
    const gate = vi.fn(
      async (
        _pcm: Buffer,
        _sr: number,
        _options?: { whisper?: boolean },
      ): Promise<{
        same: boolean;
        score: number;
        windows: Array<{
          startMs: number;
          endMs: number;
          same: boolean;
          score: number;
          print?: 'whisper';
        }>;
      }> => ({
        same: true,
        score: 0.8,
        windows: [{ startMs: 0, endMs: 1000, same: true, score: 0.8, print: 'whisper' }],
      }),
    );
    const { session, sttProvider } = makeSession(
      {},
      {
        voiceprintGate: gate,
        voiceprintWhisperAvailable: true,
        isolationProvider: passThroughIsolation(true),
      },
    );
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(noisePcm(16000, 500)); // quiet unvoiced whisper
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls[0]?.[2]).toEqual({ whisper: true });
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();
  });

  it('rejects a quiet whisper when the whisper print gate fails', async () => {
    const gate = vi.fn(
      async (
        _pcm: Buffer,
        _sr: number,
        _options?: { whisper?: boolean },
      ): Promise<{ same: boolean; score: number }> => ({ same: false, score: 0.18 }),
    );
    const { session, sttProvider } = makeSession(
      {},
      {
        voiceprintGate: gate,
        voiceprintWhisperAvailable: true,
        isolationProvider: passThroughIsolation(true),
      },
    );
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(noisePcm(16000, 500));
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.cancelUtterance).toHaveBeenCalledTimes(1));
    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls[0]?.[2]).toEqual({ whisper: true });
    expect(sttProvider.session.endUtterance).not.toHaveBeenCalled();
  });

  it('rejects voiced distant speech even while isolation reports whisper', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: false, score: 0.1 }));
    const { session, sttProvider } = makeSession(
      {},
      { voiceprintGate: gate, isolationProvider: passThroughIsolation(true) },
    );
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(tonePcm(16000, 500)); // quiet but voiced (periodic)
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.cancelUtterance).toHaveBeenCalledTimes(1));
    expect(gate).toHaveBeenCalledTimes(1);
  });

  it('routes high-gain unvoiced whispers through the whisper gate regardless of loudness', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number, options?: { whisper?: boolean }) => {
      expect(options).toEqual({ whisper: true });
      return { same: true, score: 0.8 };
    });
    const { session, sttProvider } = makeSession(
      {},
      {
        voiceprintGate: gate,
        voiceprintWhisperAvailable: true,
        isolationProvider: passThroughIsolation(true),
      },
    );
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(noisePcm(16000, 6000)); // ~ -20 dBFS local-mic whisper level
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls[0]?.[2]).toEqual({ whisper: true });
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();
  });

  it('still verifies loud unvoiced audio when no whisper print is enrolled', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: false, score: 0.1 }));
    const { session, sttProvider } = makeSession(
      {},
      { voiceprintGate: gate, isolationProvider: passThroughIsolation(true) },
    );
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(noisePcm(16000, 3000)); // ~ -25 dBFS, above acoustic bypass range
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.cancelUtterance).toHaveBeenCalledTimes(1));
    expect(gate).toHaveBeenCalledTimes(1);
  });

  it('bypasses quiet unvoiced utterances even when isolation does not flag them as whisper', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: false, score: 0.1 }));
    const { session, sttProvider } = makeSession(
      {},
      { voiceprintGate: gate, isolationProvider: passThroughIsolation(false) },
    );
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(noisePcm(16000, 200)); // ~ -49 dBFS unvoiced, no diag flag
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    expect(gate).not.toHaveBeenCalled();
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();
  });

  it('ignores unreliable per-chunk whisper flags and follows the acoustic check', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: false, score: 0.1 }));
    let remainingWhisperChunks = 1;
    let whisper = true;
    const isolationProvider = {
      id: 'fake-isolation',
      async createSession(opts: { onAudio: (pcm: Buffer) => void }) {
        return {
          pushPcm(frame: Buffer) {
            whisper = remainingWhisperChunks > 0;
            opts.onAudio(frame);
            remainingWhisperChunks -= 1;
          },
          async close() {},
          isWhispering: () => whisper,
        };
      },
    };
    const { session, sttProvider } = makeSession({}, { voiceprintGate: gate, isolationProvider });
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(noisePcm(4000, 500));
    session.handleBinary(noisePcm(12000, 500));
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    expect(gate).not.toHaveBeenCalled();
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();
  });

  it('still verifies loud utterances when whispers are enabled', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: false, score: 0.1 }));
    const { session, sttProvider } = makeSession(
      {},
      { voiceprintGate: gate, isolationProvider: passThroughIsolation(false) },
    );
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(pcmAtAmplitude(16000, 3000)); // ~ -21 dBFS RMS
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.cancelUtterance).toHaveBeenCalledTimes(1));
    expect(gate).toHaveBeenCalledTimes(1);
  });

  it('keeps verifying quiet utterances when whispers are disabled', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: false, score: 0.1 }));
    const { session, sttProvider } = makeSession(
      { isolation: { whispers: false } },
      { voiceprintGate: gate, isolationProvider: passThroughIsolation(true) },
    );
    await startCall(session);
    await flushAsync();

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(noisePcm(16000, 200));
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.cancelUtterance).toHaveBeenCalledTimes(1));
    expect(gate).toHaveBeenCalledTimes(1);
  });

  it('commits STT and routes the turn when verify returns true', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: true, score: 0.94 }));
    const { session, ws, sttProvider, runner } = makeSession({}, { voiceprintGate: gate });
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(ONE_SECOND_PCM);
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    expect(gate).toHaveBeenCalledTimes(1);
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();

    sttProvider.session.emitFinal('这是本人的话');
    await vi.waitFor(() => expect(runner.startTurn).toHaveBeenCalledTimes(1));
    expect(runner.requests[0]?.transcript).toBe('这是本人的话');
    expect(ws.messagesOfType('asr.final').map((m) => m.text)).toEqual(['这是本人的话']);
  });

  it('fails open when verification errors instead of dropping user speech', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => {
      throw new Error('timbre unavailable');
    });
    const { session, sttProvider } = makeSession({}, { voiceprintGate: gate });
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(ONE_SECOND_PCM);
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();
  });

  it('fails open when verification throws synchronously', async () => {
    const gate = vi.fn((_pcm: Buffer, _sr: number): Promise<{ same: boolean; score: number }> => {
      throw new Error('timbre unavailable');
    });
    const { session, sttProvider } = makeSession({}, { voiceprintGate: gate });
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(ONE_SECOND_PCM);
    await session.handleJson({ type: 'speech.end' });

    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();
  });

  it('skips verification for sub-500ms segments', async () => {
    const gate = vi.fn(async (_pcm: Buffer, _sr: number) => ({ same: false, score: 0 }));
    const { session, sttProvider } = makeSession({}, { voiceprintGate: gate });
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(Buffer.alloc(9600, 1)); // 300 ms at 16 kHz mono PCM16
    await session.handleJson({ type: 'speech.end' });

    expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1);
    expect(gate).not.toHaveBeenCalled();
  });

  it('defers a new utterance that starts while verification is pending', async () => {
    let resolveGate!: (value: { same: boolean; score: number }) => void;
    const gate = vi.fn(
      (_pcm: Buffer, _sr: number) =>
        new Promise<{ same: boolean; score: number }>((resolve) => {
          resolveGate = resolve;
        }),
    );
    const { session, sttProvider } = makeSession({}, { voiceprintGate: gate });
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(ONE_SECOND_PCM);
    await session.handleJson({ type: 'speech.end' });
    await vi.waitFor(() => expect(gate).toHaveBeenCalledTimes(1));

    // Next utterance onset/audio arrives while the first gate is still settling.
    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(ONE_SECOND_PCM);
    expect(sttProvider.session.pushed.length).toBe(1);

    resolveGate({ same: true, score: 0.9 });
    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    // Audio captured while the gate was pending must reach the provider once
    // the deferred utterance opens, not only frames that arrive afterwards.
    await vi.waitFor(() => {
      expect(sttProvider.session.pushed).toHaveLength(2);
      expect(sttProvider.session.pushed.reduce((sum, buf) => sum + buf.length, 0)).toBe(64000);
    });
    await session.handleJson({ type: 'speech.end' });
    await vi.waitFor(() => expect(gate).toHaveBeenCalledTimes(2));
    resolveGate({ same: true, score: 0.9 });
    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(2));
  });

  it('cancels a deferred PTT press that is released while the gate is pending', async () => {
    let resolveGate!: (value: { same: boolean; score: number }) => void;
    const gate = vi.fn(
      (_pcm: Buffer, _sr: number) =>
        new Promise<{ same: boolean; score: number }>((resolve) => {
          resolveGate = resolve;
        }),
    );
    const { session, ws, sttProvider } = makeSession({}, { voiceprintGate: gate });
    await startCall(session);

    await session.handleJson({ type: 'speech.start' });
    session.handleBinary(ONE_SECOND_PCM);
    await session.handleJson({ type: 'speech.end' });
    await vi.waitFor(() => expect(gate).toHaveBeenCalledTimes(1));

    await session.handleJson({ type: 'ptt.start' });
    await session.handleJson({ type: 'ptt.end' });
    resolveGate({ same: true, score: 0.9 });
    await vi.waitFor(() => expect(sttProvider.session.endUtterance).toHaveBeenCalledTimes(1));
    await flushAsync();

    const pttStarts = ws.messagesOfType('speech.start').filter((m) => m.source === 'ptt');
    expect(pttStarts).toHaveLength(0);
  });

  it('keeps an in-progress server-VAD onset through the gate and replays it', async () => {
    let resolveGate!: (value: { same: boolean; score: number }) => void;
    const gate = vi.fn(
      (_pcm: Buffer, _sr: number) =>
        new Promise<{ same: boolean; score: number }>((resolve) => {
          resolveGate = resolve;
        }),
    );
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
    await vi.waitFor(() => expect(sttProvider.session.pushed).toHaveLength(1));

    // Live speech while the server-VAD utterance is open.
    session.handleBinary(ONE_SECOND_PCM);
    vad.pushPcm.mockImplementationOnce(async () => [transition('speech.end')]);
    session.handleBinary(Buffer.alloc(3200, 1));
    await vi.waitFor(() => expect(gate).toHaveBeenCalledTimes(1));
    const bytesBeforePending = sttProvider.session.pushed.reduce((sum, buf) => sum + buf.length, 0);

    // New onset arrives while the gate is still settling. The whole 1 s chunk
    // must stay in the pre-roll ring instead of being trimmed to 320 ms.
    vad.pushPcm.mockImplementationOnce(async () => [transition('speech.start')]);
    session.handleBinary(ONE_SECOND_PCM);
    resolveGate({ same: true, score: 0.9 });

    await vi.waitFor(() => {
      expect(sttProvider.session.pushed).toHaveLength(4);
      expect(sttProvider.session.pushed.reduce((sum, buf) => sum + buf.length, 0)).toBe(
        bytesBeforePending + 32000,
      );
    });
    expect(sttProvider.session.cancelUtterance).not.toHaveBeenCalled();
  });
});
