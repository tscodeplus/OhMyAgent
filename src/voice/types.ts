/**
 * Shared types for the voice call core (cascade mode).
 *
 * Protocol shapes follow MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md §11.5.
 * Provider-specific types live in `src/media-providers/` — nothing here names
 * a vendor, model or region.
 */

import type { SemanticEvent } from './dialogue/types.js';

export type VoiceCallState = 'listening' | 'thinking' | 'speaking' | 'waiting_user';

export interface AudioFormat {
  encoding: string;
  sampleRate: number;
  channels: number;
}

/**
 * Logger surface used by the realtime voice stack. Call sites pass
 * `(message, metaOrError)`; `adaptVoiceLogger` maps that onto a pino/Fastify
 * logger's structured `(meta, message)` signature at every runtime boundary so
 * configured levels and fields are preserved. All pino levels are supported.
 */
export interface VoiceLogger {
  trace?(message: string, ...args: unknown[]): void;
  debug?(message: string, ...args: unknown[]): void;
  info?(message: string, ...args: unknown[]): void;
  warn?(message: string, ...args: unknown[]): void;
  error?(message: string, ...args: unknown[]): void;
  fatal?(message: string, ...args: unknown[]): void;
}

/** One event published by the turn tap (same shape as WebUI SSE events). */
export interface VoiceTurnTapEvent {
  type: string;
  [key: string]: unknown;
}

export interface VoiceSocketLike {
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  readonly bufferedAmount?: number;
}

/** Stable id joining one voice utterance to its user row and reply audio. */
export function voiceTurnKey(callId: string, utteranceId: string): string {
  return `voice-${callId}-${utteranceId}`;
}

export interface VoiceTurnRequest {
  sessionId: string;
  projectId: string;
  callId: string;
  utteranceId: string;
  transcript: string;
  onEvent: (evt: VoiceTurnTapEvent) => void;
  /** Optional semantic event sink for the foreground dialogue layer. */
  onSemanticEvent?: (evt: SemanticEvent) => void;
  sttProvider?: string;
  sttModel?: string;
  durationMs?: number;
  /**
   * Started from a stable ASR partial before the final transcript arrived.
   *
   * WARNING: enabled only when `voice.latency.speculativeTurn: true` (default
   * off). A speculative turn runs real Agent tools before ASR final; the
   * runner hides its stream/history until confirmation and cleans up rows on
   * discard, but external tool side effects are NOT rolled back.
   */
  speculative?: boolean;
}

export interface VoiceTurnHandle {
  turnId: string;
  done: Promise<void>;
  /**
   * Adopt a speculative turn once the ASR final confirms its transcript.
   * Return `false` when the speculative turn never became adoptable (for
   * example it lost a session-busy race); the caller must then route the
   * final through the normal busy -> steer fallback instead of adopting.
   */
  confirmSpeculative?(finalTranscript?: string): Promise<boolean | void> | boolean | void;
  /**
   * Abort-side cleanup for a speculative turn whose final materially changed.
   * Implementations serialize settlement/cleanup before the caller routes the
   * next utterance.
   */
  discardSpeculative?(): Promise<void> | void;
}

export interface VoiceTurnRunner {
  startTurn(req: VoiceTurnRequest): Promise<VoiceTurnHandle>;
  steer(
    sessionId: string,
    text: string,
    clientMsgId?: string,
    metadata?: Record<string, unknown>,
  ): boolean | Promise<boolean>;
  abort(sessionId: string): Promise<void> | void;
  isTurnActive(sessionId: string): boolean | Promise<boolean>;
  resolveUserQuestion?(
    sessionId: string,
    requestId: string,
    answer: string,
  ): boolean | Promise<boolean>;
  /** Background runtime/MCP/history warm-up after a voice call opens. */
  prewarm?(sessionId: string, opts?: { projectId?: string }): void | Promise<void>;
  /** ASR partial prefetch (memory recall/embedding warm-up) before final. */
  prefetch?(sessionId: string, text: string): void | Promise<void>;
}

export interface VoiceUserQuestionOption {
  label: string;
  value: string;
  description?: string;
}

// ---------------------------------------------------------------------------
// Client → server messages (§11.5)
// ---------------------------------------------------------------------------

export interface VoiceCallStartMessage {
  type: 'call.start';
  protocol: 1;
  mode: 'cascade';
  inputFormat: AudioFormat;
  outputFormat: AudioFormat;
  voice?: string;
  /** Optional resume echo: the existing callId this connection is reattaching to. */
  callId?: string;
  /** Client sends `playback.idle` when audible playback drains. */
  playbackAck?: boolean;
}

export interface VoiceSpeechStartMessage {
  type: 'speech.start';
}

export interface VoiceSpeechEndMessage {
  type: 'speech.end';
}

export interface VoiceBargeInMessage {
  type: 'barge_in';
}

export interface VoiceTextMessage {
  type: 'text';
  text: string;
}

export interface VoiceMuteMessage {
  type: 'mute';
  muted: boolean;
}

