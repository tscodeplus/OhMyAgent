import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const { audio, readInfo, readBytes } = vi.hoisted(() => {
  const clip = Buffer.alloc(100, 9);
  const matches = (sessionId: string, turnId: string, role: string) =>
    sessionId === 's1' && turnId === 't1' && (role === 'user' || role === 'assistant');
  return {
    audio: clip,
    readInfo: vi.fn((sessionId: string, turnId: string, role: string) =>
      matches(sessionId, turnId, role)
        ? { url: '/api/voice/audio', role, durationMs: 500, sampleRate: 24000 }
        : undefined,
    ),
    readBytes: vi.fn((sessionId: string, turnId: string, role: string) =>
      matches(sessionId, turnId, role) ? clip : undefined,
    ),
  };
});

vi.mock('../../../src/voice/audio-history.js', () => ({
  voiceAudioHistory: { readInfo, readBytes, deleteSession: vi.fn() },
}));

import { registerVoiceRoutes } from '../../../src/app/webui/voice-routes.js';

let app: ReturnType<typeof Fastify> | undefined;

async function makeApp() {
  app = Fastify({ logger: false });
  registerVoiceRoutes(app, {
    getConfig: () => ({ voice: { enabled: false } }) as never,
    projectStore: { getById: () => undefined } as never,
    db: { prepare: () => ({ get: () => undefined }) } as never,
  });
  return app;
}

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined;
  }
  readInfo.mockClear();
  readBytes.mockClear();
});

describe('GET /api/voice/audio', () => {
  it('serves the clip with audio/wav and supports byte ranges', async () => {
    const server = await makeApp();
    const full = await server.inject({
      method: 'GET',
      url: '/api/voice/audio?sessionId=s1&turnId=t1&role=user',
    });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toContain('audio/wav');
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(Buffer.from(full.rawPayload).equals(audio)).toBe(true);

    const ranged = await server.inject({
      method: 'GET',
      url: '/api/voice/audio?sessionId=s1&turnId=t1&role=assistant',
      headers: { range: 'bytes=10-19' },
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers['content-range']).toBe('bytes 10-19/100');
    expect(Buffer.from(ranged.rawPayload).equals(audio.subarray(10, 20))).toBe(true);

    const badRange = await server.inject({
      method: 'GET',
      url: '/api/voice/audio?sessionId=s1&turnId=t1&role=user',
      headers: { range: 'bytes=200-300' },
    });
    expect(badRange.statusCode).toBe(416);
  });

  it('rejects invalid references and missing clips', async () => {
    const server = await makeApp();
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/voice/audio?sessionId=s1&turnId=t1&role=system',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/voice/audio?sessionId=missing&turnId=t1&role=user',
        })
      ).statusCode,
    ).toBe(404);
  });
});
