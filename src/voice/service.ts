/**
 * Voice gateway service.
 *
 * Owns the active calls of the cascade voice pipeline
 * (`/ws/voice` → streaming STT → Agent turn → streaming TTS). Provider
 * instances are built per call from the LIVE config snapshot, so a hot-reloaded
 * `voice:` section takes effect on the next call without recreating anything
 * at boot; an absent/disabled section makes `openCall()` reject before any
 * provider connection exists.
 */

import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../app/types.js';
import type { VoiceConfig } from './config.js';
import { createStreamingSTTProvider } from '../media-providers/stt/streaming-factory.js';
import { createTTSProvider } from '../media-providers/tts/factory.js';
import type { StreamingSTTProvider } from '../media-providers/stt/streaming.js';
import type { TTSProvider } from '../media-providers/tts/types.js';
import { VoiceCallSession } from './session.js';
import type { VoiceAudioHistoryWriter, VoiceAudioRole } from './audio-history.js';
import type { VoiceSocketLike, VoiceTurnRunner } from './types.js';

/** Why `openCall()` refused to start a call (the route maps these to errors). */
export type VoiceServiceErrorCode =
  | 'disabled'
  | 'invalid_config'
  | 'provider_unavailable'
  | 'session_busy'
  | 'turn_runner_unavailable';

export class VoiceServiceError extends Error {
  readonly code: VoiceServiceErrorCode;

  constructor(code: VoiceServiceErrorCode, message: string) {
    super(message);
    this.name = 'VoiceServiceError';
    this.code = code;
  }
}

export type VoiceServiceLogger = Logger | FastifyBaseLogger;

export interface VoiceServiceDeps {
  /** Live app config (read on every openCall / status). */
  getConfig: () => AppConfig;
  logger?: VoiceServiceLogger;
  /**
   * Agent turn driver. Late-bound by the WebUI route registration because the
   * WebUI turn runner needs the ChatStreamHub/WebSocketManager created there;
   * callers/tests may also pass it directly.
   */
  turnRunner?: VoiceTurnRunner;
  /** Archive writer for historical voice-clip playback; absent disables saving. */
  audioHistory?: VoiceAudioHistoryWriter;
  /** Late-bound notifier (WebSocket push) fired after each clip is saved. */
  onAudioSaved?: (event: { sessionId: string; turnId: string; role: VoiceAudioRole }) => void;
}

export interface OpenVoiceCallOptions {
  projectId: string;
  sessionId: string;
}

/** One live call, as handed to the `/ws/voice` connection handler. */
export interface VoiceCallHandle {
  callId: string;
  projectId: string;
  sessionId: string;
  ws: VoiceSocketLike;
  session: VoiceCallSession;
  handleJson(msg: unknown): Promise<void>;
  handleBinary(frame: Buffer): void;
  dispose(reason?: string): Promise<void>;
  getState(): ReturnType<VoiceCallSession['getState']>;
}

interface ActiveCall {
  callId: string;
  sessionId: string;
  session: VoiceCallSession;
}

export class VoiceService {
  private readonly calls = new Map<string, ActiveCall>();
  private turnRunner?: VoiceTurnRunner;
  private audioSavedNotifier?: (event: {
    sessionId: string;
    turnId: string;
    role: VoiceAudioRole;
  }) => void;

  constructor(private readonly deps: VoiceServiceDeps) {
    this.turnRunner = deps.turnRunner;
    this.audioSavedNotifier = deps.onAudioSaved;
  }

  /** Wire the WebUI turn runner after the WebUI stream hub exists. */
  setTurnRunner(turnRunner: VoiceTurnRunner): void {
    this.turnRunner = turnRunner;
  }

  /** Wire the WebSocket notifier after the WebUI WebSocketManager exists. */
  setAudioSavedNotifier(
    notifier: (event: { sessionId: string; turnId: string; role: VoiceAudioRole }) => void,
  ): void {
    this.audioSavedNotifier = notifier;
  }