/** Client playback backpressure hint (pause/resume TTS streaming). */
export interface VoicePlaybackStateMessage {
  type: 'playback.state';
  paused: boolean;
  /** Segment the pause refers to, so stale pauses cannot gate a new reply. */
  segmentId?: string;
  /** `lookahead` = healthy buffering; `suspended` = AudioContext stalled. */
  reason?: 'lookahead' | 'suspended';
}

/** Client audible playback drained (no open segment, no scheduled audio). */
export interface VoicePlaybackIdleMessage {
  type: 'playback.idle';
  segmentId?: string;
}

/** Server-to-client authoritative mute state (e.g. after a spoken mute command). */
export interface VoiceServerMuteMessage {
  type: 'mute';
  muted: boolean;
}

/** Manual push-to-talk boundaries (server-side authoritative in PTT mode). */
export interface VoicePttStartMessage {
  type: 'ptt.start';
}

export interface VoicePttEndMessage {
  type: 'ptt.end';
}

export interface VoiceCallEndMessage {
  type: 'call.end';
}

export type VoiceClientMessage =
  | VoiceCallStartMessage
  | VoiceSpeechStartMessage
  | VoiceSpeechEndMessage
  | VoiceBargeInMessage
  | VoiceTextMessage
  | VoiceMuteMessage
  | VoicePlaybackStateMessage
  | VoicePlaybackIdleMessage
  | VoicePttStartMessage
  | VoicePttEndMessage
  | VoiceCallEndMessage;

// ---------------------------------------------------------------------------
// Server → client messages (§11.5)
// ---------------------------------------------------------------------------

export interface VoiceReadyMessage {
  type: 'ready';
  callId: string;
  state: VoiceCallState;
  inputFormat: AudioFormat;
  outputFormat: AudioFormat;
  /** Which side owns endpointing for this call. */
  vadLocation: 'server' | 'client';
  /** Whether the client should upload continuously (server VAD) or gate locally. */
  uplinkMode: 'continuous' | 'gated';
  /** Push-to-talk is always accepted; exposed for UI feature gating. */
  ptt: boolean;
  /** Optional target-speaker isolation capability (`off` | `client` | `server`). */
  isolation?: 'off' | 'client' | 'server';
  /** True when this `ready` is for a reattached socket on an existing call. */
  resumed?: boolean;
}

export interface VoiceStateMessage {
  type: 'state';
  state: VoiceCallState;
}

/** Authoritative server-side VAD boundaries (also sent as hints in client mode). */
export interface VoiceServerSpeechStartMessage {
  type: 'speech.start';
  source?: 'server-vad' | 'ptt' | 'client';
  timeMs?: number;
  probability?: number;
}

/**
 * Barge-in phase 1: the server paused TTS output while the interruption is
 * being judged. The reply is still intact and resumes on `barge_in.cancel`.
 */
export interface VoiceBargeInHoldMessage {
  type: 'barge_in.hold';
}

/**
 * Pending barge-in was rejected or timed out (false interruption): the client
 * may resume buffered playback of the interrupted reply.
 */
export interface VoiceBargeInCancelMessage {
  type: 'barge_in.cancel';
}

export interface VoiceServerSpeechEndMessage {
  type: 'speech.end';
  source?: 'server-vad' | 'ptt' | 'client';
  timeMs?: number;
  probability?: number;
  reason?: string;
}

export interface VoiceAsrPartialMessage {
  type: 'asr.partial';
  text: string;
}

export interface VoiceAsrFinalMessage {
  type: 'asr.final';
  text: string;
  utteranceId: string;
}

export interface VoiceTurnStartMessage {
  type: 'turn.start';
  turnId: string;
  utteranceId: string;
}

export type VoiceAudioKind = 'filler' | 'answer' | 'notice';

export interface VoiceAudioStartMessage {
  type: 'audio.start';
  segmentId: string;
  kind: VoiceAudioKind;
  format: AudioFormat;
}

export interface VoiceAudioEndMessage {
  type: 'audio.end';
  segmentId: string;
}

export interface VoiceAudioFlushMessage {
  type: 'audio.flush';
  segmentId?: string;
}

export interface VoiceCaptionMessage {
  type: 'caption';
  text: string;
  final?: boolean;
}

export interface VoiceErrorMessage {
  type: 'error';
  code: string;
  /** Optional on the shared wire contract; the server always sends it. */
  message?: string;
  /** Optional on the shared wire contract; the server always sends it. */
  recoverable?: boolean;
}

export interface VoiceServerCallEndMessage {
  type: 'call.end';
  /** Optional on the shared wire contract; the server always sends it. */
  reason?: string;
}

export type VoiceServerMessage =
  | VoiceReadyMessage
  | VoiceStateMessage
  | VoiceServerMuteMessage
  | VoiceServerSpeechStartMessage
  | VoiceServerSpeechEndMessage
  | VoiceBargeInHoldMessage
  | VoiceBargeInCancelMessage
  | VoiceAsrPartialMessage
  | VoiceAsrFinalMessage
  | VoiceTurnStartMessage
  | VoiceAudioStartMessage
  | VoiceAudioEndMessage
  | VoiceAudioFlushMessage
  | VoiceCaptionMessage
  | VoiceErrorMessage
  | VoiceServerCallEndMessage;
