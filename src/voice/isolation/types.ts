/**
 * Optional target-speaker isolation stage before VAD/STT.
 *
 * The contract is push-based: raw PCM16 chunks go in, isolated PCM16 chunks
 * come out through `onAudio` in order. A provider may buffer slightly (codec/
 * model lookahead) but must preserve sample rate/length semantics.
 */

import type { VoiceLogger } from '../types.js';

export interface AudioIsolationSessionOptions {
  sampleRate: number;
  language?: string;
  voiceprint?: string;
  /**
   * Target-speaker separation strength (0..1). Providers map this to their
   * focus/denoise control; Alkove defaults to 0.5 when omitted.
   */
  strength?: number;
  /**
   * Provider-specific passthrough options (e.g. Alkove `focus`/`cue` settings).
   * Providers filter known keys and must not let these override the capture
   * rate or core focus behavior; unknown keys are ignored.
   */
  options?: Record<string, unknown>;
  /** Processed PCM16LE mono at `sampleRate`, delivered in order. */
  onAudio: (pcm: Buffer) => void;
  logger?: VoiceLogger;
}

export interface AudioIsolationSession {
  pushPcm(frame: Buffer): void | Promise<void>;
  close(): Promise<void>;
  getStats?(): AudioIsolationStats;
}

export interface AudioIsolationStats {
  provider: string;
  framesIn: number;
  framesOut: number;
  bytesIn: number;
  bytesOut: number;
  degraded: boolean;
}

export interface AudioIsolationProvider {
  readonly id: string;
  createSession(opts: AudioIsolationSessionOptions): Promise<AudioIsolationSession>;
  prewarm?(): Promise<void>;
  dispose?(): Promise<void>;
}
