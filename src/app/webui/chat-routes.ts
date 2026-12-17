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
import type { ReplyDispatcher, TurnPhase, Usage, FooterConfig, GuardNotice } from '../types.js';
import type { ProjectStore } from './project-store.js';
import type { AgentManager } from '../../agent/agent-manager.js';
import type { AppConfig } from '../../app/types.js';
import { resolveModelRef } from '../../agent/model-resolver.js';
import type { ApprovalDecisionType } from '../types.js';
import type { CommandDeps } from '../../commands/command-handler.js';
import type { CommandRegistry } from '../../commands/command-registry.js';
import type { WebSocketManager } from './websocket.js';
import type { ChatStreamEvent, ChatStreamHub } from './chat-stream-hub.js';
import { handleCommand } from '../../commands/command-handler.js';
import { createWebUIApprovalSender } from './approval-sender.js';
import { createWebUIUserQuestionSender } from './user-question-sender.js';
import { MessageRepository } from '../../memory/repositories/message-repository.js';
import { summarizeTrace, traceFromIndex } from '../../agent/turn-trace.js';
import type { TimedTraceStep, TraceSnapshot } from '../../agent/turn-trace.js';
import { attachJudgeObserver } from '../../judge/observers.js';
import type { JudgeVerdictObservation } from '../../judge/observers.js';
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
import { fileURLToPath } from 'node:url';
import { getContextStatsSnapshot } from '../../agent/context-stats.js';
import { getCacheVerdictSnapshot } from '../../agent/cache-head.js';
import { getAppVersion } from '../version.js';
import { isThinkingPolicy } from '../../agent/reasoning-levels.js';

import { dataPath } from '../../shared/agent-home.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEBUG_LOG = dataPath('webui-debug.log');
function debugLog(msg: string, data?: Record<string, unknown>): void {
  const ts = new Date().toISOString();
  const line = `[${ts}] ${msg}${data ? ' ' + JSON.stringify(data) : ''}\n`;
  try {
    fs.appendFileSync(DEBUG_LOG, line);
  } catch {
    /* ignore */
  }
}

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

// ─── SSE-aware ReplyDispatcher ───

/**
 * Minimum gap between two progress frames of one tool call. A streaming tool
 * emits a chunk per read; the activity strip shows one line, so anything above
 * ~2 fps is re-render cost with no information gain.
 */
const PROGRESS_THROTTLE_MS = 500;

/** Longest progress line forwarded to the strip (it renders one line). */
const PROGRESS_MAX_CHARS = 200;

/**
 * One line of a tool's partial result, for the activity strip.
 *
 * Progress is a ticker, not a log: a `bash` call that echoes a build runs to
 * hundreds of lines, and the useful one is the newest. The tail is kept (not
 * the head) because that is where the tool currently is.
 */
function progressDigest(partial: unknown): string {
  if (partial == null) return '';
  let text = '';
  if (typeof partial === 'string') {
    text = partial;
  } else if (typeof partial === 'object') {
    const content = (partial as { content?: unknown }).content;
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .map((part) =>
          part && typeof part === 'object' && (part as { type?: string }).type === 'text'
            ? String((part as { text?: unknown }).text ?? '')
            : '',
        )
        .join('\n');
    }
  }
  const line =
    text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? '';
  return line.length > PROGRESS_MAX_CHARS ? `…${line.slice(-PROGRESS_MAX_CHARS)}` : line;
}

