/**
 * Message Persister
 *
 * Extracted from agent-service.ts. Persists agent state messages to the
 * database with support for tool-call block grouping, image/file extraction,
 * and metadata enrichment.
 */

import type { Agent } from '../pi-mono/agent/agent.js';
import type { MessageRepository } from '../memory/repositories/message-repository.js';
import type { Logger } from 'pino';
import type { FooterConfig } from '../app/types.js';
import { generateId } from '../shared/ids.js';
import { extractText, extractUserText } from '../shared/text-extract.js';
import { CHAT_MEDIA_TOOL_NAMES, isChatMediaUrl } from '../shared/chat-media.js';
import { i18n } from '../i18n/index.js';
import { toChatError, qualifyModelRef } from './provider-error.js';
import { getTurnReasoning } from './reasoning-display.js';
import { getHeadFingerprint, getLastCacheReading } from './cache-head.js';
import { splitTraceAt, summarizeTrace } from './turn-trace.js';
import type { TraceSnapshot, TurnTraceAccumulator } from './turn-trace.js';

// ── Types ──

interface StreamMessageMeta {
  provider?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  model?: string;
}

export interface PersistMessagesOptions {
  agent: Agent;
  sessionKey: string;
  /** Persisted message counter (mutated in-place). */
  runtime: {
    persistedMessageCount: number;
    /**
     * Whole-turn wall clock, known once the turn is over. Stamped on the turn's
     * LAST row only (see `rowElapsed`).
     */
    turnElapsed?: number;
    /**
     * When this turn started, so an intermediate row can report the elapsed
     * time AT THAT ROW instead of inheriting the turn's total. Every row of a
     * turn used to show the same number, which made the footer useless for
     * telling one segment of a long turn from another.
     */
    turnStartedAt?: number;
    /**
     * Where the last written row ended, so the next row's footer measures only
     * its own span. Mutated in place and reset at turn start.
     */
    lastRowBoundaryAt?: number;
    footerConfig?: FooterConfig;
    agentName?: string;
    /** Skill name activated for this turn (consumed on first assistant message). */
    skillActivatedName?: string;
    /** Metadata for the turn's opening user row when it was not pre-persisted. */
    userMessageMetadata?: Record<string, unknown>;
    /**
     * The turn's ordered work steps, captured from the dispatcher. Split across
     * the assistant rows the turn produces: each row's summary describes the
     * work that led to it, so a question or approval card separates "before"
     * from "after" instead of the last row counting everything. The reasoning
     * text itself is never stored.
     */
    turnTrace?: TurnTraceAccumulator & {
      /** Tool call id → measured duration, written onto each persisted call. */
      tools?: Map<string, number>;
      /**
       * How many of `steps` the rows already written this turn have claimed.
       *
       * A turn is persisted more than once (pre-complete, overflow recovery,
       * the final flush), and each call used to restart the trace from step 0:
       * the second batch then reported work its rows never did, and every
       * replayed tool step landed on a row that does not own the call. The
       * cursor makes the steps a single stream across calls, mutated in place
       * and reset at turn start.
       */
      stepsWritten?: number;
    };
  };
  messageRepository: MessageRepository;
  logger: Logger;
  /** Ensure the session row exists before persisting messages. */
  ensureSession: (sessionKey: string) => void;
}

// ── Persist ──

/**
 * What a tool-cycle guard notice becomes once persisted (OhMyAgent).
 *
 * The guard message itself is a user-role steer that only exists to keep the
 * model from looping, so it never becomes a chat row. `kind` is the stable label
 * the UI localizes; `text` is the model-facing wording, kept as a tooltip and as
 * the fallback for a kind the UI does not know yet.
 */
type GuardSegment = {
  type: 'guard';
  kind: string;
  text: string;
  /**
   * Identity shared with the live notice the WebUI already rendered (a job id
   * for `job_result`). The client drops its live card when the row carrying
   * this id arrives, so one notice never shows twice.
   */
  id?: string;
  /**
   * How long the job ran, for `job_result` — the trace note reads better as
   * "finished, took 1m 29s" than as a bare "a job settled", and the row is the
   * only place that number survives.
   */
  elapsedMs?: number;
  /**
   * The job's verdict, for `job_result` (`success`, `error`, …): the card's header
   * shows it before anything is opened, and after a reload the row is the only
   * source left.
   */
  status?: string;
  /** Human title of the task, so the wake note can name it instead of its id. */
  title?: string;
};

/**
 * A worker dispatch anchored to the assistant row that made the call.
 *
 * The tool result carries it in `details` (never sent to the model), so the
 * transcript can draw the task card at the dispatch point after a reload: the
 * later wake notice is only a reference to this task.
 */
type TaskAnchor = {
  jobId: string;
  /** Human title, when the dispatch had one. */
  title?: string;
  /** The tool call this task belongs to, so the UI can place it in the timeline. */
  toolCallId: string;
};

