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
import {
  createStreamingSTTProvider,
  validateStreamingSTTConfig,
} from '../media-providers/stt/streaming-factory.js';
import { createTTSProvider, validateTTSConfig } from '../media-providers/tts/factory.js';
import type { StreamingSTTProvider } from '../media-providers/stt/streaming.js';
import type { TTSProvider } from '../media-providers/tts/types.js';
import { VoiceCallSession } from './session.js';
import type { FillerAudioCache } from './filler-cache.js';
import type { VoiceAudioHistoryWriter, VoiceAudioRole } from './audio-history.js';
import type { VoiceLogger, VoiceSocketLike, VoiceTurnRunner } from './types.js';
import { voiceMetrics, type VoiceMetricsCollector, type VoiceMetricsSnapshot } from './metrics.js';
import { createResilientSTTProvider, createResilientTTSProvider } from './provider-fallback.js';
import { adaptVoiceLogger } from './logging.js';
import {
  createServerVadWorkerClient,
  type ServerVadSession,
  type ServerVadWorkerClient,
} from './vad/index.js';
import { resolveVadAddonPath } from './vad/model-path.js';
import { AlkoveIsolationProvider } from './isolation/index.js';
import {
  evaluateVoiceprintGate,
  type VoiceprintStore,
  type VoiceprintVerifyLevel,
} from './voiceprint/index.js';

/** Why `openCall()` refused to start a call (the route maps these to errors). */
export type VoiceServiceErrorCode =
  | 'disabled'
  | 'invalid_config'
  | 'provider_unavailable'
  | 'session_busy'
  | 'turn_runner_unavailable'
  | 'call_not_found'
  | 'call_ownership_mismatch'
  | 'call_not_resumable';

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
  /** Boot config snapshot (used only for inert startup prewarm decisions). */
  initialConfig?: AppConfig;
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
  /** Metrics collector; defaults to the process-wide collector. */
  metrics?: VoiceMetricsCollector;
  /** Injected shared VAD worker client (tests or custom hosts). */
  vadWorker?: ServerVadWorkerClient;
  /** Optional filler clip cache (tests inject a temp base dir). */
  fillerCache?: FillerAudioCache;
  /** Persisted owner voiceprint store (injected by the app composer). */
  voiceprintStore?: VoiceprintStore;
}

export interface OpenVoiceCallOptions {
  projectId: string;
  sessionId: string;
  /** When present, reattach this existing call instead of opening a new one. */
  callId?: string;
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
  isCurrentSocket(ws: VoiceSocketLike): boolean;
  handleSocketDrop(ws: VoiceSocketLike, reason: string): void;
}

interface ActiveCall {
  callId: string;
  projectId: string;
  sessionId: string;
  session: VoiceCallSession;
}

export interface ActiveCallInfo {
  projectId: string;
  sessionId: string;
  resumable: boolean;
}

export class VoiceService {
  private readonly calls = new Map<string, ActiveCall>();
  private readonly voiceLogger?: VoiceLogger;
  private turnRunner?: VoiceTurnRunner;
  private audioSavedNotifier?: (event: {
    sessionId: string;
    turnId: string;
    role: VoiceAudioRole;
  }) => void;
  private readonly metrics: VoiceMetricsCollector;
  private vadWorker?: ServerVadWorkerClient;
  private vadPrewarmStarted = false;
  private isolationProvider?: AlkoveIsolationProvider;
  /** Round-robin seed so each new call starts with a different filler variant. */
  private nextFillerSeed = 0;

