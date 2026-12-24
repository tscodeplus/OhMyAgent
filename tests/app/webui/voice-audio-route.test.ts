import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { VoiceAudioHistoryStore, encodeWavPcm16 } from '../../../src/voice/audio-history.js';
import { registerVoiceRoutes } from '../../../src/app/webui/voice-routes.js';

let app: ReturnType<typeof Fastify> | undefined;
let dir: string;
let store: VoiceAudioHistoryStore;
let clip: Buffer;

const pcm = Buffer.alloc(100, 9);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oma-voice-audio-route-'));
  store = new VoiceAudioHistoryStore(() => dir);
  await store.save({
    sessionId: 's1',
    turnId: 't1',
    role: 'user',
    pcm16le: pcm,
    sampleRate: 16000,
  });
  await store.save({
    sessionId: 's1',
    turnId: 't1',
    role: 'assistant',
    pcm16le: pcm,
    sampleRate: 24000,
  });
  clip = encodeWavPcm16(pcm, 16000, 1);
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined;
  }
  rmSync(dir, { recursive: true, force: true });
});

async function makeApp() {
  app = Fastify({ logger: false });
  registerVoiceRoutes(app, {
    getConfig: () => ({ voice: { enabled: false } }) as never,
    projectStore: { getById: () => undefined } as never,
    db: { prepare: () => ({ get: () => undefined }) } as never,
    audioHistory: store,
  });
  return app;
}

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
    expect(full.headers['content-length']).toBe(String(clip.length));
    expect(Buffer.from(full.rawPayload).equals(clip)).toBe(true);

    const ranged = await server.inject({
      method: 'GET',
      url: '/api/voice/audio?sessionId=s1&turnId=t1&role=assistant',
      headers: { range: 'bytes=10-19' },
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers['content-range']).toBe(`bytes 10-19/${clip.length}`);
    expect(ranged.headers['content-length']).toBe('10');
    expect(Buffer.from(ranged.rawPayload).equals(clip.subarray(10, 20))).toBe(true);

    // Suffix range: last 8 bytes.
    const suffix = await server.inject({
      method: 'GET',
      url: '/api/voice/audio?sessionId=s1&turnId=t1&role=user',
      headers: { range: 'bytes=-8' },
    });
    expect(suffix.statusCode).toBe(206);
    expect(suffix.headers['content-range']).toBe(
      `bytes ${clip.length - 8}-${clip.length - 1}/${clip.length}`,
    );
    expect(Buffer.from(suffix.rawPayload).equals(clip.subarray(clip.length - 8))).toBe(true);

    const badRange = await server.inject({
      method: 'GET',
      url: '/api/voice/audio?sessionId=s1&turnId=t1&role=user',
      headers: { range: 'bytes=2000-3000' },
    });
    expect(badRange.statusCode).toBe(416);
    expect(badRange.headers['content-range']).toBe(`bytes */${clip.length}`);

    const malformedRange = await server.inject({
      method: 'GET',
      url: '/api/voice/audio?sessionId=s1&turnId=t1&role=user',
      headers: { range: 'bytes=abc-def' },
    });
    expect(malformedRange.statusCode).toBe(416);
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
