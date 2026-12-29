/**
 * Voice gateway routes (MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md §11.5 / §10 R7-R8).
 *
 * - `GET /api/voice/status` — enabled/capabilities only, no secrets; reads the
 *   live config so a hot reload flips the WebUI voice button without restart.
 * - `GET /api/voice/audio` — authenticated playback of archived WAV clips,
 *   streamed from disk with HTTP byte-range support.
 * - `GET /ws/voice` upgrade — its own `ws` noServer listener matching only
 *   `/ws/voice` (Vite HMR and `/ws` are untouched), token verified from the
 *   query string (`verifyToken`, WebSocket cannot carry Authorization),
 *   project/session existence validated, then `VoiceService.openCall()`.
 *
 * Upgrade rejections are delivered over the accepted WebSocket as a protocol
 * `error` frame followed by a documented close code (see
 * `VOICE_ERROR_CLOSE_CODES` / docs/REALTIME_VOICE.md), so a browser can tell
 * busy/rate-limited/unauthorized apart instead of seeing only `connection_lost`.
 * Non-WebSocket callers of the upgrade event still receive the HTTP status.
 *
 * Registered after the WebSocketManager exists so voice turns can broadcast
 * `agent_turn_complete` through the normal WebUI push channel.
 */

import { createReadStream } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { verifyToken } from '../webui-auth.js';
import type { AppConfig } from '../types.js';
import type { ProjectStore } from './project-store.js';
import {
  VoiceServiceError,
  type VoiceCallHandle,
  type VoiceService,
  type VoiceServiceLogger,
} from '../../voice/service.js';
import type { VoiceSocketLike } from '../../voice/types.js';
import {
  voiceAudioHistory,
  type VoiceAudioClipLocation,
  type VoiceAudioRole,
} from '../../voice/audio-history.js';
import { resolveClientIp, VoiceRateLimiter } from '../../voice/rate-limit.js';
import { voiceMetrics } from '../../voice/metrics.js';
import {
  decodeEnrollmentAudio,
  embedVoiceprintFromPcm16le,
  OWNER_PROFILE_ID,
  VoiceprintStore,
  VOICEPRINT_MAX_AUDIO_BYTES,
  WHISPER_PROFILE_ID,
  type VoiceprintJson,
} from '../../voice/voiceprint/index.js';

export const VOICE_WS_PATH = '/ws/voice';
/** Control frames are small JSON; audio frames are ~1–2 KiB. 256 KiB is generous. */
export const VOICE_WS_MAX_PAYLOAD_BYTES = 256 * 1024;

/**
 * Protocol `error` frame codes → WebSocket close codes for pre-call / upgrade
 * rejections and openCall failures. 4401/4404/4409/4429/4503 are custom
 * application codes the WebUI maps to localized messages; 4400/4403 cover
 * malformed/forbidden requests, and 1011 is the standard internal error.
 */
export const VOICE_ERROR_CLOSE_CODES: Readonly<Record<string, number>> = {
  unauthorized: 4401,
  rate_limited: 4429,
  call_rate_limited: 4429,
  voice_disabled: 4503,
  voice_unavailable: 4503,
  disabled: 4503,
  invalid_config: 4503,
  provider_unavailable: 4503,
  turn_runner_unavailable: 4503,
  session_lookup_failed: 4503,
  call_capacity: 4503,
  project_not_found: 4404,
  session_not_found: 4404,
  call_not_found: 4404,
  session_project_mismatch: 4403,
  call_ownership_mismatch: 4403,
  missing_project_or_session: 4400,
  invalid_call_id: 4400,
  call_already_active: 4409,
  call_not_resumable: 4409,
  session_busy: 4409,
  internal_error: 1011,
};

interface UpgradeRejectionMeta {
  status: number;
  reason: string;
  closeCode: number;
}

