/**
 * Persistent audio clips for voice turns.
 *
 * Voice calls produce two kinds of listenable artifacts that belong beside the
 * chat transcript: the user's recorded utterance (PCM16 mono, 16 kHz) and the
 * assistant's spoken reply (PCM16 mono, TTS sample rate). Both are stored as
 * small WAV files under `<data>/voice-history/<hash(sessionId)>/<hash(turnId)>-<role>.wav`
 * so the WebUI can render a playable voice bar above each message in history.
 *
 * The hashes keep user-controlled ids out of filesystem paths entirely and the
 * files are addressed only through the authenticated `/api/voice/audio` route.
 *
 * File I/O on the request path is asynchronous (promises / streaming); the
 * synchronous `deleteSession` remains because it is invoked from synchronous
 * session-deletion helpers and only removes a small hashed directory.
 */

import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir, open, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { dataPath } from '../shared/agent-home.js';

export type VoiceAudioRole = 'user' | 'assistant';

export interface VoiceAudioSaveInput {
  sessionId: string;
  turnId: string;
  role: VoiceAudioRole;
  pcm16le: Buffer;
  sampleRate: number;
  channels?: number;
}

export interface VoiceAudioInfo {
  url: string;
  role: VoiceAudioRole;
  durationMs: number;
  sampleRate: number;
}

export interface VoiceAudioHistoryWriter {
  save(input: VoiceAudioSaveInput): Promise<void> | void;
}

/** Minimal cleanup contract used by session-deletion helpers and tests. */
export interface VoiceAudioCleaner {
  deleteSession(sessionId: string): void;
}

/** Minimal async metadata reader used by history projection. */
export interface VoiceAudioInfoReader {
  readInfoAsync(
    sessionId: string,
    turnId: string,
    role: VoiceAudioRole,
  ): Promise<VoiceAudioInfo | undefined>;
}

export interface VoiceAudioClipLocation {
  path: string;
  size: number;
}

const WAV_HEADER_BYTES = 44;

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Encode mono/stereo PCM16 little-endian as a standard RIFF/WAVE buffer. */
export function encodeWavPcm16(pcm16le: Buffer, sampleRate: number, channels = 1): Buffer {
  const ch = Math.max(1, Math.floor(channels));
  const usable = pcm16le.length - (pcm16le.length % (2 * ch));
  const dataSize = Math.max(0, usable);
  const out = Buffer.alloc(WAV_HEADER_BYTES + dataSize);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(ch, 22);
  out.writeUInt32LE(sampleRate, 24);
  const byteRate = sampleRate * ch * 2;
  out.writeUInt32LE(byteRate, 28);
  out.writeUInt16LE(ch * 2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);
  if (dataSize > 0) pcm16le.copy(out, WAV_HEADER_BYTES, 0, dataSize);
  return out;
}

/** Public (token-free) URL for a saved clip. The client appends the WebUI token. */
export function voiceAudioUrl(sessionId: string, turnId: string, role: VoiceAudioRole): string {
  const qs = new URLSearchParams({ sessionId, turnId, role });
  return `/api/voice/audio?${qs.toString()}`;
}

export class VoiceAudioHistoryStore implements VoiceAudioHistoryWriter, VoiceAudioCleaner {
  /**
   * In-memory metadata mirror for clips saved or probed in this process.
   * `peekInfo` serves rows rendered on a synchronous path without touching the
   * filesystem; the async reader fills it from disk when needed.
   */
  private readonly infoCache = new Map<string, VoiceAudioInfo>();

  constructor(private readonly baseDir: () => string = () => dataPath('voice-history')) {}

  private sessionDir(sessionId: string): string {
    return join(this.baseDir(), sha(`session:${sessionId}`).slice(0, 24));
  }

  private cacheKey(sessionId: string, turnId: string, role: VoiceAudioRole): string {
    return `${sessionId}\u0000${turnId}\u0000${role}`;
  }

  filePath(sessionId: string, turnId: string, role: VoiceAudioRole): string {
    const file = `${sha(`turn:${turnId}:${role}`).slice(0, 32)}-${role}.wav`;
    return join(this.sessionDir(sessionId), file);
  }

