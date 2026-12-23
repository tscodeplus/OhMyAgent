/**
 * Chat SSE Streaming Routes
 *
 * POST /api/projects/:projectId/chat
 * Body: { sessionId, message }
 * Returns: SSE stream with text_delta, tool_call_start, tool_call_end, thinking, done, error events
 */

import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { AgentService } from '../../agent/agent-service.js';
import type { FooterConfig } from '../types.js';
import type { ProjectStore } from './project-store.js';
import type { AgentManager } from '../../agent/agent-manager.js';
import type { AppConfig } from '../../app/types.js';
import { resolveModelRef } from '../../agent/model-resolver.js';
import type { CommandDeps } from '../../commands/command-handler.js';
import type { CommandRegistry } from '../../commands/command-registry.js';
import type { WebSocketManager } from './websocket.js';
import type { ChatStreamEvent, ChatStreamHub } from './chat-stream-hub.js';
import { handleCommand } from '../../commands/command-handler.js';
import { createWebUIApprovalSender } from './approval-sender.js';
import { createWebUIUserQuestionSender } from './user-question-sender.js';
import { SSEReplyDispatcher, debugLog } from './sse-dispatcher.js';
import { MessageRepository } from '../../memory/repositories/message-repository.js';
import type { UserQuestionSender } from '../../agent/user-question-port.js';
import { safeEqual } from '../../shared/safe-equal.js';
// Reuse the gateway's existing sliding-window limiter rather than a second
// implementation. (Ideally this class lives in src/shared — src/ should not
// depend on extensions/ — but moving it is out of scope for these routes.)
import { SlidingWindowRateLimiter } from '../../channel/rate-limiter.js';
import { createSendMediaTool } from '../../tools/builtins/multimodal/send-media-tool.js';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getContextStatsSnapshot } from '../../agent/context-stats.js';
import { getCacheVerdictSnapshot } from '../../agent/cache-head.js';
import { getAppVersion } from '../version.js';
import { isThinkingPolicy } from '../../agent/reasoning-levels.js';

import { dataPath } from '../../shared/agent-home.js';

/**
 * Persist one `/slash` exchange — the user command plus the reply, when the
 * command produced one — so it survives a frontend refetch.
 *
 * Goes through `MessageRepository` rather than raw SQL: the INSERT this used to
 * run never touched `messages_fts_jieba`, so a command exchange was invisible to
 * `session_search` and to the message lane of `/api/search`.
 */
async function persistCommandExchange(
  db: Database.Database,
  sessionId: string,
  rawMessage: string,
  clientMsgId: string | undefined,
  reply: string | undefined,
): Promise<void> {
  const { v4: uuidv4 } = await import('uuid');
  const repo = new MessageRepository(db);
  const now = Date.now();
  // Reuse the client's message id when provided so the frontend can dedupe its
  // streaming copy against this row.
  repo.create({
    id: clientMsgId ?? uuidv4(),
    session_id: sessionId,
    role: 'user',
    content: rawMessage.trim(),
    created_at: now,
  });
  if (reply) {
    repo.create({
      id: uuidv4(),
      session_id: sessionId,
      role: 'assistant',
      content: reply,
      created_at: now,
    });
  }
  db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
}

/**
 * Headers shared by both SSE endpoints (chat POST and stream re-attach GET).
 * `no-cache` + `X-Accel-Buffering: no` keep proxies from holding frames back.
 */
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

// ─── Chat Route Config ───

export interface ChatRouteConfig {
  agentService: AgentService;
  projectStore: ProjectStore;
  db?: Database.Database;
  getFooterConfig?: () => FooterConfig;
  /** Lazy getter for showReasoning — whether the reasoning lane is streamed.
   *  The activity strip's phase/timer is not affected. */
  getShowReasoning?: () => boolean;
  agentManager?: AgentManager;
  /** Lazy getter for the app config — used to resolve the chat input's
   *  model override (provider/modelId ref → ModelInstance). */
  getConfig?: () => AppConfig;
  commandDeps?: CommandDeps;
  commandRegistry?: CommandRegistry;
  wsManager?: WebSocketManager;
  /** Registry for per-session UserQuestionSender instances (ask_user_question tool). */
  userQuestionSenderRegistry?: Map<string, UserQuestionSender>;
  /** Registry for pending harness approval promises (SSE → decide endpoint). */
  harnessApprovalRegistry?: Map<
    string,
    (result: import('../../harness/types.js').HarnessApprovalResult) => void
  >;
  /**
   * In-flight stream hub. When present, a turn's SSE events are folded into a
   * reconnect baseline so a tab that comes back mid-turn (session switch,
   * reload, dropped connection) continues the live stream instead of losing
   * everything streamed so far — see GET .../chat/stream below.
   */
  streamHub?: ChatStreamHub;
}

