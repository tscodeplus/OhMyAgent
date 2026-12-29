import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import { migrateV49 } from '../../src/memory/migration-v49.js';
import { registerVoiceRoutes } from '../../src/app/webui/voice-routes.js';
import { encodeWavPcm16 } from '../../src/voice/audio-history.js';
import { VoiceprintStore, type VoiceprintJson } from '../../src/voice/voiceprint/index.js';
import type { VoiceServiceLogger } from '../../src/voice/service.js';

const silentLogger: VoiceServiceLogger = {
  warn: vi.fn(),
  info: vi.fn(),
} as unknown as VoiceServiceLogger;

const FAKE_PRINT: VoiceprintJson = {
  alkove: 'voiceprint',
  model: 'alkove-timbre-1@test',
  source: 'raw',
  centers: [{ embedding: [0.1, 0.2, 0.3], id: [0.4, 0.5], seconds: 3 }],
};

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

function validWav(seconds = 3): Buffer {
  const samples = new Int16Array(seconds * 16000);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 180 * i) / 16000) * 8000);
  }
  return Buffer.from(encodeWavPcm16(Buffer.from(samples.buffer), 16000));
}

async function makeServer() {
  const db = new Database(':memory:');
  migrateV49(db);
  closers.push(() => db.close());
  const store = new VoiceprintStore(db);
  const embedder = vi.fn(async (_pcm: Buffer, _sr: number) => ({
    print: FAKE_PRINT,
    seconds: 3,
  }));
  const state: any = {
    voice: {
      enabled: true,
      stt: { provider: 'mock' },
      tts: { provider: 'mock' },
      isolation: { enabled: true, location: 'server', provider: 'alkove', voiceprint: true },
    },
  };
  const app = Fastify({ logger: false });
  registerVoiceRoutes(app, {
    getConfig: () => state,
    projectStore: { getById: () => undefined } as never,
    db,
    voiceprintStore: store,
    voiceprintEmbedder: embedder,
    logger: silentLogger,
  });
  closers.push(() => {
    void app.close().catch(() => undefined);
  });
  return { app, store, embedder, state };
}

describe('/api/voice/voiceprint enrollment routes', () => {
  it('reports missing → enrolled → missing with metadata only (never embedding)', async () => {
    const { app, embedder, state } = await makeServer();

    const initial = await app.inject({ method: 'GET', url: '/api/voice/voiceprint' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ supported: true, enrolled: false });

    const statusMissing = await app.inject({ method: 'GET', url: '/api/voice/status' });
    expect(statusMissing.json().capabilities.voiceprint).toBe('missing');
    expect(statusMissing.json().capabilities.voiceprintVerify).toBe(true);

    const wav = validWav(3);
    const enrolled = await app.inject({
      method: 'POST',
      url: '/api/voice/voiceprint/enroll',
      payload: { audioBase64: wav.toString('base64'), format: 'wav', name: 'me' },
    });
    expect(enrolled.statusCode).toBe(200);
    expect(enrolled.json()).toMatchObject({
      supported: true,
      enrolled: true,
      profile: { id: 'owner', name: 'me', seconds: 3, model: 'alkove-timbre-1@test' },
    });
    expect(JSON.stringify(enrolled.json())).not.toContain('embedding');
    expect(embedder).toHaveBeenCalledTimes(1);
    expect(embedder.mock.calls[0]![1]).toBe(16000);

    const statusEnrolled = await app.inject({ method: 'GET', url: '/api/voice/status' });
    expect(statusEnrolled.json().capabilities.voiceprint).toBe('enrolled');
    expect(statusEnrolled.json().capabilities.voiceprintVerify).toBe(true);

    // Turning the switch off advertises off without deleting the enrolled print.
    state.voice.isolation.voiceprint = false;
    const statusOff = await app.inject({ method: 'GET', url: '/api/voice/status' });
    expect(statusOff.json().capabilities.voiceprint).toBe('off');
    expect(statusOff.json().capabilities.voiceprintVerify).toBe(false);
    state.voice.isolation.voiceprint = true;

    const listed = await app.inject({ method: 'GET', url: '/api/voice/voiceprint' });
    expect(listed.json()).toMatchObject({ enrolled: true, profile: { seconds: 3 } });
    expect(JSON.stringify(listed.json())).not.toContain('centers');

    const deleted = await app.inject({ method: 'DELETE', url: '/api/voice/voiceprint' });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ supported: true, enrolled: false });
  });

  it('enrolls and clears a separate whisper voiceprint via ?kind=whisper', async () => {
    const { app } = await makeServer();
    const wav = validWav(3);
    const enrolled = await app.inject({
      method: 'POST',
      url: '/api/voice/voiceprint/enroll',
      payload: { audioBase64: wav.toString('base64'), format: 'wav', kind: 'whisper' },
    });
    expect(enrolled.statusCode).toBe(200);
    expect(enrolled.json()).toMatchObject({
      enrolled: true,
      profile: { id: 'owner-whisper' },
    });
    expect(JSON.stringify(enrolled.json())).not.toContain('embedding');

    // The normal owner slot stays empty.
    const normal = await app.inject({ method: 'GET', url: '/api/voice/voiceprint' });
    expect(normal.json()).toEqual({ supported: true, enrolled: false });
    const whisper = await app.inject({ method: 'GET', url: '/api/voice/voiceprint?kind=whisper' });
    expect(whisper.json()).toMatchObject({ enrolled: true, profile: { id: 'owner-whisper' } });

    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/voice/voiceprint?kind=whisper',
    });
    expect(deleted.json()).toEqual({ supported: true, enrolled: false });
    const normalAfter = await app.inject({ method: 'GET', url: '/api/voice/voiceprint' });
    expect(normalAfter.json()).toEqual({ supported: true, enrolled: false });
  });

  it('validates the payload and maps an embedding failure to 503', async () => {
    const { app, embedder } = await makeServer();

    const missing = await app.inject({
      method: 'POST',
      url: '/api/voice/voiceprint/enroll',
      payload: {},
    });
    expect(missing.statusCode).toBe(400);

    const wrongFormat = await app.inject({
      method: 'POST',
      url: '/api/voice/voiceprint/enroll',
      payload: { audioBase64: Buffer.from('not audio').toString('base64'), format: 'wav' },
    });
    expect(wrongFormat.statusCode).toBe(400);
    expect(wrongFormat.json().error).toBe('invalid_audio');

    const shortWav = validWav(1).subarray(0, 44 + 16000 * 2);
    const tooShort = await app.inject({
      method: 'POST',
      url: '/api/voice/voiceprint/enroll',
      payload: { audioBase64: shortWav.toString('base64'), format: 'wav' },
    });
    expect(tooShort.statusCode).toBe(400);
    expect(tooShort.json().message).toMatch(/too short/);

    const badRate = await app.inject({
      method: 'POST',
      url: '/api/voice/voiceprint/enroll',
      payload: {
        audioBase64: Buffer.alloc(64000, 0).toString('base64'),
        format: 'pcm_s16le',
        sampleRate: 'not-a-number',
      },
    });
    expect(badRate.statusCode).toBe(400);
    expect(badRate.json().error).toBe('invalid_audio');

    embedder.mockRejectedValueOnce(new Error('model failed'));
    const failed = await app.inject({
      method: 'POST',
      url: '/api/voice/voiceprint/enroll',
      payload: { audioBase64: validWav(2).toString('base64'), format: 'wav' },
    });
    expect(failed.statusCode).toBe(503);
    expect(failed.json().error).toBe('voiceprint_unavailable');
  });
});
