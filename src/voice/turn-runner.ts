/**
 * WebUI voice turn runner.
 *
 * Drives one voice-triggered Agent turn through the same pipeline as the
 * WebUI `POST /projects/:projectId/chat` route: the shared ChatStreamHub gets
 * every SSE event (so a browser tab can re-attach), the SSEReplyDispatcher
 * owns the turn's trace/footer and approval/question cards, and the voice
 * session receives the same events through `req.onEvent`.
 *
 * Concurrency follows the WebUI chat model (not ChatQueue): a second turn on
 * a busy session falls back to `steer()`; barge-in stops TTS only, and an
 * explicit stop command calls `abort()` + rejects pending approvals.
 */

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import type { FastifyBaseLogger } from 'fastify';
import { SessionBusyError, type AgentService } from '../agent/agent-service.js';
import type { AgentManager } from '../agent/agent-manager.js';
import type { UserQuestionSender } from '../agent/user-question-port.js';
import { resolveModelRef } from '../agent/model-resolver.js';
import { isThinkingPolicy } from '../agent/reasoning-levels.js';
import type { AppConfig, FooterConfig } from '../app/types.js';
import type { ProjectStore, ProjectRow } from '../app/webui/project-store.js';
import type {
  ChatStreamEvent,
  ChatStreamHub,
  ChatStreamTurn,
} from '../app/webui/chat-stream-hub.js';
import type { WebSocketManager } from '../app/webui/websocket.js';
import { SSEReplyDispatcher } from '../app/webui/sse-dispatcher.js';
import { createWebUIApprovalSender } from '../app/webui/approval-sender.js';
import { createWebUIUserQuestionSender } from '../app/webui/user-question-sender.js';
import { createSendMediaTool } from '../tools/builtins/multimodal/send-media-tool.js';
import { voiceTurnKey } from './types.js';
import type {
  VoiceTurnHandle,
  VoiceTurnRequest,
  VoiceTurnRunner,
  VoiceTurnTapEvent,
} from './types.js';

export type VoiceTurnLogger = Logger | FastifyBaseLogger;

export interface WebUIVoiceTurnRunnerDeps {
  agentService: AgentService;
  projectStore: ProjectStore;
  db?: Database.Database;
  logger?: VoiceTurnLogger;
  streamHub?: ChatStreamHub;
  wsManager?: WebSocketManager;
  agentManager?: AgentManager;
  /** Live app config — `voice.voiceModelRef` is read per turn. */
  getConfig: () => AppConfig;
  getFooterConfig?: () => FooterConfig;
  getShowReasoning?: () => boolean;
  userQuestionSenderRegistry?: Map<string, UserQuestionSender>;
  harnessApprovalRegistry?: Map<
    string,
    (result: import('../harness/types.js').HarnessApprovalResult) => void
  >;
}

interface ActiveTurn {
  turnId: string;
  done: Promise<void>;
}

/**
 * Turn runner backed by the WebUI dispatcher, stream hub and agent service.
 *
 * Tracks its own in-flight turns and also consults
 * `AgentService.isTurnActive()`, so a turn started by another channel (typed
 * WebUI, wake turn) is treated as busy too.
 */
export class WebUIVoiceTurnRunner implements VoiceTurnRunner {
  private readonly activeTurns = new Map<string, ActiveTurn>();

  constructor(private readonly deps: WebUIVoiceTurnRunnerDeps) {}

