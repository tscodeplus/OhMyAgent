/**
 * Voice gateway routes (MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md §11.5 / §10 R7-R8).
 *
 * - `GET /api/voice/status` — enabled/capabilities only, no secrets; reads the
 *   live config so a hot reload flips the WebUI voice button without restart.
 * - `GET /ws/voice` upgrade — its own `ws` noServer listener matching only
 *   `/ws/voice` (Vite HMR and `/ws` are untouched), token verified from the
 *   query string (`verifyToken`, WebSocket cannot carry Authorization),
 *   project/session existence validated, then `VoiceService.openCall()`.
 *
 * Registered after the WebSocketManager exists so voice turns can broadcast
 * `agent_turn_complete` through the normal WebUI push channel.
 */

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
import { voiceAudioHistory } from '../../voice/audio-history.js';
import { normalizeClientIp, VoiceRateLimiter } from '../../voice/rate-limit.js';
import { voiceMetrics } from '../../voice/metrics.js';

export const VOICE_WS_PATH = '/ws/voice';
/** Control frames are small JSON; audio frames are ~1–2 KiB. 256 KiB is generous. */
export const VOICE_WS_MAX_PAYLOAD_BYTES = 256 * 1024;

export interface VoiceRouteConfig {
  voiceService?: VoiceService;
  /** Live config getter (`loadConfig()` in production). */
  getConfig: () => AppConfig;
  projectStore: ProjectStore;
  db: Database.Database;
  logger?: VoiceServiceLogger;
}

interface UpgradeSocket {
  write(data: string): unknown;
  destroy(): void;
}

