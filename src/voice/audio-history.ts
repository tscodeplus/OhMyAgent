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
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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

export class VoiceAudioHistoryStore implements VoiceAudioHistoryWriter {
  constructor(private readonly baseDir: () => string = () => dataPath('voice-history')) {}

  private sessionDir(sessionId: string): string {
    return join(this.baseDir(), sha(`session:${sessionId}`).slice(0, 24));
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
    const wav = encodeWavPcm16(
      input.pcm16le.subarray(0, usable),
      Math.round(input.sampleRate),
      channels,
    );
    const target = this.filePath(input.sessionId, input.turnId, input.role);
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}-${Date.now()}.tmp`;
    writeFileSync(tmp, wav);
    try {
      renameSync(tmp, target);
    } catch {
      // Windows cannot rename over an existing file; overwrite in place.
      try {
        unlinkSync(tmp);
      } catch {
        /* tmp already gone */
      }
      writeFileSync(target, wav);
    }
  }

  /** Sync lookup used by history projection and the audio route. */
  readInfo(sessionId: string, turnId: string, role: VoiceAudioRole): VoiceAudioInfo | undefined {
    const path = this.filePath(sessionId, turnId, role);
    if (!existsSync(path)) return undefined;
    try {
      const size = statSync(path).size;
      if (size <= WAV_HEADER_BYTES) return undefined;
      const header = Buffer.alloc(WAV_HEADER_BYTES);
      const fd = openSync(path, 'r');
      try {
        readSync(fd, header, 0, WAV_HEADER_BYTES, 0);
      } finally {
        closeSync(fd);
      }
      const channels = Math.max(1, header.readUInt16LE(22) || 1);
      const sampleRate = header.readUInt32LE(24) || 16000;
      const dataBytes = Math.max(0, size - WAV_HEADER_BYTES);
      const durationMs = Math.round((dataBytes / (sampleRate * channels * 2)) * 1000);
      return {
        url: voiceAudioUrl(sessionId, turnId, role),
        role,
        durationMs,
        sampleRate,
      };
    } catch {
      return undefined;
    }
  }

  readBytes(sessionId: string, turnId: string, role: VoiceAudioRole): Buffer | undefined {
    const path = this.filePath(sessionId, turnId, role);
    if (!existsSync(path)) return undefined;
    try {
      return readFileSync(path);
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
  }
}

/** Process-wide store matching the path served by `/api/voice/audio`. */
export const voiceAudioHistory = new VoiceAudioHistoryStore();