interface SSECallback {
  (event: Record<string, unknown>): void;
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

/**
 * The worker dispatch a tool result reports, if it reports one.
 *
 * The transcript anchors a task card at the tool call from `details.workerTask`
 * (message-persister), but the live view only sees this SSE event - so the same
 * anchor rides along here and the card appears where the dispatch happened,
 * not at the end of the turn when the row is persisted.
 */
function taskAnchorOf(result: unknown): { jobId: string; title?: string } | undefined {
  const workerTask = (result as { details?: { workerTask?: unknown } } | null | undefined)?.details
    ?.workerTask;
  if (!workerTask || typeof workerTask !== 'object') return undefined;
  const jobId = (workerTask as { jobId?: unknown }).jobId;
  if (typeof jobId !== 'string' || jobId.length === 0) return undefined;
  const title = (workerTask as { title?: unknown }).title;
  return { jobId, ...(typeof title === 'string' && title.length > 0 ? { title } : {}) };
}

class SSEReplyDispatcher implements ReplyDispatcher {
  private callback: SSECallback;
  private replyMessageId?: string;
  private model = '';
  private agentName = '';
  /** Reasoning strength of the current turn (see setReasoningStrength). */
  private reasoning: { policy: string; level: string } | undefined;
  private startTime = 0;
  private footerConfig: FooterConfig;
  private db: Database.Database | undefined;
  private sessionId: string | undefined;
  /** Maps approvalId → messageId for updates on resolution. */
  private approvalMsgIds = new Map<string, string>();
  /**
   * Whether the reasoning lane is streamed to this surface (`show_reasoning`).
   * The phase strip is NOT affected: "the model is thinking" is a fact about
   * the turn, while the thinking text itself is content the operator may not
   * want on screen. Turning this off leaves a live, timed "思考中" row.
   */
  showReasoning: boolean;
  /**
   * What this turn did, for the collapsed summary row that replaces the live
   * activity strip once the turn settles (and for the `trace` metadata the
   * history renders from). Public and mutated in place: agent-service captures
   * the reference at execute() start and the message persister reads it at
   * agent_end.
   *
   * `steps` is what makes the settled summary readable in order — thinking,
   * tool, thinking, tool — exactly like the live strip showed it. Reasoning
   * text itself is deliberately NOT part of this record: the WebUI shows it
   * live only, and the database never stores a thinking transcript.
   */
  readonly turnTrace = {
    /** Tool call id → measured wall-clock duration. Keyed by id because the
     *  persister pairs durations with persisted tool calls by id, not order. */
    tools: new Map<string, number>(),
    /** Ordered steps with the instant each began. That timestamp is what lets a
     *  pause card split the trace; it is stripped before anything is emitted. */
    steps: [] as TimedTraceStep[],
  };
  /**
   * Index in {@link turnTrace}.steps where the current segment begins. A pause
   * card ends one segment: the summary above the card describes only the work
   * before it, and the strip restarts once the operator answers. Positional
   * rather than time-based so a tool that starts in the same millisecond as the
   * card cannot land on both sides.
   */
  private segmentStartIndex = 0;
  /** Start of the reasoning phase in progress (0 = not reasoning right now). */
  private reasoningPhaseStart = 0;
  /** Timestamp of the newest reasoning delta of that phase. */
  private reasoningPhaseLast = 0;
  /** Tool call id → start time, for the duration on the card/row. */
  private toolStartedAt = new Map<string, number>();
  /**
   * This turn's tap into the judge kernel (see src/judge/observers.ts). Set on
   * start, cleared by every terminal path: a settled turn must not keep
   * receiving judge events, or a late decision would append a step to a summary
   * the client already sealed.
   */
  private detachJudgeWatch?: () => void;
  /** Round of the newest `phase` event, reported with a judge phase. */
  private currentRound = 0;
  /** Tool call id → last progress frame sent, for throttling + dedupe. */
  private lastProgressAt = new Map<string, number>();
  private lastProgressText = new Map<string, string>();
  private logger?: { warn: (...args: any[]) => void };

  constructor(
    callback: SSECallback,
    footerConfig?: FooterConfig,
    db?: Database.Database,
    sessionId?: string,
    logger?: { warn: (...args: any[]) => void },
    harnessRegistry?: Map<
      string,
      (result: import('../../harness/types.js').HarnessApprovalResult) => void
    >,
    showReasoning = true,
  ) {
    this._harnessRegistry = harnessRegistry;
    this.callback = callback;
    this.footerConfig = footerConfig ?? {
      showAgentName: true,
      showModel: true,
      showCompleted: false,
      showElapsed: true,
      showUsage: false,
      showCacheHitRate: false,
      showReasoning: false,
    };
    this.db = db;
    this.sessionId = sessionId;
    this.showReasoning = showReasoning;
    this.logger = logger;
  }

