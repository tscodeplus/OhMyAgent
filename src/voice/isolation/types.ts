/**
 * Optional target-speaker isolation stage before VAD/STT.
 *
 * The contract is push-based: raw PCM16 chunks go in, isolated PCM16 chunks
 * come out through `onAudio` in order. A provider may buffer slightly (codec/
 * model lookahead) but must preserve sample rate/length semantics.
 */

export type AudioIsolationDegradeReason = 'stream' | 'overflow' | 'backlog' | 'close_timeout';

import type { VoiceLogger } from '../types.js';

export interface AudioIsolationSessionOptions {
  sampleRate: number;
  language?: string;
  /** Enrolled voiceprint (Alkove `VoiceprintJSON` object or serialized JSON). */
  voiceprint?: string | Record<string, unknown>;
  /**
   * Target-speaker separation strength (0..1). Providers map this to their
   * focus/denoise control; Alkove defaults to 1 when omitted.
   */
  strength?: number;
  /**
   * Let whispered speech through the isolation model (Alkove Focus `whispers`).
   * Providers map this to their whisper-pass control; omitted keeps the
   * provider default.
   */
  whispers?: boolean;
  /**
   * Forward clearly quiet/silent frames without running provider inference.
   * Conservative defaults are resolved by the provider when omitted.
   */
  quietBypass?: boolean;
  /**
   * Degrade-to-raw bound (ms) for model output falling behind the input.
   * Transient spikes below it are absorbed (with a bounded stream restart);
   * sustained RTF > 1 degrades at the bound. Default 320.
   */
  backlogMs?: number;
  /** RMS/peak threshold in dBFS below which a frame is considered quiet. */
  quietBypassThresholdDbfs?: number;
  /** Quiet audio kept on the model after speech before bypass resumes. */
  quietBypassHangoverMs?: number;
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
  /**
   * True while the provider is passing whispered speech through (Alkove
   * Focus `speech.whisper`). Used to skip owner voiceprint rejection for
   * utterances the user is deliberately whispering.
   */
  isWhispering?(): boolean;
}

export interface AudioIsolationStats {
  provider: string;
  framesIn: number;
  framesOut: number;
  bytesIn: number;
  bytesOut: number;
  degraded: boolean;
  /** Why the provider switched to raw passthrough, once it has degraded. */
  degradeReason?: AudioIsolationDegradeReason;
  /** Frames forwarded raw without inference by the quiet bypass (optional). */
  bypassedFrames?: number;
  bypassedBytes?: number;
}

export interface AudioIsolationProvider {
  readonly id: string;
  createSession(opts: AudioIsolationSessionOptions): Promise<AudioIsolationSession>;
  prewarm?(): Promise<void>;
  dispose?(): Promise<void>;
}
