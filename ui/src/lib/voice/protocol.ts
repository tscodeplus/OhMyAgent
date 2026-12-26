/**
 * Voice call protocol v1 (`/ws/voice`) — shared constants and pure codecs.
 *
 * One WebSocket connection is one call. Control messages are JSON text frames;
 * binary frames carry raw PCM16LE audio in both directions (input 16k mono,
 * output 24k mono). Kept free of DOM/React so wire details stay unit-testable.
 */

export const VOICE_PROTOCOL_VERSION = 1;
export const VOICE_INPUT_SAMPLE_RATE = 16_000;
export const VOICE_OUTPUT_SAMPLE_RATE = 24_000;
export const VOICE_CHANNELS = 1 as const;
/** 40 ms capture frames keep WS message rate low while staying inside 20–40 ms. */
export const VOICE_FRAME_MS = 40;
export const VOICE_FRAME_SAMPLES = (VOICE_INPUT_SAMPLE_RATE * VOICE_FRAME_MS) / 1000;

export interface PcmAudioFormat {
  encoding: 'pcm_s16le';
  sampleRate: number;
  channels: 1;
}

export type VoiceServerState = 'listening' | 'thinking' | 'speaking' | 'waiting_user';
export type VoiceAudioSegmentKind = 'filler' | 'answer' | 'notice';

export interface CallStartMessage {
  type: 'call.start';
  protocol: typeof VOICE_PROTOCOL_VERSION;
  mode: 'cascade';
  inputFormat: PcmAudioFormat;
  outputFormat: PcmAudioFormat;
  /** Existing callId echoed when reattaching to a call after reconnect. */
  callId?: string;
  /** Client reports audible playback drain so the server can hold `speaking`. */
  playbackAck?: boolean;
}

export type VoiceVadLocation = 'server' | 'client';
export type VoiceUplinkMode = 'continuous' | 'gated';
export type VoiceIsolationMode = 'off' | 'client' | 'server';

export type ClientVoiceMessage =
  | CallStartMessage
  | { type: 'speech.start' }
  | { type: 'speech.end' }
  | { type: 'barge_in' }
  | { type: 'ptt.start' }
  | { type: 'ptt.end' }
  | { type: 'text'; text: string }
  | { type: 'mute'; muted: boolean }
  | {
      type: 'playback.state';
      paused: boolean;
      segmentId?: string;
      reason?: 'lookahead' | 'suspended';
    }
  | { type: 'playback.idle'; segmentId?: string }
  | { type: 'call.end' };

export type ServerVoiceMessage =
  | {
      type: 'ready';
      callId?: string;
      state?: VoiceServerState;
      inputFormat?: PcmAudioFormat;
      outputFormat?: PcmAudioFormat;
      vadLocation?: VoiceVadLocation;
      uplinkMode?: VoiceUplinkMode;
      ptt?: boolean;
      isolation?: VoiceIsolationMode;
      resumed?: boolean;
    }
  | { type: 'state'; state: VoiceServerState }
  | { type: 'mute'; muted: boolean }
  | {
      type: 'speech.start';
      source?: 'server-vad' | 'ptt' | 'client';
      timeMs?: number;
      probability?: number;
    }
  | {
      type: 'speech.end';
      source?: 'server-vad' | 'ptt' | 'client';
      timeMs?: number;
      probability?: number;
      reason?: string;
    }
  | { type: 'asr.partial'; text: string }
  | { type: 'asr.final'; text: string; utteranceId?: string }
  | { type: 'turn.start'; turnId?: string; utteranceId?: string }
  | {
      type: 'audio.start';
      segmentId: string;
      kind: VoiceAudioSegmentKind;
      format?: PcmAudioFormat;
    }
  | { type: 'audio.end'; segmentId?: string }
  | { type: 'audio.flush'; segmentId?: string }
  | { type: 'caption'; text: string; final?: boolean }
  | { type: 'error'; code: string; message?: string; recoverable?: boolean }
  | { type: 'barge_in.hold' }
  | { type: 'barge_in.cancel' }
  | { type: 'call.end'; reason?: string };

export const VOICE_INPUT_FORMAT: PcmAudioFormat = {
  encoding: 'pcm_s16le',
  sampleRate: VOICE_INPUT_SAMPLE_RATE,
  channels: VOICE_CHANNELS,
};

export const VOICE_OUTPUT_FORMAT: PcmAudioFormat = {
  encoding: 'pcm_s16le',
  sampleRate: VOICE_OUTPUT_SAMPLE_RATE,
  channels: VOICE_CHANNELS,
};