  async startTurn(req: VoiceTurnRequest): Promise<VoiceTurnHandle> {
    const { sessionId, projectId } = req;
    const project = this.deps.projectStore.getById(projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }

    // Check before touching the shared turn resources: `ChatStreamHub.begin`
    // replaces (and cuts off) any existing record, and the registry entry would
    // overwrite the active chat turn's sender. Throwing SessionBusyError here
    // lets VoiceCallSession fall back to steer() without clobbering that turn.
    if (
      this.activeTurns.has(sessionId) ||
      this.deps.agentService.isTurnActive?.(sessionId) ||
      this.deps.streamHub?.hasLiveTurn?.(sessionId)
    ) {
      throw new SessionBusyError(sessionId);
    }

    // One hub record per voice turn. The hub keeps the finished baseline for
    // its retention window (do NOT dispose it here — the WebUI re-attaches).
    const hubTurn = this.deps.streamHub?.begin(sessionId);
    const turnId = hubTurn?.streamId ?? randomUUID();
    const clientMsgId = randomUUID();

    const publish = (evt: Record<string, unknown>): void => {
      try {
        hubTurn?.publish(evt as ChatStreamEvent);
      } catch (err) {
        this.deps.logger?.warn({ err }, '[voice] stream hub publish failed');
      }
      try {
        req.onEvent(evt as VoiceTurnTapEvent);
      } catch (err) {
        this.deps.logger?.warn({ err }, '[voice] turn tap listener failed');
      }
    };

    const config = this.deps.getConfig();
    const dispatcher = new SSEReplyDispatcher(
      publish,
      this.deps.getFooterConfig?.(),
      this.deps.db,
      sessionId,
      this.deps.logger,
      this.deps.harnessApprovalRegistry,
      this.deps.getShowReasoning?.() ?? true,
    );

    const agentName = this.resolveAgentName(project);
    if (agentName) dispatcher.setAgentName(agentName);

    const { model, reasoningLevel, agentId } = this.resolveTurnOverrides(
      sessionId,
      project,
      config,
    );

    // WebUI approval sender — persists the approval card and emits
    // approval_required/approval_resolved; both ride sendSSE → tap so the
    // voice output policy sees the same events the chat tab does. The sender
    // wrapper is the tap itself: every event the sender writes goes through
    // `publish` above (hub + voice onEvent).
    const approvalSender = createWebUIApprovalSender(
      publish,
      this.deps.db,
      sessionId,
      this.deps.logger,
      () => dispatcher.notePause(),
    );

    // WebUI user question sender — emits `{type:'user_question', requestId,
    // question, options}` and `{type:'user_question_resolved', requestId,
    // answer}` through the same tap, so the policy can speak the question and
    // accept a spoken option.
    const userQuestionSender = createWebUIUserQuestionSender(
      publish,
      this.deps.db,
      sessionId,
      this.deps.logger,
      () => dispatcher.notePause(),
    );
    const questionSessionKey = `webui:${sessionId}`;
    this.deps.userQuestionSenderRegistry?.set(questionSessionKey, userQuestionSender);

    const done = this.runTurn({
      req,
      projectId,
      hubTurn,
      publish,
      dispatcher,
      approvalSender,
      userQuestionSender,
      clientMsgId,
      questionSessionKey,
      model,
      reasoningLevel,
      agentId,
    });

    const active: ActiveTurn = { turnId, done };
    this.activeTurns.set(sessionId, active);
    // Clean up tracking once settled. runTurn logs and resolves its failures,
    // and the rejection handler keeps even an unexpected failure from becoming
    // an unhandled rejection.
    const cleanup = (): void => {
      if (this.activeTurns.get(sessionId) === active) {
        this.activeTurns.delete(sessionId);
      }
    };
    void done.then(cleanup, cleanup);

    return { turnId, done };
  }

  steer(
    sessionId: string,
    text: string,
    clientMsgId?: string,
    metadata?: Record<string, unknown>,
  ): boolean {
    // Voice only steers a turn it owns (started by this runner and still
    // tracked). A turn started by typed WebUI / cron / another channel has no
    // voice tap, so steering it would silently lose every event and reply
    // audio — refuse instead and let the voice session surface the busy state.
    if (!this.ownsActiveTurn(sessionId)) return false;
    // Mirror the WebUI /chat/steer route: drop pending approvals before the
    // message lands in the steering queue so the loop finds it on resume.
    this.deps.agentService.rejectPendingApprovals(sessionId, 'steered');
    return metadata
      ? this.deps.agentService.steer(sessionId, text, clientMsgId, metadata)
      : this.deps.agentService.steer(sessionId, text, clientMsgId);
  }

  private ownsActiveTurn(sessionId: string): boolean {
    if (this.activeTurns.has(sessionId)) return true;
    // No tracked voice turn: if an Agent turn is active it belongs to another
    // channel. When nothing is active, let steer() report that to the caller.
    return !this.deps.agentService.isTurnActive?.(sessionId);
  }

  async abort(sessionId: string): Promise<void> {
    this.deps.agentService.rejectPendingApprovals(sessionId, 'stopped_by_user');
    this.deps.agentService.rejectPendingQuestions?.(sessionId);
    await this.deps.agentService.abort(sessionId);
  }

  isTurnActive(sessionId: string): boolean {
    if (this.activeTurns.has(sessionId)) return true;
    return this.deps.agentService.isTurnActive?.(sessionId) ?? false;
  }

  resolveUserQuestion(_sessionId: string, requestId: string, answer: string): boolean {
    return this.deps.agentService.resolveUserQuestion(requestId, answer);
  }

  prewarm(sessionId: string, opts?: { projectId?: string }): Promise<void> {
    const projectId = opts?.projectId;
    const project = projectId ? this.deps.projectStore.getById(projectId) : undefined;
    const config = this.deps.getConfig();
    const overrides = project ? this.resolveTurnOverrides(sessionId, project, config) : {};
    return this.deps.agentService.prewarm(sessionId, {
      ...(projectId ? { projectId } : {}),
      ...overrides,
      channel: 'webui',
    });
  }

  prefetch(sessionId: string, text: string): Promise<void> {
    return this.deps.agentService.prefetch(sessionId, text);
  }

  private resolveAgentName(project: ProjectRow): string | undefined {
    if (!this.deps.agentManager) return undefined;
    return (
      (project.agent_id ? this.deps.agentManager.get(project.agent_id)?.name : undefined) ??
      this.deps.agentManager.getDefault()?.name
    );
  }