function rejectionMeta(code: string): UpgradeRejectionMeta {
  const closeCode = VOICE_ERROR_CLOSE_CODES[code] ?? 1011;
  switch (code) {
    case 'rate_limited':
    case 'call_rate_limited':
      return { status: 429, reason: 'Too Many Requests', closeCode };
    case 'unauthorized':
      return { status: 401, reason: 'Unauthorized', closeCode };
    case 'missing_project_or_session':
    case 'invalid_call_id':
      return { status: 400, reason: 'Bad Request', closeCode };
    case 'project_not_found':
    case 'session_not_found':
    case 'call_not_found':
      return { status: 404, reason: 'Not Found', closeCode };
    case 'session_project_mismatch':
    case 'call_ownership_mismatch':
      return { status: 403, reason: 'Forbidden', closeCode };
    case 'call_already_active':
    case 'call_not_resumable':
    case 'session_busy':
      return { status: 409, reason: 'Conflict', closeCode };
    case 'voice_disabled':
    case 'voice_unavailable':
    case 'disabled':
    case 'invalid_config':
    case 'provider_unavailable':
    case 'turn_runner_unavailable':
    case 'session_lookup_failed':
    case 'call_capacity':
      return { status: 503, reason: 'Service Unavailable', closeCode };
    default:
      return { status: 500, reason: 'Internal Server Error', closeCode };
  }
}

export function closeCodeForVoiceError(code: string): number {
  return VOICE_ERROR_CLOSE_CODES[code] ?? 1011;
}

export interface VoiceAudioProbe {
  probeAudio(
    sessionId: string,
    turnId: string,
    role: VoiceAudioRole,
  ): Promise<VoiceAudioClipLocation | undefined>;
}

export type VoiceprintEmbedder = (
  pcm16le: Buffer,
  sampleRate: number,
) => Promise<{ print: VoiceprintJson; seconds: number }>;

export interface VoiceRouteConfig {
  voiceService?: VoiceService;
  /** Owner voiceprint persistence; defaults to the voice service's store. */
  voiceprintStore?: VoiceprintStore;
  /** Override Alkove embedding (tests); defaults to real Timbre embed. */
  voiceprintEmbedder?: VoiceprintEmbedder;
  /** Live config getter (`loadConfig()` in production). */
  getConfig: () => AppConfig;
  projectStore: ProjectStore;
  db: Database.Database;
  logger?: VoiceServiceLogger;
  /** Override archived-clip store (tests); defaults to `voiceAudioHistory`. */
  audioHistory?: VoiceAudioProbe;
  /**
   * Matches the Fastify server's trustProxy setting (the app server enables
   * it). X-Forwarded-For is still only honoured for trusted local proxy peers.
   */
  trustProxy?: boolean;
}

interface UpgradeSocket {
  write(data: string): unknown;
  destroy(): void;
}