export function buildCallStartMessage(callId?: string): CallStartMessage {
  const message: CallStartMessage = {
    type: 'call.start',
    protocol: VOICE_PROTOCOL_VERSION,
    mode: 'cascade',
    inputFormat: VOICE_INPUT_FORMAT,
    outputFormat: VOICE_OUTPUT_FORMAT,
  };
  if (callId) message.callId = callId;
  message.playbackAck = true;
  return message;
}

export interface VoiceWsUrlParams {
  token: string;
  projectId: string;
  sessionId: string;
  /** Existing callId to resume instead of opening a new call. */
  callId?: string;
  /** Browser location protocol (`https:` / `http:`), injectable for tests. */
  protocol?: string;
  /** Browser location host (including port), injectable for tests. */
  host?: string;
}

/**
 * Build the `/ws/voice` URL. The token rides in the query string because the
 * browser WebSocket API cannot send an Authorization header — same convention
 * as the existing `/ws` gateway socket.
 */
export function buildVoiceWsUrl({
  token,
  projectId,
  sessionId,
  callId,
  protocol,
  host,
}: VoiceWsUrlParams): string {
  const browserProtocol =
    protocol ??
    (typeof window !== 'undefined' && window.location ? window.location.protocol : 'http:');
  const wsProtocol = browserProtocol === 'https:' || browserProtocol === 'wss:' ? 'wss:' : 'ws:';
  const wsHost =
    host ?? (typeof window !== 'undefined' && window.location ? window.location.host : '');
  const query = [
    `token=${encodeURIComponent(token)}`,
    `projectId=${encodeURIComponent(projectId)}`,
    `sessionId=${encodeURIComponent(sessionId)}`,
    ...(callId ? [`callId=${encodeURIComponent(callId)}`] : []),
  ].join('&');
  return `${wsProtocol}//${wsHost}/ws/voice?${query}`;
}