function rejectUpgrade(socket: UpgradeSocket, status: number, reason: string, code: string): void {
  const body = JSON.stringify({ error: code, message: reason });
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

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return Buffer.from(String(data));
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

export function registerVoiceRoutes(app: FastifyInstance, cfg: VoiceRouteConfig): void {
  const logger = cfg.logger;
  const rateLimiter = new VoiceRateLimiter();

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
    const info = voiceAudioHistory.readInfo(sessionId, turnId, role);
    if (!info) {
      return reply.status(404).send({ error: 'Not Found', message: 'Audio clip not found' });
    }
    const data = voiceAudioHistory.readBytes(sessionId, turnId, role);
    if (!data || data.length === 0) {
      return reply.status(404).send({ error: 'Not Found', message: 'Audio clip not found' });
    }
    const total = data.length;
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
      const sliced = data.subarray(start, end + 1);
      return reply
        .status(206)
        .headers({
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(sliced.length),
        })
        .send(sliced);
    }
    return reply
      .headers({
        ...baseHeaders,
        'Content-Length': String(total),
      })
      .send(data);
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
        vadLocation: voice?.vad?.location ?? 'client',
        uplinkMode:
          voice?.vad?.location === 'server' ? (voice?.uplinkMode ?? 'continuous') : 'gated',
        ptt: true,
        isolation: voice?.isolation?.enabled ? voice.isolation.location : 'off',
        prewarmRuntime: voice?.latency?.prewarmRuntime ?? true,
        prefetchOnPartial: voice?.latency?.prefetchOnPartial ?? true,
        speculativeTurn: voice?.latency?.speculativeTurn ?? true,
        speakQuestions: voice?.output?.speakQuestions ?? true,
        answerQuestionsByVoice: voice?.output?.answerQuestionsByVoice ?? 'options',
        sttConfigured,
        ttsConfigured,
        reconnectGraceMs: voice?.reconnectGraceMs ?? 20_000,
      },
    });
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

      const clientIp = normalizeClientIp(request.socket?.remoteAddress);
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
        rejectUpgrade(socket, 429, 'Too Many Requests', 'rate_limited');
        return;
      }

      const token = url.searchParams.get('token') || '';
      if (!verifyToken(token)) {
        rejectUpgrade(socket, 401, 'Unauthorized', 'unauthorized');
        return;
      }

      const voice = cfg.getConfig().voice;
      if (!voice?.enabled) {
        rejectUpgrade(socket, 503, 'Service Unavailable', 'voice_disabled');
        return;
      }
      const voiceService = cfg.voiceService;
      if (!voiceService) {
        rejectUpgrade(socket, 503, 'Service Unavailable', 'voice_unavailable');
        return;
      }

      const projectId = url.searchParams.get('projectId') || '';
      const sessionId = url.searchParams.get('sessionId') || '';
      if (!projectId || !sessionId) {
        rejectUpgrade(socket, 400, 'Bad Request', 'missing_project_or_session');
        return;
      }

      if (!cfg.projectStore.getById(projectId)) {
        rejectUpgrade(socket, 404, 'Not Found', 'project_not_found');
        return;
      }
      const sessionState = validateSession(cfg.db, sessionId, projectId);
      if (sessionState === 'missing') {
        rejectUpgrade(socket, 404, 'Not Found', 'session_not_found');
        return;
      }
      if (sessionState === 'mismatch') {
        rejectUpgrade(socket, 403, 'Forbidden', 'session_project_mismatch');
        return;
      }
      if (sessionState === 'unavailable') {
        rejectUpgrade(socket, 503, 'Service Unavailable', 'session_lookup_failed');
        return;
      }
      const resumeCallId = url.searchParams.get('callId') || '';
      if (resumeCallId.length > 128) {
        rejectUpgrade(socket, 400, 'Bad Request', 'invalid_call_id');
        return;
      }
      if (resumeCallId) {
        // Reconnect path: validate ownership/resumability before upgrading.
        // A reconnect does not open a second call or consume call admission.
        const info = voiceService.getActiveCallInfo?.(resumeCallId);
        if (!info) {
          rejectUpgrade(socket, 404, 'Not Found', 'call_not_found');
          return;
        }
        if (info.projectId !== projectId || info.sessionId !== sessionId) {
          rejectUpgrade(socket, 403, 'Forbidden', 'call_ownership_mismatch');
          return;
        }
        if (!info.resumable) {
          rejectUpgrade(socket, 409, 'Conflict', 'call_not_resumable');
          return;
        }
      } else {
        if (voiceService.hasActiveCallForSession(sessionId)) {
          rejectUpgrade(socket, 409, 'Conflict', 'call_already_active');
          return;
        }
        const callDecision = rateLimiter.allowCall(clientIp, limits, voiceService.activeCallCount);
        if (!callDecision.allowed) {
          rejectUpgrade(
            socket,
            callDecision.reason === 'max_concurrent_calls' ? 503 : 429,
            callDecision.reason === 'max_concurrent_calls'
              ? 'Service Unavailable'
              : 'Too Many Requests',
            callDecision.reason === 'max_concurrent_calls' ? 'call_capacity' : 'call_rate_limited',
          );
          return;
        }
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        try {
          let call: VoiceCallHandle;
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
            try {
              ws.send(JSON.stringify({ type: 'error', code, message, recoverable: false }));
            } catch {
              /* socket already gone */
            }
            try {
              ws.close(1011, code);
            } catch {
              /* already closed */
            }
            return;
          }

          wireVoiceSocket(ws, call, logger);
        } catch (err) {
          safeWarn(logger, err, '[voice] Upgrade callback failed', { projectId, sessionId });
          try {
            ws.close(1011, 'internal_error');
          } catch {
            /* already closed */
          }
        }
      });
    } catch (err) {
      safeWarn(logger, err, '[voice] /ws/voice upgrade handler failed');
      rejectUpgrade(socket, 500, 'Internal Server Error', 'internal_error');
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
 * JSON control frames are serialized through a promise chain so two messages
 * keep arrival order; every promise has a catch (no floating rejections — an
 * unhandled rejection exits the gateway). Binary frames go straight to the
 * session's PCM sink. close/error funnel into an idempotent dispose.
 */
function wireVoiceSocket(ws: WebSocket, call: VoiceCallHandle, logger?: VoiceServiceLogger): void {
  let jsonChain: Promise<void> = Promise.resolve();
  const enqueueJson = (msg: unknown): void => {
    jsonChain = jsonChain
      .then(() => {
        if (!call.isCurrentSocket(ws as unknown as VoiceSocketLike)) return;
        return call.handleJson(msg);
      })
      .catch((err) => {
        logger?.warn({ err, callId: call.callId }, '[voice] handleJson failed');
      });
  };

  ws.on('message', (data, isBinary) => {
    if (!call.isCurrentSocket(ws as unknown as VoiceSocketLike)) return;
    if (isBinary) {
      try {
        call.handleBinary(toBuffer(data));
      } catch (err) {
        logger?.warn({ err, callId: call.callId }, '[voice] handleBinary failed');
      }
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(toBuffer(data).toString('utf8'));
    } catch {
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
      return;
    }
    enqueueJson(msg);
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
