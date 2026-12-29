/**
 * Opt-in local debug capture for voice troubleshooting.
 *
 * Enabled only when `OMA_VOICE_DEBUG_AUDIO=1` (or an explicit
 * `OMA_VOICE_DEBUG_AUDIO_DIR`). Writes, under `<data>/voice-debug/`:
 * - `<callId>-raw.wav`: full raw uplink microphone stream before isolation
 * - `<callId>-isolated.wav`: full post-isolation stream fed to VAD/STT
 * - `<callId>-utt-NN.wav`: every finalized VAD utterance (including ones the
 *   voiceprint gate later rejects)
 * - `<callId>-events.jsonl`: per-utterance metrics and gate decisions
 *
 * Never active unless explicitly enabled; production calls write nothing.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataPath } from '../shared/agent-home.js';
import type { VoiceLogger } from './types.js';
import { encodeWavPcm16 } from './audio-history.js';
import { assessWhisperAudio } from './voiceprint/whisper.js';

const MAX_STREAM_BYTES = 32 * 1024 * 1024;

export interface VoiceDebugUtteranceInput {
  pcm16le: Buffer;
  sampleRate: number;
  whisperRatio: number;
  whisperDiag: boolean;
}

export class VoiceDebugAudioRecorder {
  private readonly dir: string;
  private readonly base: string;
  private readonly rawChunks: Buffer[] = [];
  private readonly isolatedChunks: Buffer[] = [];
  private rawBytes = 0;
  private isolatedBytes = 0;
  private rate = 16000;
  private utteranceIndex = 0;
  private closed = false;

  constructor(
    private readonly callId: string,
    dir: string,
    private readonly logger?: VoiceLogger,
  ) {
    this.dir = path.resolve(dir);
    const safe = callId.replace(/[^A-Za-z0-9._-]/g, '_');
    this.base = path.join(this.dir, safe);
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch (err) {
      this.logger?.warn?.('voice debug audio directory unavailable', err);
    }
  }

  setSampleRate(sampleRate: number): void {
    if (Number.isFinite(sampleRate) && sampleRate > 0) this.rate = Math.round(sampleRate);
  }

  recordRaw(frame: Buffer): void {
    if (this.closed || frame.length === 0) return;
    const remaining = MAX_STREAM_BYTES - this.rawBytes;
    if (remaining <= 0) return;
    const piece =
      frame.length <= remaining ? Buffer.from(frame) : Buffer.from(frame.subarray(0, remaining));
    this.rawChunks.push(piece);
    this.rawBytes += piece.length;
  }

  recordIsolated(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;
    const remaining = MAX_STREAM_BYTES - this.isolatedBytes;
    if (remaining <= 0) return;
    const piece =
      chunk.length <= remaining ? Buffer.from(chunk) : Buffer.from(chunk.subarray(0, remaining));
    this.isolatedChunks.push(piece);
    this.isolatedBytes += piece.length;
  }

  saveUtterance(input: VoiceDebugUtteranceInput): void {
    if (this.closed || input.pcm16le.length < 2) return;
    const index = this.utteranceIndex++;
    const assessment = assessWhisperAudio(input.pcm16le, input.sampleRate);
    const wavPath = `${this.base}-utt-${String(index).padStart(2, '0')}.wav`;
    try {
      writeFileSync(wavPath, encodeWavPcm16(input.pcm16le, input.sampleRate));
    } catch (err) {
      this.logger?.warn?.('voice debug utterance wav write failed', err);
    }
    this.event({
      type: 'utterance',
      index,
      file: wavPath,
      sampleRate: input.sampleRate,
      durationMs: Math.round((input.pcm16le.length / 2 / input.sampleRate) * 1000),
      rmsDb: round(assessment.rmsDb, 1),
      whisperRatio: round(input.whisperRatio, 3),
      whisperDiag: input.whisperDiag,
      voicedFraction: round(assessment.voicedFraction, 3),
      activeFrames: assessment.activeFrames,
      likelyWhisper: assessment.likelyWhisper,
    });
  }

  logEvent(event: Record<string, unknown>): void {
    this.event(event);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.rawBytes > 0) {
        writeFileSync(
          `${this.base}-raw.wav`,
          encodeWavPcm16(Buffer.concat(this.rawChunks, this.rawBytes), this.rate),
        );
      }
      if (this.isolatedBytes > 0) {
        writeFileSync(
          `${this.base}-isolated.wav`,
          encodeWavPcm16(Buffer.concat(this.isolatedChunks, this.isolatedBytes), this.rate),
        );
      }
      this.event({
        type: 'call-end',
        rawBytes: this.rawBytes,
        isolatedBytes: this.isolatedBytes,
        utterances: this.utteranceIndex,
      });
    } catch (err) {
      this.logger?.warn?.('voice debug audio flush failed', err);
    }
    this.rawChunks.length = 0;
    this.isolatedChunks.length = 0;
  }

  private event(event: Record<string, unknown>): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(
        `${this.base}-events.jsonl`,
        `${JSON.stringify({ ts: Date.now(), callId: this.callId, ...event })}\n`,
      );
    } catch (err) {
      this.logger?.warn?.('voice debug event log write failed', err);
    }
  }
}

function round(value: number, digits: number): number | null {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function createVoiceDebugRecorder(
  callId: string,
  logger?: VoiceLogger,
): VoiceDebugAudioRecorder | undefined {
  const explicitDir = process.env.OMA_VOICE_DEBUG_AUDIO_DIR?.trim();
  const enabled = process.env.OMA_VOICE_DEBUG_AUDIO === '1' || Boolean(explicitDir);
  if (!enabled) return undefined;
  return new VoiceDebugAudioRecorder(callId, explicitDir || dataPath('voice-debug'), logger);
}