  constructor(private readonly deps: VoiceServiceDeps) {
    this.voiceLogger = adaptVoiceLogger(deps.logger as unknown as VoiceLogger);
    this.turnRunner = deps.turnRunner;
    this.audioSavedNotifier = deps.onAudioSaved;
    this.metrics = deps.metrics ?? voiceMetrics;
    this.vadWorker = deps.vadWorker;
    // Prewarm the shared Silero worker at boot only when voice + server VAD
    // are enabled; disabled configs stay completely inert.
    try {
      // Use the boot snapshot, not getConfig(): the live getter may invoke
      // loadConfig() and startup prewarm must not add an extra boot read.
      const voice = this.deps.initialConfig?.voice;
      if (voice?.enabled && voice.vad.location === 'server' && voice.vad.provider === 'silero') {
        const worker = this.getVadWorker(voice);
        this.vadPrewarmStarted = true;
        Promise.resolve(worker.prewarm?.())
          .then(async () => {
            try {
              const stats = await worker.getStats?.();
              this.deps.logger?.info?.(
                {
                  backend: stats?.backend ?? 'unknown',
                  inProcess: Boolean(resolveVadAddonPath()),
                },
                '[voice] VAD runtime ready',
              );
            } catch (err) {
              this.deps.logger?.debug?.({ err }, '[voice] VAD runtime stats unavailable');
            }
          })
          .catch((err) => {
            this.deps.logger?.warn({ err }, '[voice] VAD worker prewarm failed');
          });
      }
      if (
        voice?.enabled &&
        voice.isolation.enabled &&
        voice.isolation.location === 'server' &&
        voice.isolation.provider === 'alkove'
      ) {
        const provider = this.getIsolationProvider();
        Promise.resolve(provider.prewarm?.()).catch((err) => {
          this.deps.logger?.warn({ err }, '[voice] isolation provider prewarm failed');
        });
      }
    } catch (err) {
      this.deps.logger?.debug?.({ err }, '[voice] VAD prewarm skipped');
    }
  }

  getMetricsSnapshot(): VoiceMetricsSnapshot {
    return this.metrics.snapshot();
  }

  private getVadWorker(voice?: VoiceConfig): ServerVadWorkerClient {
    if (this.vadWorker) return this.vadWorker;
    const vadLogger = this.voiceLogger;
    const configured = voice ?? this.deps.getConfig().voice;
    // With the native Silero addon (Termux system build or the desktop
    // Windows/macOS/Linux build), run VAD in-process so each chunk executes
    // synchronously as it arrives. Worker RPCs serialize behind the main
    // event loop and can lose frames when Alkove isolation emits buffered
    // output in a burst; the sync path has no async backlog to overflow.
    // There is no WASM fallback: hosts without an addon cannot run Silero VAD.
    const inProcess = Boolean(resolveVadAddonPath());
    this.vadWorker = createServerVadWorkerClient({
      ...(inProcess ? { inProcess: true } : {}),
      ...(configured?.vad.modelPath ? { modelPath: configured.vad.modelPath } : {}),
      ...(vadLogger ? { logger: vadLogger } : {}),
    });
    return this.vadWorker;
  }

  /** Wire the WebUI turn runner after the WebUI stream hub exists. */
  setTurnRunner(turnRunner: VoiceTurnRunner): void {
    this.turnRunner = turnRunner;
  }

