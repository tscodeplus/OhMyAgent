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
import {
  SessionBusyError,
  SpeculativeTurnCancelledError,
  TURN_SETTLE_GRACE_MS,
  type AgentService,
  type SpeculativeTurnControl,
} from '../agent/agent-service.js';
import { MessageRepository } from '../memory/repositories/message-repository.js';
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
import { createSemanticTracker, type SemanticTracker } from './dialogue/semantic.js';
import type { SemanticEvent } from './dialogue/types.js';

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
  /** Present for speculative turns so ownership can reject busy/discarded ones. */
  speculative?: SpeculativeTurnState;
}

interface SpeculativeTurnState {
  confirmed: boolean;
  discarded: boolean;
  /** Set when execute() lost a session-busy race: nothing ran for this handle. */
  busy?: boolean;
  finished: boolean;
  broadcasted: boolean;
  completionStatus: 'complete' | 'error';
  bufferedHubEvents: ChatStreamEvent[];
  /** Semantic events are withheld until confirm and dropped on discard. */
  bufferedSemanticEvents: SemanticEvent[];
  /** Row ids of approval/question cards created during this speculative turn. */
  cardRowIds: Set<string>;
  control: SpeculativeTurnControl;
  metadata?: Record<string, unknown>;
  finalTranscript?: string;
  clientMsgId: string;
  turnKey: string;
}

/**
 * Upper bound for waiting on runTurn to settle after the caller aborted it.
 * Matches AgentService's abort settle grace (plus a small margin for the
 * post-abort persistence/done handlers) so rollback does not time out early.
 */
const SPECULATIVE_DISCARD_SETTLE_MS = TURN_SETTLE_GRACE_MS + 1_000;

function waitForSettle(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), ms);
    timer.unref?.();
    void promise.then(
      () => finish(true),
      () => finish(true),
    );
  });
}

