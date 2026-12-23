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

  afterEach(async () => {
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
  });
});