  /** Owner voiceprint persistence (used by the WebUI voiceprint routes). */
  getVoiceprintStore(): VoiceprintStore | undefined {
    return this.deps.voiceprintStore;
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

  /** Ownership/resumability lookup for `/ws/voice` before upgrading a reconnect. */
  getActiveCallInfo(callId: string): ActiveCallInfo | undefined {
    const call = this.calls.get(callId);
    if (!call) return undefined;
    return {
      projectId: call.projectId,
      sessionId: call.sessionId,
      resumable: call.session.canReattach(),
    };
  }

  /**
   * Reattach an authenticated socket to an existing active call after an
   * unexpected disconnect. Ownership is checked against project and session;
   * STT/TTS/turn/pending state stays on the same VoiceCallSession and the
   * single-session mutex is preserved because no second call entry is created.
   */
  reattachCall(
    ws: VoiceSocketLike,
    options: Required<Pick<OpenVoiceCallOptions, 'projectId' | 'sessionId' | 'callId'>>,
  ): VoiceCallHandle {
    const voice = this.deps.getConfig().voice;
    if (!voice?.enabled) {
      throw new VoiceServiceError('disabled', 'Voice is disabled in configuration');
    }
    const existing = this.calls.get(options.callId);
    if (!existing) {
      throw new VoiceServiceError('call_not_found', `No active voice call: ${options.callId}`);
    }
    if (existing.projectId !== options.projectId || existing.sessionId !== options.sessionId) {
      throw new VoiceServiceError(
        'call_ownership_mismatch',
        'Voice call does not belong to this project/session',
      );
    }
    if (!existing.session.attachSocket(ws)) {
      throw new VoiceServiceError(
        'call_not_resumable',
        `Voice call is not resumable: ${options.callId}`,
      );
    }
    return this.makeHandle(existing, ws);
  }

  private makeHandle(call: ActiveCall, ws: VoiceSocketLike): VoiceCallHandle {
    const { session, callId } = call;
    return {
      callId,
      projectId: call.projectId,
      sessionId: call.sessionId,
      ws,
      session,
      handleJson: (msg) => session.handleJson(msg),
      handleBinary: (frame) => session.handleBinary(frame),
      getState: () => session.getState(),
      isCurrentSocket: (socket) => session.isCurrentSocket(socket),
      handleSocketDrop: (socket, reason) => session.handleSocketDrop(socket, reason),
      dispose: async (reason = 'dispose') => {
        try {
          await session.dispose(reason);
        } finally {
          const current = this.calls.get(callId);
          if (current?.session === session) this.calls.delete(callId);
        }
      },
    };
  }

  /**
   * Open one call for an already-authenticated `/ws/voice` connection.
   *
   * Reads the live config, validates that voice is enabled and that both
   * provider configurations are present, then builds provider instances via
   * the configured provider ids (provider/model/endpoint all come from config).
   */
  openCall(ws: VoiceSocketLike, options: OpenVoiceCallOptions): VoiceCallHandle {
    if (options.callId) {
      return this.reattachCall(ws, {
        projectId: options.projectId,
        sessionId: options.sessionId,
        callId: options.callId,
      });
    }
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
    let sttFallback: StreamingSTTProvider | undefined;
    let ttsFallback: TTSProvider | undefined;
    try {
      // Validate credentials/model/endpoint eagerly so a misconfigured provider
      // fails here instead of at the first connect/synthesize after `ready`.
      validateStreamingSTTConfig(voice.stt!.provider, voice.stt!);
      sttProvider = createStreamingSTTProvider(voice.stt!.provider, voice.stt!);
    } catch (err) {
      throw new VoiceServiceError(
        'provider_unavailable',
        `Voice STT provider '${voice.stt!.provider}' is unavailable: ${errorMessage(err)}`,
      );
    }
    if (voice.sttFallback) {
      try {
        validateStreamingSTTConfig(voice.sttFallback.provider, voice.sttFallback);
        sttFallback = createStreamingSTTProvider(voice.sttFallback.provider, voice.sttFallback);
      } catch (err) {
        this.deps.logger?.warn(
          { err },
          '[voice] STT fallback provider unavailable — using primary only',
        );
      }
    }
    try {
      validateTTSConfig(voice.tts!.provider, voice.tts!);
      ttsProvider = createTTSProvider(voice.tts!.provider, voice.tts!);
    } catch (err) {
      throw new VoiceServiceError(
        'provider_unavailable',
        `Voice TTS provider '${voice.tts!.provider}' is unavailable: ${errorMessage(err)}`,
      );
    }
    if (voice.ttsFallback) {
      try {
        validateTTSConfig(voice.ttsFallback.provider, voice.ttsFallback);
        ttsFallback = createTTSProvider(voice.ttsFallback.provider, voice.ttsFallback);
      } catch (err) {
        this.deps.logger?.warn(
          { err },
          '[voice] TTS fallback provider unavailable — using primary only',
        );
      }
    }
    const resilientStt = createResilientSTTProvider(sttProvider, {
      ...(sttFallback ? { fallback: sttFallback } : {}),
      logger: this.voiceLogger,
      metrics: this.metrics,
    });
    const resilientTts = createResilientTTSProvider(ttsProvider, {
      ...(ttsFallback ? { fallback: ttsFallback } : {}),
      logger: this.voiceLogger,
      metrics: this.metrics,
    });

    const useServerVad = voice.vad.location === 'server' && voice.vad.provider === 'silero';
    const vadWorker = useServerVad ? this.getVadWorker(voice) : undefined;
    const useServerIsolation =
      voice.isolation.enabled &&
      voice.isolation.location === 'server' &&
      voice.isolation.provider === 'alkove';
    const isolationProvider = useServerIsolation ? this.getIsolationProvider() : undefined;
    const vadSessionFactory = vadWorker
      ? async (): Promise<ServerVadSession> =>
          vadWorker.createSession({
            config: voice.vad,
            ...(voice.vad.modelPath ? { modelPath: voice.vad.modelPath } : {}),
          })
      : undefined;

    const callId = randomUUID();
    const fillerSeed = this.nextFillerSeed++;
    const voiceprintEnabled = voice.isolation.voiceprint === true;
    let voiceprint: ReturnType<VoiceprintStore['getActive']>;
    let whisperVoiceprint: ReturnType<VoiceprintStore['getWhisper']>;
    try {
      voiceprint = voiceprintEnabled ? this.deps.voiceprintStore?.getActive() : undefined;
      whisperVoiceprint = voiceprintEnabled ? this.deps.voiceprintStore?.getWhisper() : undefined;
    } catch (err) {
      this.deps.logger?.warn({ err }, '[voice] voiceprint lookup failed; continuing without it');
    }
    const gateLevel = (voice.isolation.voiceprintVerifyLevel ??
      'balanced') as VoiceprintVerifyLevel;
    const session = new VoiceCallSession({
      callId,
      fillerSeed,
      projectId: options.projectId,
      sessionId: options.sessionId,
      ws,
      config: voice,
      sttProvider: resilientStt,
      ttsProvider: resilientTts,
      turnRunner,
      // Foreground dialogue layer builds its own fast/writer LLMs from the live
      // app config; injected dialogue LLMs are not wired at the service level.
      getAppConfig: () => this.deps.getConfig(),
      sttProviderId: voice.stt!.provider,
      sttModel: voice.stt!.model,
      ...(this.deps.fillerCache ? { fillerCache: this.deps.fillerCache } : {}),
      logger: this.voiceLogger,
      metrics: this.metrics,
      ...(vadSessionFactory ? { vadSessionFactory } : {}),
      ...(isolationProvider ? { isolationProvider } : {}),
      ...(voiceprint ? { voiceprint: voiceprint.print } : {}),
      voiceprintWhisperAvailable: Boolean(voiceprint && whisperVoiceprint),
      ...(voiceprint && voice.isolation.voiceprintVerify !== false
        ? {
            voiceprintGate: (
              pcm: Buffer,
              sampleRate: number,
              gateOptions?: { whisper?: boolean },
            ) =>
              evaluateVoiceprintGate(voiceprint.print, pcm, sampleRate, {
                level: gateLevel,
                windowMs: voice.isolation.voiceprintVerifyWindowMs,
                ...(gateOptions?.whisper ? { whisperUtterance: true } : {}),
                ...(whisperVoiceprint ? { whisperPrint: whisperVoiceprint.print } : {}),
                ...(this.voiceLogger ? { logger: this.voiceLogger } : {}),
                ...(voice.isolation.diarize.enabled
                  ? {
                      diarize: {
                        baseUrl: voice.isolation.diarize.baseUrl,
                        timeoutMs: voice.isolation.diarize.timeoutMs,
                        numSpeakers: voice.isolation.diarize.numSpeakers,
                      },
                    }
                  : {}),
              }),
          }
        : {}),
      ...(this.deps.audioHistory ? { audioHistory: this.deps.audioHistory } : {}),
      onAudioSaved: (event) => {
        try {
          this.audioSavedNotifier?.(event);
        } catch (err) {
          this.deps.logger?.warn?.({ err, ...event }, '[voice] audio-saved notifier failed');
        }
      },
      onDisposed: () => {
        const current = this.calls.get(callId);
        if (current?.session === session) this.calls.delete(callId);
      },
    });

    const active: ActiveCall = {
      callId,
      projectId: options.projectId,
      sessionId: options.sessionId,
      session,
    };
    this.calls.set(callId, active);

    return this.makeHandle(active, ws);
  }

  private getIsolationProvider(): AlkoveIsolationProvider {
    if (this.isolationProvider) return this.isolationProvider;
    this.isolationProvider = new AlkoveIsolationProvider({
      ...(this.voiceLogger ? { logger: this.voiceLogger } : {}),
    });
    return this.isolationProvider;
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
    const worker = this.vadWorker;
    this.vadWorker = undefined;
    this.vadPrewarmStarted = false;
    if (worker) {
      try {
        await worker.dispose?.();
      } catch (err) {
        this.deps.logger?.warn({ err }, '[voice] Failed to dispose VAD worker');
      }
    }
    const isolation = this.isolationProvider;
    this.isolationProvider = undefined;
    if (isolation) {
      try {
        await isolation.dispose?.();
      } catch (err) {
        this.deps.logger?.warn({ err }, '[voice] Failed to dispose isolation provider');
      }
    }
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
