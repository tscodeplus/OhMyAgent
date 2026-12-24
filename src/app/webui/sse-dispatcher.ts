/**
 * SSE-aware ReplyDispatcher, shared by the WebUI chat route and the voice
 * turn runner.
 *
 * Extracted verbatim from chat-routes.ts so the mapping between agent turn
 * events and WebUI SSE frames stays single-sourced: a voice-triggered turn
 * publishes the same events into the chat stream hub (and taps them for the
 * voice output policy) as a typed WebUI turn does.
 */

import type Database from 'better-sqlite3';
import type {
  ReplyDispatcher,
  TurnPhase,
  Usage,
  FooterConfig,
  GuardNotice,
  ApprovalDecisionType,
} from '../types.js';
import { MessageRepository } from '../../memory/repositories/message-repository.js';
import { summarizeTrace, traceFromIndex } from '../../agent/turn-trace.js';
import type { TimedTraceStep, TraceSnapshot } from '../../agent/turn-trace.js';
import { attachJudgeObserver } from '../../judge/observers.js';
import type { JudgeVerdictObservation } from '../../judge/observers.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPath } from '../../shared/agent-home.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEBUG_LOG = dataPath('webui-debug.log');
export function debugLog(msg: string, data?: Record<string, unknown>): void {
  const ts = new Date().toISOString();
  const line = `[${ts}] ${msg}${data ? ' ' + JSON.stringify(data) : ''}\n`;
  try {
    fs.appendFileSync(DEBUG_LOG, line);
  } catch {
    /* ignore */
  }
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

export class SSEReplyDispatcher implements ReplyDispatcher {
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
    reason?: 'timeout' | 'rate_limit' | 'transient';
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