  onStart(): void {
    this.startTime = Date.now();
    this.watchJudge();
    // Signal frontend to create a new assistant message bubble for this turn.
    // This separates steer/follow-up responses from the original reply.
    debugLog('SSE onStart → turn_start');
    this.callback({ type: 'turn_start' });
  }
  /**
   * Tap this session's judge calls for the length of the turn.
   *
   * The judge is otherwise invisible from the chat: a classify that blocks the
   * turn for up to `judge.timeoutMs` (5s by default) looks like a stalled
   * agent. Attaching is a map insert, so a turn that never judges pays nothing.
   */
  private watchJudge(): void {
    if (this.detachJudgeWatch || !this.sessionId) return;
    this.detachJudgeWatch = attachJudgeObserver(this.sessionId, {
      onJudgeStart: (info) => this.judgeStarted(info.pointId),
      onJudgeEnd: (info) => this.judgeFinished(info),
    });
  }

  private unwatchJudge(): void {
    this.detachJudgeWatch?.();
    this.detachJudgeWatch = undefined;
  }

  /**
   * A provider round the judge just started.
   *
   * The reasoning phase is closed first: the model is not thinking while the
   * judge answers, so folding that window into "思考 N 秒" would overstate the
   * model's time. The next reasoning delta reopens the phase.
   */
  private judgeStarted(pointId: string): void {
    this.flushReasoningPhase();
    this.callback({
      type: 'phase',
      phase: 'judging',
      round: this.currentRound,
      since: Date.now(),
      judgePoint: pointId,
    });
  }

  /** The judge answered (or fell back): one step of the turn, plus its row. */
  private judgeFinished(info: JudgeVerdictObservation): void {
    // `at` is the step's start — the engine measured the latency, so the start
    // is derived rather than tracked, and a pause card splitting the trace sees
    // the step where it actually ran.
    const at = Math.max(0, Date.now() - info.latencyMs);
    // The decision rides on the step too, not just the live event: history
    // replays the trace and would otherwise lose what the judge answered.
    this.turnTrace.steps.push({
      type: 'judge',
      id: info.pointId,
      ms: info.latencyMs,
      at,
      ...(info.action ? { action: info.action } : {}),
      source: info.source,
      ...(info.fallbackReason ? { fallbackReason: info.fallbackReason } : {}),
    });
    this.callback({
      type: 'judge_decision',
      pointId: info.pointId,
      mode: info.mode,
      source: info.source,
      action: info.action,
      fallbackReason: info.fallbackReason,
      latencyMs: info.latencyMs,
      startedAt: at,
    });
  }

  setModel(model: string): void {
    this.model = model;
  }
  setAgentName(name: string): void {
    this.agentName = name;
  }
  /**
   * Reasoning strength for the footer. Sent as the raw policy/level pair —
   * the UI localizes it (`自动→高`) with its own dictionary, so a language
   * switch or a reload renders the same message correctly.
   */
  setReasoningStrength(strength: { policy: string; level: string }): void {
    this.reasoning = strength;
  }
  onSkillActivated(skillName: string): void {
    // A dedicated event: the strip renders it as a step of the timeline, and the
    // persister stores it so the settled summary keeps the activation.
    this.callback({ type: 'skill_activated', data: skillName });
  }
  onGuardNotice(notice: GuardNotice): void {
    // The live half of a trace note. The id is the same one the persisted
    // segment carries, so the client merges the two instead of showing the
    // notice twice once the turn is saved.
    this.callback({
      type: 'guard',
      id: notice.id,
      kind: notice.kind,
      text: notice.text,
      ...(typeof notice.elapsedMs === 'number' ? { elapsedMs: notice.elapsedMs } : {}),
      ...(notice.status ? { status: notice.status } : {}),
    });
  }
  onStreamRetry(info: {
    scope: 'retry' | 'fallback';
    failedModel: string;
    model: string;
    attempt: number;
    maxRetries: number;
    delayMs: number;
  }): void {
    // Transient status — the WebUI renders it as a streaming indicator line.
    this.callback({ type: 'stream_retry', data: JSON.stringify(info) });
  }
  setApprovalStatus(status: string | null): void {
    if (status) {
      this.callback({ type: 'approval_status', data: status });
    }
  }
  setApprovalRecords(
    records: Array<{
      requestId: string;
      command: string;
      risk: 'low' | 'medium' | 'high';
      status: 'pending' | 'approved' | 'rejected';
      decision?: ApprovalDecisionType;
      reason?: string;
      updatedAt: number;
    }>,
    _expanded: boolean,
  ): void {
    // Forward approval records as SSE events so the frontend can render them.
    // Each record maps to an approval card in the chat view.
    for (const record of records) {
      if (record.status === 'pending') {
        this.callback({
          type: 'approval_required',
          approvalId: record.requestId,
          command: record.command,
          risk: record.risk,
          reason: record.reason ?? '',
        });
        // Persist approval request as a message so it survives page refresh
        this.persistApprovalMessage(
          record.requestId,
          record.command,
          record.risk,
          'pending',
          record.reason,
        );
      } else {
        this.callback({
          type: 'approval_resolved',
          approvalId: record.requestId,
          decision:
            record.decision ?? (record.status === 'approved' ? 'approve_once' : 'reject_once'),
        });
        // Update the persisted approval message with resolved status
        this.updateApprovalMessage(record.requestId, record.status, record.decision);
      }
    }
  }