/** HTTP response used when the caller is not a WebSocket upgrade / cannot be upgraded. */
function rejectUpgradeHttp(
  socket: UpgradeSocket,
  status: number,
  reason: string,
  code: string,
  message: string,
): void {
  const body = JSON.stringify({ error: code, message });
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n` +
        'Connection: close\r\n' +
        'Content-Type: application/json\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        '\r\n' +
        body,
    );
  } catch {
    /* socket already gone */
  }
  try {
    socket.destroy();
  } catch {
    /* already destroyed */
  }
}

/** Logging must never throw out of a rejection/error path. */
function safeWarn(
  logger: VoiceServiceLogger | undefined,
  err: unknown,
  message: string,
  context: Record<string, unknown> = {},
): void {
  try {
    logger?.warn({ err, ...context }, message);
  } catch {
    /* logger fault must not take the listener down */
  }
}

/** Send a terminal protocol error frame, then close with the documented code. */
function sendErrorFrameAndClose(
  ws: WebSocket,
  code: string,
  message: string,
  closeCode: number = closeCodeForVoiceError(code),
  logger?: VoiceServiceLogger,
): void {
  // A socket that drops while the terminal frame/close is in flight must not
  // emit an unhandled 'error' (which would take the whole gateway down).
  ws.on('error', (err) => {
    safeWarn(logger, err, '[voice] WebSocket error after rejection', { code });
  });
  try {
    ws.send(JSON.stringify({ type: 'error', code, message, recoverable: false }));
  } catch {
    /* socket already gone */
  }
  try {
    ws.close(closeCode, code);
  } catch {
    /* already closed */
  }
}

type RawVoiceMessageData = Buffer | ArrayBuffer | Buffer[] | ArrayBufferView | string;

function toBuffer(data: RawVoiceMessageData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return Buffer.from(data, 'utf8');
}

/** Validate the session row exists under the requested project (no cross-project injection). */
function validateSession(
  db: Database.Database,
  sessionId: string,
  projectId: string,
): 'ok' | 'missing' | 'mismatch' | 'unavailable' {
  try {
    const row = db.prepare('SELECT project_id FROM sessions WHERE id = ?').get(sessionId) as
      { project_id?: string | null } | undefined;
    if (!row) return 'missing';
    if (row.project_id !== projectId) return 'mismatch';
    return 'ok';
  } catch {
    return 'unavailable';
  }
}

function isWebSocketUpgrade(request: IncomingMessage): boolean {
  const upgrade = request.headers?.upgrade;
  return typeof upgrade === 'string' && upgrade.toLowerCase() === 'websocket';
}

export function registerVoiceRoutes(app: FastifyInstance, cfg: VoiceRouteConfig): void {
  const logger = cfg.logger;
  const rateLimiter = new VoiceRateLimiter();
  const audioHistory = cfg.audioHistory ?? voiceAudioHistory;
  let warnedUnsupportedVoiceApproval = false;
  // Voiceprint persistence: the caller/composer may inject a store, otherwise
  // use the one owned by VoiceService, or lazily wrap `cfg.db` for standalone
  // route mounts. Construction does not touch SQLite.
  let fallbackVoiceprintStore: VoiceprintStore | undefined;
  const resolveVoiceprintStore = (): VoiceprintStore | undefined => {
    if (cfg.voiceprintStore) return cfg.voiceprintStore;
    const fromService = cfg.voiceService?.getVoiceprintStore?.();
    if (fromService) return fromService;
    if (!fallbackVoiceprintStore && cfg.db) {
      try {
        fallbackVoiceprintStore = new VoiceprintStore(cfg.db);
      } catch {
        fallbackVoiceprintStore = undefined;
      }
    }
    return fallbackVoiceprintStore;
  };
  const embedVoiceprint: VoiceprintEmbedder = cfg.voiceprintEmbedder ?? embedVoiceprintFromPcm16le;
  const parseVoiceprintKind = (raw: unknown): 'normal' | 'whisper' =>
    raw === 'whisper' ? 'whisper' : 'normal';
  const voiceprintIdFor = (kind: 'normal' | 'whisper'): string =>
    kind === 'whisper' ? WHISPER_PROFILE_ID : OWNER_PROFILE_ID;
  const readVoiceprintStatus = (kind: 'normal' | 'whisper' = 'normal') => {
    const store = resolveVoiceprintStore();
    if (!store) return { supported: false, enrolled: false };
    try {
      return store.getStatus(voiceprintIdFor(kind));
    } catch (err) {
      safeWarn(logger, err, '[voice] Failed to read voiceprint status');
      return { supported: false, enrolled: false };
    }
  };

  // ── Historical voice clips: authenticated, token-free metadata URL ──
  // Registered before the voice-enabled checks on purpose: past call audio
  // stays playable in history even after voice is disabled in config.
  app.get('/api/voice/audio', async (request, reply) => {
    const query = (request.query ?? {}) as {
      sessionId?: unknown;
      turnId?: unknown;
      role?: unknown;
    };
    const sessionId = typeof query.sessionId === 'string' ? query.sessionId : '';
    const turnId = typeof query.turnId === 'string' ? query.turnId : '';
    const role = query.role === 'user' || query.role === 'assistant' ? query.role : undefined;
    if (!sessionId || !turnId || !role || sessionId.length > 256 || turnId.length > 512) {
      return reply.status(400).send({ error: 'Bad Request', message: 'Invalid audio reference' });
    }
    const clip = await audioHistory.probeAudio(sessionId, turnId, role);
    if (!clip) {
      return reply.status(404).send({ error: 'Not Found', message: 'Audio clip not found' });
    }
    const total = clip.size;
    const baseHeaders = {
      'Content-Type': 'audio/wav',
      'Cache-Control': 'private, max-age=3600',
      'Accept-Ranges': 'bytes',
    };
    const rangeHeader = request.headers.range;
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        return reply.status(416).header('Content-Range', `bytes */${total}`).send();
      }
      const startRaw = match[1] ?? '';
      const endRaw = match[2] ?? '';
      let start = 0;
      let end = total - 1;
      if (startRaw === '' && endRaw !== '') {
        const suffix = Number.parseInt(endRaw, 10);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          return reply.status(416).header('Content-Range', `bytes */${total}`).send();
        }
        start = Math.max(0, total - suffix);
      } else {
        start = startRaw === '' ? 0 : Number.parseInt(startRaw, 10);
        end = endRaw === '' ? total - 1 : Number.parseInt(endRaw, 10);
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= total ||
          start > end
        ) {
          return reply.status(416).header('Content-Range', `bytes */${total}`).send();
        }
        end = Math.min(end, total - 1);
      }
      const length = end - start + 1;
      const stream = createReadStream(clip.path, { start, end });
      stream.on('error', (err) => {
        request.log.warn({ err, sessionId, turnId, role }, '[voice] audio range stream failed');
      });
      return reply
        .status(206)
        .headers({
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(length),
        })
        .send(stream);
    }
    const stream = createReadStream(clip.path);
    stream.on('error', (err) => {
      request.log.warn({ err, sessionId, turnId, role }, '[voice] audio stream failed');
    });
    return reply
      .headers({
        ...baseHeaders,
        'Content-Length': String(total),
      })
      .send(stream);
  });

  // ── Status: enabled + provider-neutral capabilities, never secrets ──
  app.get('/api/voice/status', async (_request, reply) => {
    let voice: AppConfig['voice'];
    try {
      voice = cfg.getConfig()?.voice;
    } catch (err) {
      safeWarn(logger, err, '[voice] Failed to read live config for status');
      voice = undefined;
    }
    const sttConfigured = Boolean(voice?.stt?.provider);
    const ttsConfigured = Boolean(voice?.tts?.provider);
    // A call cannot open without both providers, so the WebUI button follows
    // actual callability rather than only the `enabled` flag.
    const enabled = voice?.enabled === true && sttConfigured && ttsConfigured;
    // `output.voiceApproval` is accepted by config (and must not be stripped),
    // but spoken approval resolution is not implemented: approvals always stay
    // on screen, so the capability must stay false even when config asks for it.
    const voiceApprovalRequested = voice?.output?.voiceApproval === true;
    if (voiceApprovalRequested && !warnedUnsupportedVoiceApproval) {
      warnedUnsupportedVoiceApproval = true;
      safeWarn(
        logger,
        undefined,
        '[voice] output.voiceApproval is configured but spoken approval is not implemented; approvals stay on screen',
      );
    }
    // Only the server-side Alkove isolation mode exists. `client` is rejected
    // by the config schema; never advertise an unimplemented mode if an old
    // in-memory config object still carries it. Missing fields fall back to the
    // schema defaults (location `server`, provider `alkove`).
    const isolationLocation = voice?.isolation?.location ?? 'server';
    const isolationProvider = voice?.isolation?.provider ?? 'alkove';
    const isolationMode =
      voice?.isolation?.enabled === true &&
      isolationLocation === 'server' &&
      isolationProvider === 'alkove'
        ? 'server'
        : 'off';
    const voiceprintStatus = readVoiceprintStatus();
    const voiceprintMode =
      voice?.isolation?.voiceprint === true
        ? voiceprintStatus.enrolled
          ? 'enrolled'
          : 'missing'
        : 'off';
    return reply.send({
      enabled,
      capabilities: {
        protocol: 1,
        mode: voice?.mode ?? 'cascade',
        inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
        outputFormat: {
          encoding: 'pcm_s16le',
          sampleRate: voice?.tts?.sampleRate ?? 24000,
          channels: 1,
        },
        voiceApproval: false,
        endpointSilenceMs: voice?.endpointSilenceMs ?? 500,
        minSpeechMs: voice?.minSpeechMs ?? 200,
        uplinkPrerollMs: voice?.uplinkPrerollMs ?? 320,
        vadLocation: voice?.vad?.location ?? 'server',
        uplinkMode:
          (voice?.vad?.location ?? 'server') === 'server'
            ? (voice?.uplinkMode ?? 'continuous')
            : 'gated',
        ptt: true,
        isolation: isolationMode,
        voiceprint: voiceprintMode,
        voiceprintVerify:
          voice?.isolation?.voiceprint === true
            ? (voice?.isolation?.voiceprintVerify ?? true)
            : false,
        prewarmRuntime: voice?.latency?.prewarmRuntime ?? true,
        prefetchOnPartial: voice?.latency?.prefetchOnPartial ?? true,
        speculativeTurn: voice?.latency?.speculativeTurn ?? false,
        speakQuestions: voice?.output?.speakQuestions ?? true,
        answerQuestionsByVoice: voice?.output?.answerQuestionsByVoice ?? 'options',
        sttConfigured,
        ttsConfigured,
        reconnectGraceMs: voice?.reconnectGraceMs ?? 20_000,
      },
    });
  });

  // ── Owner voiceprint enrollment (used by Alkove Focus + fallback gate) ──
  // No embedding bytes are returned to the browser; only profile metadata.
  app.get('/api/voice/voiceprint', async (request, reply) => {
    const query = (request.query ?? {}) as { kind?: unknown };
    return reply.send(readVoiceprintStatus(parseVoiceprintKind(query.kind)));
  });

  app.post(
    '/api/voice/voiceprint/enroll',
    { bodyLimit: Math.ceil(VOICEPRINT_MAX_AUDIO_BYTES * 1.4) },
    async (request, reply) => {
      const store = resolveVoiceprintStore();
      if (!store) {
        return reply.status(503).send({
          error: 'voiceprint_unavailable',
          message: 'Voiceprint storage is unavailable',
        });
      }
      const body = (request.body ?? {}) as Record<string, unknown>;
      const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64 : '';
      if (!audioBase64) {
        return reply.status(400).send({
          error: 'bad_request',
          message: 'audioBase64 is required',
        });
      }
      if (audioBase64.length > Math.ceil(VOICEPRINT_MAX_AUDIO_BYTES * 1.4)) {
        return reply.status(413).send({
          error: 'payload_too_large',
          message: 'Enrollment audio is too large',
        });
      }
      const buffer = Buffer.from(audioBase64, 'base64');
      if (buffer.length === 0) {
        return reply.status(400).send({ error: 'bad_request', message: 'Audio payload is empty' });
      }
      const format = typeof body.format === 'string' ? body.format : undefined;
      const sampleRateRaw = body.sampleRate;
      let sampleRate: number | undefined;
      if (sampleRateRaw !== undefined && sampleRateRaw !== null && sampleRateRaw !== '') {
        const parsed =
          typeof sampleRateRaw === 'number'
            ? sampleRateRaw
            : typeof sampleRateRaw === 'string' && sampleRateRaw.trim() !== ''
              ? Number(sampleRateRaw)
              : Number.NaN;
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return reply.status(400).send({
            error: 'invalid_audio',
            message: 'sampleRate must be a positive number',
          });
        }
        sampleRate = parsed;
      }
      let decoded: ReturnType<typeof decodeEnrollmentAudio>;
      try {
        decoded = decodeEnrollmentAudio({
          format,
          buffer,
          ...(sampleRate !== undefined ? { sampleRate } : {}),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(400).send({ error: 'invalid_audio', message });
      }
      let embedded: { print: VoiceprintJson; seconds: number };
      try {
        embedded = await embedVoiceprint(decoded.pcm16le, decoded.sampleRate);
      } catch (err) {
        safeWarn(logger, err, '[voice] Voiceprint embedding failed');
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(503).send({
          error: 'voiceprint_unavailable',
          message: `Voiceprint embedding is unavailable: ${message}`,
        });
      }
      const nameRaw = typeof body.name === 'string' ? body.name.trim() : '';
      const query = (request.query ?? {}) as { kind?: unknown };
      const kind = parseVoiceprintKind(body.kind ?? query.kind);
      const id = voiceprintIdFor(kind);
      try {
        const saved = store.save({
          id,
          print: embedded.print,
          seconds: embedded.seconds,
          ...(nameRaw ? { name: nameRaw.slice(0, 80) } : {}),
        });
        logger?.info?.(
          {
            id: saved.id,
            kind,
            name: saved.name,
            model: saved.model,
            source: saved.source,
            seconds: saved.seconds,
            durationMs: decoded.durationMs,
          },
          kind === 'whisper'
            ? '[voice] Owner whisper voiceprint enrolled'
            : '[voice] Owner voiceprint enrolled',
        );
        return reply.send(store.getStatus(id));
      } catch (err) {
        safeWarn(logger, err, '[voice] Failed to persist voiceprint');
        return reply.status(500).send({
          error: 'voiceprint_store_failed',
          message: 'Failed to store voiceprint',
        });
      }
    },
  );

  app.delete('/api/voice/voiceprint', async (request, reply) => {
    const store = resolveVoiceprintStore();
    if (!store) {
      return reply.status(503).send({
        error: 'voiceprint_unavailable',
        message: 'Voiceprint storage is unavailable',
      });
    }
    const query = (request.query ?? {}) as { kind?: unknown };
    const kind = parseVoiceprintKind(query.kind);
    const id = voiceprintIdFor(kind);
    try {
      const removed = store.clear(id);
      if (removed) {
        logger?.info?.(
          kind === 'whisper'
            ? '[voice] Owner whisper voiceprint deleted'
            : '[voice] Owner voiceprint deleted',
        );
      }
      return reply.send(store.getStatus(id));
    } catch (err) {
      safeWarn(logger, err, '[voice] Failed to delete voiceprint');
      return reply.status(500).send({
        error: 'voiceprint_store_failed',
        message: 'Failed to delete voiceprint',
      });
    }
  });

  // ── Voice observability: counters + latency/VAD histograms, no secrets ──
  app.get('/api/voice/metrics', async (_request, reply) => {
    const snapshot = cfg.voiceService?.getMetricsSnapshot() ?? voiceMetrics.snapshot();
    return reply.send({
      ...snapshot,
      activeCalls: cfg.voiceService?.activeCallCount ?? 0,
    });
  });

  // ── /ws/voice upgrade (noServer so other Upgrade paths pass through) ──
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: VOICE_WS_MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
  });

  // Reject a pre-upgrade request. A real WebSocket caller receives an accepted
  // connection with a protocol error frame + documented close code; a caller
  // without WebSocket upgrade headers keeps the old HTTP JSON rejection/status.
  const rejectUpgrade = (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    code: string,
    message: string,
  ): void => {
    const meta = rejectionMeta(code);
    if (isWebSocketUpgrade(request)) {
      try {
        wss.handleUpgrade(request, socket, head, (ws) => {
          sendErrorFrameAndClose(ws, code, message, meta.closeCode, logger);
        });
        return;
      } catch (err) {
        safeWarn(logger, err, '[voice] Failed to accept WebSocket for rejection frame', { code });
      }
    }
    rejectUpgradeHttp(socket as unknown as UpgradeSocket, meta.status, meta.reason, code, message);
  };

  // This is a raw EventEmitter callback (not a Fastify route): anything thrown
  // here would escape to uncaughtException and shut the gateway down. Config
  // reads and synchronous SQLite lookups can throw, so wrap the whole path.
  app.server.on('upgrade', (request, socket, head) => {
    try {
      // A malformed Host/URL would throw inside the upgrade listener — guard first.
      let url: URL;
      try {
        url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
      } catch {
        socket.destroy();
        return;
      }
      if (url.pathname !== VOICE_WS_PATH) return;

      const clientIp = resolveClientIp(request, {
        trustProxy: cfg.trustProxy ?? true,
      });
      const liveVoice = cfg.getConfig().voice;
      const limits = liveVoice?.rateLimit ?? {
        maxConcurrentCalls: 8,
        maxAttemptsPerIp: 30,
        attemptWindowSec: 60,
        maxCallsPerIp: 20,
        callWindowSec: 600,
      };
      const attemptDecision = rateLimiter.consumeAttempt(clientIp, limits);
      if (!attemptDecision.allowed) {
        rejectUpgrade(
          request,
          socket,
          head,
          'rate_limited',
          'Too many connection attempts; retry later',
        );
        return;
      }

      const token = url.searchParams.get('token') || '';
      if (!verifyToken(token)) {
        rejectUpgrade(request, socket, head, 'unauthorized', 'Unauthorized');
        return;
      }

      const voice = cfg.getConfig().voice;
      if (!voice?.enabled) {
        rejectUpgrade(request, socket, head, 'voice_disabled', 'Voice is disabled');
        return;
      }
      const voiceService = cfg.voiceService;
      if (!voiceService) {
        rejectUpgrade(request, socket, head, 'voice_unavailable', 'Voice service unavailable');
        return;
      }

      const projectId = url.searchParams.get('projectId') || '';
      const sessionId = url.searchParams.get('sessionId') || '';
      if (!projectId || !sessionId) {
        rejectUpgrade(
          request,
          socket,
          head,
          'missing_project_or_session',
          'projectId and sessionId are required',
        );
        return;
      }

      if (!cfg.projectStore.getById(projectId)) {
        rejectUpgrade(request, socket, head, 'project_not_found', 'Project not found');
        return;
      }
      const sessionState = validateSession(cfg.db, sessionId, projectId);
      if (sessionState === 'missing') {
        rejectUpgrade(request, socket, head, 'session_not_found', 'Session not found');
        return;
      }
      if (sessionState === 'mismatch') {
        rejectUpgrade(
          request,
          socket,
          head,
          'session_project_mismatch',
          'Session does not belong to this project',
        );
        return;
      }
      if (sessionState === 'unavailable') {
        rejectUpgrade(request, socket, head, 'session_lookup_failed', 'Session lookup failed');
        return;
      }
      const resumeCallId = url.searchParams.get('callId') || '';
      if (resumeCallId.length > 128) {
        rejectUpgrade(request, socket, head, 'invalid_call_id', 'Invalid callId');
        return;
      }
      if (resumeCallId) {
        // Reconnect path: validate ownership/resumability before upgrading.
        // A reconnect does not open a second call or consume call admission.
        const info = voiceService.getActiveCallInfo?.(resumeCallId);
        if (!info) {
          rejectUpgrade(request, socket, head, 'call_not_found', 'Call not found');
          return;
        }
        if (info.projectId !== projectId || info.sessionId !== sessionId) {
          rejectUpgrade(
            request,
            socket,
            head,
            'call_ownership_mismatch',
            'Call does not belong to this project/session',
          );
          return;
        }
        if (!info.resumable) {
          rejectUpgrade(request, socket, head, 'call_not_resumable', 'Call is not resumable');
          return;
        }
      } else {
        if (voiceService.hasActiveCallForSession(sessionId)) {
          rejectUpgrade(
            request,
            socket,
            head,
            'call_already_active',
            'Session already has an active voice call',
          );
          return;
        }
        const callDecision = rateLimiter.allowCall(clientIp, limits, voiceService.activeCallCount);
        if (!callDecision.allowed) {
          if (callDecision.reason === 'max_concurrent_calls') {
            rejectUpgrade(request, socket, head, 'call_capacity', 'Voice capacity is full');
          } else {
            rejectUpgrade(
              request,
              socket,
              head,
              'call_rate_limited',
              'Too many calls; retry later',
            );
          }
          return;
        }
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        let call: VoiceCallHandle | undefined;
        try {
          try {
            if (resumeCallId) {
              call = voiceService.reattachCall(ws as unknown as VoiceSocketLike, {
                projectId,
                sessionId,
                callId: resumeCallId,
              });
            } else {
              call = voiceService.openCall(ws as unknown as VoiceSocketLike, {
                projectId,
                sessionId,
              });
              rateLimiter.recordCall(clientIp, limits);
            }
          } catch (err) {
            const code = err instanceof VoiceServiceError ? err.code : 'voice_unavailable';
            const message = err instanceof Error ? err.message : String(err);
            safeWarn(logger, err, '[voice] Failed to open call', { projectId, sessionId });
            sendErrorFrameAndClose(ws, code, message, closeCodeForVoiceError(code), logger);
            return;
          }

          wireVoiceSocket(ws, call, logger);
        } catch (err) {
          safeWarn(logger, err, '[voice] Upgrade callback failed', { projectId, sessionId });
          if (call) {
            call.dispose('internal_error').catch((disposeErr) => {
              safeWarn(logger, disposeErr, '[voice] Failed to dispose call after wiring failure', {
                callId: call?.callId,
              });
            });
          }
          sendErrorFrameAndClose(ws, 'internal_error', 'Internal server error', 1011, logger);
        }
      });
    } catch (err) {
      safeWarn(logger, err, '[voice] /ws/voice upgrade handler failed');
      rejectUpgrade(request, socket, head, 'internal_error', 'Internal server error');
    }
  });

  app.addHook('onClose', async () => {
    for (const client of wss.clients) {
      try {
        client.close(1001, 'server_shutdown');
      } catch {
        /* already closed */
      }
    }
    try {
      wss.close();
    } catch {
      /* already closed */
    }
    try {
      await cfg.voiceService?.closeAll();
    } catch (err) {
      logger?.warn({ err }, '[voice] closeAll failed during shutdown');
    }
  });
}

/**
 * Wire one WebSocket to its VoiceCallSession.
 *
 * Every inbound frame (JSON control and binary PCM) goes through ONE promise
 * chain so arrival order is preserved: a client that sends `speech.start` /
 * `ptt.start` and immediately streams PCM can never have the PCM handled
 * before the control state is applied. Each promise has a catch (no floating
 * rejections — an unhandled rejection exits the gateway). close/error funnel
 * into an idempotent dispose.
 */
function wireVoiceSocket(ws: WebSocket, call: VoiceCallHandle, logger?: VoiceServiceLogger): void {
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (label: string, task: () => void | Promise<void>): void => {
    chain = chain
      .then(async () => {
        if (!call.isCurrentSocket(ws as unknown as VoiceSocketLike)) return;
        await task();
      })
      .catch((err) => {
        logger?.warn({ err, callId: call.callId, label }, '[voice] frame handling failed');
      });
  };

  ws.on('message', (data, isBinary) => {
    if (!call.isCurrentSocket(ws as unknown as VoiceSocketLike)) return;
    if (isBinary) {
      // ws delivers one immutable Buffer per message; the ordered chain only
      // reads it, so pass it through without a second per-frame copy. RawData
      // arrays/ArrayBuffers are normalized to a Buffer by toBuffer().
      const frame = toBuffer(data);
      enqueue('binary', () => call.handleBinary(frame));
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(toBuffer(data).toString('utf8'));
    } catch {
      enqueue('bad_json', () => {
        try {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: 'bad_message',
              message: 'Malformed JSON control frame',
              recoverable: true,
            }),
          );
        } catch {
          /* socket already gone */
        }
      });
      return;
    }
    enqueue('json', () => call.handleJson(msg));
  });

  ws.on('close', () => {
    call.handleSocketDrop(ws as unknown as VoiceSocketLike, 'ws_close');
  });
  ws.on('error', (err) => {
    if (!call.isCurrentSocket(ws as unknown as VoiceSocketLike)) return;
    logger?.warn({ err, callId: call.callId }, '[voice] WebSocket error');
    call.handleSocketDrop(ws as unknown as VoiceSocketLike, 'ws_error');
  });
}