// ─── Login throttling ───
//
// POST /api/auth/login is the only authentication factor on the public API
// surface and used to be unlimited. Budgets (documented on purpose):
//   per IP: 20 attempts / 60 s. The WebUI attempts exactly one login per page
//     load, so this tolerates a whole office or phone fleet behind one NAT
//     egress (≈20 reloads a minute) while still cutting online guessing of a
//     weak WEBUI_TOKEN by two orders of magnitude.
//   global: 120 attempts / 60 s across all clients. The per-IP key is only as
//     good as the client address, and the server runs with trustProxy enabled
//     (extensions/channel-feishu/feishu-server.ts), so X-Forwarded-For can be
//     rotated. Without a direct-connection deployment the global window is the
//     limit that actually bounds a brute-force run.
export const LOGIN_WINDOW_MS = 60_000;
export const LOGIN_MAX_ATTEMPTS_PER_IP = 20;
export const LOGIN_MAX_ATTEMPTS_GLOBAL = 120;

let loginRateLimiter = new SlidingWindowRateLimiter(LOGIN_MAX_ATTEMPTS_PER_IP, LOGIN_WINDOW_MS);
let loginRateLimiterGlobal = new SlidingWindowRateLimiter(
  LOGIN_MAX_ATTEMPTS_GLOBAL,
  LOGIN_WINDOW_MS,
);

/** Test seam: drop all accumulated login-attempt state. */
export function resetLoginRateLimits(): void {
  loginRateLimiter.destroy();
  loginRateLimiterGlobal.destroy();
  loginRateLimiter = new SlidingWindowRateLimiter(LOGIN_MAX_ATTEMPTS_PER_IP, LOGIN_WINDOW_MS);
  loginRateLimiterGlobal = new SlidingWindowRateLimiter(LOGIN_MAX_ATTEMPTS_GLOBAL, LOGIN_WINDOW_MS);
}