  /**
   * Session-pinned agent/model/reasoning with `voice.voiceModelRef` as an
   * optional model override. Unresolvable refs degrade to the defaults
   * exactly like the chat route (never fail the turn over a selector).
   */
  private resolveTurnOverrides(
    sessionId: string,
    project: ProjectRow,
    config: AppConfig,
  ): { model?: unknown; reasoningLevel?: string; agentId?: string } {
    const agentId =
      this.deps.agentService.getSessionAgentId?.(sessionId) ?? project.agent_id ?? undefined;

    const voiceModelRef = config.voice?.voiceModelRef?.trim() ?? '';
    const modelRef = voiceModelRef || this.deps.agentService.getSessionModel?.(sessionId) || '';
    let model: ReturnType<typeof resolveModelRef>;
    try {
      model = modelRef ? resolveModelRef(modelRef, config) : undefined;
    } catch (err) {
      this.deps.logger?.warn({ err, model: modelRef }, '[voice] Model override resolution failed');
      model = undefined;
    }
    if (modelRef && !model) {
      this.deps.logger?.warn(
        { model: modelRef },
        '[voice] Model override could not be resolved — using agent default',
      );
    }

    const pinnedReasoning = this.deps.agentService.getSessionReasoningLevel?.(sessionId);
    const voiceReasoning = config.voice?.reasoningLevel;
    // An explicit `voice.reasoningLevel` is the operator's latency choice for
    // spoken turns and wins over a session pin; otherwise keep the existing
    // chat behaviour (pinned level only).
    const reasoningLevel =
      voiceReasoning && isThinkingPolicy(voiceReasoning)
        ? voiceReasoning
        : pinnedReasoning && isThinkingPolicy(pinnedReasoning)
          ? pinnedReasoning
          : undefined;

    return {
      ...(model ? { model } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      ...(agentId ? { agentId } : {}),
    };
  }

  private async runTurn(args: {
    req: VoiceTurnRequest;
    projectId: string;
    hubTurn?: ChatStreamTurn;
    publish: (evt: Record<string, unknown>) => void;
    dispatcher: SSEReplyDispatcher;
    approvalSender: ReturnType<typeof createWebUIApprovalSender>;
    userQuestionSender: UserQuestionSender;
    clientMsgId: string;
    questionSessionKey: string;
    model?: unknown;
    reasoningLevel?: string;
    agentId?: string;
  }): Promise<void> {
    const {
      req,
      projectId,
      hubTurn,
      publish,
      dispatcher,
      approvalSender,
      userQuestionSender,
      clientMsgId,
      questionSessionKey,
      model,
      reasoningLevel,
      agentId,
    } = args;
    const { sessionId } = req;

    const userMessageMetadata: Record<string, unknown> = {
      modality: 'voice',
      voiceTurnId: voiceTurnKey(req.callId, req.utteranceId),
      voiceCallId: req.callId,
      utteranceId: req.utteranceId,
      ...(req.sttProvider ? { sttProvider: req.sttProvider } : {}),
      ...(req.sttModel ? { sttModel: req.sttModel } : {}),
      ...(typeof req.durationMs === 'number' ? { durationMs: req.durationMs } : {}),
    };

    let completionStatus: 'complete' | 'error' = 'complete';
    try {
      await this.deps.agentService.execute(req.transcript, {
        sessionId,
        chatId: `webui:${projectId}`,
        projectId,
        ...(agentId ? { agentId } : {}),
        ...(model ? { model } : {}),
        ...(reasoningLevel ? { reasoningLevel } : {}),
        replyDispatcherOverride: dispatcher,
        channel: 'webui',
        channelApprovalSender: approvalSender,
        extraTools: [createSendMediaTool()],
        eagerPersistUserMessage: true,
        clientMsgId,
        userMessageMetadata,
      });
    } catch (err) {
      if (err instanceof SessionBusyError) {
        // Race with another turn that started between the caller's check and
        // execute(): this voice turn never ran, so close its unused hub record
        // immediately — a live-but-empty record would block every later voice
        // turn on this session until the retention window expired.
        hubTurn?.discard();
        let steered = false;
        try {
          steered = this.steer(sessionId, req.transcript, clientMsgId, userMessageMetadata);
        } catch (steerErr) {
          this.deps.logger?.warn({ err: steerErr, sessionId }, '[voice] steer fallback failed');
        }
        if (!steered) {
          completionStatus = 'error';
          publish({ type: 'error', error: 'Session busy and could not be steered' });
        }
      } else {
        completionStatus = 'error';
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.deps.logger?.warn({ err, sessionId }, '[voice] turn execution failed');
        publish({ type: 'error', error: errorMsg });
      }
    } finally {
      // Clean up the per-session user question sender so the next turn starts
      // with a fresh card target.
      try {
        const registry = this.deps.userQuestionSenderRegistry;
        if (registry?.get(questionSessionKey) === userQuestionSender) {
          registry.delete(questionSessionKey);
        }
      } catch {
        /* best-effort registry cleanup */
      }
      // Notify all WebSocket clients (same as the chat route finally) so the
      // WebUI refetches the persisted history.
      try {
        this.deps.wsManager?.broadcast({
          type: 'agent_turn_complete',
          sessionId,
          status: completionStatus,
        });
      } catch (err) {
        this.deps.logger?.warn({ err, sessionId }, '[voice] agent_turn_complete broadcast failed');
      }
      // The stream hub keeps its own baseline until its retention timer fires
      // (never dispose it here).
    }
  }
}
