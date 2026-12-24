/**
 * Persistent PCM16 cache for fixed filler phrases.
 *
 * Filler clips are expensive to synthesize (a TTS handshake per clip) and the
 * phrase set is fixed (see `FILLER_CATALOG` / `selectFiller`), so synthesizing
 * a clip once can serve later calls and restarts. Entries live under
 * `<agent data>/voice-fillers/` as `<sha256>.pcm`; the hash covers every input
 * that can change the rendered audio (provider, model, effective voice, text,
 * format and sample rate), so config/voice changes miss instead of serving a
 * stale speaker.
 *
 * This module only stores raw PCM16LE; callers decide which phrases are
 * eligible (the voice session never passes answer or user audio here).
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataPath } from '../shared/agent-home.js';
import type { VoiceLogger } from './types.js';

export const FILLER_PCM_FORMAT = 'pcm_s16le';

/** Hard ceiling for one filler clip; far above any catalog phrase. */
export const DEFAULT_MAX_FILLER_CLIP_BYTES = 2 * 1024 * 1024;

export interface FillerClipKey {
  /** Configured TTS provider id. */
  provider: string;
  /** Configured TTS model (empty when the provider has no model knob). */
  model?: string;
  /** Effective voice: `call.start.voice` override or configured `voice.tts.voice`. */
  voice?: string;
  /** Filler phrase text (from `FILLER_CATALOG`). */
  text: string;
  /** PCM encoding; defaults to `pcm_s16le`. */
  format?: string;
  sampleRate: number;
}

export interface FillerAudioCacheOptions {
  /** Override directory; defaults to `dataPath('voice-fillers')`. */
  baseDir?: string;
  /** Override max clip size in bytes (mostly for tests). */
  maxClipBytes?: number;
  logger?: VoiceLogger;
}

/** Non-empty, whole-sample (even byte length) PCM16 within the size bound. */
export function isValidFillerPcm(
  pcm: Buffer,
  maxClipBytes: number = DEFAULT_MAX_FILLER_CLIP_BYTES,
): boolean {
  return (
    Buffer.isBuffer(pcm) && pcm.length > 0 && pcm.length % 2 === 0 && pcm.length <= maxClipBytes
  );
}

/**
 * Stable content hash for one cache entry. Field order is fixed so the same
 * inputs always map to the same file name; `JSON.stringify` escapes text so
 * separators inside phrases cannot collide with another field.
 */
export function fillerClipCacheKey(input: FillerClipKey): string {
  const canonical = JSON.stringify([
    input.provider,
    input.model ?? '',
    input.voice ?? '',
    input.text,
    input.format ?? FILLER_PCM_FORMAT,
    input.sampleRate,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

export class FillerAudioCache {
  readonly baseDir: string;
  readonly maxClipBytes: number;
  private readonly logger?: VoiceLogger;

  constructor(options: FillerAudioCacheOptions = {}) {
    this.baseDir = options.baseDir ?? dataPath('voice-fillers');
    const max = options.maxClipBytes;
    this.maxClipBytes =
      typeof max === 'number' && Number.isFinite(max) && max > 0
        ? Math.floor(max)
        : DEFAULT_MAX_FILLER_CLIP_BYTES;
    this.logger = options.logger;
  }

  cacheKey(input: FillerClipKey): string {
    return fillerClipCacheKey(input);
  }

  filePath(input: FillerClipKey): string {
    return path.join(this.baseDir, `${fillerClipCacheKey(input)}.pcm`);
  }

  /**
   * Read and validate one clip. Missing, unreadable, empty, odd-length or
   * oversized entries return `undefined`; corrupt files are removed so the next
   * prewarm can replace them instead of failing forever. Never throws.
   */
  load(input: FillerClipKey): Buffer | undefined {
    const filePath = this.filePath(input);
    try {
      const stats = statSync(filePath);
      if (!stats.isFile()) {
        this.logger?.warn?.('voice filler cache entry is not a file', { filePath });
        return undefined;
      }
      if (stats.size <= 0 || stats.size % 2 !== 0 || stats.size > this.maxClipBytes) {
        this.removeCorrupt(filePath, `invalid size ${stats.size}`);
        return undefined;
      }
      const pcm = readFileSync(filePath);
      if (!isValidFillerPcm(pcm, this.maxClipBytes)) {
        this.removeCorrupt(filePath, 'invalid PCM payload');
        return undefined;
      }
      return pcm;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      this.logger?.warn?.('voice filler cache read failed', { filePath, err });
      return undefined;
    }
  }

  /**
   * Validate and atomically persist one clip (temp file in the same directory +
   * rename). Returns false on validation or I/O failure; never throws, so a
   * cache write can never fail a voice call.
   */
  store(input: FillerClipKey, pcm: Buffer): boolean {
    if (!isValidFillerPcm(pcm, this.maxClipBytes)) {
      this.logger?.warn?.('voice filler cache skipped invalid clip', {
        bytes: Buffer.isBuffer(pcm) ? pcm.length : undefined,
        maxClipBytes: this.maxClipBytes,
      });
      return false;
    }
    const filePath = this.filePath(input);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      mkdirSync(this.baseDir, { recursive: true });
      writeFileSync(tmpPath, pcm);
      renameSync(tmpPath, filePath);
      return true;
    } catch (err) {
      this.safeUnlink(tmpPath);
      this.logger?.warn?.('voice filler cache write failed', { filePath, err });
      return false;
    }
  }

  private removeCorrupt(filePath: string, reason: string): void {
    try {
      unlinkSync(filePath);
      this.logger?.warn?.('voice filler cache removed corrupt clip', { filePath, reason });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger?.warn?.('voice filler cache corrupt clip cleanup failed', { filePath, err });
      }
    }
  }

  private safeUnlink(filePath: string): void {
    try {
      unlinkSync(filePath);
    } catch {
      // Temp file never existed or was already renamed/removed.
    }
  }
}
