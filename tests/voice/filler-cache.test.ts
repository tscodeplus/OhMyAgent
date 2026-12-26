import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dataPath } from '../../src/shared/agent-home.js';
import {
  DEFAULT_MAX_FILLER_CLIP_BYTES,
  FillerAudioCache,
  fillerClipCacheKey,
  isValidFillerPcm,
  type FillerClipKey,
} from '../../src/voice/filler-cache.js';

const KEY: FillerClipKey = {
  provider: 'dashscope',
  model: 'cosyvoice-v2',
  voice: 'longxiaochun_v2',
  text: '嗯，我想一下',
  format: 'pcm_s16le',
  sampleRate: 24000,
};

const PCM = Buffer.from([0x01, 0x02, 0x03, 0x04]);

describe('filler audio persistent cache', () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(tmpdir(), 'ohmyagent-filler-cache-'));
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  it('defaults to data/voice-fillers and accepts an injected base dir', () => {
    expect(new FillerAudioCache().baseDir).toBe(dataPath('voice-fillers'));
    expect(new FillerAudioCache({ baseDir }).baseDir).toBe(baseDir);
  });

  it('includes provider, model, voice, text, format and sampleRate in a hashed filename', () => {
    const cache = new FillerAudioCache({ baseDir });
    const baseKey = cache.cacheKey(KEY);
    expect(baseKey).toMatch(/^[a-f0-9]{64}$/);
    expect(fillerClipCacheKey(KEY)).toBe(baseKey);
    expect(path.basename(cache.filePath(KEY))).toBe(`${baseKey}.pcm`);
    expect(path.dirname(cache.filePath(KEY))).toBe(baseDir);

    const variants: FillerClipKey[] = [
      { ...KEY, provider: 'qwen' },
      { ...KEY, model: 'cosyvoice-v3' },
      { ...KEY, voice: 'longxiaochun_v3' },
      { ...KEY, text: '我看一下' },
      { ...KEY, format: 'pcm_f32le' },
      { ...KEY, sampleRate: 16000 },
    ];
    for (const variant of variants) {
      expect(cache.cacheKey(variant)).not.toBe(baseKey);
    }
    // Omitted optional fields normalize to empty strings.
    expect(cache.cacheKey({ ...KEY, model: undefined, voice: undefined })).toBe(
      cache.cacheKey({ ...KEY, model: '', voice: '' }),
    );
  });

  it('stores and reloads a validated clip across cache instances with no temp leftovers', () => {
    const cache = new FillerAudioCache({ baseDir });
    expect(cache.store(KEY, PCM)).toBe(true);

    const filePath = cache.filePath(KEY);
    expect(readFileSync(filePath).equals(PCM)).toBe(true);
    expect(readdirSync(baseDir)).toEqual([path.basename(filePath)]);

    const restarted = new FillerAudioCache({ baseDir });
    const loaded = restarted.load(KEY);
    expect(loaded?.equals(PCM)).toBe(true);
  });

  it('rejects empty, odd-length and oversized PCM on write', () => {
    const cache = new FillerAudioCache({ baseDir, maxClipBytes: 4 });
    expect(isValidFillerPcm(Buffer.alloc(0))).toBe(false);
    expect(isValidFillerPcm(Buffer.from([1, 2, 3]))).toBe(false);
    expect(isValidFillerPcm(PCM, 4)).toBe(true);
    expect(isValidFillerPcm(Buffer.alloc(6), 4)).toBe(false);
    expect(DEFAULT_MAX_FILLER_CLIP_BYTES).toBeGreaterThan(4);

    expect(cache.store(KEY, Buffer.alloc(0))).toBe(false);
    expect(cache.store(KEY, Buffer.from([1, 2, 3]))).toBe(false);
    expect(cache.store(KEY, Buffer.alloc(6))).toBe(false);
    expect(existsSync(cache.filePath(KEY))).toBe(false);
    expect(readdirSync(baseDir)).toEqual([]);
  });

  it('removes corrupt entries instead of returning them', () => {
    const cache = new FillerAudioCache({ baseDir, maxClipBytes: 4 });
    const filePath = cache.filePath(KEY);

    writeFileSync(filePath, Buffer.alloc(0));
    expect(cache.load(KEY)).toBeUndefined();
    expect(existsSync(filePath)).toBe(false);

    writeFileSync(filePath, Buffer.from([1, 2, 3]));
    expect(cache.load(KEY)).toBeUndefined();
    expect(existsSync(filePath)).toBe(false);

    writeFileSync(filePath, Buffer.alloc(6, 0x33));
    expect(cache.load(KEY)).toBeUndefined();
    expect(existsSync(filePath)).toBe(false);
  });

  it('ignores a non-file entry at the cache path', () => {
    const cache = new FillerAudioCache({ baseDir });
    const filePath = cache.filePath(KEY);
    mkdirSync(filePath);
    expect(cache.load(KEY)).toBeUndefined();
    expect(statSync(filePath).isDirectory()).toBe(true);
  });

  it('never throws or leaves temp files when writes or reads fail', () => {
    const blocker = path.join(baseDir, 'not-a-directory');
    writeFileSync(blocker, 'block');
    const cache = new FillerAudioCache({ baseDir: blocker });
    expect(cache.load(KEY)).toBeUndefined();
    expect(cache.store(KEY, PCM)).toBe(false);

    const renameCache = new FillerAudioCache({ baseDir });
    const dest = renameCache.filePath(KEY);
    mkdirSync(dest);
    expect(renameCache.store(KEY, PCM)).toBe(false);
    expect(readdirSync(baseDir).some((name) => name.endsWith('.tmp'))).toBe(false);
    expect(statSync(dest).isDirectory()).toBe(true);
  });

  it('misses for every key dimension change while the original entry stays readable', () => {
    const cache = new FillerAudioCache({ baseDir });
    expect(cache.store(KEY, PCM)).toBe(true);
    expect(cache.load({ ...KEY, provider: 'qwen' })).toBeUndefined();
    expect(cache.load({ ...KEY, model: 'other' })).toBeUndefined();
    expect(cache.load({ ...KEY, voice: 'other' })).toBeUndefined();
    expect(cache.load({ ...KEY, text: '我看一下' })).toBeUndefined();
    expect(cache.load({ ...KEY, format: 'pcm_f32le' })).toBeUndefined();
    expect(cache.load({ ...KEY, sampleRate: 16000 })).toBeUndefined();
    expect(cache.load(KEY)?.equals(PCM)).toBe(true);
  });

  it('loads and validates clips asynchronously with the same corrupt cleanup', async () => {
    const cache = new FillerAudioCache({ baseDir, maxClipBytes: 4 });
    expect(await cache.loadAsync(KEY)).toBeUndefined();
    expect(cache.store(KEY, PCM)).toBe(true);
    expect((await cache.loadAsync(KEY))?.equals(PCM)).toBe(true);

    const corrupt = { ...KEY, text: '坏文件' };
    const corruptPath = cache.filePath(corrupt);
    writeFileSync(corruptPath, Buffer.from([1, 2, 3]));
    expect(await cache.loadAsync(corrupt)).toBeUndefined();
    expect(existsSync(corruptPath)).toBe(false);

    const empty = { ...KEY, text: '空文件' };
    writeFileSync(cache.filePath(empty), Buffer.alloc(0));
    expect(await cache.loadAsync(empty)).toBeUndefined();
    expect(existsSync(cache.filePath(empty))).toBe(false);

    const oversized = { ...KEY, text: '超大' };
    writeFileSync(cache.filePath(oversized), Buffer.alloc(6, 1));
    expect(await cache.loadAsync(oversized)).toBeUndefined();
    expect(existsSync(cache.filePath(oversized))).toBe(false);
  });

  it('loadManyAsync keeps dedupe/bounds and skips missing or corrupt clips', async () => {
    const cache = new FillerAudioCache({ baseDir, maxClipBytes: 4 });
    const inputs = ['一', '二', '三'].map((text) => ({ ...KEY, text }));
    expect(cache.store(inputs[0]!, PCM)).toBe(true);
    expect(cache.store(inputs[2]!, PCM)).toBe(true);
    writeFileSync(cache.filePath(inputs[2]!), Buffer.alloc(6, 2));

    const loaded = await cache.loadManyAsync([inputs[0]!, inputs[0]!, inputs[1]!, inputs[2]!]);
    expect(loaded.map((entry) => entry.input.text)).toEqual(['一']);
    expect(existsSync(cache.filePath(inputs[2]!))).toBe(false);
    expect(await cache.loadManyAsync([inputs[0]!, inputs[2]!], 1)).toHaveLength(1);
  });

  it('loadAsync never throws on a non-file entry or an unreadable base path', async () => {
    const cache = new FillerAudioCache({ baseDir });
    const filePath = cache.filePath(KEY);
    mkdirSync(filePath);
    expect(await cache.loadAsync(KEY)).toBeUndefined();
    expect(statSync(filePath).isDirectory()).toBe(true);

    const blocker = path.join(baseDir, 'not-a-directory');
    writeFileSync(blocker, 'block');
    const blocked = new FillerAudioCache({ baseDir: blocker });
    expect(await blocked.loadAsync(KEY)).toBeUndefined();
  });
});