  get activeCallCount(): number {
    return this.calls.size;
  }

  hasActiveCallForSession(sessionId: string): boolean {
    for (const call of this.calls.values()) {
      if (call.sessionId === sessionId) return true;
    }
    return false;
  }

  /**
   * Open one call for an already-authenticated `/ws/voice` connection.
   *
   * Reads the live config, validates that voice is enabled and that both
   * provider configurations are present, then builds provider instances via
   * the configured provider ids (provider/model/endpoint all come from config).
   */
  openCall(ws: VoiceSocketLike, options: OpenVoiceCallOptions): VoiceCallHandle {
    const voice = this.deps.getConfig().voice;
    if (!voice?.enabled) {
      throw new VoiceServiceError('disabled', 'Voice is disabled in configuration');
    }
    this.validateConfig(voice);

    if (this.hasActiveCallForSession(options.sessionId)) {
      throw new VoiceServiceError(
        'session_busy',
        `Session already has an active voice call: ${options.sessionId}`,
      );
    }

    const turnRunner = this.turnRunner;
    if (!turnRunner) {
      throw new VoiceServiceError(
        'turn_runner_unavailable',
        'Voice turn runner is not configured for this gateway',
      );
    }

    let sttProvider: StreamingSTTProvider;
    let ttsProvider: TTSProvider;
    try {
      sttProvider = createStreamingSTTProvider(voice.stt!.provider, voice.stt!);
    } catch (err) {
      throw new VoiceServiceError(
        'provider_unavailable',
        `Voice STT provider '${voice.stt!.provider}' is unavailable: ${errorMessage(err)}`,
      );
    }
    try {
      ttsProvider = createTTSProvider(voice.tts!.provider, voice.tts!);
    } catch (err) {
      throw new VoiceServiceError(
        'provider_unavailable',
        `Voice TTS provider '${voice.tts!.provider}' is unavailable: ${errorMessage(err)}`,
      );
    }

    const callId = randomUUID();
    const session = new VoiceCallSession({
      callId,
      projectId: options.projectId,
      sessionId: options.sessionId,
      ws,
      config: voice,
      sttProvider,
      ttsProvider,
      turnRunner,
      sttProviderId: voice.stt!.provider,
      sttModel: voice.stt!.model,
      logger: this.deps.logger,
      ...(this.deps.audioHistory ? { audioHistory: this.deps.audioHistory } : {}),
      onAudioSaved: (event) => {
        try {
          this.audioSavedNotifier?.(event);
        } catch (err) {
          this.deps.logger?.warn?.({ err, ...event }, '[voice] audio-saved notifier failed');
        }
      },
    });

    this.calls.set(callId, { callId, sessionId: options.sessionId, session });

    return {
      callId,
      projectId: options.projectId,
      sessionId: options.sessionId,
      ws,
      session,
      handleJson: (msg) => session.handleJson(msg),
      handleBinary: (frame) => session.handleBinary(frame),
      getState: () => session.getState(),
      dispose: async (reason = 'dispose') => {
        try {
          await session.dispose(reason);
        } finally {
          this.calls.delete(callId);
        }
      },
    };
  }

  /** Dispose every active call (gateway shutdown). Idempotent and non-throwing. */
  async closeAll(): Promise<void> {
    const active = [...this.calls.values()];
    this.calls.clear();
    await Promise.allSettled(
      active.map(async (call) => {
        try {
          await call.session.dispose('server_shutdown');
        } catch (err) {
          this.deps.logger?.warn(
            { err, callId: call.callId },
            '[voice] Failed to dispose call during shutdown',
          );
        }
      }),
    );
  }

  private validateConfig(voice: VoiceConfig): void {
    if (!voice.stt?.provider) {
      throw new VoiceServiceError('invalid_config', 'voice.stt.provider is required');
    }
    if (!voice.tts?.provider) {
      throw new VoiceServiceError('invalid_config', 'voice.tts.provider is required');
    }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