  /** Save an approval request as a message in the database. */
  private persistApprovalMessage(
    approvalId: string,
    command: string,
    risk: string,
    status: string,
    reason?: string,
  ): void {
    if (!this.db || !this.sessionId) return;
    try {
      // Use the same ID format as the frontend streaming message
      // so the merge in MessageList.displayMessages deduplicates by ID.
      const msgId = `approval-${approvalId}`;
      const meta = JSON.stringify({
        approval: { approvalId, command, risk, status, reason: reason ?? '' },
      });
      // Through the repository: a re-sent approval replaces the row, and the
      // write keeps the message/FTS pair in step (the raw INSERT this used to
      // run bypassed the index hook).
      new MessageRepository(this.db).upsert({
        id: msgId,
        session_id: this.sessionId,
        role: 'assistant',
        content: '',
        metadata: meta,
        created_at: Date.now(),
      });
      this.approvalMsgIds.set(approvalId, msgId);
    } catch (err) {
      this.logger?.warn('[chat] Failed to persist approval message:', err);
    }
  }

  /** Update an existing approval message's status after resolution. */
  private updateApprovalMessage(approvalId: string, status: string, decision?: string): void {
    if (!this.db || !this.sessionId) return;
    try {
      // Message ID uses the same format as persistApprovalMessage and the
      // frontend streaming id — "approval-{approvalId}".
      const msgId = `approval-${approvalId}`;
      const row = this.db.prepare('SELECT metadata FROM messages WHERE id = ?').get(msgId) as
        { metadata: string | null } | undefined;
      if (row) {
        let meta: Record<string, unknown> = {};
        try {
          meta = row.metadata ? JSON.parse(String(row.metadata)) : {};
        } catch {
          /* ignore */
        }
        const approval = (meta.approval || {}) as Record<string, unknown>;
        approval.status = status;
        if (decision) approval.decision = decision;
        meta.approval = approval;
        this.db
          .prepare('UPDATE messages SET metadata = ? WHERE id = ?')
          .run(JSON.stringify(meta), msgId);
        this.approvalMsgIds.set(approvalId, msgId);
      }
    } catch (err) {
      this.logger?.warn({ err }, '[chat] Failed to update approval message');
    }
  }
  getReplyMessageId(): string | undefined {
    return this.replyMessageId;
  }

  onTextDelta(delta: string): void {
    this.callback({ type: 'text_delta', data: delta });
  }

  /**
   * A pause card (approval / `ask_user_question`) just stopped the turn.
   *
   * Returns the summary of everything that ran BEFORE it, and starts a new
   * segment. The caller publishes the returned snapshot on the card's own SSE
   * frame, so the bubble above the card carries the work that led to it and the
   * strip below it starts empty — the same split the persister makes in history
   * (it slices by card row timestamps).
   */
  notePause(): TraceSnapshot {
    // A phase cut short by the card still counts as work above it.
    this.flushReasoningPhase();
    const segment = summarizeTrace(traceFromIndex(this.turnTrace, this.segmentStartIndex));
    this.segmentStartIndex = this.turnTrace.steps.length;
    return segment;
  }

