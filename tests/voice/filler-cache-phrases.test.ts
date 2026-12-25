import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FillerAudioCache,
  MAX_FILLER_PHRASES_PER_KEY,
  type FillerClipKey,
} from '../../src/voice/filler-cache.js';

const BASE_KEY: Omit<FillerClipKey, 'text'> = {
  provider: 'dashscope',
  model: 'cosyvoice-v2',
  voice: 'longxiaochun_v2',
  format: 'pcm_s16le',
  sampleRate: 24000,
};

function phraseKey(text: string): FillerClipKey {
  return { ...BASE_KEY, text };
}

function pcmFor(text: string): Buffer {
  // Distinct, valid even-length PCM per phrase.
  const bytes = Buffer.from(text, 'utf8');
  return bytes.length % 2 === 0 ? bytes : Buffer.concat([bytes, Buffer.from([0])]);
}

describe('filler audio cache multiple phrases per key', () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(tmpdir(), 'ohmyagent-filler-phrases-'));
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  it('stores and reloads every catalog phrase under distinct hashed files without temp leftovers', () => {
    const cache = new FillerAudioCache({ baseDir });
    const phrases = ['嗯，我想一下', '我看一下', '嗯，稍等'];
    const inputs = phrases.map(phraseKey);
    const entries = inputs.map((input) => ({ input, pcm: pcmFor(input.text) }));

    expect(cache.storeMany(entries)).toBe(phrases.length);
    expect(readdirSync(baseDir).filter((name) => name.endsWith('.pcm'))).toHaveLength(3);
    expect(readdirSync(baseDir).some((name) => name.endsWith('.tmp'))).toBe(false);

    const loaded = cache.loadMany(inputs);
    expect(loaded.map((entry) => entry.input.text)).toEqual(phrases);
    expect(new Set(loaded.map((entry) => entry.cacheKey)).size).toBe(3);
    for (const entry of loaded) {
      expect(entry.pcm.equals(pcmFor(entry.input.text))).toBe(true);
      expect(readFileSync(cache.filePath(entry.input)).equals(entry.pcm)).toBe(true);
    }
  });

  it('bounds phrase operations to the per-key ceiling and dedupes repeated inputs', () => {
    const cache = new FillerAudioCache({ baseDir });
    const inputs = Array.from({ length: MAX_FILLER_PHRASES_PER_KEY + 2 }, (_, i) =>
      phraseKey(`phrase-${i}`),
    );
    const entries = inputs.map((input) => ({ input, pcm: pcmFor(input.text) }));

    expect(cache.storeMany(entries)).toBe(MAX_FILLER_PHRASES_PER_KEY);
    expect(existsSync(cache.filePath(inputs[MAX_FILLER_PHRASES_PER_KEY]!))).toBe(false);

    const loaded = cache.loadMany([inputs[0]!, inputs[0]!, ...inputs.slice(1)]);
    expect(loaded.map((entry) => entry.input.text)).toEqual(
      inputs.slice(0, MAX_FILLER_PHRASES_PER_KEY).map((input) => input.text),
    );
    expect(cache.loadMany([inputs[0]!, inputs[1]!, ...inputs.slice(1)], 1)).toHaveLength(1);

    const boundedCache = new FillerAudioCache({ baseDir: path.join(baseDir, 'bounded') });
    expect(boundedCache.storeMany(entries, 2)).toBe(2);
    expect(readdirSync(path.join(baseDir, 'bounded'))).toHaveLength(2);
  });

  it('skips missing or corrupt phrases while loading the bounded phrase set', () => {
    const cache = new FillerAudioCache({ baseDir });
    const inputs = ['一', '二', '三'].map(phraseKey);
    expect(cache.store(inputs[0]!, pcmFor(inputs[0]!.text))).toBe(true);
    expect(cache.store(inputs[2]!, pcmFor(inputs[2]!.text))).toBe(true);
    writeFileSync(cache.filePath(inputs[2]!), Buffer.from([1, 2, 3])); // odd-length corrupt

    const loaded = cache.loadMany(inputs);
    expect(loaded.map((entry) => entry.input.text)).toEqual(['一']);
    expect(existsSync(cache.filePath(inputs[2]!))).toBe(false);
  });
});
