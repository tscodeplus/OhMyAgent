/**
 * Real WebSocket end-to-end smoke for `/ws/voice`: Fastify upgrade + auth →
 * VoiceService → VoiceCallSession → mock streaming STT/TTS → fake turn runner.
 * This exercises the actual socket framing (JSON + binary PCM) rather than a
 * synthetic listener.
 */
import { describe, it, expect, afterEach } from 'vitest';
import Fastify from 'fastify';
import WebSocket from 'ws';
import { registerVoiceRoutes, VOICE_WS_PATH } from '../../src/app/webui/voice-routes.js';
import { resetWebUIToken } from '../../src/app/webui-auth.js';
import { VoiceService } from '../../src/voice/service.js';
import { voiceSectionSchema } from '../../src/voice/config.js';
import type { VoiceTurnRequest, VoiceTurnRunner } from '../../src/voice/types.js';

const TOKEN = 'voice-ws-e2e-token';
const silentLogger = { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} };

function waitFor<T>(label: string, predicate: () => T | undefined, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = predicate();
      if (value !== undefined) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`waitFor ${label} timed out`));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe('voice websocket e2e (mock providers)', () => {
  let app: ReturnType<typeof Fastify> | undefined;
  let client: WebSocket | undefined;
  const extraClients: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of extraClients.splice(0)) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    if (client) {
      try {
        client.close();
      } catch {
        /* ignore */
      }
      client = undefined;
    }
    if (app) {
      await app.close();
      app = undefined;
    }
    resetWebUIToken();
    delete process.env.WEBUI_TOKEN;
  });

  it('streams call.start → ready → STT final → turn → TTS audio → done/listening', async () => {
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();

    const voice = voiceSectionSchema.parse({
      enabled: true,
      // This socket e2e exercises the legacy client speech.start/speech.end
      // hints; server VAD ignores them and requires real Silero PCM transitions.
      vad: { location: 'client' },
      // The fake turn runner below emits raw tap events only (it never calls
      // req.onSemanticEvent / produces a task.digest), so pin the legacy single
      // pipeline here. The foreground dialogue brain is covered by
      // dialogue-integration.test.ts with semantic events + fake LLMs.
      dialogue: { enabled: false },
      output: {
        filler: { enabled: false },
        speakQuestions: true,
        answerQuestionsByVoice: 'options',
      },
      stt: { provider: 'mock', model: 'mock-stt' },
      tts: { provider: 'mock', sampleRate: 24000 },
    });

    let active = false;
    const turnRunner: VoiceTurnRunner = {
      async startTurn(req: VoiceTurnRequest) {
        active = true;
        const done = (async () => {
          await Promise.resolve();
          req.onEvent({ type: 'turn_start' });
          await Promise.resolve();
          req.onEvent({ type: 'text_delta', data: '你好，世界。' });
          await new Promise((resolve) => setTimeout(resolve, 80));
          req.onEvent({ type: 'done' });
          active = false;
        })();
        return { turnId: 'turn-1', done };
      },
      steer: () => true,
      abort: async () => {
        active = false;
      },
      isTurnActive: () => active,
    };

    const voiceService = new VoiceService({
      getConfig: () => ({ voice }) as never,
      logger: silentLogger as never,
      turnRunner,
    });

    app = Fastify({ logger: false });
    const db = {
      prepare: () => ({
        get: (sessionId: string) => (sessionId === 'sess-1' ? { project_id: 'proj-1' } : undefined),
      }),
    };
    const projectStore = {
      getById: (id: string) => (id === 'proj-1' ? { id, agent_id: 'a' } : undefined),
    };
    registerVoiceRoutes(app, {
      voiceService,
      getConfig: () => ({ voice }) as never,
      projectStore: projectStore as never,
      db: db as never,
      logger: silentLogger as never,
    });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(new URL(address).port);

    const json: Array<Record<string, unknown>> = [];
    let binaryChunks = 0;
    let wsError: Error | undefined;

    client = new WebSocket(
      `ws://127.0.0.1:${port}${VOICE_WS_PATH}?token=${TOKEN}&projectId=proj-1&sessionId=sess-1`,
    );
    client.on('message', (data, isBinary) => {
      if (isBinary) {
        binaryChunks++;
        return;
      }
      try {
        json.push(JSON.parse(data.toString()) as Record<string, unknown>);
      } catch {
        /* ignore malformed */
      }
    });
    client.on('error', (err) => {
      wsError = err;
    });

    await new Promise<void>((resolve, reject) => {
      client!.once('open', () => resolve());
      client!.once('error', (err) => reject(err));
    });

    client.send(
      JSON.stringify({
        type: 'call.start',
        protocol: 1,
        mode: 'cascade',
        inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
        outputFormat: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
      }),
    );
    await waitFor('ready', () => json.find((m) => m.type === 'ready'));

    client.send(Buffer.alloc(640, 0));
    client.send(JSON.stringify({ type: 'speech.end' }));

    await waitFor('audio.end', () => json.find((m) => m.type === 'audio.end'));
    await waitFor('listening', () => {
      const states = json.filter((m) => m.type === 'state' && m.state === 'listening');
      return states.length >= 1 ? states : undefined;
    });

    expect(wsError).toBeUndefined();
    expect(json.some((m) => m.type === 'asr.final' && m.text === 'mock transcript')).toBe(true);
    expect(json.some((m) => m.type === 'turn.start' && m.turnId === 'turn-1')).toBe(true);
    expect(json.some((m) => m.type === 'audio.start' && m.kind === 'answer')).toBe(true);
    expect(binaryChunks).toBeGreaterThan(0);
    expect(json.some((m) => m.type === 'error')).toBe(false);

    client.send(JSON.stringify({ type: 'call.end' }));
    await waitFor('call.end', () => json.find((m) => m.type === 'call.end'));
    await waitFor('call disposed', () => (voiceService.activeCallCount === 0 ? true : undefined));
  });

  it('reattaches the same call after an unexpected drop, keeps the running turn, never replays audio, and disposes on call.end', async () => {
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();

    const voice = voiceSectionSchema.parse({
      enabled: true,
      reconnectGraceMs: 5000,
      // Fake runner emits raw taps only (no semantic events/digest); legacy pipeline.
      dialogue: { enabled: false },
      output: {
        filler: { enabled: false },
        speakQuestions: true,
        answerQuestionsByVoice: 'options',
      },
      stt: { provider: 'mock', model: 'mock-stt' },
      tts: { provider: 'mock', sampleRate: 24000 },
    });

    let active = false;
    let turnReq: VoiceTurnRequest | undefined;
    let finishTurn: (() => void) | undefined;
    const turnRunner: VoiceTurnRunner = {
      async startTurn(req: VoiceTurnRequest) {
        active = true;
        turnReq = req;
        const done = new Promise<void>((resolve) => {
          finishTurn = resolve;
        });
        await Promise.resolve();
        req.onEvent({ type: 'turn_start' });
        return { turnId: 'turn-long', done };
      },
      steer: () => true,
      abort: async () => {
        active = false;
        finishTurn?.();
      },
      isTurnActive: () => active,
    };

    const voiceService = new VoiceService({
      getConfig: () => ({ voice }) as never,
      logger: silentLogger as never,
      turnRunner,
    });

    app = Fastify({ logger: false });
    const db = {
      prepare: () => ({
        get: (sessionId: string) => (sessionId === 'sess-1' ? { project_id: 'proj-1' } : undefined),
      }),
    };
    const projectStore = {
      getById: (id: string) => (id === 'proj-1' ? { id, agent_id: 'a' } : undefined),
    };
    registerVoiceRoutes(app, {
      voiceService,
      getConfig: () => ({ voice }) as never,
      projectStore: projectStore as never,
      db: db as never,
      logger: silentLogger as never,
    });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(new URL(address).port);
    const baseUrl = `ws://127.0.0.1:${port}${VOICE_WS_PATH}?token=${TOKEN}&projectId=proj-1&sessionId=sess-1`;

    const connect = (url: string) => {
      const ws = new WebSocket(url);
      const json: Array<Record<string, unknown>> = [];
      let binaryChunks = 0;
      const errors: Error[] = [];
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          binaryChunks++;
          return;
        }
        try {
          json.push(JSON.parse(data.toString()) as Record<string, unknown>);
        } catch {
          /* ignore malformed */
        }
      });
      ws.on('error', (err) => errors.push(err));
      extraClients.push(ws);
      const opened = new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', (err) => reject(err));
      });
      return { ws, json, errors, opened, binaryCount: () => binaryChunks };
    };

    const first = connect(baseUrl);
    await first.opened;
    first.ws.send(
      JSON.stringify({
        type: 'call.start',
        protocol: 1,
        mode: 'cascade',
        inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
        outputFormat: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
      }),
    );
    const firstReady = await waitFor('first ready', () =>
      first.json.find((m) => m.type === 'ready'),
    );
    const callId = String(firstReady.callId);
    expect(callId).toBeTruthy();

    first.ws.send(JSON.stringify({ type: 'text', text: '开始' }));
    await waitFor('first turn', () => turnReq);
    turnReq!.onEvent({ type: 'text_delta', data: '第一段。' });
    await waitFor('first caption', () =>
      first.json.find((m) => m.type === 'caption' && String(m.text).includes('第一段')),
    );
    await waitFor('first audio', () => (first.binaryCount() > 0 ? true : undefined));
    const oldBinaryCount = first.binaryCount();

    // Unexpected socket drop: the call stays active during the grace window.
    first.ws.terminate();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(voiceService.activeCallCount).toBe(1);

    const second = connect(`${baseUrl}&callId=${encodeURIComponent(callId)}`);
    await second.opened;
    second.ws.send(
      JSON.stringify({
        type: 'call.start',
        protocol: 1,
        mode: 'cascade',
        inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
        outputFormat: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
        callId,
      }),
    );
    const secondReady = await waitFor('resumed ready', () =>
      second.json.find((m) => m.type === 'ready'),
    );
    expect(secondReady).toMatchObject({ callId, resumed: true });
    expect(typeof secondReady.state).toBe('string');
    await waitFor('resumed state', () =>
      second.json.find((m) => m.type === 'state' && m.state === secondReady.state),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(voiceService.activeCallCount).toBe(1);
    expect(second.errors).toHaveLength(0);
    expect(second.json.some((m) => m.type === 'error')).toBe(false);
    // No already-sent PCM was replayed to the new socket.
    expect(second.binaryCount()).toBe(0);

    // The running turn continues on the same call and streams new audio only.
    turnReq!.onEvent({ type: 'text_delta', data: '第二段。' });
    await waitFor('second caption', () =>
      second.json.find((m) => m.type === 'caption' && String(m.text).includes('第二段')),
    );
    // Close the answer run so the TtsQueue coalesced remainder is sent.
    turnReq!.onEvent({ type: 'done' });
    await waitFor('second audio', () => (second.binaryCount() > 0 ? true : undefined));
    expect(first.binaryCount()).toBe(oldBinaryCount);

    second.ws.send(JSON.stringify({ type: 'call.end' }));
    await waitFor('second call.end', () => second.json.find((m) => m.type === 'call.end'));
    await waitFor('call disposed', () => (voiceService.activeCallCount === 0 ? true : undefined));
    active = false;
    finishTurn?.();
  });

  it('disposes the call and aborts the turn when the reconnect grace expires', async () => {
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();

    const voice = voiceSectionSchema.parse({
      enabled: true,
      reconnectGraceMs: 40,
      onHangup: 'abort',
      // Fake runner emits raw taps only (no semantic events/digest); legacy pipeline.
      dialogue: { enabled: false },
      output: {
        filler: { enabled: false },
        speakQuestions: true,
        answerQuestionsByVoice: 'options',
      },
      stt: { provider: 'mock', model: 'mock-stt' },
      tts: { provider: 'mock', sampleRate: 24000 },
    });

    let active = false;
    let turnReq: VoiceTurnRequest | undefined;
    let aborted = false;
    const turnRunner: VoiceTurnRunner = {
      async startTurn(req: VoiceTurnRequest) {
        active = true;
        turnReq = req;
        const done = new Promise<void>(() => {});
        await Promise.resolve();
        req.onEvent({ type: 'turn_start' });
        return { turnId: 'turn-expiring', done };
      },
      steer: () => true,
      abort: async () => {
        active = false;
        aborted = true;
      },
      isTurnActive: () => active,
    };

    const voiceService = new VoiceService({
      getConfig: () => ({ voice }) as never,
      logger: silentLogger as never,
      turnRunner,
    });

    app = Fastify({ logger: false });
    const db = {
      prepare: () => ({
        get: (sessionId: string) => (sessionId === 'sess-1' ? { project_id: 'proj-1' } : undefined),
      }),
    };
    const projectStore = {
      getById: (id: string) => (id === 'proj-1' ? { id, agent_id: 'a' } : undefined),
    };
    registerVoiceRoutes(app, {
      voiceService,
      getConfig: () => ({ voice }) as never,
      projectStore: projectStore as never,
      db: db as never,
      logger: silentLogger as never,
    });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(new URL(address).port);
    const baseUrl = `ws://127.0.0.1:${port}${VOICE_WS_PATH}?token=${TOKEN}&projectId=proj-1&sessionId=sess-1`;

    const first = new WebSocket(baseUrl);
    extraClients.push(first);
    const json: Array<Record<string, unknown>> = [];
    first.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        json.push(JSON.parse(data.toString()) as Record<string, unknown>);
      } catch {
        /* ignore malformed */
      }
    });
    await new Promise<void>((resolve, reject) => {
      first.once('open', () => resolve());
      first.once('error', (err) => reject(err));
    });
    first.send(
      JSON.stringify({
        type: 'call.start',
        protocol: 1,
        mode: 'cascade',
        inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
        outputFormat: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
      }),
    );
    await waitFor('ready', () => json.find((m) => m.type === 'ready'));
    first.send(JSON.stringify({ type: 'text', text: '开始' }));
    await waitFor('turn', () => turnReq);

    first.terminate();
    await waitFor(
      'grace expiry disposal',
      () => (voiceService.activeCallCount === 0 && aborted ? true : undefined),
      3000,
    );
    expect(aborted).toBe(true);
    expect(voiceService.activeCallCount).toBe(0);
  });
});