const SERVER_STATES: readonly VoiceServerState[] = [
  'listening',
  'thinking',
  'speaking',
  'waiting_user',
];
const SEGMENT_KINDS: readonly VoiceAudioSegmentKind[] = ['filler', 'answer', 'notice'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asServerState(value: unknown): VoiceServerState | null {
  return typeof value === 'string' && (SERVER_STATES as readonly string[]).includes(value)
    ? (value as VoiceServerState)
    : null;
}

function asSegmentKind(value: unknown): VoiceAudioSegmentKind | null {
  return typeof value === 'string' && (SEGMENT_KINDS as readonly string[]).includes(value)
    ? (value as VoiceAudioSegmentKind)
    : null;
}

function readFormat(value: unknown): PcmAudioFormat | undefined {
  if (!isRecord(value)) return undefined;
  if (value.encoding !== 'pcm_s16le' || value.channels !== 1) return undefined;
  if (typeof value.sampleRate !== 'number' || !Number.isFinite(value.sampleRate)) return undefined;
  return { encoding: 'pcm_s16le', sampleRate: value.sampleRate, channels: 1 };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asVadLocation(value: unknown): VoiceVadLocation | undefined {
  return value === 'server' || value === 'client' ? value : undefined;
}

function asUplinkMode(value: unknown): VoiceUplinkMode | undefined {
  return value === 'continuous' || value === 'gated' ? value : undefined;
}

function asIsolationMode(value: unknown): VoiceIsolationMode | undefined {
  return value === 'off' || value === 'client' || value === 'server' ? value : undefined;
}

function asSpeechSource(value: unknown): 'server-vad' | 'ptt' | 'client' | undefined {
  return value === 'server-vad' || value === 'ptt' || value === 'client' ? value : undefined;
}

/**
 * Parse one JSON text frame from the voice gateway. Unknown or malformed
 * messages return null so forward-compatible fields/types never break a call.
 */
export function parseServerVoiceMessage(raw: string): ServerVoiceMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return null;

  switch (parsed.type) {
    case 'ready': {
      const state = asServerState(parsed.state);
      const inputFormat = readFormat(parsed.inputFormat);
      const outputFormat = readFormat(parsed.outputFormat);
      const vadLocation = asVadLocation(parsed.vadLocation);
      const uplinkMode = asUplinkMode(parsed.uplinkMode);
      const isolation = asIsolationMode(parsed.isolation);
      return {
        type: 'ready',
        ...(optionalString(parsed.callId) ? { callId: optionalString(parsed.callId) } : {}),
        ...(state ? { state } : {}),
        ...(inputFormat ? { inputFormat } : {}),
        ...(outputFormat ? { outputFormat } : {}),
        ...(vadLocation ? { vadLocation } : {}),
        ...(uplinkMode ? { uplinkMode } : {}),
        ...(typeof parsed.ptt === 'boolean' ? { ptt: parsed.ptt } : {}),
        ...(isolation ? { isolation } : {}),
        ...(typeof parsed.resumed === 'boolean' ? { resumed: parsed.resumed } : {}),
      };
    }
    case 'state': {
      const state = asServerState(parsed.state);
      return state ? { type: 'state', state } : null;
    }
    case 'mute':
      return typeof parsed.muted === 'boolean' ? { type: 'mute', muted: parsed.muted } : null;
    case 'speech.start': {
      const source = asSpeechSource(parsed.source);
      return {
        type: 'speech.start',
        ...(source ? { source } : {}),
        ...(typeof parsed.timeMs === 'number' ? { timeMs: parsed.timeMs } : {}),
        ...(typeof parsed.probability === 'number' ? { probability: parsed.probability } : {}),
      };
    }
    case 'speech.end': {
      const source = asSpeechSource(parsed.source);
      const reason = optionalString(parsed.reason);
      return {
        type: 'speech.end',
        ...(source ? { source } : {}),
        ...(typeof parsed.timeMs === 'number' ? { timeMs: parsed.timeMs } : {}),
        ...(typeof parsed.probability === 'number' ? { probability: parsed.probability } : {}),
        ...(reason ? { reason } : {}),
      };
    }
    case 'asr.partial':
      return typeof parsed.text === 'string' ? { type: 'asr.partial', text: parsed.text } : null;
    case 'asr.final': {
      if (typeof parsed.text !== 'string') return null;
      const utteranceId = optionalString(parsed.utteranceId);
      return {
        type: 'asr.final',
        text: parsed.text,
        ...(utteranceId ? { utteranceId } : {}),
      };
    }
    case 'turn.start': {
      const turnId = optionalString(parsed.turnId);
      const utteranceId = optionalString(parsed.utteranceId);
      return {
        type: 'turn.start',
        ...(turnId ? { turnId } : {}),
        ...(utteranceId ? { utteranceId } : {}),
      };
    }
    case 'audio.start': {
      if (typeof parsed.segmentId !== 'string') return null;
      const kind = asSegmentKind(parsed.kind) ?? 'answer';
      const format = readFormat(parsed.format);
      return {
        type: 'audio.start',
        segmentId: parsed.segmentId,
        kind,
        ...(format ? { format } : {}),
      };
    }
    case 'audio.end': {
      const segmentId = optionalString(parsed.segmentId);
      return { type: 'audio.end', ...(segmentId ? { segmentId } : {}) };
    }
    case 'audio.flush': {
      const segmentId = optionalString(parsed.segmentId);
      return { type: 'audio.flush', ...(segmentId ? { segmentId } : {}) };
    }
    case 'caption':
      if (typeof parsed.text !== 'string') return null;
      return {
        type: 'caption',
        text: parsed.text,
        ...(typeof parsed.final === 'boolean' ? { final: parsed.final } : {}),
      };
    case 'error': {
      if (typeof parsed.code !== 'string') return null;
      const message = optionalString(parsed.message);
      return {
        type: 'error',
        code: parsed.code,
        ...(message ? { message } : {}),
        ...(typeof parsed.recoverable === 'boolean' ? { recoverable: parsed.recoverable } : {}),
      };
    }
    case 'barge_in.hold':
      return { type: 'barge_in.hold' };
    case 'barge_in.cancel':
      return { type: 'barge_in.cancel' };
    case 'call.end': {
      const reason = optionalString(parsed.reason);
      return { type: 'call.end', ...(reason ? { reason } : {}) };
    }
    default:
      return null;
  }
}

/**
 * Normalize a WebSocket message payload to raw bytes when it is binary.
 * Text frames (control JSON) return null.
 */
export function binaryPcmBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export interface VoiceCloseCodeError {
  code: string;
  recoverable: boolean;
}

/**
 * WebSocket close codes used by `/ws/voice` when the upgrade or call setup is
 * refused before a protocol `error` frame can be delivered (4xxx private range
 * + the closest HTTP semantics): 4401 unauthorized, 4404 call not found,
 * 4409 conflict/busy, 4429 rate limited, 4503 voice disabled. Mapped here so
 * the browser sees a meaningful `voice.errors.*` notice instead of a generic
 * connection loss.
 */
const VOICE_CLOSE_CODE_ERRORS: Readonly<Record<number, VoiceCloseCodeError>> = {
  4401: { code: 'unauthorized', recoverable: false },
  4404: { code: 'call_not_found', recoverable: false },
  4409: { code: 'busy', recoverable: true },
  4429: { code: 'rate_limited', recoverable: true },
  4503: { code: 'voice_disabled', recoverable: false },
};

export function voiceErrorForCloseCode(code: number | undefined): VoiceCloseCodeError | null {
  if (typeof code !== 'number' || !Number.isFinite(code)) return null;
  return VOICE_CLOSE_CODE_ERRORS[code] ?? null;
}
