/**
 * Shared types for the voice call core (cascade mode).
 *
 * Protocol shapes follow MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md §11.5.
 * Provider-specific types live in `src/media-providers/` — nothing here names
 * a vendor, model or region.
 */

export type VoiceCallState = 'listening' | 'thinking' | 'speaking' | 'waiting_user';

export interface AudioFormat {
  encoding: string;
  sampleRate: number;
  channels: number;
}

/** Minimal logger surface; pino's Logger satisfies it. */
export interface VoiceLogger {
  debug?(message: string, ...args: unknown[]): void;
  info?(message: string, ...args: unknown[]): void;
  warn?(message: string, ...args: unknown[]): void;
  error?(message: string, ...args: unknown[]): void;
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
  sttProvider?: string;
  sttModel?: string;
  durationMs?: number;
}

export interface VoiceTurnHandle {
  turnId: string;
  done: Promise<void>;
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

/** Server-to-client authoritative mute state (e.g. after a spoken mute command). */
export interface VoiceServerMuteMessage {
  type: 'mute';
  muted: boolean;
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
}

export interface VoiceStateMessage {
  type: 'state';
  state: VoiceCallState;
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
  message: string;
  recoverable: boolean;
}

export interface VoiceServerCallEndMessage {
  type: 'call.end';
  reason: string;
}

export type VoiceServerMessage =
  | VoiceReadyMessage
  | VoiceStateMessage
  | VoiceServerMuteMessage
  | VoiceAsrPartialMessage
  | VoiceAsrFinalMessage
  | VoiceTurnStartMessage
  | VoiceAudioStartMessage
  | VoiceAudioEndMessage
  | VoiceAudioFlushMessage
  | VoiceCaptionMessage
  | VoiceErrorMessage
  | VoiceServerCallEndMessage;