export async function persistMessages(opts: PersistMessagesOptions): Promise<void> {
  const { agent, sessionKey, runtime, messageRepository, logger, ensureSession } = opts;
  // Voice membership rides on the turn's opening user metadata; only the final
  // assistant row carries it so history maps one reply clip to one bubble even
  // when a turn is split by approval/question cards.
  const voiceTurnId =
    typeof runtime.userMessageMetadata?.voiceTurnId === 'string' &&
    runtime.userMessageMetadata.voiceTurnId.trim().length > 0
      ? runtime.userMessageMetadata.voiceTurnId
      : undefined;
  // Every assistant row of a speculative turn carries this internal marker so a
  // discard can remove intermediates split by approval/question cards without
  // affecting normal voice history (which keys reply audio off `voiceTurnId` on
  // the final row only).
  const speculativeTurnId =
    runtime.userMessageMetadata?.speculative === true && voiceTurnId ? voiceTurnId : undefined;

  try {
    ensureSession(sessionKey);

    const agentState = agent.state as {
      messages?: Array<{
        role: string;
        content:
          | string
          | Array<{
              type: string;
              text?: string;
              thinking?: string;
              id?: string;
              name?: string;
              arguments?: Record<string, unknown>;
            }>;
        usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
        model?: string;
        timestamp?: number;
      }>;
    };
    const messages = agentState.messages ?? [];
    // The "already persisted" counter indexes the user/assistant sequence, NOT
    // the raw transcript. The agent loop injects non-persistable system messages
    // into state.messages (e.g. the tool-declaration message placed AHEAD of the
    // first user message of a fresh session) and toolResult messages interleave
    // between assistant messages. Slicing the raw array with the persistable-row
    // counter shifted the window and re-persisted the turn's user message as a
    // duplicate row (two identical user bubbles after every refetch — see the
    // "first message duplicated" bug). Filter first, then apply the counter.
    const persistable = messages.filter((msg) => msg.role === 'user' || msg.role === 'assistant');
    // A transcript that shrank since the last write must persist NOTHING. The
    // counter pointed past the end after context compaction replaced
    // `state.messages` with `[summary, ...recent]`; wrapping to 0 there re-wrote
    // the whole surviving transcript as fresh rows, so every earlier tool call
    // and answer reappeared a second time at the end of the turn. The compaction
    // path now resets the counter explicitly (AgentService._recoverFromOverflow);
    // for any other shrink, dropping a write is recoverable, duplicating the
    // transcript is not.
    const startIndex = Math.max(0, Math.min(runtime.persistedMessageCount, persistable.length));
    const batchMessages = persistable.slice(startIndex);
    const newMessages = batchMessages;
    // Raw transcript slice covering this batch, used for the toolResult
    // pre-scan below (toolResults are not persistable, so they never appear in
    // batchMessages itself). All toolResults of the current batch sit at or
    // after the raw index of the batch's first message.
    const batchRawStart = batchMessages.length > 0 ? messages.indexOf(batchMessages[0]) : -1;
    const batchRawMessages = batchRawStart >= 0 ? messages.slice(batchRawStart) : [];

    // ── Row timestamps ──
    // Every row is stamped with the time ITS content was produced, not the time
    // the batch is flushed. A turn is persisted in one pass at `agent_end`, so
    // `Date.now()` at insert collapsed a whole turn — possibly minutes of tool
    // rounds with user messages steered in mid-turn — onto the moment it
    // finished. The transcript then rendered as "all of my messages first, then
    // the entire answer": mid-turn user rows kept their real timestamps and
    // sorted ABOVE assistant rows that were generated before them.
    //
    // `msg.timestamp` is the agent message's own creation time (pi-mono stamps
    // every user/assistant message). Same-millisecond siblings are pushed apart
    // by 1 ms so the write order — which IS the logical order — survives the
    // `(created_at, id)` tie-break, whose id half is a random string.
    let lastRowTs = 0;
    const nextCreatedAt = (timestamp: unknown): number => {
      const own =
        typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now();
      lastRowTs = Math.max(own, lastRowTs + 1);
      return lastRowTs;
    };

    // Whether the turn's FINAL assistant message delivered text. A turn that
    // only emitted tool calls but never a final answer did NOT recover, so its
    // transient provider error must still be surfaced.
    const hasText = (m?: { content?: any }): boolean => {
      if (!m || !m.content) return false;
      if (Array.isArray(m.content)) {
        return m.content.some((b: any) => b.type === 'text' && b.text?.trim());
      }
      return typeof m.content === 'string' && m.content.trim().length > 0;
    };
    const lastAssistant = [...newMessages].reverse().find((m) => m.role === 'assistant');
    const turnSucceeded = hasText(lastAssistant);

    // Pre-scan: extract images/files from toolResult messages in this batch
    const batchImages: Array<{ url: string; alt?: string }> = [];
    const batchFiles: Array<{ name: string; path: string }> = [];
    const seenUrls = new Set<string>();
    let toolResultCount = 0;
    for (const m of batchRawMessages) {
      if (m.role !== 'toolResult' || !Array.isArray(m.content)) continue;
      // Only media-emitting tools may surface images in chat. Search/web tools
      // return untrusted snippets full of image links — extracting them would
      // flood the chat with "sent" images (see shared/chat-media.ts).
      if (!CHAT_MEDIA_TOOL_NAMES.has((m as any).toolName)) continue;
      toolResultCount++;
      const text = m.content
        .filter((b: any) => b.type === 'text')
        .map((b: any) => b.text || '')
        .join('\n');
      const imgRegex = /!\[([^\[\]]*)\]\(([^)\s]+)\)/g;
      let imgMatch: RegExpExecArray | null;
      while ((imgMatch = imgRegex.exec(text)) !== null) {
        const url = imgMatch[2];
        if (!isChatMediaUrl(url)) continue;
        if (!seenUrls.has(url)) {
          seenUrls.add(url);
          batchImages.push({ alt: imgMatch[1] || undefined, url });
        }
      }
      const linkRegex =
        /\[([^\[\]]+)\]\((\/(?:api\/files\/(?:serve|download)\?[^)\s]+|dl\/[^)\s]+|desktop-bridge-download\?[^)\s]+))\)/g;
      let lm: RegExpExecArray | null;
      while ((lm = linkRegex.exec(text)) !== null) {
        const linkUrl = lm[2];
        if (
          linkUrl.startsWith('/api/files/serve') ||
          linkUrl.startsWith('/api/files/download') ||
          linkUrl.startsWith('/dl/') ||
          linkUrl.startsWith('/desktop-bridge-download')
        ) {
          if (!seenUrls.has(linkUrl)) {
            seenUrls.add(linkUrl);
            batchFiles.push({ name: lm[1], path: linkUrl });
          }
        }
      }
    }
    logger.info(
      {
        toolResultCount,
        batchImages: batchImages.length,
        batchFiles: batchFiles.length,
        batchMessageCount: batchMessages.length,
        startIndex,
      },
      'Pre-scan complete',
    );
    if (batchImages.length > 0)
      logger.info({ urls: batchImages.map((i) => i.url.slice(0, 80)) }, 'Pre-scan images found');
    if (batchFiles.length > 0)
      logger.info({ paths: batchFiles.map((f) => f.path.slice(0, 80)) }, 'Pre-scan files found');

    // ── Task anchors ──
    // A worker dispatch's tool result carries the job it started in `details`
    // (never sent to the model), so the assistant row owning the call can be
    // stamped with it and the transcript renders the task card at the dispatch
    // point instead of only at the later wake notice. `details` is JSON written
    // by another process, so every field is guarded.
    const batchToolCallIds = new Set<string>();
    for (const m of batchMessages) {
      if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
      for (const block of m.content) {
        if (block.type === 'toolCall' && block.id) batchToolCallIds.add(block.id);
      }
    }
    /** Tasks not yet written to a row; a dropped group leaves them pending. */
    let pendingTasks: TaskAnchor[] = [];
    /** Jobs already anchored in a written row, so one dispatch is one card. */
    const anchoredJobIds = new Set<string>();
    for (const m of batchRawMessages) {
      if (m.role !== 'toolResult') continue;
      const raw = m as { toolCallId?: unknown; details?: unknown };
      if (typeof raw.toolCallId !== 'string' || !batchToolCallIds.has(raw.toolCallId)) continue;
      const details = raw.details;
      if (!details || typeof details !== 'object' || Array.isArray(details)) continue;
      const workerTask = (details as { workerTask?: unknown }).workerTask;
      if (!workerTask || typeof workerTask !== 'object' || Array.isArray(workerTask)) continue;
      const jobId = (workerTask as { jobId?: unknown }).jobId;
      if (typeof jobId !== 'string' || jobId.length === 0) continue;
      if (anchoredJobIds.has(jobId) || pendingTasks.some((task) => task.jobId === jobId)) continue;
      const title = (workerTask as { title?: unknown }).title;
      pendingTasks.push({
        jobId,
        toolCallId: raw.toolCallId,
        ...(typeof title === 'string' && title.length > 0 ? { title } : {}),
      });
    }

    // Group consecutive assistant messages to preserve block-level ordering
    interface PendingAssistant {
      blocks: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        arguments?: Record<string, unknown>;
      }>;
      usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
      model?: string;
      provider?: string;
      errorMessage?: string;
      /** Creation time of the last message folded into this group — the row is
       *  stamped with it so it sorts after what it actually followed. */
      lastTimestamp?: number;
    }

    let pendingAssistant: PendingAssistant | null = null;
    /**
     * Tool calls of a group that was dropped for having no text.
     *
     * The drop is deliberate (a tool-only round is not a reply, and the live
     * stream discards such a bubble too), but the trace keeps its steps: the
     * summary above the next row still counts that work. Persisting the calls
     * nowhere made that step unjoinable, so the timeline degraded to "tool call
     * (details unavailable)". They ride into the next written row instead.
     */
    let carriedBlocks: PendingAssistant['blocks'] = [];
    /**
     * Steering notices the tool-cycle guard injected since the last persisted
     * assistant row (OhMyAgent). They are NOT chat rows: the guard message only
     * exists to steer the model, so it is folded into the next assistant row's
     * `segments` as a trace note and dropped from the transcript.
     */
    let pendingGuards: GuardSegment[] = [];
    /**
     * Notices already written into a row of this turn.
     *
     * The same steering message can reach the transcript twice — a completion that
     * is steered into a running turn is delivered at a round boundary, and both the
     * pre-answer row and the answer row have seen it flushed ahead of their
     * segments (§16.3). One notice per turn is what the operator needs; a second
     * copy of "后台作业已结束" a few lines below the first reads as two jobs.
     */
    const emittedGuards = new Set<string>();
    const takeGuardSegments = (): GuardSegment[] => {
      const taken: GuardSegment[] = [];
      for (const guard of pendingGuards) {
        // By id when the notice has one: a job is one notice even if its
        // wording is rendered slightly differently live and in history. The
        // wording stays the fallback key for guards with no identity of
        // their own, which is what this dedupe has always been.
        const key = guard.id ?? `${guard.kind}\u0000${guard.text}`;
        if (emittedGuards.has(key)) continue;
        emittedGuards.add(key);
        taken.push(guard);
      }
      pendingGuards = [];
      return taken;
    };

    /**
     * The trace steps not yet written to a row. A turn is persisted in one pass
     * at agent_end, but its assistant rows are several (one per pause card, per
     * steer, per media batch) — each takes the steps that ran before its own
     * boundary, so no row claims work that belongs to another.
     */
    let remainingTrace: TurnTraceAccumulator | undefined = runtime.turnTrace
      ? { steps: runtime.turnTrace.steps.slice(runtime.turnTrace.stepsWritten ?? 0) }
      : undefined;

    /**
     * The steps the next written row owns. `boundaryTs` is where that row ends
     * (the card, steer or message that follows it); the final row takes the
     * rest. Each call consumes what it returns, so two rows can never claim the
     * same step.
     */
    const takeRowTrace = (isFinal: boolean, boundaryTs?: number): TraceSnapshot | undefined => {
      if (!remainingTrace) return undefined;
      /** Count the snapshot as claimed so a later persist call of the same turn
       *  starts where this one stopped instead of replaying it. */
      const claim = (taken: number): void => {
        if (runtime.turnTrace) {
          runtime.turnTrace.stepsWritten = (runtime.turnTrace.stepsWritten ?? 0) + taken;
        }
      };
      if (isFinal || boundaryTs === undefined) {
        const all = summarizeTrace(remainingTrace);
        claim(remainingTrace.steps.length);
        remainingTrace = { steps: [] };
        return all;
      }
      const parts = splitTraceAt(remainingTrace, boundaryTs);
      claim(parts.before.steps.length);
      remainingTrace = parts.after;
      return summarizeTrace(parts.before);
    };

    /** Attach a row's summary — skipped when the segment has nothing to report. */
    const attachTrace = (meta: Record<string, unknown>, trace?: TraceSnapshot): void => {
      if (!trace || (trace.reasoningMs <= 0 && trace.toolCount <= 0 && trace.judgeCount <= 0)) {
        return;
      }
      meta.trace = {
        reasoningMs: trace.reasoningMs,
        toolCount: trace.toolCount,
        judgeCount: trace.judgeCount,
        ...(trace.steps.length > 0 ? { steps: trace.steps } : {}),
      };
    };

    /**
     * Elapsed time to show on ONE row: the span since the previous row.
     *
     * The turn's rows are written in one pass at `agent_end`, so a cumulative
     * number (the clock at each row, or worse the turn total) repeats itself:
     * two bubbles of a four-minute turn both claimed four minutes, and the
     * second number contained the first. Each row now reports only its own
     * span, measured from where the previous row ended, so the numbers sum to
     * the turn instead of nesting. The boundary is kept on the runtime because
     * a turn is persisted in several calls (eager user row, pre-complete, error
     * path) and each call must continue where the last one stopped.
     */
    const rowElapsed = (
      isFinal: boolean,
      boundaryTs?: number,
      lastTs?: number,
    ): number | undefined => {
      const startedAt = runtime.turnStartedAt;
      const endedAt = isFinal
        ? startedAt !== undefined && runtime.turnElapsed !== undefined
          ? startedAt + runtime.turnElapsed
          : undefined
        : (boundaryTs ?? lastTs);
      if (startedAt === undefined || endedAt === undefined) return runtime.turnElapsed;
      const from = runtime.lastRowBoundaryAt ?? startedAt;
      runtime.lastRowBoundaryAt = Math.max(from, endedAt);
      return Math.max(0, endedAt - from);
    };

    const flushPendingAssistant = (isFinal: boolean, boundaryTs?: number) => {
      const pending = pendingAssistant!;
      // An empty group is still worth a row when a guard notice is waiting:
      // the notice is a point in the timeline, and it is the row's whole content.
      if (!pending || (pending.blocks.length === 0 && pendingGuards.length === 0)) return;

      // Calls carried from a dropped group belong to this row: the trace kept
      // their steps, and this is the next row that can own them.
      if (carriedBlocks.length > 0) {
        pending.blocks = [...carriedBlocks, ...pending.blocks];
        carriedBlocks = [];
      }

      // Guard notices that arrived before this row belong above its segments.
      const guardSegments = takeGuardSegments();

      // 1. Join text blocks → flat content string
      const textParts: string[] = [];
      for (const block of pending.blocks) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        }
      }
      let content = textParts.join('\n');

      // Prepend skill activation notification to content so it appears in
      // history even when rendered without segment support (plain text fallback).
      const skillLabel = runtime.skillActivatedName
        ? i18n.t(
            runtime.skillActivatedName.includes(' | ')
              ? 'messages:skill.merged'
              : 'messages:skill.activated',
          )
        : '';
      const skillPrefix = skillLabel
        ? `⚡️ ${skillLabel}：**${runtime.skillActivatedName}**\n\n`
        : '';
      if (skillPrefix) {
        content = skillPrefix + content;
      }

      // Strip image markdown already in batchImages
      if (batchImages.length > 0) {
        for (const img of batchImages) {
          const escaped = img.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          content = content.replace(new RegExp(`!\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
        }
        content = content.trim();
      }

      // 2. Extract tool calls from blocks (deduplicated by id).
      const toolCalls: Array<{
        id: string;
        name: string;
        arguments: Record<string, unknown>;
        /** Wall-clock duration the call took, when the dispatcher measured it.
         *  Kept on the call itself (not in a parallel array) so history can pair
         *  it with no ordering assumption — the id is the join key. */
        durationMs?: number;
      }> = [];
      const toolCallIds = new Set<string>();
      for (const block of pending.blocks) {
        if (block.type === 'toolCall' && block.id && block.name && !toolCallIds.has(block.id)) {
          toolCallIds.add(block.id);
          const durationMs = runtime.turnTrace?.tools?.get(block.id);
          toolCalls.push({
            id: block.id,
            name: block.name,
            arguments: block.arguments || {},
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
        }
      }

      // A mid-turn segment with no text is not a reply. A steered turn is
      // persisted in one pass but split at every steer, so a round that only
      // called tools leaves a segment with nothing to say — writing it puts an
      // assistant row in the transcript whose only content is the collapsed
      // work summary (and no answer at all), which reads as a reply that failed
      // to render. The live stream already refuses to open such a bubble
      // (chat-stream-store's `discardBubble`), so history must not invent it
      // either. The turn's LAST segment is kept regardless: it is the only row
      // the turn will have (a tool-only halt, a media-only answer), and an
      // error has to be reported even without text.
      const hasError = !!pending.errorMessage && !turnSucceeded;
      if (!content.trim() && !isFinal && !hasError && guardSegments.length === 0) {
        // The row is dropped, but its steps are not: re-carry the calls so the
        // next written row owns them (see carriedBlocks).
        for (const block of pending.blocks) {
          if (block.type === 'toolCall') carriedBlocks.push(block);
        }
        return;
      }

      // Task anchors this row owns: one per worker dispatch whose call is in
      // `toolCallIds`. Taken past the drop check, so a dropped group leaves them
      // pending for the next written row, exactly like its carried calls.
      const rowTasks: TaskAnchor[] = [];
      if (pendingTasks.length > 0) {
        const remainingTasks: TaskAnchor[] = [];
        for (const task of pendingTasks) {
          if (toolCallIds.has(task.toolCallId)) {
            rowTasks.push(task);
            anchoredJobIds.add(task.jobId);
          } else {
            remainingTasks.push(task);
          }
        }
        pendingTasks = remainingTasks;
      }

      // 3. Build segments from block order when tool calls or skill are present
      let segments:
        | Array<
            | { type: 'text'; content: string }
            | { type: 'tool_call'; id: string }
            | { type: 'skill'; name: string }
            | GuardSegment
          >
        | undefined;
      const hasSkill = !!runtime.skillActivatedName;
      const hasToolSegments = toolCalls.length > 0;
      if (hasToolSegments || hasSkill || guardSegments.length > 0) {
        segments = [...guardSegments];
        // Skill activation segment goes first (before any text/tool blocks)
        if (hasSkill) {
          segments.push({ type: 'skill', name: runtime.skillActivatedName! });
        }
        for (const block of pending.blocks) {
          if (block.type === 'text' && block.text) {
            segments.push({ type: 'text', content: block.text });
          } else if (block.type === 'toolCall' && block.id) {
            segments.push({ type: 'tool_call', id: block.id });
          }
        }
      }

      // 4. Build metadata
      const meta: Record<string, unknown> = {};
      // Skill activation notification — attached to first assistant message, then cleared
      if (runtime.skillActivatedName) {
        meta.skill_activated = runtime.skillActivatedName;
        runtime.skillActivatedName = undefined;
      }
      if (segments) meta.segments = segments;
      if (toolCalls.length > 0) meta.tool_calls = toolCalls;
      if (rowTasks.length > 0) meta.tasks = rowTasks;
      if (isFinal) {
        if (voiceTurnId) meta.voiceTurnId = voiceTurnId;
        if (batchImages.length > 0) meta.images = batchImages;
        if (batchFiles.length > 0) meta.files = batchFiles;
      }
      if (speculativeTurnId) meta.speculativeTurnId = speculativeTurnId;
      // Summary of the work THIS row represents: durations and counts only, so
      // the history renders one collapsed line where the live activity strip
      // was. Every assistant row of a split turn carries its own segment — the
      // row above an approval/question card must not report the work that
      // happened after the answer (and vice versa). Taken here, past the
      // "nothing to persist" return above: a dropped group must not consume the
      // steps of a row that will never exist.
      attachTrace(meta, takeRowTrace(isFinal, boundaryTs));
      // A failed provider stream carries a zero-initialized usage that never
      // saw its final usage chunk — persist the error instead so the UI never
      // shows a misleading "↓0 ↑0" footer for a response that consumed tokens.
      if (pending.errorMessage && !turnSucceeded) {
        meta.error = toChatError(
          pending.errorMessage,
          qualifyModelRef(pending.provider, pending.model),
        );
      } else if (pending.usage) {
        meta.usage = {
          input: pending.usage.input ?? 0,
          output: pending.usage.output ?? 0,
          cacheRead: pending.usage.cacheRead ?? 0,
          cacheWrite: pending.usage.cacheWrite ?? 0,
        };
      }
      const pendingModelRef = qualifyModelRef(pending.provider, pending.model);
      if (pendingModelRef) meta.model = pendingModelRef;
      const agentName = agent.ohmyagent_agentName || runtime.agentName;
      if (agentName) meta.agentName = agentName;
      const rowElapsedMs = rowElapsed(isFinal, boundaryTs, pending.lastTimestamp);
      if (rowElapsedMs) meta.elapsed = rowElapsedMs;
      if (runtime.footerConfig) meta.footerConfig = runtime.footerConfig;
      // Cache reading of the turn that produced this reply (cache-head.ts): the
      // head it was billed under plus the classified verdict, so a past 0% is
      // answerable from history alone — the log file is appended and never
      // rotated, so logs cannot be the long-term record.
      const cacheHead = getHeadFingerprint(agent);
      if (cacheHead) meta.cacheHead = { head: cacheHead.hash, tools: cacheHead.tools.length };
      const cacheReading = getLastCacheReading(cacheHead?.sessionId ?? '');
      if (cacheReading) {
        meta.cache = {
          verdict: cacheReading.verdict,
          cacheRead: cacheReading.cacheRead,
          input: cacheReading.input,
          cacheHitRate: cacheReading.cacheHitRate,
        };
      }
      // Reasoning strength of the turn this reply belongs to. Persisted
      // regardless of the footer toggle — the footerConfig snapshot above
      // decides whether history renders it, so flipping the setting later
      // does not rewrite what old messages showed.
      const reasoning = getTurnReasoning(agent);
      if (reasoning) meta.reasoning = reasoning;

      const metadata = Object.keys(meta).length > 0 ? JSON.stringify(meta) : null;

      messageRepository.create({
        id: generateId(),
        session_id: sessionKey,
        role: 'assistant',
        content,
        metadata,
        created_at: nextCreatedAt(pending.lastTimestamp),
      });
    };

    // ── Pause-card boundaries ──
    // An approval / ask_user_question card is its own row, stamped when it
    // appeared. The turn is flushed in ONE pass at agent_end, and an assistant
    // group (text + toolCall … tool result … text) spanning a card would be
    // written as a single row stamped at its LAST message — below the card in
    // history, dragging the text that preceded the pause down with it. History
    // then read "approved/rejected → answer" while the live stream had shown
    // "answer → card → approved → answer". Splitting the group at each card
    // restores the timeline: the pre-pause text keeps its own row above it.
    let cardTimes: number[] = [];
    if (typeof messageRepository.findCardCreatedAts === 'function') {
      const firstTs = newMessages[0]?.timestamp;
      try {
        cardTimes = messageRepository.findCardCreatedAts(
          sessionKey,
          typeof firstTs === 'number' ? firstTs : 0,
        );
      } catch (err) {
        logger.warn({ err, sessionKey }, 'Failed to read pause-card timestamps');
      }
    }
    let nextCard = 0;
    /** Flush the open group when a message was produced after a pause card. */
    const splitAtCard = (timestamp: unknown): void => {
      if (typeof timestamp !== 'number') return;
      while (nextCard < cardTimes.length && cardTimes[nextCard] <= timestamp) {
        const cardAt = cardTimes[nextCard];
        nextCard += 1;
        if (pendingAssistant !== null) {
          // The card's stamp is also the trace boundary: steps that began
          // before it belong to the row above (the work that led to the card).
          flushPendingAssistant(false, cardAt);
          pendingAssistant = null;
        }
      }
    };

    /** Index of the turn's last assistant message — the row the tail belongs to. */
    const lastAssistantIndex = newMessages.reduce(
      (last, m, i) => (m.role === 'assistant' ? i : last),
      -1,
    );

    // Voice/modality metadata rides on the opening user message only; steered
    // rows carry their own metadata below.
    let initialUserMetadataApplied = false;

    for (let mi = 0; mi < newMessages.length; mi++) {
      const msg = newMessages[mi];
      splitAtCard(msg.timestamp);

      if (msg.role === 'user') {
        const guardKind = (msg as { ohmyagentGuard?: string }).ohmyagentGuard;
        if (guardKind) {
          // Tool-cycle guard steering (OhMyAgent): the message exists only to
          // steer the model. Close the current assistant group first so the note
          // lands in the timeline at the point it was injected, then hold it for
          // the NEXT row's trace — never as a user row of its own.
          if (pendingAssistant !== null) {
            flushPendingAssistant(false, msg.timestamp);
            pendingAssistant = null;
          }
          const guardElapsedMs = (msg as { ohmyagentGuardElapsedMs?: number })
            .ohmyagentGuardElapsedMs;
          const guardText = extractUserText(msg.content).trim();
          const guardId = (msg as { ohmyagentGuardId?: string }).ohmyagentGuardId;
          const guardStatus = (msg as { ohmyagentGuardStatus?: string }).ohmyagentGuardStatus;
          const guardTitle = (msg as { ohmyagentGuardTitle?: string }).ohmyagentGuardTitle;
          pendingGuards.push({
            type: 'guard',
            kind: guardKind,
            text: guardText,
            // Only a real identity is stored. A guard with none is still
            // deduped by its wording, and the client derives the same key.
            ...(guardId ? { id: guardId } : {}),
            ...(typeof guardElapsedMs === 'number' ? { elapsedMs: guardElapsedMs } : {}),
            ...(guardStatus ? { status: guardStatus } : {}),
            ...(guardTitle ? { title: guardTitle } : {}),
          });
          // The notice happened HERE, not before whatever the model does next.
          // Carrying it into the next assistant group made history read as if
          // the whole later answer had already been produced when the job
          // settled (the live card was drawn on time, the saved one was not).
          // So it gets its own row, stamped at the notice.
          pendingAssistant = { blocks: [], lastTimestamp: msg.timestamp };
          flushPendingAssistant(false, msg.timestamp);
          pendingAssistant = null;
          continue;
        }
        if (pendingAssistant !== null) {
          // A steer / follow-up message also ends a segment: the summary above
          // it must not report the work the user interrupted.
          flushPendingAssistant(false, msg.timestamp);
          pendingAssistant = null;
        }
        const content = extractUserText(msg.content);
        // Every message the user sent, as its own row. A merged steer carries the
        // parts it was merged from: the model saw ONE message, but the transcript
        // keeps the messages the user actually typed (each under its own id, so
        // the WebUI echoes dedupe by exact id) instead of collapsing them into a
        // blob the user never wrote.
        const steerParts = (
          msg as {
            ohmyagentSteerParts?: Array<{
              text?: unknown;
              id?: unknown;
              at?: unknown;
              metadata?: unknown;
            }>;
          }
        ).ohmyagentSteerParts;
        const steerMetadata = (msg as { ohmyagentSteerMetadata?: Record<string, unknown> })
          .ohmyagentSteerMetadata;
        const rowsToWrite: Array<{
          text: string;
          id?: string;
          at?: number;
          metadata?: Record<string, unknown>;
        }> =
          Array.isArray(steerParts) && steerParts.length > 0
            ? steerParts.flatMap((part) => {
                const metadata =
                  part?.metadata && typeof part.metadata === 'object'
                    ? (part.metadata as Record<string, unknown>)
                    : undefined;
                return typeof part?.text === 'string' && part.text.trim()
                  ? [
                      {
                        text: part.text,
                        ...(typeof part.id === 'string' ? { id: part.id } : {}),
                        ...(typeof part.at === 'number' ? { at: part.at } : {}),
                        ...(metadata ? { metadata } : {}),
                      },
                    ]
                  : [];
              })
            : content.trim()
              ? [
                  {
                    text: content,
                    // A message sent mid-turn (steer) carries the WebUI's own
                    // message id when the caller supplied one (OhMyAgent), so the
                    // client echo it already rendered dedupes against this row by
                    // exact id instead of lingering as a second copy of the same
                    // bubble.
                    ...((msg as { ohmyagentMessageId?: string }).ohmyagentMessageId
                      ? { id: (msg as { ohmyagentMessageId?: string }).ohmyagentMessageId! }
                      : {}),
                    at: msg.timestamp,
                    ...(steerMetadata ? { metadata: steerMetadata } : {}),
                  },
                ]
              : [];
        // A steer was injected into the running turn rather than sent as its own
        // prompt: the model answers it inside the reply that is already
        // streaming, so history has to mark the row (the WebUI badges it) or the
        // transcript reads as a question nobody answered.
        const isSteer = (msg as { ohmyagentSteer?: boolean }).ohmyagentSteer === true;
        for (const row of rowsToWrite) {
          // Extract file links from user message content (e.g. uploaded attachments)
          const userFiles: Array<{ name: string; path: string }> = [];
          const userFileLinkRegex =
            /\[([^\[\]]+)\]\((\/(?:api\/files\/(?:serve|download)\?[^)\s]+))\)/g;
          let ufMatch: RegExpExecArray | null;
          const ufSeen = new Set<string>();
          while ((ufMatch = userFileLinkRegex.exec(row.text)) !== null) {
            const linkUrl = ufMatch[2];
            if (!ufSeen.has(linkUrl)) {
              ufSeen.add(linkUrl);
              userFiles.push({ name: ufMatch[1], path: linkUrl });
            }
          }
          const turnMetadata =
            row.metadata ??
            (!isSteer && !initialUserMetadataApplied ? runtime.userMessageMetadata : undefined);
          if (!isSteer && turnMetadata) initialUserMetadataApplied = true;
          const hasUserMeta = userFiles.length > 0 || isSteer || turnMetadata !== undefined;
          const userMeta = hasUserMeta
            ? JSON.stringify({
                ...(userFiles.length > 0 ? { files: userFiles } : {}),
                ...(isSteer ? { steer: true } : {}),
                ...(turnMetadata ?? {}),
              })
            : null;
          messageRepository.create({
            id: row.id || generateId(),
            session_id: sessionKey,
            role: 'user',
            content: row.text,
            metadata: userMeta,
            created_at: nextCreatedAt(row.at ?? msg.timestamp),
          });
        }
        continue;
      }

      if (msg.role === 'assistant') {
        const hasToolCalls =
          Array.isArray(msg.content) && msg.content.some((block: any) => block.type === 'toolCall');
        const pendingHasToolCalls =
          (pendingAssistant !== null &&
            pendingAssistant.blocks.some((b) => b.type === 'toolCall')) ||
          // A carried call is a tool call of the group that comes next: routing
          // a text-only message to the plain row path would leave it behind and
          // its step would land on a row with no call to join.
          carriedBlocks.length > 0;

        // Persist immediately when no tool calls are involved
        if (!hasToolCalls && !pendingHasToolCalls) {
          if (pendingAssistant !== null) {
            flushPendingAssistant(false, msg.timestamp);
            pendingAssistant = null;
          }

          let content = extractText(msg.content);
          if (batchImages.length > 0) {
            for (const img of batchImages) {
              const escaped = img.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              content = content.replace(new RegExp(`!\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
            }
            content = content.trim();
          }
          // Prepend skill activation text for plain-text fallback rendering
          const noTcSkillLabel = runtime.skillActivatedName
            ? i18n.t(
                runtime.skillActivatedName.includes(' | ')
                  ? 'messages:skill.merged'
                  : 'messages:skill.activated',
              )
            : '';
          const noTcSkillPrefix = noTcSkillLabel
            ? `⚡️ ${noTcSkillLabel}：**${runtime.skillActivatedName}**\n\n`
            : '';
          // Keep the answer body separate from the flat `content` string: the
          // banner exists only for plain-text rendering (IM channels,
          // `content` fallbacks), while `segments` renders the card itself.
          const body = content;
          if (noTcSkillPrefix && body.trim()) {
            content = noTcSkillPrefix + body;
          }
          const guardSegments = takeGuardSegments();
          if (content.trim() || noTcSkillPrefix || guardSegments.length > 0) {
            const meta: Record<string, unknown> = {};
            // Skill activation notification — attached to first assistant message, then cleared
            const skillName = runtime.skillActivatedName;
            if (skillName) {
              meta.skill_activated = skillName;
              runtime.skillActivatedName = undefined;
            }
            // Add a skill segment so the frontend can render it as a card.
            // The answer body must follow as its own text segment: a
            // segments array that holds ONLY the skill card makes the UI
            // render the card and drop every word of the reply, which is
            // exactly how a streamed answer "disappeared" after the
            // post-turn refetch replaced it with the persisted row.
            // Guard notices ride ahead of it — they explain why the loop
            // changed course, and they are the only place the notice is kept.
            if (skillName || guardSegments.length > 0) {
              meta.segments = [
                ...guardSegments,
                ...(skillName ? [{ type: 'skill', name: skillName }] : []),
                ...(body.trim() ? [{ type: 'text', content: body }] : []),
              ];
            }
            const errMsg = (msg as { errorMessage?: string }).errorMessage;
            if (errMsg && !turnSucceeded) {
              meta.error = toChatError(
                errMsg,
                qualifyModelRef((msg as unknown as StreamMessageMeta).provider, msg.model),
              );
            } else if (msg.usage) {
              meta.usage = {
                input: msg.usage.input ?? 0,
                output: msg.usage.output ?? 0,
                cacheRead: msg.usage.cacheRead ?? 0,
                cacheWrite: msg.usage.cacheWrite ?? 0,
              };
            }
            const msgModelRef = qualifyModelRef(
              (msg as unknown as StreamMessageMeta).provider,
              msg.model,
            );
            if (msgModelRef) meta.model = msgModelRef;
            const agentName = agent.ohmyagent_agentName || runtime.agentName;
            if (agentName) meta.agentName = agentName;
            const streamElapsed = rowElapsed(false, undefined, msg.timestamp);
            if (streamElapsed) meta.elapsed = streamElapsed;
            if (runtime.footerConfig) meta.footerConfig = runtime.footerConfig;
            const streamHead = getHeadFingerprint(agent);
            if (streamHead)
              meta.cacheHead = { head: streamHead.hash, tools: streamHead.tools.length };
            const streamReading = getLastCacheReading(streamHead?.sessionId ?? '');
            if (streamReading) {
              meta.cache = {
                verdict: streamReading.verdict,
                cacheRead: streamReading.cacheRead,
                input: streamReading.input,
                cacheHitRate: streamReading.cacheHitRate,
              };
            }
            const reasoning = getTurnReasoning(agent);
            if (reasoning) meta.reasoning = reasoning;
            if (mi === lastAssistantIndex) {
              if (voiceTurnId) meta.voiceTurnId = voiceTurnId;
              if (batchImages.length > 0) meta.images = batchImages;
              if (batchFiles.length > 0) meta.files = batchFiles;
            }
            if (speculativeTurnId) meta.speculativeTurnId = speculativeTurnId;
            // This row bypasses the group flush (no tool calls), so it takes its
            // own segment here — otherwise a turn that only thought, or one
            // that answered in prose after an approval, would lose its summary.
            attachTrace(meta, takeRowTrace(mi === lastAssistantIndex, msg.timestamp));
            const metadata = Object.keys(meta).length > 0 ? JSON.stringify(meta) : null;

            messageRepository.create({
              id: generateId(),
              session_id: sessionKey,
              role: 'assistant',
              content,
              metadata,
              created_at: nextCreatedAt(msg.timestamp),
            });
          }
          continue;
        }

        // Tool calls involved — accumulate into pending group
        if (pendingAssistant === null) {
          pendingAssistant = { blocks: [] };
        }

        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block.type !== 'thinking') {
              pendingAssistant.blocks.push(block);
            }
          }
        } else if (typeof msg.content === 'string' && msg.content.trim()) {
          pendingAssistant.blocks.push({ type: 'text', text: msg.content });
        }

        if (msg.usage) pendingAssistant.usage = msg.usage;
        if (msg.model) pendingAssistant.model = msg.model;
        if (typeof msg.timestamp === 'number') pendingAssistant.lastTimestamp = msg.timestamp;
        const pendingErr = (msg as { errorMessage?: string }).errorMessage;
        if (pendingErr) pendingAssistant.errorMessage = pendingErr;
        if ((msg as unknown as StreamMessageMeta).provider)
          pendingAssistant.provider = (msg as unknown as StreamMessageMeta).provider;
      }
    }

    // Flush final pending assistant group
    if (pendingAssistant !== null) {
      flushPendingAssistant(true);
      pendingAssistant = null;
    }

    runtime.persistedMessageCount = persistable.length;

    logger.info({ sessionKey, messageCount: newMessages.length }, 'Messages persisted');
  } catch (err) {
    logger.warn({ err, sessionKey }, 'Failed to persist messages');
  }
}