export function registerChatRoutes(app: FastifyInstance, cfg: ChatRouteConfig): void {
  // Auth endpoint — used by frontend to validate token
  app.post('/api/auth/login', async (request, reply) => {
    // Counted before the token comparison so guessing and reload storms share
    // one budget. Rejecting a legitimate user for a minute is recoverable;
    // an unthrottled oracle is not.
    const throttled =
      !loginRateLimiter.check(request.ip || 'unknown') || !loginRateLimiterGlobal.check('global');
    if (throttled) {
      return reply
        .header('Retry-After', String(Math.ceil(LOGIN_WINDOW_MS / 1000)))
        .status(429)
        .send({ error: 'Too Many Requests', message: 'Too many login attempts, try again later' });
    }

    const { token } = request.body as { token?: string };
    const { getWebUIToken } = await import('../webui-auth.js');
    if (!token || !safeEqual(token, getWebUIToken())) {
      return reply.status(401).send({ error: 'Unauthorized', message: 'Invalid token' });
    }
    return reply.send({ ok: true, token: getWebUIToken() });
  });

  // Verify token endpoint
  app.get('/api/auth/verify', async (request, reply) => {
    const header = request.headers.authorization;
    if (!header) {
      return reply.send({ valid: false });
    }
    const token = header.split(' ')[1];
    const { getWebUIToken } = await import('../webui-auth.js');
    return reply.send({ valid: safeEqual(token, getWebUIToken()) });
  });

  // Health check — uses cached version so in-flight git updates
  // don't change the reported version before restart.
  app.get('/api/health', async (_request, reply) => {
    // `context` is the read-only answer to "is this gateway about to start
    // trimming conversations?" — the trim is silent when it does not fire, and
    // a trim moves the provider's cache anchor. Each entry is one session's
    // last request; nothing here mutates state.
    const context = getContextStatsSnapshot();
    // Review 2026-12-07 #P10: the per-turn cache verdicts (warm / head-changed /
    // prefix-changed / provider-miss / cold-start) used to live only in message
    // metadata and the log; the distribution answers "is the head actually
    // stable?" in one look, next to the trim-pressure numbers.
    const cache = getCacheVerdictSnapshot();
    return reply.send({
      ok: true,
      version: getAppVersion(),
      timestamp: new Date().toISOString(),
      cache: {
        sessions: cache.sessions,
        verdicts: cache.verdicts,
        avgCacheHitRate: cache.avgCacheHitRate,
      },
      context: {
        sessions: context.sessions,
        trimmedSessions: context.trimmedSessions,
        maxTranscriptMessages: context.maxTranscriptMessages,
        worstPressure: context.worstPressure
          ? {
              sessionId: context.worstPressure.sessionId,
              tokens: context.worstPressure.tokens,
              budgetTokens: context.worstPressure.budgetTokens,
              pressure: Number(context.worstPressure.pressure.toFixed(3)),
              transcriptMessages: context.worstPressure.transcriptMessages,
              trimmed: context.worstPressure.trimmed,
            }
          : null,
      },
    });
  });

  // Session-pinned chat-input selectors (agent / model / reasoning level).
  // GET returns the pins so the WebUI can restore its selector state on mount
  // and session switch (survives page reloads). POST applies changes
  // immediately — the selectors must not depend on sending a message to stick.
  // Null clears a pin (back to the configured chain); absent fields are left
  // untouched. Pins are persisted on the session row (`metadata.composer`), so a
  // restart restores the selectors — and any server-side turn that starts before
  // the tab reconnects (a completion wake recovered at boot) runs on the operator's
  // pick instead of the default model.
  app.get('/api/projects/:projectId/chat/session-overrides', async (request, reply) => {
    const { sessionId } = request.query as { sessionId?: string };
    if (!sessionId) {
      return reply.status(400).send({ error: 'Bad Request', message: 'sessionId is required' });
    }
    return reply.send({
      agentId: cfg.agentService.getSessionAgentId(sessionId) ?? null,
      model: cfg.agentService.getSessionModel(sessionId) ?? null,
      reasoningLevel: cfg.agentService.getSessionReasoningLevel(sessionId) ?? null,
    });
  });

  app.post('/api/projects/:projectId/chat/session-overrides', async (request, reply) => {
    const { sessionId, agentId, model, reasoningLevel } = (request.body ?? {}) as {
      sessionId?: string;
      agentId?: string | null;
      model?: string | null;
      reasoningLevel?: string | null;
    };
    if (!sessionId) {
      return reply.status(400).send({ error: 'Bad Request', message: 'sessionId is required' });
    }
    if (agentId === null) {
      cfg.agentService.clearSessionAgentId(sessionId);
    } else if (agentId) {
      // Only pin agents the manager actually knows — mirrors the chat POST guard.
      if (!cfg.agentManager || cfg.agentManager.get(agentId)) {
        cfg.agentService.setSessionAgentId(sessionId, agentId);
      }
    }
    if (model === null) {
      cfg.agentService.clearSessionModel(sessionId);
    } else if (model) {
      cfg.agentService.setSessionModel(sessionId, model);
    }
    if (reasoningLevel === null) {
      cfg.agentService.clearSessionReasoningLevel(sessionId);
    } else if (reasoningLevel && isThinkingPolicy(reasoningLevel)) {
      cfg.agentService.setSessionReasoningLevel(sessionId, reasoningLevel);
    }
    return reply.send({ ok: true });
  });

  // SSE chat endpoint
  app.post('/api/projects/:projectId/chat', async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const {
      sessionId,
      message: rawMessage,
      clientMsgId,
      agentId: requestedAgentId,
      model: requestedModelRef,
      reasoningLevel: requestedReasoningLevel,
    } = request.body as {
      sessionId?: string;
      message?: string;
      /** Frontend-generated message ID — reused as the persisted user message
       *  id so the WebUI can dedupe its local streaming copy against the
       *  refetched API copy (avoids double bubbles after turn completion). */
      clientMsgId?: string;
      /** Chat input's agent selector: overrides the project's default agent
       *  for this turn (and sticks for the session, like the /agents command). */
      agentId?: string;
      /** Chat input's model selector: "provider/modelId" ref. Resolved into a
       *  ModelInstance and passed as an explicit model override (wins over the
       *  agent's primary model). An explicit null clears the session pin;
       *  undefined (callers that don't manage this selector) keeps the pin. */
      model?: string | null;
      /** Chat input's per-turn reasoning level (off|minimal|low|medium|high|
       *  xhigh|max). Wins over the per-model config and the global
       *  defaultReasoningLevel. Null clears the session pin; undefined keeps
       *  it. Invalid values are ignored (fall back to the configured
       *  defaults). */
      reasoningLevel?: string | null;
    };
    // Only accept well-formed ids — never let arbitrary user input become a DB primary key.
    const safeClientMsgId =
      typeof clientMsgId === 'string' && clientMsgId.length >= 8 && clientMsgId.length <= 64
        ? clientMsgId
        : undefined;

    if (!sessionId || !rawMessage?.trim()) {
      return reply
        .status(400)
        .send({ error: 'Bad Request', message: 'sessionId and message are required' });
    }

    let message = rawMessage.trim();

    // Verify project exists
    const project = cfg.projectStore.getById(projectId);
    if (!project) {
      return reply.status(404).send({ error: 'Not Found', message: 'Project not found' });
    }

    // ── Chat input selectors (agent / model) ──
    // Agent: only accept ids the manager actually knows — anything else falls
    // back to the project's default agent. When the user explicitly picked an
    // agent we ALSO pin it to the session map so steer/follow-up turns (which
    // read the session map, not the per-turn option) keep using it.
    let effectiveAgentId = project.agent_id;
    if (requestedAgentId && cfg.agentManager?.get(requestedAgentId)) {
      effectiveAgentId = requestedAgentId;
      // Always pin (even back to the project default) so switching back
      // clears a previous session-level override.
      cfg.agentService.setSessionAgentId(sessionId, effectiveAgentId);
    }
    // ── Model + reasoning level: per-turn values with session pinning ──
    // Pin lifecycle mirrors the agent selector: an explicit value updates the
    // session pin, explicit null clears it (the WebUI sends null when the user
    // is back on the defaults), and undefined — from callers that don't manage
    // these selectors — leaves the pin untouched and re-applies it for this
    // turn. Gateway restarts drop the pins (in-memory, like the agent pin).
    let modelRef: string | undefined;
    if (requestedModelRef === null) {
      cfg.agentService.clearSessionModel(sessionId);
    } else if (requestedModelRef) {
      cfg.agentService.setSessionModel(sessionId, requestedModelRef);
      modelRef = requestedModelRef;
    } else {
      modelRef = cfg.agentService.getSessionModel(sessionId);
    }

    // Resolve the "provider/modelId" ref into a ModelInstance here so an
    // unresolvable selection degrades to the agent's primary model instead of
    // failing the turn.
    const explicitModel = modelRef ? resolveModelRef(modelRef, cfg.getConfig?.()) : undefined;
    if (modelRef && !explicitModel) {
      app.log.warn(
        { model: modelRef },
        '[chat] Model override could not be resolved — using agent default',
      );
    }

    // Reasoning choice: the turn's choice wins outright and may be `auto` —
    // `auto` is a policy, not a fallback to the global default. Only a value we
    // cannot parse falls back to the session pin / global policy.
    let reasoningLevel: string | undefined;
    if (requestedReasoningLevel === null) {
      cfg.agentService.clearSessionReasoningLevel(sessionId);
    } else if (requestedReasoningLevel && isThinkingPolicy(requestedReasoningLevel)) {
      reasoningLevel = requestedReasoningLevel;
      cfg.agentService.setSessionReasoningLevel(sessionId, reasoningLevel);
    } else {
      reasoningLevel = cfg.agentService.getSessionReasoningLevel(sessionId);
    }

    // Set SSE headers
    reply.raw.writeHead(200, SSE_HEADERS);

    // Write one SSE frame to THIS response. A tab closed mid-turn makes the
    // write throw, and any uncaught exception takes the whole gateway down
    // (src/index.ts exit handlers) — hence the wrap on every write path.
    const writeFrame = (data: Record<string, unknown>): void => {
      try {
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* connection already closed */
      }
    };

    // The turn is registered with the hub before the first event so a client
    // that re-connects gets the same baseline the original tab saw. The POST
    // writer is just the first subscriber: closing this tab no longer ends the
    // recorded turn, it only detaches one follower.
    const turn = cfg.streamHub?.begin(sessionId);
    const detachWriter = turn
      ? turn.subscribe({
          write: writeFrame,
          buffered: () => reply.raw.writableLength ?? 0,
        })
      : () => {};
    const sendSSE = (data: Record<string, unknown>): void => {
      if (turn) turn.publish(data as ChatStreamEvent);
      else writeFrame(data);
    };

    // SSE keepalive — write an SSE comment every 15s so the connection stays
    // active during long silent phases (tool execution, approval/user-question
    // waits) and proxies don't buffer/close idle streams. Comment lines are
    // ignored by SSE parsers; the frontend feeds them to its heartbeat so a
    // running tool no longer trips the client's 60s no-event timeout.
    const pingTimer = setInterval(() => {
      try {
        reply.raw.write(': ping\n\n');
      } catch {
        /* connection already closed */
      }
    }, 15_000);
    // 'close' fires when the response ends (including early slash-command returns).
    reply.raw.on('close', () => {
      clearInterval(pingTimer);
      detachWriter();
    });

    try {
      // ── Slash command routing ──
      if (message.startsWith('/')) {
        const chatId = `webui:${projectId}`;

        // 1. Try built-in commands (/stop, /clear, /skill, /cron, /team, etc.)
        if (cfg.commandDeps) {
          const result = await handleCommand(
            message,
            sessionId,
            cfg.commandDeps,
            undefined,
            chatId,
          );
          if (result) {
            // Persist messages so they survive frontend refetch.
            // Always persist the user command message, plus the assistant
            // reply when present (so all input types are visible in history).
            if (cfg.db) {
              try {
                await persistCommandExchange(
                  cfg.db,
                  sessionId,
                  rawMessage,
                  safeClientMsgId,
                  result.reply,
                );
              } catch (dbErr) {
                // FK may fail if session doesn't exist — non-fatal
                app.log.warn({ err: dbErr }, '[chat] Failed to persist command message');
              }
            }
            if (result.reply) {
              sendSSE({ type: 'text_delta', data: result.reply });
            }
            if (result.forwardText) {
              message = result.forwardText;
              // Fall through to agent execution below
            } else {
              sendSSE({ type: 'done' });
              reply.raw.end();
              return;
            }
          }
        }

        // 2. Try extension-registered commands
        if (cfg.commandRegistry && cfg.commandDeps && message.startsWith('/')) {
          const extResult = await cfg.commandRegistry.handle(message, {
            sessionKey: sessionId,
            args: '',
            deps: cfg.commandDeps,
            chatId,
          });
          if (extResult) {
            if (cfg.db) {
              try {
                await persistCommandExchange(
                  cfg.db,
                  sessionId,
                  rawMessage,
                  safeClientMsgId,
                  extResult.reply,
                );
              } catch (dbErr) {
                app.log.warn({ err: dbErr }, '[chat] Failed to persist ext command message');
              }
            }
            if (extResult.reply) {
              sendSSE({ type: 'text_delta', data: extResult.reply });
            }
            sendSSE({ type: 'done' });
            reply.raw.end();
            return;
          }
        }

        // Unrecognized slash command — let it flow to the agent
      }
    } catch (err) {
      sendSSE({ type: 'error', error: err instanceof Error ? err.message : String(err) });
      reply.raw.end();
      return;
    }

    // Resolve agent name upfront — the event-bridge also calls setAgentName
    // during agent_end, but doing it here ensures it's always available.
    const agentName = cfg.agentManager
      ? ((project.agent_id ? cfg.agentManager.get(project.agent_id)?.name : undefined) ??
        cfg.agentManager.getDefault()?.name)
      : undefined;
    const dispatcher = new SSEReplyDispatcher(
      sendSSE,
      cfg.getFooterConfig?.(),
      cfg.db,
      sessionId,
      app.log,
      cfg.harnessApprovalRegistry,
      cfg.getShowReasoning?.() ?? true,
    );
    if (agentName) {
      dispatcher.setAgentName(agentName);
    }

    // WebUI approval sender — sends approval requests via the SSE stream
    // so the frontend can render interactive ApprovalCards.
    // Both senders close the turn's trace segment at the card they publish, so
    // the summary above the card covers only the work that led to it.
    const approvalSender = createWebUIApprovalSender(sendSSE, cfg.db, sessionId, app.log, () =>
      dispatcher.notePause(),
    );

    // WebUI user question sender — sends ask_user_question prompts via SSE
    const userQuestionSender = createWebUIUserQuestionSender(
      sendSSE,
      cfg.db,
      sessionId,
      app.log,
      () => dispatcher.notePause(),
    );
    const questionSessionKey = `webui:${sessionId}`;
    cfg.userQuestionSenderRegistry?.set(questionSessionKey, userQuestionSender);

    let completionStatus: 'complete' | 'error' = 'complete';

    // Extract attached images from markdown in the user message and convert
    // them to multimodal ImageContent so vision-capable models can "see" them.
    let images: { type: 'image'; data: string; mimeType: string }[] | undefined;
    const imageRegex = /!\[([^\]]*)\]\((\/api\/files\/serve\?path=[^)\s]+)\)/g;
    const imageMatches = [...message.matchAll(imageRegex)];
    if (imageMatches.length > 0) {
      images = [];
      for (const match of imageMatches) {
        try {
          const serveUrl = match[2];
          const urlParams = new URLSearchParams(new URL(serveUrl, 'http://localhost').search);
          const filePath = urlParams.get('path');
          if (filePath && fs.existsSync(filePath)) {
            const ext = path.extname(filePath).toLowerCase();
            const mimeMap: Record<string, string> = {
              '.png': 'image/png',
              '.jpg': 'image/jpeg',
              '.jpeg': 'image/jpeg',
              '.gif': 'image/gif',
              '.webp': 'image/webp',
              '.bmp': 'image/bmp',
              '.svg': 'image/svg+xml',
              '.ico': 'image/x-icon',
            };
            const mimeType = mimeMap[ext] || 'image/png';
            const buf = await readFile(filePath);
            const data = buf.toString('base64');
            images.push({ type: 'image', data, mimeType });
          }
        } catch {
          // Skip unreadable images — non-fatal
        }
      }
      if (images.length === 0) images = undefined;
    }

    // WebUI screenshot delivery — computer_use send_screenshot hands the
    // image here when the model cannot carry it as a tool result (text-only
    // models drop image content). We write the PNG under
    // data/computer-use-screenshots (servable via /api/files/serve, see
    // computeServeAllowedRoots) and return a markdown image in the tool
    // output — the SAME path webui_send_media uses: the SSE frontend renders
    // it as a media segment, and on reload session-routes re-extracts it
    // from the persisted tool_call output. No separate assistant message is
    // persisted: one that also carried markdown would render twice (React-
    // Markdown + the extracted-images array in MessageBubble).
    const computerUseImageSender = async (image: {
      data: string;
      mimeType: string;
    }): Promise<string> => {
      const dir = dataPath('computer-use-screenshots');
      fs.mkdirSync(dir, { recursive: true });
      const ext =
        image.mimeType === 'image/jpeg'
          ? '.jpg'
          : image.mimeType === 'image/webp'
            ? '.webp'
            : image.mimeType === 'image/gif'
              ? '.gif'
              : '.png';
      const fileName = `screenshot-${Date.now()}${ext}`;
      const filePath = path.join(dir, fileName);
      fs.writeFileSync(filePath, Buffer.from(image.data, 'base64'));
      const serveUrl = `/api/files/serve?path=${encodeURIComponent(filePath)}`;
      return `Sent to chat as image\n\n![${fileName}](${serveUrl})`;
    };

    try {
      await cfg.agentService.execute(message, {
        sessionId: sessionId,
        chatId: `webui:${projectId}`,
        projectId,
        agentId: effectiveAgentId,
        model: explicitModel,
        reasoningLevel,
        replyDispatcherOverride: dispatcher,
        channel: 'webui',
        channelApprovalSender: approvalSender,
        extraTools: [createSendMediaTool()],
        eagerPersistUserMessage: true,
        clientMsgId: safeClientMsgId,
        images,
        computerUseImageSender,
      });
    } catch (err: unknown) {
      completionStatus = 'error';
      const errorMsg = err instanceof Error ? err.message : String(err);
      sendSSE({ type: 'error', error: errorMsg });
    } finally {
      // Clean up the per-session user question sender
      cfg.userQuestionSenderRegistry?.delete(questionSessionKey);

      // Notify all WebSocket clients so the frontend can refetch the
      // latest messages even if the SSE connection was lost mid-stream
      // (page refresh, browser close, navigation away).
      if (cfg.wsManager && sessionId) {
        cfg.wsManager.broadcast({
          type: 'agent_turn_complete',
          sessionId,
          status: completionStatus,
        });
      }
      reply.raw.end();
    }
  });

  // ── Stream re-attach endpoint ──
  //
  // The chat POST's SSE belongs to a turn, not to the tab that opened it: a
  // session switch, a reload, or a dropped connection must not cost the user
  // the text, tool cards and approval cards already streamed. The hub replays
  // its compacted baseline for the session (`resume`), then keeps feeding the
  // live tail over this connection. A session with no in-flight (or recently
  // finished) turn answers `idle` so the client keeps the ordinary
  // history-only view.
  //
  // The client calls this on session open only when its own store holds no
  // live stream, and retries it (bounded) after a transport failure while a
  // turn is still marked running.
  //
  // `probe=1` asks for a live turn only: a settled turn still inside the
  // retention window answers `idle` instead of replaying. That makes the
  // endpoint safe to re-poll from a woken phone or a relaunched PWA — the
  // cheap probe that discovers a turn started elsewhere never resurrects a
  // finished reply on top of the fetched history.
  app.get('/api/projects/:projectId/chat/stream', async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const { sessionId, probe } = request.query as { sessionId?: string; probe?: string };

    if (!sessionId) {
      return reply.status(400).send({ error: 'Bad Request', message: 'sessionId is required' });
    }
    if (!cfg.projectStore.getById(projectId)) {
      return reply.status(404).send({ error: 'Not Found', message: 'Project not found' });
    }

    reply.raw.writeHead(200, SSE_HEADERS);

    const writeFrame = (data: Record<string, unknown>): void => {
      try {
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* connection already closed */
      }
    };

    let detach: () => void = () => {};
    if (cfg.streamHub) {
      const handle = cfg.streamHub.attach(
        sessionId,
        {
          write: writeFrame,
          buffered: () => reply.raw.writableLength ?? 0,
          // The hub drops a subscriber that cannot drain, or ends one whose
          // turn settled — end the response so the client's reader fails fast
          // and re-attaches from the new baseline.
          close: () => {
            try {
              reply.raw.end();
            } catch {
              /* already closed */
            }
          },
        },
        { liveOnly: probe === '1' },
      );
      detach = handle.detach;
      if (handle.status !== 'attached' || handle.finished) {
        // `idle` / `resume_unavailable` / an already-finished replay are
        // complete answers — everything was written in the opening frame.
        reply.raw.end();
        return;
      }
    } else {
      writeFrame({ type: 'idle' });
      reply.raw.end();
      return;
    }

    // Same keepalive contract as the POST stream: silence during tool runs and
    // approval waits must not look like a dead connection.
    const pingTimer = setInterval(() => {
      try {
        reply.raw.write(': ping\n\n');
      } catch {
        /* connection already closed */
      }
    }, 15_000);

    reply.raw.on('close', () => {
      clearInterval(pingTimer);
      detach();
    });
  });

  // ── User Question Answer endpoint ──
  // Frontend calls this when the user selects an option or types an answer
  // in response to an ask_user_question prompt.
  app.post('/api/questions/:id/answer', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { answer } = request.body as { answer?: string };

    if (!answer) {
      return reply.status(400).send({ error: 'answer is required' });
    }

    const resolved = cfg.agentService.resolveUserQuestion(id, answer);

    if (!resolved) {
      return reply.status(404).send({
        error: 'Question not found or already answered',
      });
    }

    return reply.send({ ok: true, requestId: id, answer });
  });

  // Steer/FollowUp endpoint — injects a message into the running agent
  // without creating a new SSE connection. Uses the same shared command
  // handler as Feishu, so /steer, /btw, /queue work identically across
  // all channels. The response streams through the existing SSE connection.
  app.post('/api/projects/:projectId/chat/steer', async (request, reply) => {
    const { projectId } = request.params as { projectId: string };
    const {
      sessionId,
      message: rawMessage,
      clientMsgId,
      stream,
    } = request.body as {
      sessionId?: string;
      message?: string;
      /** The WebUI's own bubble id — the persisted steer row reuses it so the
       *  client echo dedupes by exact id once the turn-end refetch lands. */
      clientMsgId?: string;
      /** Ask for an SSE response of our own. Needed when the running turn has no
       *  client-facing stream to steer through (a wake turn: see the branch at
       *  the end of this handler). */
      stream?: boolean;
    };

    if (!sessionId || !rawMessage?.trim()) {
      return reply
        .status(400)
        .send({ error: 'Bad Request', message: 'sessionId and message are required' });
    }
    const safeClientMsgId =
      typeof clientMsgId === 'string' && clientMsgId.length >= 8 && clientMsgId.length <= 64
        ? clientMsgId
        : undefined;

    const project = cfg.projectStore.getById(projectId);
    if (!project) {
      return reply.status(404).send({ error: 'Not Found', message: 'Project not found' });
    }

    const chatId = `webui:${projectId}`;

    // Route through the shared command handler (same as Feishu). Commands like
    // /steer, /btw, /stop call agentService.steer/followUp/abort directly.
    if (cfg.commandDeps) {
      const result = await handleCommand(
        rawMessage.trim(),
        sessionId,
        cfg.commandDeps,
        undefined,
        chatId,
      );
      if (result) {
        if (result.steered || (!result.reply && !result.forwardText)) {
          return reply.send({ ok: true });
        }
        // If the command returns forwardText (agent not running), use steer
        // so the message is queued rather than creating a new SSE.
        if (result.forwardText) {
          const ok = cfg.agentService.steer(sessionId, result.forwardText);
          return reply.send({ ok });
        }
        if (result.reply) {
          return reply.send({ ok: true, reply: result.reply });
        }
      }
    }

    // ── Streaming steer: answer on this response ──
    //
    // A wake turn (a finished background job reporting back, §16.3) runs the
    // agent with a silent dispatcher: the message is processed, but nothing
    // renders it. When the operator types during that window the WebUI holds no
    // live stream to steer through, so this response becomes the turn's
    // dispatcher and the answer streams back on it. The message is never
    // dropped: if the turn ends in the meantime it is run as its own turn on
    // this same response, and if another client owns the stream the steer is
    // delivered there and this caller is told so.
    if (stream === true && !rawMessage.trim().startsWith('/')) {
      reply.raw.writeHead(200, SSE_HEADERS);
      let ended = false;
      const endReply = (): void => {
        if (ended) return;
        ended = true;
        clearInterval(pingTimer);
        try {
          reply.raw.end();
        } catch {
          /* already closed */
        }
      };
      const writeFrame = (data: Record<string, unknown>): void => {
        try {
          reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
        } catch {
          /* connection already closed */
        }
      };
      const sendSSE = (data: Record<string, unknown>): void => {
        writeFrame(data);
        // The turn's terminal event ends this response: the dispatcher below is
        // the only writer and it emitted everything it had.
        if (data.type === 'done' || data.type === 'error') endReply();
      };
      const pingTimer = setInterval(() => {
        try {
          reply.raw.write(': ping\n\n');
        } catch {
          /* connection already closed */
        }
      }, 15_000);
      reply.raw.on('close', () => clearInterval(pingTimer));

      const dispatcher = new SSEReplyDispatcher(
        sendSSE,
        cfg.getFooterConfig?.(),
        cfg.db,
        sessionId,
        app.log,
        cfg.harnessApprovalRegistry,
        cfg.getShowReasoning?.() ?? true,
      );

      // 1. Take over a silent turn (a wake turn): nothing renders it, so this
      //    stream steals nothing from anyone. Same order as the POST route:
      //    the message must be in the steering queue BEFORE pending approvals
      //    resolve, so the loop finds it on resume.
      if (cfg.agentService.canAttachDispatcher(sessionId)) {
        // Backstop: the attach emits turn_start, and a turn that ends right
        // after must still close this response even if the terminal event never
        // reaches the dispatcher. Delayed so the dispatcher's own frame wins.
        cfg.agentService.onNextAgentEnd(sessionId, () => setTimeout(endReply, 2_000));
        if (await cfg.agentService.attachDispatcher(sessionId, dispatcher)) {
          debugLog('/chat/steer (stream) — attached and steering', {
            sessionId,
            msg: rawMessage.trim().slice(0, 40),
          });
          cfg.agentService.rejectPendingApprovals(sessionId, 'steered');
          if (cfg.agentService.steer(sessionId, rawMessage.trim(), safeClientMsgId)) return;
          // The turn ended between the attach and the queue write: fall through
          // and answer the message as a turn of its own.
        }
      } else {
        // 2. Another client owns the stream: deliver the message there instead
        //    of opening a second rendering of the same turn.
        cfg.agentService.rejectPendingApprovals(sessionId, 'steered');
        if (cfg.agentService.steer(sessionId, rawMessage.trim(), safeClientMsgId)) {
          sendSSE({ type: 'steer_delivered' });
          endReply();
          return;
        }
      }

      // 3. No turn to join: run the message here, wired like a POST /chat turn.
      const approvalSender = createWebUIApprovalSender(sendSSE, cfg.db, sessionId, app.log, () =>
        dispatcher.notePause(),
      );
      const userQuestionSender = createWebUIUserQuestionSender(
        sendSSE,
        cfg.db,
        sessionId,
        app.log,
        () => dispatcher.notePause(),
      );
      const questionSessionKey = `webui:${sessionId}`;
      cfg.userQuestionSenderRegistry?.set(questionSessionKey, userQuestionSender);
      const pinnedModelRef = cfg.agentService.getSessionModel(sessionId);
      const pinnedModel = pinnedModelRef
        ? resolveModelRef(pinnedModelRef, cfg.getConfig?.())
        : undefined;
      const pinnedReasoning = cfg.agentService.getSessionReasoningLevel(sessionId);
      const agentId = cfg.agentService.getSessionAgentId(sessionId) ?? project.agent_id;
      try {
        await cfg.agentService.execute(rawMessage.trim(), {
          sessionId,
          chatId: `webui:${projectId}`,
          projectId,
          ...(agentId ? { agentId } : {}),
          ...(pinnedModel ? { model: pinnedModel } : {}),
          ...(pinnedReasoning ? { reasoningLevel: pinnedReasoning } : {}),
          replyDispatcherOverride: dispatcher,
          channel: 'webui',
          channelApprovalSender: approvalSender,
          extraTools: [createSendMediaTool()],
          eagerPersistUserMessage: true,
          clientMsgId: safeClientMsgId,
        });
      } catch (err) {
        // A turn started in between after all: deliver into it rather than lose
        // the message, and only report a real failure.
        if (cfg.agentService.steer(sessionId, rawMessage.trim(), safeClientMsgId)) {
          sendSSE({ type: 'steer_delivered' });
        } else {
          sendSSE({ type: 'error', error: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        cfg.userQuestionSenderRegistry?.delete(questionSessionKey);
        endReply();
      }
      return;
    }

    // Fallback: plain text — steer the running agent. Unlike Feishu we
    // do NOT call swapCard here because it creates a dispatcher via the
    // channel-agnostic factory (intended for Feishu cards), not the SSE
    // connection. Instead we rely on the agent's natural turn lifecycle:
    // when the steer message is dequeued, agent_start fires → turn_start
    // SSE event → frontend creates a new bubble via beginTurn().
    //
    // Auto-reject pending approvals BEFORE steering so the SSE stream
    // sends approval_resolved events before the new turn starts.
    cfg.agentService.rejectPendingApprovals(sessionId, 'steered');
    debugLog('/chat/steer — steering agent', { sessionId, msg: rawMessage.trim().slice(0, 40) });
    const ok = cfg.agentService.steer(sessionId, rawMessage.trim(), safeClientMsgId);
    return reply.send({ ok });
  });

  // ── Harness proposal decision endpoint ──
  // Frontend calls this when the user clicks a button on a harness improvement
  // proposal card.  The resolver was registered in the shared
  // harnessApprovalRegistry by requestHarnessApproval() when the SSE event
  // was emitted; this endpoint resolves the pending promise with the user's
  // decision (and edited value for edit_submit).
  app.post('/api/harness/proposals/:id/decide', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { action, editedValue } = request.body as { action: string; editedValue?: string };

    debugLog('/api/harness/proposals/:id/decide called', { id, action, editedValue });

    // Map frontend actions onto backend decisions.
    let decision: import('../../harness/types.js').ApprovalDecision;
    if (action === 'approve') {
      decision = 'approve';
    } else if (action === 'reject') {
      decision = 'reject';
    } else if (action === 'ignore') {
      // Align with other channels (Feishu/QQ/Telegram), which resolve the
      // ignore button to 'dismiss' rather than 'reject'.
      decision = 'dismiss';
    } else if (action === 'edit_submit') {
      decision = 'edit';
    } else {
      return reply.status(400).send({ ok: false, error: `unknown action: ${action}` });
    }

    const resolver = cfg.harnessApprovalRegistry?.get(id);
    if (!resolver) {
      return reply.status(404).send({ ok: false, error: 'unknown or expired proposal' });
    }
    cfg.harnessApprovalRegistry?.delete(id);
    resolver({ decision, editedValue });
    return { ok: true };
  });
}