  onReasoningDelta(delta: string): void {
    // Time the reasoning lane regardless of whether it is displayed: the summary
    // row reports how long the model actually spent thinking, which is the
    // number a user reads when deciding whether the answer was considered or
    // reflex.
    const now = Date.now();
    if (!this.reasoningPhaseStart) this.reasoningPhaseStart = now;
    this.reasoningPhaseLast = now;
    // `show_reasoning: false` keeps the phase strip (a timed "thinking" row) and
    // drops the text — the measurement above still happens.
    if (!this.showReasoning) return;
    this.callback({ type: 'thinking', data: delta });
  }

  /**
   * Close the reasoning phase being timed and fold it into {@link turnTrace}.
   * Separate phases (thinking → tool → thinking again) are summed; the +1ms
   * floor keeps a single-delta phase from measuring as zero.
   */
  private flushReasoningPhase(): void {
    if (!this.reasoningPhaseStart) return;
    const ms = Math.max(1, this.reasoningPhaseLast - this.reasoningPhaseStart);
    // Ordered step: the settled summary replays the turn as it happened
    // (thinking → tool → thinking → …), so each phase is recorded where it
    // falls rather than being summed into one number up front. `at` is the
    // phase's START, so a phase that ran before a pause card stays above it.
    this.turnTrace.steps.push({ type: 'thinking', ms, at: this.reasoningPhaseStart });
    this.reasoningPhaseStart = 0;
    this.reasoningPhaseLast = 0;
  }

  /**
   * Live activity phase → SSE.
   *
   * The WebUI renders this as the running activity strip (spinner, phase label,
   * elapsed clock). A phase is published unconditionally: a tool that runs for
   * a minute must never look like a stopped conversation.
   */
  onPhase(phase: TurnPhase, meta: { round: number; since: number; toolName?: string }): void {
    if (phase !== 'reasoning') this.flushReasoningPhase();
    if (meta.round > 0) this.currentRound = meta.round;
    this.callback({
      type: 'phase',
      phase,
      round: meta.round,
      since: meta.since,
      ...(meta.toolName ? { toolName: meta.toolName } : {}),
    });
  }

  onToolStart(name: string, args: unknown, toolCallId?: string): void {
    const startedAt = Date.now();
    if (toolCallId) {
      this.toolStartedAt.set(toolCallId, startedAt);
      this.turnTrace.steps.push({ type: 'tool', id: toolCallId, at: startedAt, name });
    }
    this.callback({
      type: 'tool_call_start',
      toolName: name,
      data: args,
      toolCallId,
      // Server clock: a replayed baseline must show the same durations the live
      // stream did, so the client never measures them itself.
      startedAt,
    });
  }

  onToolEnd(name: string, result: unknown, isError?: boolean, toolCallId?: string): void {
    let durationMs: number | undefined;
    if (toolCallId) {
      const startedAt = this.toolStartedAt.get(toolCallId);
      if (startedAt) {
        durationMs = Math.max(0, Date.now() - startedAt);
        this.turnTrace.tools.set(toolCallId, durationMs);
      }
      this.toolStartedAt.delete(toolCallId);
      this.lastProgressAt.delete(toolCallId);
      this.lastProgressText.delete(toolCallId);
    }
    const task = taskAnchorOf(result);
    this.callback({
      type: 'tool_call_end',
      toolName: name,
      data: typeof result === 'string' ? result : JSON.stringify(result),
      isError: !!isError,
      toolCallId,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(task ? { task } : {}),
    });
  }

