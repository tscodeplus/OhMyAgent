import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeWavPcm16, VoiceAudioHistoryStore } from '../../src/voice/audio-history.js';

const dirs: string[] = [];

function makeStore(): { store: VoiceAudioHistoryStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'oma-voice-audio-'));
  dirs.push(dir);
  return { store: new VoiceAudioHistoryStore(() => dir), dir };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('voice audio history store', () => {
  it('encodes PCM16LE mono into a standard WAV header', () => {
    const pcm = Buffer.alloc(32000, 1); // 1 second at 16 kHz mono 16-bit
    const wav = encodeWavPcm16(pcm, 16000, 1);
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.subarray(8, 12).toString()).toBe('WAVE');
    expect(wav.length).toBe(44 + pcm.length);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt32LE(40)).toBe(pcm.length);
  });

  it('saves, resolves and deletes clips by hashed session/turn ids', async () => {
    const { store, dir } = makeStore();
    const pcm = Buffer.alloc(48000, 2); // 1 second at 24 kHz
    await store.save({
      sessionId: 'session / with spaces',
      turnId: 'voice-call-1-utt-1',
      role: 'assistant',
      pcm16le: pcm,
      sampleRate: 24000,
    });

    const info = await store.readInfoAsync(
      'session / with spaces',
      'voice-call-1-utt-1',
      'assistant',
    );
    expect(info).toMatchObject({
      role: 'assistant',
      durationMs: 1000,
      sampleRate: 24000,
    });
    expect(info?.url).toContain('/api/voice/audio?');
    expect(info?.url).toContain('role=assistant');
    expect(info?.url).not.toContain('session%20');
    expect(
      await store.readInfoAsync('session / with spaces', 'voice-call-1-utt-1', 'user'),
    ).toBeUndefined();
    // Saved info is cached for synchronous projections without filesystem I/O.
    expect(
      store.peekInfo('session / with spaces', 'voice-call-1-utt-1', 'assistant'),
    ).toMatchObject({ role: 'assistant', durationMs: 1000 });

    const clip = await store.probeAudio('session / with spaces', 'voice-call-1-utt-1', 'assistant');
    expect(clip?.size).toBe(44 + pcm.length);
    expect(clip?.path).toBe(
      store.filePath('session / with spaces', 'voice-call-1-utt-1', 'assistant'),
    );
    // Hashed directory + hashed filename — no raw ids leak into the disk tree.
    expect(store.filePath('session / with spaces', 'voice-call-1-utt-1', 'assistant')).toContain(
      dir,
    );
    expect(
      store.filePath('session / with spaces', 'voice-call-1-utt-1', 'assistant'),
    ).not.toContain('session');

    store.deleteSession('session / with spaces');
    expect(
      await store.readInfoAsync('session / with spaces', 'voice-call-1-utt-1', 'assistant'),
    ).toBeUndefined();
    expect(
      store.peekInfo('session / with spaces', 'voice-call-1-utt-1', 'assistant'),
    ).toBeUndefined();
    expect(existsSync(dir)).toBe(true);
  });

  it('reads persisted clips after cache loss (fresh store instance)', async () => {
    const { store, dir } = makeStore();
    const pcm = Buffer.alloc(3200, 4); // 100 ms at 16 kHz mono 16-bit
    await store.save({
      sessionId: 's-cold',
      turnId: 't-cold',
      role: 'user',
      pcm16le: pcm,
      sampleRate: 16000,
    });

    const fresh = new VoiceAudioHistoryStore(() => dir);
    expect(fresh.peekInfo('s-cold', 't-cold', 'user')).toBeUndefined();
    const info = await fresh.readInfoAsync('s-cold', 't-cold', 'user');
    expect(info).toMatchObject({ role: 'user', durationMs: 100, sampleRate: 16000 });
    expect(fresh.peekInfo('s-cold', 't-cold', 'user')).toMatchObject({ durationMs: 100 });
    expect((await fresh.probeAudio('s-cold', 't-cold', 'user'))?.size).toBe(44 + pcm.length);
  });

  it('ignores empty or partial-frame clips', async () => {
    const { store } = makeStore();
    await store.save({
      sessionId: 's',
      turnId: 't',
      role: 'user',
      pcm16le: Buffer.alloc(1),
      sampleRate: 16000,
    });
    expect(await store.readInfoAsync('s', 't', 'user')).toBeUndefined();
    expect(await store.probeAudio('s', 't', 'user')).toBeUndefined();
  });
});
