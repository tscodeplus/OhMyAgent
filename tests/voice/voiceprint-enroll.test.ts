import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { migrateV49 } from '../../src/memory/migration-v49.js';
import {
  decodeEnrollmentAudio,
  float32ToPcm16le,
  VoiceprintStore,
  type VoiceprintJson,
} from '../../src/voice/voiceprint/index.js';

function makeWav(samples: Float32Array, sampleRate: number, channels = 1): Buffer {
  const pcm = float32ToPcm16le(samples);
  const dataBytes = pcm.length * channels;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2 * channels, 28);
  buffer.writeUInt16LE(2 * channels, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);
  if (channels === 1) {
    pcm.copy(buffer, 44);
  } else {
    for (let i = 0; i < samples.length; i++) {
      for (let ch = 0; ch < channels; ch++) {
        buffer.writeInt16LE(pcm.readInt16LE(i * 2), 44 + (i * channels + ch) * 2);
      }
    }
  }
  return buffer;
}

function tone(seconds: number, rate = 16000, freq = 180): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.sin((2 * Math.PI * freq * i) / rate) * 0.2;
  }
  return out;
}

function fakePrint(overrides: Partial<VoiceprintJson> = {}): VoiceprintJson {
  return {
    alkove: 'voiceprint',
    model: 'alkove-timbre-1@test',
    source: 'raw',
    centers: [{ embedding: [0.1, 0.2, 0.3], id: [0.4, 0.5], seconds: 6 }],
    ...overrides,
  };
}

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

function makeStore(): VoiceprintStore {
  const db = new Database(':memory:');
  migrateV49(db);
  closers.push(() => db.close());
  return new VoiceprintStore(db);
}

describe('voiceprint enrollment audio decoding', () => {
  it('decodes a 44.1 kHz WAV to 16 kHz mono PCM with the right duration', () => {
    const decoded = decodeEnrollmentAudio({
      format: 'wav',
      buffer: makeWav(tone(3, 44100), 44100),
    });
    expect(decoded.sampleRate).toBe(16000);
    expect(decoded.durationMs).toBe(3000);
    expect(decoded.pcm16le.length).toBe(3 * 16000 * 2);
  });

  it('downmixes stereo WAV and accepts raw PCM16 with an explicit sample rate', () => {
    const stereo = decodeEnrollmentAudio({
      format: 'wav',
      buffer: makeWav(tone(2, 16000), 16000, 2),
    });
    expect(stereo.durationMs).toBe(2000);
    expect(stereo.pcm16le.length).toBe(2 * 16000 * 2);

    const raw = decodeEnrollmentAudio({
      format: 'pcm_s16le',
      sampleRate: 24000,
      buffer: float32ToPcm16le(tone(2, 24000)),
    });
    expect(raw.sampleRate).toBe(16000);
    expect(raw.durationMs).toBe(2000);
  });

  it('rejects short, empty, non-PCM and oversized inputs', () => {
    expect(() =>
      decodeEnrollmentAudio({ format: 'wav', buffer: makeWav(tone(0.8), 16000) }),
    ).toThrow(/too short/);
    expect(() => decodeEnrollmentAudio({ format: 'wav', buffer: Buffer.alloc(0) })).toThrow();
    expect(() => decodeEnrollmentAudio({ format: 'mp3', buffer: Buffer.alloc(100) })).toThrow(
      /Unsupported enrollment audio format/,
    );
    const bad = makeWav(tone(2), 16000);
    bad.writeUInt16LE(3, 20); // IEEE float WAV format
    expect(() => decodeEnrollmentAudio({ format: 'wav', buffer: bad })).toThrow(/Unsupported WAV/);
  });
});

describe('VoiceprintStore', () => {
  it('persists, reports metadata without embedding, and clears the active profile', () => {
    const store = makeStore();
    expect(store.getStatus()).toEqual({ supported: true, enrolled: false });

    const saved = store.save({ print: fakePrint(), seconds: 6.2, name: 'me' });
    expect(saved).toMatchObject({ id: 'owner', name: 'me', seconds: 6.2 });
    expect(saved.createdAt).toBeGreaterThan(0);

    const status = store.getStatus();
    expect(status).toEqual({
      supported: true,
      enrolled: true,
      profile: {
        id: 'owner',
        name: 'me',
        model: 'alkove-timbre-1@test',
        source: 'raw',
        seconds: 6.2,
        createdAt: saved.createdAt,
        updatedAt: saved.updatedAt,
      },
    });
    expect(JSON.stringify(status)).not.toContain('embedding');

    const updated = store.save({ print: fakePrint({ model: 'alkove-timbre-1@new' }) });
    expect(updated.createdAt).toBe(saved.createdAt);
    expect(updated.model).toBe('alkove-timbre-1@new');
    expect(updated.name).toBe('owner');

    expect(store.clear()).toBe(true);
    expect(store.getStatus().enrolled).toBe(false);
    expect(store.clear()).toBe(false);
  });

  it('stores an independent whisper profile without touching the owner profile', () => {
    const store = makeStore();
    const normal = store.save({ print: fakePrint(), seconds: 6 });
    const whisper = store.save({
      id: 'owner-whisper',
      print: fakePrint({ model: 'alkove-timbre-whisper@test' }),
      seconds: 5,
    });
    expect(whisper.id).toBe('owner-whisper');
    expect(whisper.name).toBe('owner-whisper');
    expect(store.getActive()?.id).toBe('owner');
    expect(store.getWhisper()?.model).toBe('alkove-timbre-whisper@test');
    expect(store.getStatus('owner-whisper').enrolled).toBe(true);
    expect(store.getStatus().profile?.id).toBe('owner');
    expect(store.getStatus().profile?.seconds).toBe(normal.seconds);

    expect(store.clear('owner-whisper')).toBe(true);
    expect(store.getWhisper()).toBeUndefined();
    expect(store.getActive()?.id).toBe('owner');
    expect(store.clear()).toBe(true);
  });

  it('treats a corrupt or foreign voiceprint row as unenrolled', () => {
    const db = new Database(':memory:');
    migrateV49(db);
    closers.push(() => db.close());
    const store = new VoiceprintStore(db);
    store.save({ print: fakePrint() });
    db.prepare("UPDATE voiceprint_profiles SET print_json = ? WHERE id = 'owner'").run(
      JSON.stringify({ alkove: 'voiceprint', model: 'x', source: 'raw', centers: [] }),
    );
    expect(store.getActive()).toBeUndefined();
    expect(store.getStatus().enrolled).toBe(false);
  });
});