  async save(input: VoiceAudioSaveInput): Promise<void> {
    // Audio frames are 16-bit; ignore any partial trailing byte instead of
    // producing an unplayable WAV.
    const channels = Math.max(1, Math.floor(input.channels ?? 1));
    const usable = input.pcm16le.length - (input.pcm16le.length % (2 * channels));
    if (usable <= 0 || !Number.isFinite(input.sampleRate) || input.sampleRate <= 0) return;
    const sampleRate = Math.round(input.sampleRate);
    const wav = encodeWavPcm16(input.pcm16le.subarray(0, usable), sampleRate, channels);
    const target = this.filePath(input.sessionId, input.turnId, input.role);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}-${Date.now()}.tmp`;
    await writeFile(tmp, wav);
    try {
      await rename(tmp, target);
    } catch {
      // Windows cannot rename over an existing file; overwrite in place.
      try {
        await unlink(tmp);
      } catch {
        /* tmp already gone */
      }
      await writeFile(target, wav);
    }
    this.infoCache.set(
      this.cacheKey(input.sessionId, input.turnId, input.role),
      this.buildInfo(input.sessionId, input.turnId, input.role, sampleRate, channels, usable),
    );
  }

  private buildInfo(
    sessionId: string,
    turnId: string,
    role: VoiceAudioRole,
    sampleRate: number,
    channels: number,
    dataBytes: number,
  ): VoiceAudioInfo {
    return {
      url: voiceAudioUrl(sessionId, turnId, role),
      role,
      durationMs: Math.round((dataBytes / (sampleRate * channels * 2)) * 1000),
      sampleRate,
    };
  }

  /** Async metadata lookup for the transcript projection and audio route. */
  async readInfoAsync(
    sessionId: string,
    turnId: string,
    role: VoiceAudioRole,
  ): Promise<VoiceAudioInfo | undefined> {
    const path = this.filePath(sessionId, turnId, role);
    try {
      const handle = await open(path, 'r');
      try {
        const metadata = await handle.stat();
        if (metadata.size <= WAV_HEADER_BYTES) return undefined;
        const header = Buffer.alloc(WAV_HEADER_BYTES);
        await handle.read(header, 0, WAV_HEADER_BYTES, 0);
        const channels = Math.max(1, header.readUInt16LE(22) || 1);
        const sampleRate = header.readUInt32LE(24) || 16000;
        const dataBytes = Math.max(0, metadata.size - WAV_HEADER_BYTES);
        const info = this.buildInfo(sessionId, turnId, role, sampleRate, channels, dataBytes);
        this.infoCache.set(this.cacheKey(sessionId, turnId, role), info);
        return info;
      } finally {
        await handle.close();
      }
    } catch {
      return undefined;
    }
  }

  /**
   * Cached metadata only — never touches the filesystem. Used by synchronous
   * projections (search context) so a cold clip cannot block the event loop.
   */
  peekInfo(sessionId: string, turnId: string, role: VoiceAudioRole): VoiceAudioInfo | undefined {
    return this.infoCache.get(this.cacheKey(sessionId, turnId, role));
  }

  /**
   * Async stat for the streaming audio route: returns the path and byte size
   * of a servable clip, or undefined when missing/empty.
   */
  async probeAudio(
    sessionId: string,
    turnId: string,
    role: VoiceAudioRole,
  ): Promise<VoiceAudioClipLocation | undefined> {
    const path = this.filePath(sessionId, turnId, role);
    try {
      const metadata = await stat(path);
      if (!metadata.isFile() || metadata.size <= WAV_HEADER_BYTES) return undefined;
      return { path, size: metadata.size };
    } catch {
      return undefined;
    }
  }

  deleteSession(sessionId: string): void {
    try {
      rmSync(this.sessionDir(sessionId), { recursive: true, force: true });
    } catch {
      /* best effort cleanup */
    }
    const prefix = `${sessionId}\u0000`;
    for (const key of this.infoCache.keys()) {
      if (key.startsWith(prefix)) this.infoCache.delete(key);
    }
  }
}

/** Process-wide store matching the path served by `/api/voice/audio`. */
export const voiceAudioHistory = new VoiceAudioHistoryStore();