  /**
   * Partial tool output → one-line progress on the tool's row.
   *
   * Throttled to one frame per {@link PROGRESS_THROTTLE_MS} per call, and only
   * when the digest actually changed: a streaming `bash` emits a chunk per pipe
   * read, and forwarding each one would cost more than the whole answer.
   */
  onToolProgress(_name: string, partial: unknown, toolCallId?: string): void {
    if (!toolCallId) return;
    // A dispatch announces its job through this same channel. It is a state
    // change, not progress: not digested, not throttled - the card must open
    // before the first output line, not three seconds after it.
    const task = taskAnchorOf(partial);
    if (task) {
      this.callback({ type: 'task_started', task, toolCallId });
      return;
    }
    const text = progressDigest(partial);
    if (!text) return;
    if (this.lastProgressText.get(toolCallId) === text) return;
    const now = Date.now();
    const lastAt = this.lastProgressAt.get(toolCallId) ?? 0;
    if (now - lastAt < PROGRESS_THROTTLE_MS) return;
    this.lastProgressAt.set(toolCallId, now);
    this.lastProgressText.set(toolCallId, text);
    this.callback({ type: 'tool_progress', toolCallId, data: text });
  }

  /**
   * Build footer parts matching Feishu's buildCompletedCard format.
   * Order: agentName · completed · elapsed · model · usage · cacheHitRate
   */
  onComplete(usage?: Usage): void {
    // Detach BEFORE the summary is published: everything below describes a
    // sealed turn, and a decision arriving after `done` has no row to belong to.
    this.unwatchJudge();
    this.flushReasoningPhase();
    const elapsed = this.startTime ? Date.now() - this.startTime : 0;
    debugLog('SSE onComplete → done', { elapsed });
    this.callback({
      type: 'done',
      // Collapsed summary of the turn (counts, durations, ordered steps). The
      // client renders it as a single line and the persister stores the same
      // record, so a reload shows the same row instead of the whole trace.
      //
      // Only the CURRENT segment: a turn interrupted by an approval or a
      // question published the earlier segments on those frames already, and
      // counting them again here would put work from above the card into the
      // summary of the row below it.
      trace: summarizeTrace(traceFromIndex(this.turnTrace, this.segmentStartIndex)),
      footer: {
        model: this.footerConfig.showModel ? this.model : undefined,
        agentName: this.footerConfig.showAgentName ? this.agentName : undefined,
        completed: this.footerConfig.showCompleted !== false,
        elapsed: this.footerConfig.showElapsed ? elapsed : undefined,
        usage: usage
          ? {
              input: usage.input,
              output: usage.output,
              cacheRead: usage.cacheRead,
              cacheWrite: usage.cacheWrite,
            }
          : undefined,
        showUsage: this.footerConfig.showUsage ?? false,
        showCacheHitRate: this.footerConfig.showCacheHitRate ?? false,
        showReasoning: this.footerConfig.showReasoning ?? false,
        reasoning: this.reasoning,
      },
    });
  }

  onError(error: Error): void {
    this.unwatchJudge();
    debugLog('SSE onError', { error: error.message });
    this.callback({ type: 'error', error: error.message });
  }

  onAborted(): void {
    this.unwatchJudge();
    debugLog('SSE onAborted');
    this.callback({ type: 'error', error: 'Aborted' });
  }

  // ── Harness improvement proposal support ──

  /** Shared registry (per ChatRouteConfig) that the decide endpoint uses to
   *  resolve a user's button click back to the pending promise. */
  private _harnessRegistry?: Map<
    string,
    (result: import('../../harness/types.js').HarnessApprovalResult) => void
  >;

  async requestHarnessApproval(
    prompt: import('../../harness/types.js').HarnessImprovementPrompt,
    timeoutMs?: number,
  ): Promise<import('../../harness/types.js').HarnessApprovalResult> {
    // Send SSE event to the frontend
    this.callback({ type: 'harness_improvement', proposal: prompt });

    // Create a promise that resolves when the user responds (or times out)
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this._harnessRegistry?.delete(prompt.id);
        resolve({ decision: 'timeout' as import('../../harness/types.js').ApprovalDecision });
      }, timeoutMs ?? 120_000);

      // Store the resolver keyed by proposal ID in the shared registry so
      // POST /api/harness/proposals/:id/decide can resolve it.
      if (!this._harnessRegistry) {
        // No registry wired (e.g. tests): resolve on timeout only.
        return;
      }
      this._harnessRegistry.set(prompt.id, (result) => {
        this._harnessRegistry?.delete(prompt.id);
        clearTimeout(timeout);
        resolve(result);
      });
    });
  }
}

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