function cardRowIdFromEvent(evt: Record<string, unknown>): string | undefined {
  const str = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value : undefined;
  if (evt.type === 'approval_required') {
    const id = str(evt.approvalId) ?? str(evt.requestId) ?? str(evt.approval_id);
    return id ? `approval-${id}` : undefined;
  }
  if (evt.type === 'user_question') {
    const id = str(evt.requestId) ?? str(evt.request_id);
    return id ? `question-${id}` : undefined;
  }
  return undefined;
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
    const speculative = req.speculative === true;
    // Speculative turns use the voice turn key as the row/client id so a
    // confirm/discard can cleanly target the provisional row without a random
    // id leak; normal turns keep their existing random client message id.
    const clientMsgId = speculative ? voiceTurnKey(req.callId, req.utteranceId) : randomUUID();
    const speculativeState: SpeculativeTurnState | undefined = speculative
      ? {
          confirmed: false,
          discarded: false,
          finished: false,
          broadcasted: false,
          completionStatus: 'complete',
          bufferedHubEvents: [],
          bufferedSemanticEvents: [],
          cardRowIds: new Set<string>(),
          control: { cancelled: false },
          clientMsgId,
          turnKey: voiceTurnKey(req.callId, req.utteranceId),
        }
      : undefined;

    const semanticListener = req.onSemanticEvent;
    const emitSemantic = (evt: SemanticEvent): void => {
      if (!semanticListener) return;
      if (speculativeState) {
        if (speculativeState.discarded) return;
        if (!speculativeState.confirmed) {
          speculativeState.bufferedSemanticEvents.push(evt);
          return;
        }
      }
      try {
        semanticListener(evt);
      } catch (err) {
        this.deps.logger?.warn({ err }, '[voice] semantic event listener failed');
      }
    };
    const semanticTracker: SemanticTracker | undefined = semanticListener
      ? createSemanticTracker({
          turnId,
          userText: req.transcript,
          emit: emitSemantic,
        })
      : undefined;

    const publish = (evt: Record<string, unknown>): void => {
      if (speculativeState?.discarded) return;
      if (speculativeState) {
        const cardRowId = cardRowIdFromEvent(evt);
        if (cardRowId) speculativeState.cardRowIds.add(cardRowId);
      }
      if (speculativeState && !speculativeState.confirmed) {
        speculativeState.bufferedHubEvents.push(evt as ChatStreamEvent);
      } else {
        try {
          hubTurn?.publish(evt as ChatStreamEvent);
        } catch (err) {
          this.deps.logger?.warn({ err }, '[voice] stream hub publish failed');
        }
      }
      try {
        req.onEvent(evt as VoiceTurnTapEvent);
      } catch (err) {
        this.deps.logger?.warn({ err }, '[voice] turn tap listener failed');
      }
      try {
        semanticTracker?.observe(evt as VoiceTurnTapEvent);
      } catch (err) {
        this.deps.logger?.warn({ err }, '[voice] semantic tracker failed');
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
      speculativeState,
      semanticTracker,
    });

    const active: ActiveTurn = {
      turnId,
      done,
      ...(speculativeState ? { speculative: speculativeState } : {}),
    };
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

    const handle: VoiceTurnHandle = { turnId, done };
    if (speculativeState) {
      handle.confirmSpeculative = async (finalTranscript?: string): Promise<boolean | void> => {
        // A discarded or busy-lost speculative turn is not adoptable: return
        // false so the final routes through the normal busy -> steer fallback.
        if (speculativeState.discarded) return false;
        if (speculativeState.confirmed) return;
        speculativeState.confirmed = true;
        speculativeState.finalTranscript = finalTranscript?.trim() || undefined;
        try {
          this.confirmSpeculativePersistence(sessionId, speculativeState, finalTranscript);
        } catch (err) {
          this.deps.logger?.warn({ err, sessionId }, '[voice] speculative row confirm failed');
        }
        const buffered = speculativeState.bufferedHubEvents.splice(0);
        for (const evt of buffered) {
          try {
            hubTurn?.publish(evt);
          } catch (err) {
            this.deps.logger?.warn({ err }, '[voice] stream hub publish failed');
          }
        }
        const bufferedSemantic = speculativeState.bufferedSemanticEvents.splice(0);
        for (const evt of bufferedSemantic) emitSemantic(evt);
        if (speculativeState.finished) {
          try {
            semanticTracker?.finish(
              speculativeState.completionStatus === 'error' ? 'error' : 'success',
            );
          } catch (err) {
            this.deps.logger?.warn({ err }, '[voice] semantic tracker finish failed');
          }
          this.broadcastSpeculativeComplete(sessionId, speculativeState);
        }
      };
      handle.discardSpeculative = async (): Promise<void> => {
        if (speculativeState.discarded) return;
        speculativeState.discarded = true;
        speculativeState.control.cancelled = true;
        speculativeState.bufferedHubEvents.length = 0;
        speculativeState.bufferedSemanticEvents.length = 0;
        try {
          (hubTurn as { discard?: () => void } | undefined)?.discard?.();
        } catch (err) {
          this.deps.logger?.warn({ err }, '[voice] stream hub discard failed');
        }
        // Mark cancellation before aborting so AgentService exits as a
        // speculative cancellation (no partial persist / error card) when the
        // turn had not reached the model yet. Run abort alongside the settle
        // wait (AgentService.abort itself waits up to TURN_SETTLE_GRACE_MS) so
        // rollback aligns with that grace instead of timing out at 1500ms or
        // stacking two full grace periods.
        const abortTask = speculativeState.finished
          ? Promise.resolve()
          : this.abort(sessionId).catch((err) => {
              this.deps.logger?.warn({ err, sessionId }, '[voice] speculative abort failed');
            });
        const settled = await waitForSettle(done, SPECULATIVE_DISCARD_SETTLE_MS);
        await abortTask;
        if (!settled) {
          this.deps.logger?.warn(
            { sessionId, turnId },
            '[voice] speculative turn did not settle within discard grace',
          );
        }
        try {
          this.cleanupSpeculativePersistence(sessionId, speculativeState);
        } catch (err) {
          this.deps.logger?.warn({ err, sessionId }, '[voice] speculative row cleanup failed');
        }
        try {
          const svc = this.deps.agentService as unknown as {
            discardSpeculativeTurn?: (id: string) => boolean;
          };
          const rolledBack = svc.discardSpeculativeTurn?.(sessionId);
          if (rolledBack === false) {
            this.deps.logger?.warn(
              { sessionId, turnId, settled },
              '[voice] speculative runtime rollback was skipped (still active)',
            );
          }
        } catch (err) {
          this.deps.logger?.warn({ err, sessionId }, '[voice] speculative runtime rollback failed');
        }
      };
    }
    return handle;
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
    const active = this.activeTurns.get(sessionId);
    if (!active) return false;
    if (active.speculative && (active.speculative.discarded || active.speculative.busy)) {
      // The speculative turn lost its session or was discarded: steering the
      // message would either hit another channel's turn or leak into the next
      // turn's queue.
      return false;
    }
    return true;
  }

  async abort(sessionId: string): Promise<void> {
    this.deps.agentService.rejectPendingApprovals(sessionId, 'stopped_by_user');
    this.deps.agentService.rejectPendingQuestions?.(sessionId);
    await this.deps.agentService.abort(sessionId);
  }

  isTurnActive(sessionId: string): boolean {
    const active = this.activeTurns.get(sessionId);
    if (active && !(active.speculative?.discarded || active.speculative?.busy)) {
      return true;
    }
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
    speculativeState?: SpeculativeTurnState;
    semanticTracker?: SemanticTracker;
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
      speculativeState,
      semanticTracker,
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
      ...(speculativeState ? { speculative: true } : {}),
    };
    if (speculativeState) speculativeState.metadata = userMessageMetadata;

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
        ...(speculativeState ? { speculativeControl: speculativeState.control } : {}),
      });
      if (speculativeState?.confirmed && speculativeState.finalTranscript) {
        // Confirmation may have raced ahead of eager persistence; reconcile
        // the row content once execute has certainly written it.
        try {
          this.confirmSpeculativePersistence(
            sessionId,
            speculativeState,
            speculativeState.finalTranscript,
          );
        } catch {
          /* best-effort row reconcile */
        }
      }
    } catch (err) {
      if (err instanceof SessionBusyError) {
        // Race with another turn that started between the caller's check and
        // execute(): this voice turn never ran, so close its unused hub record
        // immediately — a live-but-empty record would block every later voice
        // turn on this session until the retention window expired.
        hubTurn?.discard();
        if (speculativeState) {
          // A speculative partial must not steer on its own and must not replay
          // an error through adoption: mark the handle unconfirmable so the
          // final takes the normal busy -> steer fallback with the full text.
          speculativeState.busy = true;
          speculativeState.discarded = true;
          speculativeState.control.cancelled = true;
          speculativeState.bufferedHubEvents.length = 0;
          speculativeState.bufferedSemanticEvents.length = 0;
          completionStatus = 'error';
        } else {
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
        }
      } else if (
        speculativeState &&
        (speculativeState.control.cancelled || err instanceof SpeculativeTurnCancelledError)
      ) {
        // Expected cancellation before execution: no error event for a stale partial.
        hubTurn?.discard();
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
      if (speculativeState) {
        speculativeState.finished = true;
        speculativeState.completionStatus = completionStatus;
        if (speculativeState.confirmed && !speculativeState.discarded) {
          try {
            semanticTracker?.finish(completionStatus === 'error' ? 'error' : 'success');
          } catch (err) {
            this.deps.logger?.warn({ err }, '[voice] semantic tracker finish failed');
          }
          this.broadcastSpeculativeComplete(sessionId, speculativeState);
        }
      } else {
        try {
          semanticTracker?.finish(completionStatus === 'error' ? 'error' : 'success');
        } catch (err) {
          this.deps.logger?.warn({ err }, '[voice] semantic tracker finish failed');
        }
        // Notify all WebSocket clients (same as the chat route finally) so the
        // WebUI refetches the persisted history.
        this.broadcastTurnComplete(sessionId, completionStatus);
      }
      // The stream hub keeps its own baseline until its retention timer fires
      // (never dispose it here).
    }
  }

  private broadcastTurnComplete(sessionId: string, status: 'complete' | 'error'): void {
    try {
      this.deps.wsManager?.broadcast({
        type: 'agent_turn_complete',
        sessionId,
        status,
      });
    } catch (err) {
      this.deps.logger?.warn({ err, sessionId }, '[voice] agent_turn_complete broadcast failed');
    }
  }

  private broadcastSpeculativeComplete(sessionId: string, state: SpeculativeTurnState): void {
    if (state.broadcasted || state.discarded) return;
    state.broadcasted = true;
    this.broadcastTurnComplete(sessionId, state.completionStatus);
  }

  /** Clear the provisional marker (and update punctuation/content) on confirm. */
  private confirmSpeculativePersistence(
    sessionId: string,
    state: SpeculativeTurnState,
    finalTranscript?: string,
  ): void {
    if (state.metadata) delete state.metadata.speculative;
    const db = this.deps.db;
    if (!db) return;
    const repo = new MessageRepository(db);
    const finalText = finalTranscript?.trim();
    const rows = db
      .prepare('SELECT id, metadata FROM messages WHERE session_id = ?')
      .all(sessionId) as Array<{ id: string; metadata: string | null }>;
    for (const row of rows) {
      let meta: Record<string, unknown> = {};
      try {
        meta = row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : {};
      } catch {
        /* ignore malformed metadata */
      }
      // Only the provisional row written for this voice turn is confirmed:
      // its id is the turn key and/or its metadata carries this turn's
      // voiceTurnId plus the provisional speculative marker.
      const isProvisional =
        row.id === state.clientMsgId ||
        (meta.voiceTurnId === state.turnKey && meta.speculative === true);
      if (!isProvisional) continue;
      const nextMeta = { ...meta };
      delete nextMeta.speculative;
      const updates: { content?: string; metadata?: string | null } = {
        metadata: Object.keys(nextMeta).length > 0 ? JSON.stringify(nextMeta) : null,
      };
      if (row.id === state.clientMsgId && finalText) updates.content = finalText;
      repo.update(row.id, updates);
    }
  }

  /**
   * Delete persisted rows written by a discarded speculative turn.
   *
   * Rows are matched strictly by ownership of this voice turn (provisional
   * user id, metadata.voiceTurnId, or card ids emitted during the turn) — a
   * created_at window would also delete overlapping turns' assistant/card rows.
   */
  private cleanupSpeculativePersistence(sessionId: string, state: SpeculativeTurnState): void {
    const db = this.deps.db;
    if (!db) return;
    const repo = new MessageRepository(db);
    const rows = db
      .prepare('SELECT id, metadata FROM messages WHERE session_id = ?')
      .all(sessionId) as Array<{ id: string; metadata: string | null }>;
    for (const row of rows) {
      let meta: Record<string, unknown> = {};
      try {
        meta = row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : {};
      } catch {
        /* ignore malformed metadata */
      }
      const belongs =
        row.id === state.clientMsgId ||
        meta.voiceTurnId === state.turnKey ||
        meta.speculativeTurnId === state.turnKey ||
        state.cardRowIds.has(row.id);
      if (!belongs) continue;
      repo.delete(row.id);
    }
  }
}
