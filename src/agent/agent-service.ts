/**
 * Agent Service
 *
 * High-level interface for executing agent prompts.
 * Keeps the Agent alive across turns so pi-mono's built-in
 * state.messages provides native conversation continuity.
 */

import type { AgentFactory } from './agent-factory.js';
import type { AgentTurnContext } from './agent-factory.js';
import { i18n } from '../i18n/i18n-service.js';
import type { Agent } from '../pi-mono/agent/agent.js';
import type { TurnTraceAccumulator } from './turn-trace.js';
import type { AgentEvent, AgentMessage } from '../pi-mono/agent/types.js';
import {
  setSessionAgent,
  clearSessionAgent,
  setTurnTaskHint,
  clearTurnContext,
} from './agent-context.js';
import { MAX_CONTEXT_MESSAGES } from './context-transform.js';
import { judgeSkillsDisclosure, SKILLS_DISCLOSURE_POINT_ID } from '../judge/index.js';
import { loadConfig as loadToolSearchConfig, preselectTools } from '../tools/tool-search/index.js';
import type { ReplyDispatcher, FooterConfig, AppServices } from '../app/types.js';
import { createSilentDispatcher, isSilentDispatcher } from './silent-dispatcher.js';
import { getTurnReasoning } from './reasoning-display.js';
import type { SessionRepository } from '../memory/repositories/session-repository.js';
import type { MessageRepository } from '../memory/repositories/message-repository.js';
import type { EpisodeRepository } from '../memory/repositories/episode-repository.js';
import type { ToolRun, ToolRunRepository } from '../memory/repositories/tool-run-repository.js';
import type { MemorySummarizer } from '../memory/memory-summarizer.js';
import type { SessionContextSummaryRepository } from '../memory/repositories/session-context-summary-repository.js';
import type { Logger } from 'pino';
import { generateId } from '../shared/ids.js';
import { parseEpochMs } from '../shared/timestamp.js';
import { OffloadStore } from '../runtime-artifacts/offload-store.js';
import { EventBridge } from './event-bridge.js';
import { forgetHead, forgetMidTurnUnlocks, markColdRebuild } from './cache-head.js';
import { forgetContextStats } from './context-stats.js';
import { clearPendingReflection } from './turn-counter.js';
import type { ImageContent } from '../pi-mono/ai/types.js';
import type { VisionBridgeService } from '../vision-bridge/vision-bridge-service.js';
import { persistMessages } from './message-persister.js';
import { inferChannel } from '../memory/session-channel.js';
import { conversationSlot } from '../memory/conversation-sessions.js';
import { buildFriendlyErrorMessage } from './provider-error.js';
import { recoverFromOverflow } from './overflow-recovery.js';
import { waitForIdleWithTimeout } from '../shared/with-timeout.js';
import { subscribeToolRunAudit } from './tool-audit.js';
import { readInjectionReferences } from './context-transform.js';
import { extractText } from '../shared/text-extract.js';
import { guardNoticeId } from '../shared/guard-notice.js';
import {
  toolSilenceWindowMs,
  type RuntimeBudgetedTool,
} from '../tools/platform/tool-runtime-budget.js';
import { activeSkillFeedbackIds } from './skill-activator.js';
import { inferSatisfaction } from '../skills/skill-evolution/skill-metrics.js';
import type { HarnessServices } from '../harness/factory.js';
import type {
  FailureContext,
  ToolCallRecord,
  FailureSignal,
  ImprovementProposal,
  SkillStatsInfo,
} from '../harness/types.js';
import {
  generateSessionTitle,
  isPlaceholderTitle,
  parseSessionMetadata,
  type TitleModelCandidate,
} from './session-title.js';
import { getModel } from '@earendil-works/pi-ai';

/** Mutable cancel token for a speculative voice turn before its final lands. */
export interface SpeculativeTurnControl {
  cancelled: boolean;
}

export interface AgentServiceOptions {
  sessionId?: string;
  chatId?: string;
  /** WebUI project id — enables project-scope memory writes via memory-store. */
  projectId?: string;
  messageId?: string;
  systemPrompt?: string;
  tools?: any[];
  historyMessages?: Array<{
    role: string;
    content: string | Array<{ type: string; text?: string }>;
    timestamp: number;
  }>;
  images?: ImageContent[];
  /** If set, use this dispatcher instead of creating one via the factory. Used by channels. */
  replyDispatcherOverride?: ReplyDispatcher;
  /**
   * Run the turn without streaming anywhere (OhMyAgent).
   *
   * A wake turn (a background job reporting back, §16.3) has exactly one thing to
   * say and says it once, through the waker's own delivery. Letting it stream
   * would need this session's channel card, which the caller does not have, and
   * would put a card in the chat in front of a one-line answer.
   */
  silenceReply?: boolean;
  /**
   * Persist the opening message as a trace note instead of a user bubble
   * (OhMyAgent) — the notice was injected by the system, not typed by the user.
   * Carries the `ohmyagentGuard` kind the transcript renders.
   */
  guardKind?: 'job_result';
  /** How long the job ran, carried onto the guard note the transcript renders. */
  guardElapsedMs?: number;
  /**
   * Stable identity of the guard notice (the job id for a wake turn). It rides
   * on the injected message and on the persisted trace note, so the live card a
   * WebUI client renders and the row it becomes later reconcile by id instead of
   * by wording.
   */
  guardId?: string;
  /**
   * Human title of the task the guard notice reports. Persisted with the note so
   * the transcript can name the task instead of leading with `job_xxx`.
   */
  guardTitle?: string;
  /** Factory to create a fresh channel-specific dispatcher for followUp (/steer, /btw). */
  replyDispatcherFactory?: () => ReplyDispatcher;
  /** Channel identifier for channel-aware features (e.g. cron delivery, approval UI routing). */
  channel?: string;
  /** Operator identity of the message sender (e.g. Feishu open_id). Stored as
   *  the approval request's requester so approval callbacks can verify the
   *  clicker is the requester. */
  senderId?: string;
  /** Non-Feishu channel approval message sender. */
  channelApprovalSender?: import('./before-tool-call.js').BeforeToolCallDeps['channelApprovalSender'];
  /** Channel-specific Computer Use screenshot sender. */
  computerUseImageSender?: (image: { data: string; mimeType: string }) => Promise<string>;
  /** Additional tools to append to the agent's tool list. Used by channels for send_media etc. */
  extraTools?: any[];
  /** V2: agent ID for config-based model selection. Used by cron to use the creating agent's model. */
  agentId?: string;
  /** Explicit model override for this turn (ModelInstance). When set it wins
   *  over the agent config's primary model (resolveModel priority 1). Used by
   *  the WebUI chat input's model selector. */
  model?: any;
  /** Per-turn reasoning (thinking) level override for this turn. Valid values:
   *  off|minimal|low|medium|high|xhigh|max. Wins over the per-model config and
   *  the global defaultReasoningLevel. Used by the WebUI chat input's reasoning
   *  selector. */
  reasoningLevel?: string;
  /** Cron permission snapshot: false removes Computer Use for this run. */
  computerUseAllowed?: boolean;
  /** Persist the user message BEFORE starting agent execution. When true,
   *  the raw input is written to the DB immediately so the frontend can
   *  display it via API fetch even if the SSE stream is disconnected
   *  (page refresh, tab switch) before the agent completes. */
  eagerPersistUserMessage?: boolean;
  /** Frontend-generated id for the user message. When set, the eagerly
   *  persisted user message reuses this id so the WebUI can dedupe its
   *  local streaming copy against the refetched API copy by exact id. */
  clientMsgId?: string;
  /** Extra metadata stored on this turn's user message row as a JSON object
   *  (e.g. voice: `{ modality: 'voice', voiceCallId, utteranceId, ... }`).
   *  When set the row is pre-persisted like `eagerPersistUserMessage` so the
   *  metadata rides on the single user row and the turn-end persister skips
   *  it; absent leaves every existing path unchanged (metadata null). */
  userMessageMetadata?: Record<string, unknown>;
  /**
   * Set for a speculative voice turn. If the final transcript materially
   * changes before execution begins, the caller flips `cancelled` so execute()
   * exits before persisting or prompting; a turn already running is aborted
   * through the normal abort() chain.
   */
  speculativeControl?: SpeculativeTurnControl;
}

export interface AgentServicePersistenceOptions {
  sessionRepository: SessionRepository;
  messageRepository: MessageRepository;
  episodeRepository: EpisodeRepository;
  toolRunRepository?: ToolRunRepository;
  memorySummarizer: MemorySummarizer;
  /** Summarize every N messages per session (default: 10). */
  summarizeInterval?: number;
  /** Stored compression summaries — the source a cold session resumes from. */
  contextSummaryRepository?: SessionContextSummaryRepository;
  /**
   * Root dir of the tool-result offload ledger (`data/offload`). Set only when
   * `memory.offloading.enabled`; a cold session replays the same archive index
   * a warm one injects, since the full outputs live here and not in the rows.
   */
  offloadDir?: string;
  logger: Logger;
}

interface HistoryItem {
  role: string;
  content: string | Array<{ type: string; text?: string }>;
  timestamp: number;
  /**
   * Assistant rows are handed to pi-mono as `AgentMessage`s, so they must carry
   * the fields its context accounting reads. `estimateContextTokens` calls
   * `calculateContextTokens(assistant.usage)` unguarded, and a restored row
   * without `usage` therefore failed the FIRST model call of every cold session
   * with "Cannot read properties of undefined (reading 'totalTokens')" — once
   * per model attempt, so the fallback chain burned through every model with the
   * same error and the turn produced an empty reply.
   */
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  };
  stopReason?: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
}

/** Zero-cost usage block for a restored assistant row, from its persisted counters. */
function restoredUsage(meta: Record<string, any>): NonNullable<HistoryItem['usage']> {
  const raw = meta?.usage ?? {};
  const input = Number(raw.input) || 0;
  const output = Number(raw.output) || 0;
  const cacheRead = Number(raw.cacheRead) || 0;
  const cacheWrite = Number(raw.cacheWrite) || 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    // Cost is not persisted per turn — it is not an input to any context or
    // routing decision, and a fabricated number would be worse than zero.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * Split a qualified `provider/model` ref from persisted metadata.
 *
 * The model half may itself contain slashes (`nvidia/deepseek-ai/...`), so the
 * first separator is the only one that carries meaning.
 */
function splitModelRef(ref: string): { provider?: string; model?: string } {
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) return { model: ref };
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

/**
 * Tool traces per restored assistant message. A persisted row keeps only the
 * assistant's final text, so without this the model cannot see that anything
 * was called at all — but replaying every call of a tool-heavy turn would cost
 * more context than the answer it produced.
 */
const MAX_TOOL_TRACES_PER_MESSAGE = 12;
/** One-line trace budget: name + argument digest, not the payload. */
const TOOL_TRACE_ARG_CHARS = 160;
/** Result digest per call — enough to say what came back, not to replay it. */
const TOOL_TRACE_RESULT_CHARS = 160;
/** Same cap the transform uses for its archived-results index. */
const ARCHIVED_REF_LINES = 10;
/** Upper bound on the tool-run rows a cold reload reads for one session. */
const TOOL_RUN_RELOAD_LIMIT = 400;

function formatToolTrace(call: { name?: string; arguments?: unknown }, run?: ToolRun): string {
  const name = call.name ?? run?.tool_name ?? 'tool';
  let args = '';
  try {
    args = JSON.stringify(call.arguments ?? run?.input ?? {}).replace(/\s+/g, ' ');
  } catch {
    args = '';
  }
  if (args.length > TOOL_TRACE_ARG_CHARS) args = `${args.slice(0, TOOL_TRACE_ARG_CHARS)}…`;
  const head = `[tool] ${name}${args && args !== '{}' ? `(${args})` : ''}`;
  if (!run) return head;
  const result = run.status === 'error' ? (run.error ?? 'failed') : (run.output ?? '');
  const digest = String(result).replace(/\s+/g, ' ').slice(0, TOOL_TRACE_RESULT_CHARS);
  return digest ? `${head} → ${digest}${run.status === 'error' ? ' [失败]' : ''}` : head;
}

/**
 * Rebuild one persisted row as a history message.
 *
 * The `messages` table stores assistant turns as final text only — the tool
 * calls that produced it live in `metadata.tool_calls`/`segments`. A warm
 * session hands the model the real `toolCall`/`toolResult` blocks, so a reload
 * that drops them turns "I read three files and then answered" into an answer
 * with no visible provenance. Replaying them as text lines (name + argument
 * digest) restores the shape without inventing results we did not persist.
 */
function historyRowToItem(
  row: {
    role: string;
    content: string;
    created_at: string;
    metadata?: string | null;
  },
  /** Tool runs executed inside this row's turn, oldest first — the audit rows
   *  carry the result digest the persisted text does not (`tool_runs.output`). */
  turnRuns: ToolRun[] = [],
): HistoryItem {
  const timestamp = parseEpochMs(row.created_at);
  if (row.role !== 'assistant') return { role: row.role, content: row.content, timestamp };

  let meta: Record<string, any> = {};
  try {
    meta = row.metadata ? JSON.parse(row.metadata) : {};
  } catch {
    meta = {};
  }
  // Fields every restored assistant row carries, whatever its shape. A
  // persisted row is a transcript record, not a live stream result: `stop`
  // (or `error` when the row holds a failed turn) is the honest reason a
  // generation ended, and `error` rows are skipped by the context estimator.
  const assistantMeta = typeof meta.model === 'string' ? splitModelRef(meta.model) : {};
  const restored: HistoryItem = {
    role: 'assistant',
    content: [{ type: 'text', text: row.content }],
    timestamp,
    usage: restoredUsage(meta),
    stopReason: meta.error ? 'error' : 'stop',
    ...(typeof meta.error?.rawError === 'string' ? { errorMessage: meta.error.rawError } : {}),
    ...assistantMeta,
  };

  const segments = meta.segments;
  const calls = meta.tool_calls;
  if (!Array.isArray(segments) || !Array.isArray(calls) || calls.length === 0) return restored;

  const callsById = new Map<string, { name?: string; arguments?: unknown }>(
    calls.filter((c: any) => c && typeof c.id === 'string').map((c: any) => [c.id, c]),
  );
  const blocks: Array<{ type: 'text'; text: string }> = [];
  let traces = 0;
  let runIndex = 0;
  for (const seg of segments) {
    if (seg?.type === 'text') {
      if (typeof seg.content === 'string' && seg.content.trim()) {
        blocks.push({ type: 'text', text: seg.content });
      }
      continue;
    }
    if (seg?.type === 'tool_call') {
      if (traces >= MAX_TOOL_TRACES_PER_MESSAGE) continue;
      const call = callsById.get(seg.id);
      if (call) {
        traces++;
        // Same-turn runs are already in execution order, so position — not id —
        // pairs a call with its audit row; `tool_runs` has no call id.
        blocks.push({ type: 'text', text: formatToolTrace(call, turnRuns[runIndex++]) });
      }
      continue;
    }
    if (seg?.type === 'skill' && typeof seg.name === 'string') {
      blocks.push({ type: 'text', text: `[skill] 已激活技能：${seg.name}` });
    }
  }
  // Runs this turn executed without surviving as a segment (a call-only row, or
  // a segment dropped by the per-message cap) still belong to this turn.
  for (; runIndex < turnRuns.length && traces < MAX_TOOL_TRACES_PER_MESSAGE; runIndex++) {
    traces++;
    blocks.push({ type: 'text', text: formatToolTrace({}, turnRuns[runIndex]) });
  }
  return blocks.length > 0 ? { ...restored, content: blocks } : restored;
}

/**
 * The archived-results index a warm session injects when it trims its context —
 * reproduced here because a cold reload starts below the trim line and would
 * otherwise never see that archived outputs exist.
 */
function archivedResultsBlock(lines: string[]): { type: 'text'; text: string } {
  return {
    type: 'text',
    text: `\n\n<archived_tool_results>\n[已归档的工具结果（用 file_read 取回全文）]\n${lines.join('\n')}\n</archived_tool_results>`,
  };
}

/**
 * Prepend the offload index to the first restored user message, exactly where
 * the transform puts it on the warm path.
 */
function attachArchivedToolResults(items: HistoryItem[], sessionId: string, baseDir: string): void {
  const firstUser = items.find((item) => item.role === 'user');
  if (!firstUser) return;
  try {
    const records = new OffloadStore(baseDir).getSessionRecords(sessionId);
    if (records.length === 0) return;
    const sessionDir = new OffloadStore(baseDir).getSessionDirPath(sessionId);
    const lines = records
      .slice(-ARCHIVED_REF_LINES)
      .map(
        (r) =>
          `${r.status === 'error' ? '❌' : '✅'} [${r.nodeId}] ${r.summary || r.toolName} | ${sessionDir}/${r.refPath}`,
      );
    const blocks =
      typeof firstUser.content === 'string'
        ? [{ type: 'text' as const, text: firstUser.content }]
        : firstUser.content;
    firstUser.content = [archivedResultsBlock(lines), ...blocks];
  } catch {
    // A missing or unreadable ledger only costs the index, never the turn.
  }
}

/**
 * The stored compression summary as a history message — same shape the live
 * compression path produces (src/agent/compress.ts), so the model sees one
 * continuation whether the summary came from this process or the last one.
 */
function contextSummaryMessage(summary: string, coveredThroughMs: number): HistoryItem {
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `\n\n---\n[Context Compression — Earlier Conversation Summary]\n${summary}\n---\n`,
      },
    ],
    timestamp: coveredThroughMs,
  };
}

/** P1 M6: default wall-clock cap for a single agent turn (5 minutes). */
const DEFAULT_TURN_TIMEOUT_MS = 300_000;
/** P1 M6: grace period for an aborted turn to unwind before we abandon the
 *  wait (matches the orchestrator's 10s stopAgent settle window). Exported so
 *  voice speculative rollback waits the same grace instead of timing out
 *  earlier and leaving partial context behind. */
export const TURN_SETTLE_GRACE_MS = 10_000;

/**
 * Hard cap on the first-turn wait for MCP servers (design §7.0 / §19-5).
 *
 * The tool array is frozen when the Agent is created, so a session that starts
 * before the MCP servers have connected would never see their tools. Waiting is
 * bounded because a slow (or hung) `npx` must not hold the first answer hostage:
 * servers that connect later reach the model through {@link AgentService.invalidateRuntimes}.
 */
const MCP_READY_TIMEOUT_MS = 5_000;

/** Debounce for rebuilding runtimes after the MCP tool set changed (§13.9). */
const MCP_RUNTIME_INVALIDATE_DEBOUNCE_MS = 500;

/**
 * Budget for the cached per-session runtimes.
 *
 * `runtimes` is keyed by session id and entries were historically only removed
 * on a turn error or by destroyRuntime() (/new, /clear, cron). Every entry pins
 * a pi-mono Agent holding its full `state.messages`, so a gateway that runs for
 * weeks (Termux, desktop sidecar) accumulated one live conversation per chat
 * with no upper bound.
 *
 * Eviction is cheap by design: the next execute() on a cold session reloads
 * history from the DB — the same path a process restart already takes. It only
 * costs a DB read, and never applies to a session that is mid-turn.
 */
const MAX_CACHED_RUNTIMES = 64;
/** Idle runtimes older than this are eligible for eviction. */
const RUNTIME_IDLE_TTL_MS = 30 * 60_000;
/** Soft cap for the small per-session bookkeeping maps/sets (insertion order). */
const MAX_SESSION_ENTRIES = 500;

/**
 * Thrown when an agent turn exceeds the configured wall-clock cap.
 * Caught by execute()'s generic error path — cleanup, harness failure
 * detection, and queue unblocking all work as for any turn error.
 */
export class TurnTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnTimeoutError';
  }
}

/**
 * Thrown when execute() is called on a session whose previous turn is still
 * running. Not a turn failure — nothing started, so no card, transcript or
 * feedback entry needs cleanup.
 */
export class SessionBusyError extends Error {
  constructor(sessionId: string) {
    super(`Session already has a turn in flight: ${sessionId}`);
    this.name = 'SessionBusyError';
  }
}

/** Internal cancellation signal for a speculative turn replaced by a final. */
export class SpeculativeTurnCancelledError extends Error {
  constructor() {
    super('Speculative turn cancelled');
    this.name = 'SpeculativeTurnCancelledError';
  }
}

function isSpeculativeCancelled(options?: AgentServiceOptions): boolean {
  return options?.speculativeControl?.cancelled === true;
}

function throwIfSpeculativeCancelled(options?: AgentServiceOptions): void {
  if (isSpeculativeCancelled(options)) throw new SpeculativeTurnCancelledError();
}

export class AgentService {
  /** Sessions explicitly cleared by /new or /clear — skip history load on next message. */
  private clearedSessions = new Set<string>();

  /** Sessions whose auto-title generation is currently in flight. */
  private pendingTitles = new Set<string>();

  /**
   * Memoised wait for the MCP servers' initial connect pass. `manager.ready()`
   * settles once per process, so only the first Agent build can ever block.
   */
  private mcpReadyWait: Promise<void> | undefined;

  /** Pending debounced {@link invalidateRuntimes} timer, if any. */
  private runtimeInvalidationTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * True when the last sweep had to skip a runtime that was mid-turn (or still
   * streaming). Nothing re-arms the debounce on its own, so without this flag a
   * turn that outlives the sweep would keep its stale tool array forever —
   * contradicting {@link invalidateRuntimes}'s promise that the invalidation
   * lands on the turn after it. Every path that clears `turnActive` re-arms the
   * sweep while the flag is set.
   */
  private runtimeInvalidationPending = false;

  /** Sessions whose voice prewarm is currently building the cold runtime. */
  private prewarmInFlight = new Map<string, Promise<void>>();

  private runtimes = new Map<
    string,
    {
      agent: Agent;
      bridge: EventBridge | null;
      auditUnsubscribe?: () => void;
      persistedMessageCount: number;
      turnElapsed?: number;
      /** When the current turn started, for per-row elapsed times in the footer. */
      turnStartedAt?: number;
      /** Where the last persisted row of this turn ended (see rowElapsed). */
      lastRowBoundaryAt?: number;
      /** Agent message count at the start of the current turn. Tool-call
       *  extraction (completion metrics, harness failure context) only
       *  considers messages after this baseline, so historical failures
       *  are not re-analyzed. */
      turnMessageBaseline?: number;
      /** Message objects present when the turn started. Identity-based window
       *  for tool-call extraction: survives mid-turn context compression,
       *  which shrinks state.messages and would otherwise make a length
       *  baseline slice empty (missing the turn's metrics entirely). */
      turnBaselineMessages?: Set<AgentMessage>;
      turnContext: AgentTurnContext;
      channel?: string;
      /** Agent name captured from the dispatcher for metadata persistence. */
      agentName?: string;
      /** Footer display config captured from the dispatcher for metadata persistence. */
      footerConfig?: FooterConfig;
      /** Skill name activated for this turn (consumed by persistMessages on first assistant msg). */
      skillActivatedName?: string;
      /**
       * Tool calls always persist: the collapsed summary row and its expandable
       * tool list are the only place history shows them.
       */
      /**
       * What the turn did, for the collapsed summary row the history renders
       * (ordered steps with timings — never the reasoning text). Captured by
       * reference from the dispatcher at turn start and read at agent_end, so
       * the numbers are final by the time the row is written. The persister
       * splits it at each pause card, so every assistant row summarises the
       * work that led to it.
       */
      turnTrace?: TurnTraceAccumulator & {
        /** Tool call id → measured duration, persisted onto each tool call. */
        tools?: Map<string, number>;
        /** Steps the rows already written this turn have claimed (see the
         *  persister): one turn can persist more than once, and each call must
         *  continue the trace instead of replaying it. */
        stepsWritten?: number;
      };
      /** Timestamp of the last turn on this session — idle-TTL eviction key. */
      lastTouchedAt: number;
      /**
       * Steer messages queued but not yet delivered, in arrival order. The
       * steering queue itself holds ONE merged message (see {@link steer});
       * these are the parts it was merged from, replayed by the persister as the
       * rows the user actually sent.
       */
      pendingSteer?: { parts: Array<{ text: string; id?: string; at: number }> };
      /** Extra metadata for the turn's opening user row (e.g. voice modality),
       *  used by persistMessages when the eager pre-persist did not write it. */
      userMessageMetadata?: Record<string, unknown>;
      /** True while execute() is running a turn; the sweeper must never drop
       *  a runtime that is mid-turn (or waiting on an approval). */
      turnActive: boolean;
    }
  >();

  private sessionAgentMap = new Map<string, string>();
  /** Session-pinned model override ("provider/modelId" ref) from the WebUI
   *  chat input's model selector. Same lifecycle as sessionAgentMap: sticky
   *  until the user changes/clears it or the gateway restarts. */
  private sessionModelMap = new Map<string, string>();
  /** Session-pinned reasoning level (off|minimal|low|medium|high|xhigh|max)
   *  from the WebUI chat input's deep-thinking selector. */
  private sessionReasoningLevelMap = new Map<string, string>();
  /**
   * Sessions whose composer pins have been read back from the database.
   *
   * The three maps above are per-process caches, and a pin the operator chose
   * before a restart has to outlive the process: the turn that most needs it is
   * one nobody asked for on this process — a completion wake restored at boot.
   * Hydration is lazy (first read of a session) so a boot does not load every
   * conversation, and the set is how a miss is remembered as "read, none set".
   */
  private composerHydrated = new Set<string>();

  /** sessionId → feedbackId awaiting satisfaction inference from the user's
   *  next message (skill self-evolution feedback loop). */
  private pendingSatisfaction = new Map<string, string>();

  /** Last inferred user satisfaction per session, consumed by the harness
   *  failure context (userFeedback). */
  private sessionSatisfaction = new Map<string, 'satisfied' | 'dissatisfied' | null>();

  constructor(
    private factory: AgentFactory,
    private replyDispatcherFactory: (
      chatId: string,
      messageId?: string,
      agentId?: string,
      channelKey?: string,
    ) => ReplyDispatcher,
    private persistence?: AgentServicePersistenceOptions,
    /** Lazy factory — VisionBridgeService is only created on first image analysis. */
    private getVisionBridge?: () => VisionBridgeService | undefined,
    private imageMode: 'native_first' | 'bridge_only' | 'native_only' = 'native_first',
    private harness?: HarnessServices,
    /** Lazy accessor for AppServices (bootstrap servicesRef) — used to reach
     *  skillMetricsService for the skill self-evolution feedback loop. */
    private getServices?: () => AppServices | undefined,
    /** P1 M6: Max wall-clock time for a single agent turn (ms). 0 disables. */
    private turnTimeoutMs: number = DEFAULT_TURN_TIMEOUT_MS,
    /** Maximum retry attempts for transient provider/transport errors (0 disables). */
    private maxRetries: number = 2,
  ) {}

  /**
   * Skill self-evolution feedback loop, satisfaction half.
   *
   * Runs before the runtime build so it only picks up entries left over from a
   * previous turn (same-turn activations are consumed at completion). The
   * activator Map has no cleanup of its own, so the entry is taken and deleted
   * here; a pending feedback id is credited with this message's inferred
   * satisfaction and then dropped.
   */
  private inferTurnSatisfaction(sessionId: string, input: string): void {
    const leftoverFeedback = activeSkillFeedbackIds.get(sessionId);
    if (leftoverFeedback) {
      this.pendingSatisfaction.set(sessionId, leftoverFeedback.feedbackId);
      activeSkillFeedbackIds.delete(sessionId);
    }
    // Infer the previous turn's user satisfaction from this new message.
    const pendingFeedbackId = this.pendingSatisfaction.get(sessionId);
    if (!pendingFeedbackId) return;
    const sat = inferSatisfaction(input);
    if (sat === null) return;
    this.sessionSatisfaction.set(sessionId, sat === 1 ? 'satisfied' : 'dissatisfied');
    try {
      this.getServices?.()?.skillMetricsService?.recordSatisfaction(pendingFeedbackId, sat);
    } catch (err) {
      // Non-fatal — best-effort metrics recording must never break the turn
      this.persistence?.logger?.debug(
        { err, sessionId },
        'recordSatisfaction failed — best-effort',
      );
    }
    this.pendingSatisfaction.delete(sessionId);
  }

  /**
   * Rebuild a cold session's history from the database.
   *
   * "Cold" is not only a restart: the runtime is also gone after an idle/TTL
   * eviction, LRU eviction, a turn error on an unresumable transcript, or
   * `invalidateRuntimes()` sweeping idle sessions when the MCP tool set
   * changed. The caller's explicit historyMessages and a session cleared by
   * /new or /clear both skip the read.
   *
   * The row cap is at most the structural guardrail; the real bound on what
   * reaches the model is the transform's token budget, which runs on the first
   * call of the reloaded session exactly as for a warm one (context-budget.ts).
   * Reading the guardrail -- not the old 100 -- keeps the cold path from
   * silently loading less history than a warm path would have kept: 100 was a
   * message count and one tool turn can exceed it.
   *
   * Returns the rows (with a leading summary message when one exists) and the
   * stored compression summary the rebuilt transform resumes from (review
   * #P4): without the seed its next compression re-summarizes the transcript
   * from scratch instead of continuing from the summary it already begins
   * with. The scope key is resolved inside the factory, so the seed rides
   * through create() options rather than a module-level setter.
   */
  private loadColdHistory(args: {
    sessionId: string;
    agentIdFromSession?: string;
    options?: AgentServiceOptions;
  }): {
    historyMessages?: AgentServiceOptions['historyMessages'];
    compressionSummarySeed?: string;
  } {
    const { sessionId, agentIdFromSession, options } = args;
    let historyMessages = options?.historyMessages;
    let compressionSummarySeed: string | undefined;
    const wasCleared = this.clearedSessions.has(sessionId);
    if (wasCleared) this.clearedSessions.delete(sessionId);
    if (!historyMessages && this.persistence && sessionId !== 'default' && !wasCleared) {
      try {
        // A stored compression summary already speaks for everything before
        // it, so read only the rows written after it — otherwise the reload
        // would replay material the summary replaced.
        const summary = this.persistence.contextSummaryRepository?.find(
          sessionId,
          agentIdFromSession ?? options?.agentId ?? 'default',
        );
        // Review 2026-12-07 #P4: seed the rebuilt transform's
        // incremental-compression state with the stored summary. The new
        // transform starts with an empty `lastCompressionSummaryBySession`,
        // so without this its next compression re-summarizes everything from
        // scratch (full SUMMARIZATION_PROMPT) instead of continuing from the
        // summary the transcript already begins with (UPDATE_PROMPT) — an
        // information-preserving path either way, but the incremental one is
        // cheaper and structurally better. The seed rides through
        // `factory.create()` options (`compressionSummarySeed` below): the
        // scope key is resolved inside the factory (runtimeAgentId is not
        // known here), so a module-level setter would write a key the
        // transform never reads. Observability and state only: no request
        // bytes change.
        compressionSummarySeed = summary?.summary?.trim() ? summary.summary : undefined;
        const rows = summary
          ? this.persistence.messageRepository.findBySessionIdSince(
              sessionId,
              summary.covered_through_ms,
              MAX_CONTEXT_MESSAGES,
            )
          : this.persistence.messageRepository
              .findBySessionIdDesc(sessionId, MAX_CONTEXT_MESSAGES)
              .reverse();

        // created_at is a TEXT epoch-ms digit string — new Date() yields NaN
        // for it, which poisoned every downstream timestamp compare.
        const runs =
          this.persistence.toolRunRepository?.findBySessionId(sessionId, TOOL_RUN_RELOAD_LIMIT) ??
          [];
        let runCursor = 0;
        const rowTimestamps = rows.map((m) => parseEpochMs(m.created_at));
        const parsed: HistoryItem[] = rows.map((m, i) => {
          const turnRuns: typeof runs = [];
          if (m.role === 'assistant') {
            // A tool executes AFTER the message that requested it, so this
            // row's runs are the ones that started before the NEXT row's
            // content. Rows are stamped with the time their content was
            // produced, which makes that window the only correct pairing.
            // The last row of the session has no next row to bound it, so it
            // keeps the old "not after me" rule — that is what keeps a run
            // from a later turn (no row yet) out of this one.
            const isLast = i + 1 >= rowTimestamps.length;
            const ownTs = rowTimestamps[i];
            const nextTs = isLast ? Number.POSITIVE_INFINITY : rowTimestamps[i + 1];
            while (runCursor < runs.length) {
              const runTs = parseEpochMs((runs[runCursor] as { created_at?: string }).created_at);
              if (isLast ? runTs > ownTs : runTs >= nextTs) break;
              turnRuns.push(runs[runCursor++]);
            }
          }
          return historyRowToItem(m, turnRuns);
        });
        if (this.persistence.offloadDir) {
          attachArchivedToolResults(parsed, sessionId, this.persistence.offloadDir);
        }

        historyMessages = summary
          ? [contextSummaryMessage(summary.summary, summary.covered_through_ms), ...parsed]
          : parsed;

        this.persistence.logger.debug(
          { sessionId, loaded: parsed.length, fromSummary: Boolean(summary) },
          'History reloaded for a cold session',
        );
      } catch {
        // Non-fatal — start with empty history if the DB read fails
        this.persistence?.logger?.debug(
          { sessionId },
          'History load failed — starting with empty history',
        );
      }
    }
    return { historyMessages, compressionSummarySeed };
  }

  /**
   * Hand a chat's queued job results to the bot runtime, on its next inbound
   * message (MyDocs/BOT_TASK_DISPLAY_REDESIGN.md §18).
   *
   * Fire-and-forget on purpose: the new turn must not wait on an old send, and a
   * failed one leaves its row for the following message. Wake turns
   * (`silenceReply`) are not inbound messages and must not re-enter the queue.
   */
  private flushQueuedResults(options?: AgentServiceOptions): void {
    if (options?.silenceReply) return;
    const channel = options?.channel;
    const chatId = options?.chatId;
    const bots = this.getServices?.()?.bots;
    if (!bots || !channel || !chatId) return;
    void bots
      .flushQueuedResults({
        channel,
        chatId,
        ...(options.messageId ? { triggerMsgId: options.messageId } : {}),
      })
      .catch((err: unknown) => {
        this.getServices?.()?.logger?.warn(
          { err, channel, chatId },
          'Queued bot result delivery failed',
        );
      });
  }

  /**
   * Warm a cold session after `call.start`: wait for MCP ready, load history,
   * and build the runtime so the first spoken turn pays less cold-start cost.
   * Fire-and-forget safe: never persists a user row, never starts a turn, and
   * never throws into a caller.
   */
  prewarm(sessionId: string, options?: Partial<AgentServiceOptions>): Promise<void> {
    if (!sessionId) return Promise.resolve();
    const inflight = this.prewarmInFlight.get(sessionId);
    if (inflight) return inflight;
    const existing = this.runtimes.get(sessionId);
    if (existing && !existing.turnActive) {
      existing.lastTouchedAt = Date.now();
      return this.waitForMcpReady().catch(() => undefined);
    }
    const task = this.runPrewarm(sessionId, options)
      .catch((err) => {
        this.persistence?.logger.debug(
          { err, sessionId },
          'Voice runtime prewarm failed — continuing',
        );
      })
      .finally(() => {
        if (this.prewarmInFlight.get(sessionId) === task) this.prewarmInFlight.delete(sessionId);
      });
    this.prewarmInFlight.set(sessionId, task);
    return task;
  }

  private async runPrewarm(
    sessionId: string,
    options?: Partial<AgentServiceOptions>,
  ): Promise<void> {
    await this.waitForMcpReady().catch((err: unknown) => {
      this.getServices?.()?.logger?.warn({ err }, 'voice prewarm MCP wait failed — continuing');
    });
    const existing = this.runtimes.get(sessionId);
    if (existing) {
      if (!existing.turnActive) existing.lastTouchedAt = Date.now();
      return;
    }
    const agentIdFromSession = this.sessionAgentMap.get(sessionId);
    const opts: AgentServiceOptions = {
      sessionId,
      channel: 'webui',
      ...(options ?? {}),
      ...(!options?.chatId && options?.projectId ? { chatId: `webui:${options.projectId}` } : {}),
    };
    const { historyMessages, compressionSummarySeed } = this.loadColdHistory({
      sessionId,
      agentIdFromSession,
      options: opts,
    });
    const turnContext: AgentTurnContext = { voiceMode: true };
    const agent = this.factory.create({
      ...opts,
      message: '',
      agentId: agentIdFromSession ?? opts.agentId,
      turnContext,
      historyMessages,
      compressionSummarySeed,
      maxRetries: this.maxRetries,
    });
    const runtime = {
      agent,
      bridge: null,
      persistedMessageCount: historyMessages?.length ?? 0,
      turnContext,
      channel: opts.channel,
      lastTouchedAt: Date.now(),
      turnActive: false,
    };
    this.runtimes.set(sessionId, runtime);
    this.enforceRuntimeBudget(sessionId);
    this.persistence?.logger.debug(
      { sessionId, loaded: historyMessages?.length ?? 0 },
      'Voice runtime prewarmed',
    );
  }

  /**
   * ASR partial prefetch: warm the same grouped memory recall cache the next
   * turn's transform will read, moving embedding/retrieval off the final's
   * critical path. Failures are swallowed — this is a hint, not a turn.
   */
  async prefetch(sessionId: string, text: string): Promise<void> {
    const query = text.replace(/\s+/g, ' ').trim();
    if (!sessionId || query.length < 5) return;
    const services = this.getServices?.();
    const retriever = services?.memoryRetriever as
      | {
          retrieveGrouped(options: {
            query: string;
            agentId: string;
            topK?: number;
            scopeKey?: string;
          }): Promise<unknown>;
        }
      | undefined;
    if (!retriever || typeof retriever.retrieveGrouped !== 'function') return;
    const agentId =
      this.sessionAgentMap.get(sessionId) ??
      (services?.agentManager?.getDefault('webui') as { id?: string } | undefined)?.id ??
      'default';
    try {
      await retriever.retrieveGrouped({ query, agentId, topK: 5, scopeKey: sessionId });
    } catch (err) {
      this.persistence?.logger.debug({ err, sessionId }, 'Voice ASR prefetch failed — continuing');
    }
  }

  /**
   * Execute a prompt — reuses the existing Agent for conversation continuity.
   * Creates a new Agent only on the first call or when the session changes.
   */
  async execute(input: string, options?: AgentServiceOptions): Promise<Agent> {
    const sessionId = options?.sessionId ?? 'default';
    const voiceMode = options?.userMessageMetadata?.modality === 'voice';
    throwIfSpeculativeCancelled(options);
    const inflightPrewarm = this.prewarmInFlight.get(sessionId);
    if (inflightPrewarm) {
      // A call.start prewarm may be populating the cold runtime; wait for it
      // so execute reuses the warmed history/tools instead of racing it.
      await inflightPrewarm.catch(() => undefined);
    }
    throwIfSpeculativeCancelled(options);
    let runtime = this.runtimes.get(sessionId);
    if (runtime?.turnActive) {
      // A second turn on a live session would overwrite the bridge and
      // dispatcher the first one is still streaming through, splitting its
      // output across two cards. Channels serialize per session and route
      // overlap to /steer; this is the backstop for callers that don't.
      throw new SessionBusyError(sessionId);
    }

    // A result the channel could not push is delivered on this chat's next
    // inbound message (§18) — before the reply, but never blocking it: the send
    // is a side effect of the queued job, not a dependency of this turn.
    this.flushQueuedResults(options);

    this.inferTurnSatisfaction(sessionId, input);

    const agentIdFromSession = this.sessionAgentMap.get(sessionId);

    // First Agent build: let the MCP servers settle before the tool array is
    // frozen (bounded -- see MCP_READY_TIMEOUT_MS). Started FIRST but awaited
    // last: it is independent of the judgement below, and both are bounded by
    // 5s, so running them back to back could put 10s in front of the first
    // token where the maximum of the two will do.
    //
    // The catch is attached NOW, not at the await below: the judgement can take
    // seconds, and a rejection in that window would be an unhandled rejection --
    // which src/index.ts turns into process.exit(1). A failed MCP wait must
    // degrade to "no MCP tools this turn", never to a gateway outage.
    const mcpReady = this.waitForMcpReady().catch((err: unknown) => {
      this.getServices?.()?.logger?.warn({ err }, 'MCP ready wait failed — continuing without it');
    });

    // ── Jev judgment kernel: turn-start judged skills disclosure ──
    // Awaited INSIDE this async turn-assembly flow so the synchronous tool
    // pipeline (`isToolVisibleForIntent`) never becomes async. Strict no-op
    // when the engine is absent (bootstrap guarantees judge === undefined);
    // the point's mode gates the call.
    const judgedSkillIds = await this.judgeTurnSkills(input, sessionId, options);

    // The tool array is frozen at Agent construction, so MCP still has to be
    // settled before we get there -- it just no longer adds its wait on top.
    await mcpReady;

    // ── Tool preselection: judge-assisted shortlist of deferred tools ──
    // Same shape and same reason as the skills precompute above: pi-mono bakes
    // the tool declarations into the initial system message at Agent
    // construction, so the tool assembly path is synchronous and a judge call
    // has to be awaited here. `toolSearch.preselect: off` (the default) returns
    // before the registry is listed at all — no call, no latency, no change.
    let preselectedToolNames: string[] | undefined;
    const preselectConfig = loadToolSearchConfig(this.getServices?.()?.config);
    if (preselectConfig.preselect !== 'off') {
      const preselectServices = this.getServices?.();
      try {
        const registryTools = preselectServices?.toolRegistry?.listAsAgentTools() ?? [];
        const preselect = await preselectTools({
          engine: preselectServices?.judge,
          tools: registryTools,
          message: input,
          sessionId,
        });
        preselectedToolNames = preselect.names.length > 0 ? preselect.names : undefined;
        this.persistence?.logger?.debug(
          {
            sessionId,
            candidates: registryTools.length,
            suggested: preselect.names.length,
            asked: preselect.asked,
            fallbackReason: preselect.fallbackReason,
          },
          'Tool preselection',
        );
      } catch (err) {
        this.persistence?.logger?.debug(
          { err, sessionId },
          'Tool preselection failed — current behavior stands',
        );
      }
    }

    // Re-check the session-busy backstop: the awaited judge precompute above
    // (like waitForMcpReady before it) widens the window in which a second
    // execute() could pass the initial check at line ~305 and overwrite the
    // bridge/dispatcher the streaming turn is still using.
    throwIfSpeculativeCancelled(options);
    if (runtime?.turnActive) {
      throw new SessionBusyError(sessionId);
    }

    if (!runtime) {
      if (agentIdFromSession) {
        setSessionAgent(sessionId, agentIdFromSession);
      }

      // Rebuild context for a cold session (see loadColdHistory for what
      // "cold" covers).
      const { historyMessages, compressionSummarySeed } = this.loadColdHistory({
        sessionId,
        agentIdFromSession,
        options,
      });

      const turnContext: AgentTurnContext = {
        judgedSkillIds,
        preselectedToolNames,
        voiceMode,
      };
      runtime = {
        agent: this.factory.create({
          ...options,
          message: input,
          agentId: agentIdFromSession ?? options?.agentId,
          turnContext,
          historyMessages,
          compressionSummarySeed,
          maxRetries: this.maxRetries,
        }),
        bridge: null,
        persistedMessageCount: historyMessages?.length ?? 0,
        turnContext,
        channel: options?.channel,
        lastTouchedAt: Date.now(),
        turnActive: false,
      };
      if (this.persistence?.toolRunRepository) {
        runtime.auditUnsubscribe = this.subscribeToolRunAudit(
          runtime.agent,
          sessionId,
          this.persistence.toolRunRepository,
        );
      }
      this.subscribeInjectionReferences(runtime.agent, sessionId);
      this.runtimes.set(sessionId, runtime);
      this.enforceRuntimeBudget(sessionId);
    } else if (options?.channel) {
      // Jev kernel overrides for the rebuilt agent (runtime reuses the context);
      // overwrite each turn — undefined clears the previous turn's judgment.
      runtime.turnContext.judgedSkillIds = judgedSkillIds;
      runtime.turnContext.preselectedToolNames = preselectedToolNames;
      runtime.turnContext.voiceMode = voiceMode;
      const previousAgent = runtime.agent;
      const preservedMessages = previousAgent.state.messages;
      runtime.auditUnsubscribe?.();
      const nextAgent = this.factory.create({
        ...options,
        message: input,
        agentId: agentIdFromSession ?? options?.agentId,
        turnContext: runtime.turnContext,
        maxRetries: this.maxRetries,
        // `auto` keeps the previous turn's concrete level when the new message
        // carries no signal; the rebuilt agent is the only place that value
        // survives between turns.
        previousThinkingLevel: previousAgent.state.thinkingLevel,
      });
      nextAgent.state.messages = preservedMessages;
      runtime.agent = nextAgent;
      if (this.persistence?.toolRunRepository) {
        runtime.auditUnsubscribe = this.subscribeToolRunAudit(
          runtime.agent,
          sessionId,
          this.persistence.toolRunRepository,
        );
      }
      this.subscribeInjectionReferences(runtime.agent, sessionId);
    }

    // Keep the voice style strictly turn-scoped even when the runtime is reused
    // without rebuilding the agent (e.g. callers that omit `channel`).
    runtime.turnContext.voiceMode = voiceMode;

    // Create a fresh dispatcher and bridge for each turn (new card per message)
    runtime.bridge?.stop();
    const dispatcher =
      options?.replyDispatcherOverride ??
      (options?.silenceReply === true
        ? createSilentDispatcher()
        : this.replyDispatcherFactory(
            options?.chatId ?? '',
            options?.messageId,
            agentIdFromSession,
            options?.channel ?? runtime.channel,
          ));
    runtime.turnContext.chatId = options?.chatId;
    runtime.turnContext.messageId = options?.messageId;
    if (options?.channel) runtime.channel = options.channel;
    runtime.turnContext.replyDispatcher = dispatcher;
    runtime.turnContext.replyDispatcherFactory = options?.replyDispatcherFactory;
    // Capture footer config and agent name from the dispatcher for metadata
    // persistence. These snapshot values at message-send time so historical
    // messages retain their display even after settings change.
    const dispatcherAny = dispatcher as unknown as Record<string, unknown>;
    runtime.footerConfig = dispatcherAny.footerConfig as FooterConfig | undefined;
    if (!runtime.agentName && dispatcherAny.agentName) {
      runtime.agentName = dispatcherAny.agentName as string;
    }
    // Capture the turn summary: the dispatcher accumulates it as
    // reasoning/tool events arrive, the persister reads it at agent_end.
    runtime.turnTrace = dispatcherAny.turnTrace as
      (TurnTraceAccumulator & { tools?: Map<string, number> }) | undefined;
    // A new turn starts the trace cursor at zero: the previous turn's steps are
    // not this dispatcher's.
    if (runtime.turnTrace) runtime.turnTrace.stepsWritten = 0;
    // Clear cached approval session so each turn gets a fresh tracker
    (runtime.turnContext as Record<string, unknown>).approvalSession = undefined;
    runtime.bridge = new EventBridge(dispatcher, this.persistence?.logger);
    runtime.bridge.start(runtime.agent);

    // Defer skill activation dispatch until after agent_start (turn_start SSE),
    // so the frontend has already created the message bubble before the skill
    // text_delta arrives. EventBridge dispatches pendingSkillName after onStart.
    const skillName = runtime.turnContext.activatedSkillName;
    if (skillName) {
      // Always dispatched and persisted: the activation shows up as a step in
      // the turn's work summary, which is the only place it belongs.
      runtime.bridge.pendingSkillName = skillName;
      runtime.skillActivatedName = skillName;
      // Clear turnContext so it only fires once per turn
      runtime.turnContext.activatedSkillName = undefined;
    }

    const agent = runtime.agent;
    runtime.userMessageMetadata = options?.userMessageMetadata;

    // Capture turn start for elapsed-time computation in the pre-complete
    // callback (which fires before agent.prompt() returns).
    const turnStart = Date.now();
    // Publish it to the shared turn context: the episodic provider (built once
    // per runtime, reading `turnContext` lazily) treats everything created at or
    // after this instant as *this* turn, so the eagerly-persisted user message
    // cannot match its own query. Stamped before prompt() so the very first
    // transform call of the turn already sees it.
    runtime.turnContext.turnStartedAt = turnStart;
    // A new turn starts its footer clock at zero: the rows of this turn are
    // measured against each other, never against the previous turn's last row.
    runtime.lastRowBoundaryAt = undefined;

    // Baseline for the current turn's message window — tool-call extraction
    // (completion metrics, harness failure analysis) only considers messages
    // added after this point, so historical failures are not re-analyzed.
    runtime.turnMessageBaseline = agent.state.messages.length;
    runtime.turnBaselineMessages = new Set(agent.state.messages);

    // Wire pre-complete callback: persist messages BEFORE the SSE "done"
    // event is sent so the frontend refetch always sees the latest turn.
    if (this.persistence && sessionId) {
      runtime.bridge.setPreCompleteCallback(async () => {
        // Compute elapsed now — agent_end has already fired so the turn is over.
        // `turnStartedAt` is what lets the persister time each row against its
        // own boundary: the turn total is only right for the last row.
        runtime.turnStartedAt = turnStart;
        runtime.turnElapsed = Date.now() - turnStart;
        await this.persistMessages(agent, sessionId, runtime);
      });
    }

    try {
      throwIfSpeculativeCancelled(options);
      // Mark the runtime busy for the whole turn: the idle sweeper must never
      // evict a session that is generating, running a tool, or parked on an
      // approval (isStreaming is false during tool execution).
      runtime.turnActive = true;
      // A new turn starts with an empty steering queue: anything still recorded
      // as pending was never delivered (pi-mono drains it at a round boundary of
      // the run it was typed into), so it must not merge into this turn's first
      // steer.
      runtime.pendingSteer = undefined;
      // The orchestration nudge a round boundary queued for the previous turn is
      // turn-scoped scaffolding: the next turn's prompt must not inherit it.
      if (sessionId) clearPendingReflection(sessionId);
      runtime.lastTouchedAt = turnStart;

      if (this.persistence && sessionId) {
        // Hand the turn's channel and transport chat handle to the session row
        // so IM sessions are groupable in the inbox (see memory/session-channel).
        this.ensureSession(sessionId, { channel: options?.channel, chatId: options?.chatId });
        // A new turn means the conversation is active again: archiving says "done
        // with this for now", not "mute it", so an archived IM chat that receives
        // a message returns to the inbox instead of swallowing it. Cleared here,
        // at turn start, and NOT in ensureSession — persistMessages calls
        // ensureSession when a turn *ends*, which would undo an archive the
        // operator made while the reply was still streaming.
        this.persistence.sessionRepository.clearArchive(sessionId);
        // The empty transcript a delete left behind becomes a conversation as
        // soon as it holds a turn, so 渠道会话 / 归档 list it again (v38). Done here
        // and not in ensureSession: that one also runs when the turn *ends*.
        this.persistence.sessionRepository.clearPlaceholder(sessionId);
        // Auto-title the conversation from its first user message. Fire-and-forget:
        // never blocks or breaks the turn, and only writes when the current title
        // is still a placeholder (user renames always win).
        this.maybeAutoTitle(sessionId, input, agent);
      }

      // Eagerly persist the user message so the frontend can show it
      // immediately via API fetch even if the user refreshes or switches
      // sessions while the agent is still generating a reply.
      const userMessageMetadata = options?.userMessageMetadata;
      const hasUserMessageMetadata =
        !!userMessageMetadata && Object.keys(userMessageMetadata).length > 0;
      if (
        this.persistence &&
        sessionId &&
        (options?.eagerPersistUserMessage || hasUserMessageMetadata)
      ) {
        try {
          const now = Date.now();
          this.persistence.messageRepository.create({
            // Reuse the frontend's message id when provided — enables exact
            // client/server deduplication in the WebUI merge step.
            id: options.clientMsgId || generateId(),
            session_id: sessionId,
            role: 'user',
            content: input,
            metadata: hasUserMessageMetadata ? JSON.stringify(userMessageMetadata) : null,
            created_at: now,
          });
          // Bump the counter so persistMessages() at turn end skips this
          // message (which will have been added to agent.state.messages
          // by agent.prompt() with a different internal ID).
          runtime.persistedMessageCount++;
        } catch {
          // Non-fatal — persistMessages() at turn end will persist it
          this.persistence?.logger?.debug(
            { sessionId },
            'Pre-persist user message failed — will be persisted at turn end',
          );
        }
      }

      // Apply skill activation data for this turn, then clear immediately.
      // The reminder only applies to the current message; turnContext persists
      // across turns for the same session.
      let finalInput = runtime.turnContext.effectiveMessage ?? input;
      runtime.turnContext.effectiveMessage = undefined;

      // Vision Bridge: analyze images for text-only models
      // Respects image mode: native_first (default), bridge_only, native_only
      let finalImages = options?.images;
      if (finalImages?.length) {
        const model = agent.state.model as { input?: string[] } | undefined;
        if (model) {
          const modelSupportsImages = Array.isArray(model.input) && model.input.includes('image');

          if (this.imageMode === 'native_only') {
            // Always pass images through natively — skip any bridging
          } else if (this.imageMode === 'bridge_only') {
            // Always bridge — regardless of model capability
            const vb = this.getVisionBridge?.();
            if (vb) {
              const result = await vb.bridge(
                finalInput,
                finalImages,
                model as import('@earendil-works/pi-ai').Model<any>,
                { forceBridge: true },
              );
              finalInput = result.text;
              finalImages = undefined;
            }
          } else {
            // native_first: prefer native, bridge only as fallback for text-only models
            if (modelSupportsImages) {
              // Model supports images natively — pass through directly
            } else {
              // Text-only model — use vision bridge if available
              const vb = this.getVisionBridge?.();
              if (vb) {
                const result = await vb.bridge(
                  finalInput,
                  finalImages,
                  model as import('@earendil-works/pi-ai').Model<any>,
                  { forceBridge: true },
                );
                finalInput = result.text;
                finalImages = undefined;
              }
            }
          }
        }
      }

      throwIfSpeculativeCancelled(options);
      // Run the prompt — Agent.state.messages provides conversation continuity
      // P1 M6: turn-level watchdog — a provider stream or tool that never
      // settles (network hang, provider fault) must not block this session's
      // queue forever. On timeout we abort via the agent's own AbortController
      // (the same chain /stop uses — no duplicate abort mechanism), then give
      // the loop a bounded grace period to unwind and dispatch the failure
      // card before failing the turn.
      await this.runTurnWithTimeout(
        agent,
        finalInput,
        finalImages,
        runtime,
        sessionId,
        options?.guardKind,
        options?.guardElapsedMs,
        options?.guardId,
        options?.guardTitle,
      );
      runtime.turnElapsed = Date.now() - turnStart;

      // v9: Context overflow recovery (pi-style)
      await this._recoverFromOverflow(agent, runtime, sessionId);

      // Persist messages to database (backup, not the source of truth)
      if (this.persistence && sessionId) {
        await this.persistMessages(agent, sessionId, runtime);
        this.maybeSummarize(sessionId).catch((err) => {
          this.persistence?.logger.warn({ err }, 'Background summarization failed');
        });
      }

      // ---- Skill self-evolution feedback loop: completion metrics ----
      try {
        const extracted = this.extractToolCalls(this.currentTurnMessages(runtime));
        const feedbackEntry = activeSkillFeedbackIds.get(sessionId);
        if (feedbackEntry) {
          // success stays null — the user's next message infers satisfaction
          this.getServices?.()?.skillMetricsService?.recordCompletion(
            feedbackEntry.feedbackId,
            null,
            Date.now() - feedbackEntry.startTime,
            extracted.toolCalls,
          );
          // Keep the feedbackId alive for satisfaction inference on the next
          // user message — the "closed loop" half of the feedback cycle.
          this.pendingSatisfaction.set(sessionId, feedbackEntry.feedbackId);
          activeSkillFeedbackIds.delete(sessionId);
        }
        if (this.harness) {
          this.harness.autoApplyMonitor.onActivationComplete(
            runtime.turnContext?.activatedSkillId ?? null,
            (agent as any).state?.agentId || 'default',
            {
              success: true,
              errorCount: extracted.errorCount,
              durationMs: runtime.turnElapsed ?? 0,
            },
          );
        }
      } catch (err) {
        // Non-fatal — best-effort metrics recording must never break the turn
        this.persistence?.logger?.debug(
          { err, sessionId },
          'Skill feedback completion failed — best-effort',
        );
      }

      // ---- Self-Harness: failure detection and optimization ----
      if (this.harness) {
        this.detectAndOptimize(runtime, sessionId, null).catch((err) => {
          this.persistence?.logger.warn({ err }, 'Harness optimization failed');
        });
      }

      return agent;
    } catch (error) {
      runtime.bridge?.stop();
      runtime.auditUnsubscribe?.();
      const speculativeCancelled =
        error instanceof SpeculativeTurnCancelledError || isSpeculativeCancelled(options);
      if (speculativeCancelled) {
        // A speculative turn replaced by its final before it reached the model
        // must not persist a partial user row or log a real turn error.
        runtime.userMessageMetadata = undefined;
        this.persistence?.logger?.debug(
          { sessionId },
          'Speculative voice turn cancelled before execution',
        );
        throw error;
      }
      // The pre-complete persist only runs on agent_end, so an error mid-turn
      // used to lose the turn's messages as well as the in-memory transcript.
      if (this.persistence && sessionId) {
        try {
          await this.persistMessages(agent, sessionId, runtime);
        } catch (err) {
          this.persistence?.logger?.debug({ err, sessionId }, 'Persist after failed turn skipped');
        }
      }
      // Dropping the runtime rebuilds history from the `messages` table — text
      // only, every tool_use/toolResult pair gone. Keep the live agent unless
      // its transcript ends on a tool call with no result, which the next
      // request would reject the same way.
      if (!this.runtimeIsResumable(agent)) {
        // Same cold-rebuild contract as the sweep/eviction paths: the next
        // execute() replays the transcript from the database, so keep the
        // prefix fingerprint for the fidelity diff and mark the rebuild.
        // Going through disposeRuntime (instead of the bare map delete this
        // used to be) also stops the bridge and audit subscription this path
        // previously left attached to a dead runtime.
        this.disposeRuntime(sessionId, runtime, { coldRebuild: true });
      }
      this.persistence?.logger.error({ err: error }, 'agent execute error');

      // ---- Skill self-evolution feedback loop: failure completion ----
      // Same backfill as the success path; runtime.turnElapsed may not have
      // been updated here, so the duration falls back to Date.now() - turnStart.
      try {
        const extracted = this.extractToolCalls(this.currentTurnMessages(runtime));
        const feedbackEntry = activeSkillFeedbackIds.get(sessionId);
        if (feedbackEntry) {
          this.getServices?.()?.skillMetricsService?.recordCompletion(
            feedbackEntry.feedbackId,
            null,
            Date.now() - feedbackEntry.startTime,
            extracted.toolCalls,
          );
          this.pendingSatisfaction.set(sessionId, feedbackEntry.feedbackId);
          activeSkillFeedbackIds.delete(sessionId);
        }
        if (this.harness) {
          this.harness.autoApplyMonitor.onActivationComplete(
            runtime.turnContext?.activatedSkillId ?? null,
            (agent as any).state?.agentId || 'default',
            {
              success: false,
              errorCount: extracted.errorCount,
              durationMs: Date.now() - turnStart,
            },
          );
        }
      } catch (err) {
        // Non-fatal — best-effort metrics recording must never break the turn
        this.persistence?.logger?.debug(
          { err, sessionId },
          'Skill feedback failure completion failed — best-effort',
        );
      }

      // ---- Self-Harness: detect failure from error ----
      if (this.harness) {
        this.detectAndOptimize(runtime, sessionId, error).catch((err) => {
          this.persistence?.logger.warn({ err }, 'Harness optimization failed');
        });
      }

      throw error;
    } finally {
      // The error path may keep this runtime for the next turn; either way the
      // session is no longer mid-turn and becomes eligible for idle eviction.
      runtime.turnActive = false;
      runtime.lastTouchedAt = Date.now();
      // Nothing drains the steering queue outside the agent loop, so whatever is
      // still in it when the turn ends was never delivered (see dropUndeliveredSteer).
      this.dropUndeliveredSteer(runtime, sessionId);
      // The reflection was rendered into this turn's trailing block only; it must
      // not resurface as the next turn's instruction (see turn-counter.ts). The
      // mid-turn unlock log is deliberately NOT cleared here: the line marks the
      // moment a tool entered the surface, and repeating it on every later turn
      // would claim a re-bill the rebuilt head may no longer have (see
      // cache-head.ts `noteMidTurnUnlocks`).
      if (sessionId) clearPendingReflection(sessionId);
      // A tool-set change that arrived during this turn was skipped by the
      // sweeper; this is the earliest moment its rebuild can be applied.
      this.rearmRuntimeInvalidationIfPending();
    }
  }

  /**
   * Run one agent turn under the P1 M6 turn-level watchdog.
   *
   * On timeout: abort() via the agent's own AbortController (same chain as
   * /stop), then wait a bounded grace period for agent_end to fire — that
   * dispatches the failure card and runs the pre-complete persistMessages
   * callback. A tool stuck in a hung operation may never unwind; in that
   * case the error card is sent explicitly and the turn fails regardless,
   * so the session queue can move on.
   */
  private async runTurnWithTimeout(
    agent: Agent,
    input: string,
    images: ImageContent[] | undefined,
    runtime: NonNullable<ReturnType<typeof this.runtimes.get>>,
    sessionId?: string,
    guardKind?: 'job_result',
    guardElapsedMs?: number,
    guardId?: string,
    guardTitle?: string,
  ): Promise<void> {
    // A system-injected opening message (a job completion wake) is marked so the
    // persister keeps it out of the transcript as a user bubble (§16.3).
    const promptArg = guardKind
      ? {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: input }],
          timestamp: Date.now(),
          ohmyagentGuard: guardKind,
          ...(typeof guardElapsedMs === 'number'
            ? { ohmyagentGuardElapsedMs: guardElapsedMs }
            : {}),
          ...(guardId ? { ohmyagentGuardId: guardId } : {}),
          ...(guardTitle ? { ohmyagentGuardTitle: guardTitle } : {}),
        }
      : input;
    const timeoutMs = this.turnTimeoutMs;
    if (timeoutMs <= 0) {
      await agent.prompt(promptArg as any, images);
      return;
    }

    const turnPromise = agent.prompt(promptArg as any, images);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let resolveTimeout: ((value: boolean) => void) | undefined;

    // Activity-based watchdog: the wall-clock cap applies to *inactivity*
    // rather than the whole turn. Long tool sequences and multi-step research
    // keep the turn alive as long as the agent keeps emitting progress; a
    // genuinely hung provider stream or tool still trips the cap after
    // `timeoutMs` of silence. The listener is synchronous and never throws,
    // so it adds no observable latency to event dispatch.
    //
    // While a tool is executing, the window widens to that tool's declared
    // runtime budget (tool-runtime-budget.ts): a silent 8-minute shell or MCP
    // call is work, not a stall, and must not be aborted at the model-silence
    // size. The window shrinks back as soon as the tool ends.
    const activeToolWindows = new Map<string, number>();
    const currentWindowMs = () => {
      let windowMs = timeoutMs;
      for (const toolWindowMs of activeToolWindows.values()) {
        if (toolWindowMs > windowMs) windowMs = toolWindowMs;
      }
      return windowMs;
    };
    const armTimer = () => {
      if (timedOut) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        resolveTimeout?.(true);
      }, currentWindowMs());
    };
    const ACTIVITY_EVENTS = new Set<AgentEvent['type']>([
      'turn_start',
      'message_start',
      'message_update',
      'message_end',
      'tool_execution_start',
      'tool_execution_end',
      // Progress ticks from long-blocking tools (spawn_agent / plan_and_spawn
      // waiting on child agents). Without this a child that legitimately runs
      // for minutes is indistinguishable from a hung turn: the parent has no
      // other event to report, so the watchdog aborts the very turn the child
      // is working for. See shared/progress-heartbeat.ts.
      'tool_execution_update',
      'turn_end',
      // Retry/fallback progress: silent retry backoffs and model switches
      // must keep the turn alive, otherwise a chain of failing fallback
      // models (each waiting out its request timeout in silence) would trip
      // the watchdog before the chain is exhausted.
      'stream_retry',
    ]);
    const unsubscribeActivity = agent.subscribe((event) => {
      if (!ACTIVITY_EVENTS.has(event.type)) return;
      if (event.type === 'tool_execution_start') {
        activeToolWindows.set(
          event.toolCallId,
          toolSilenceWindowMs(
            agent.state?.tools as RuntimeBudgetedTool[] | undefined,
            event.toolName,
            event.args,
            timeoutMs,
            TURN_SETTLE_GRACE_MS,
          ),
        );
      } else if (event.type === 'tool_execution_end') {
        activeToolWindows.delete(event.toolCallId);
      }
      armTimer();
    });
    try {
      const timeoutPromise = new Promise<boolean>((resolve) => {
        resolveTimeout = resolve;
      });
      armTimer();
      timedOut = await Promise.race([turnPromise.then(() => false), timeoutPromise]);
    } finally {
      unsubscribeActivity();
      if (timer !== undefined) clearTimeout(timer);
    }

    if (!timedOut) return;

    const message = `Agent turn timed out after ${timeoutMs / 1000}s`;
    this.persistence?.logger?.warn(
      { err: new TurnTimeoutError(message), sessionId },
      'Agent turn timed out',
    );
    // Consume any late rejection — the abort path below already handled the outcome.
    turnPromise.catch(() => {});

    agent.abort();
    const settled = await waitForIdleWithTimeout(() => agent.waitForIdle(), TURN_SETTLE_GRACE_MS);
    if (!settled) {
      this.persistence?.logger?.warn(
        { sessionId },
        'Agent did not settle within grace period after turn timeout — abandoning wait (agent may be stuck in a hung tool)',
      );
      // agent_end will never fire — deliver the error card ourselves.
      try {
        await runtime.turnContext.replyDispatcher?.onError(
          new Error(buildFriendlyErrorMessage(message)),
        );
      } catch {
        // Best-effort — the turn is already failing.
      }
    }
    throw new TurnTimeoutError(message);
  }

  /**
   * Abort the current agent execution, if any.
   *
   * Waits for the agent to become idle before returning so that the
   * pre-complete callback (persistMessages) has finished. This ensures
   * that messages from the aborted turn are in the database before
   * any caller (e.g. /stop handler) persists follow-up messages —
   * preserving correct chronological order.
   */
  async abort(sessionId?: string): Promise<void> {
    const settle = async (
      runtime: NonNullable<ReturnType<typeof this.runtimes.get>>,
      sessionKey?: string,
    ): Promise<void> => {
      // P1 M6: bounded settle — a hung tool may never unwind, so /stop must
      // not hang the command handler (and with it the session queue).
      const settled = await waitForIdleWithTimeout(
        () => runtime.agent.waitForIdle(),
        TURN_SETTLE_GRACE_MS,
      );
      if (!settled) {
        this.persistence?.logger?.warn(
          { sessionId: sessionKey },
          'Agent did not settle within grace period during abort — abandoning wait',
        );
      }
    };

    if (sessionId) {
      const runtime = this.runtimes.get(sessionId);
      if (!runtime) return;
      runtime.agent.abort();
      // waitForIdle resolves after all agent_end listeners (including
      // the pre-complete persistMessages callback) have settled.
      await settle(runtime, sessionId);
      return;
    }

    for (const runtime of this.runtimes.values()) {
      runtime.agent.abort();
    }
    // Wait for all runtimes to settle
    await Promise.allSettled(Array.from(this.runtimes.values()).map((r) => settle(r)));
  }

  /**
   * Reject all pending approval requests for a given session.
   * Called by /stop before aborting the agent, and by steer() to clear
   * approvals when a new message supersedes the current turn.
   */
  rejectPendingApprovals(sessionId: string, reason?: 'stopped_by_user' | 'steered'): number {
    return this.factory.rejectPendingApprovals(sessionId, reason);
  }

  /**
   * Resolve the first (oldest) pending approval for a session.
   * Called by slash commands (/approve, /deny) in channels without
   * interactive approval UI (e.g. WeChat).
   * Returns false if no pending approvals exist for the session.
   */
  resolveFirstPendingApproval(sessionId: string, decision: string): boolean {
    return this.factory.resolveFirstPendingApproval(
      sessionId,
      decision as import('../app/types.js').ApprovalDecisionType,
    );
  }

  /**
   * Resolve ALL pending approvals for a session with the given decision.
   * Called by /approve session and /approve always.
   * Returns the number of approvals resolved.
   */
  resolveAllPendingApprovals(sessionId: string, decision: string): number {
    return this.factory.resolveAllPendingApprovals(
      sessionId,
      decision as import('../app/types.js').ApprovalDecisionType,
    );
  }

  /**
   * Resolve a pending approval request by its ID.
   * Called by channel callback handlers (inline keyboards, card actions).
   * Returns true if the request was found and resolved, false if it was
   * already handled (duplicate callback).
   */
  resolveApproval(requestId: string, decision: string): boolean {
    return this.factory.resolveApproval(
      requestId,
      decision as import('../app/types.js').ApprovalDecisionType,
    );
  }

  /**
   * Resolve a pending user question with the given answer.
   * Returns false if the request was already handled (duplicate callback).
   */
  resolveUserQuestion(requestId: string, answer: string): boolean {
    return this.factory.resolveUserQuestion(requestId, answer);
  }

  /**
   * Resolve the first pending user question for a session.
   * Returns false if no pending questions exist.
   */
  resolveFirstPendingQuestion(sessionId: string, answer: string): boolean {
    const resolved = this.factory.resolveFirstPendingQuestion(sessionId, answer);
    if (resolved) {
      this.persistence?.logger.info(
        { sessionId },
        'Pending user question resolved via text-message interception',
      );
    }
    return resolved;
  }

  /**
   * Reject all pending user questions for a session.
   * Called when a new message arrives (steer) or the agent is stopped.
   */
  rejectPendingQuestions(sessionId: string): number {
    return this.factory.rejectPendingQuestions(sessionId);
  }

  setSessionAgentId(sessionId: string, agentId: string): void {
    this.sessionAgentMap.delete(sessionId);
    this.sessionAgentMap.set(sessionId, agentId);
    this.boundSessionEntries();
    setSessionAgent(sessionId, agentId);
  }

  clearSessionAgentId(sessionId: string): void {
    this.sessionAgentMap.delete(sessionId);
    clearSessionAgent(sessionId);
    this.composerHydrated.add(sessionId);
    this.persistComposer(sessionId, { agentId: null });
  }

  getSessionAgentId(sessionId: string): string | undefined {
    this.hydrateComposer(sessionId);
    return this.sessionAgentMap.get(sessionId);
  }

  // ── Session-pinned chat-input selectors (agent / model / reasoning level) ──
  // Applied per request by the chat route; null payloads clear the pin so the
  // session falls back to the configured chain (model cfg > global default).
  // Pins are cached here for the process and written through to
  // `sessions.metadata.composer`, so a wake that the boot recovery starts before
  // anyone reopens the tab still runs on the operator's choice.

  /**
   * Load a session's persisted pins into the caches once.
   *
   * Called from each getter: a turn that needs the model is exactly the turn
   * that must not silently run on the default because the operator's pick was
   * made on a previous process.
   */
  private hydrateComposer(sessionId: string): void {
    if (this.composerHydrated.has(sessionId)) return;
    this.composerHydrated.add(sessionId);
    try {
      const saved = this.persistence?.sessionRepository.getComposer(sessionId);
      if (saved?.model && !this.sessionModelMap.has(sessionId)) {
        this.sessionModelMap.set(sessionId, saved.model);
      }
      if (saved?.reasoningLevel && !this.sessionReasoningLevelMap.has(sessionId)) {
        this.sessionReasoningLevelMap.set(sessionId, saved.reasoningLevel);
      }
      if (saved?.agentId && !this.sessionAgentMap.has(sessionId)) {
        this.sessionAgentMap.set(sessionId, saved.agentId);
      }
    } catch {
      /* A pin is a preference: an unreadable row must not fail the turn. */
    }
    if (this.composerHydrated.size > MAX_SESSION_ENTRIES) {
      for (const id of this.composerHydrated) {
        if (this.composerHydrated.size <= MAX_SESSION_ENTRIES) break;
        this.composerHydrated.delete(id);
      }
    }
    this.boundSessionEntries();
  }

  /**
   * Write a pin change through to the session row.
   *
   * Never throws: the in-memory pin is what this process uses, and a failed
   * write means "forgotten at the next restart", not "this turn fails".
   */
  private persistComposer(
    sessionId: string,
    patch: { agentId?: string | null; model?: string | null; reasoningLevel?: string | null },
  ): void {
    try {
      this.persistence?.sessionRepository.patchComposer(sessionId, patch);
    } catch (err: unknown) {
      this.persistence?.logger?.warn(
        { err, sessionId },
        '[agent] could not persist chat-input pin — it will not survive a restart',
      );
    }
  }

  setSessionModel(sessionId: string, modelRef: string): void {
    this.sessionModelMap.delete(sessionId);
    this.sessionModelMap.set(sessionId, modelRef);
    this.composerHydrated.add(sessionId);
    this.persistComposer(sessionId, { model: modelRef });
    this.boundSessionEntries();
  }

  clearSessionModel(sessionId: string): void {
    this.sessionModelMap.delete(sessionId);
    this.composerHydrated.add(sessionId);
    this.persistComposer(sessionId, { model: null });
  }

  getSessionModel(sessionId: string): string | undefined {
    this.hydrateComposer(sessionId);
    return this.sessionModelMap.get(sessionId);
  }

  setSessionReasoningLevel(sessionId: string, level: string): void {
    this.sessionReasoningLevelMap.delete(sessionId);
    this.sessionReasoningLevelMap.set(sessionId, level);
    this.composerHydrated.add(sessionId);
    this.persistComposer(sessionId, { reasoningLevel: level });
    this.boundSessionEntries();
  }

  clearSessionReasoningLevel(sessionId: string): void {
    this.sessionReasoningLevelMap.delete(sessionId);
    this.composerHydrated.add(sessionId);
    this.persistComposer(sessionId, { reasoningLevel: null });
  }

  getSessionReasoningLevel(sessionId: string): string | undefined {
    this.hydrateComposer(sessionId);
    return this.sessionReasoningLevelMap.get(sessionId);
  }

  /**
   * Whether a client-facing dispatcher may take over the running turn.
   *
   * True only when the session has a live turn AND nothing is currently
   * rendering it: the wake turn a finished background job runs (and any other
   * `silenceReply` turn) streams through a silent dispatcher, so attaching an
   * SSE dispatcher steals nothing from another client. A turn already owned by
   * a visible stream answers false and keeps its dispatcher.
   */
  canAttachDispatcher(sessionId: string): boolean {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime?.turnActive) return false;
    return isSilentDispatcher(runtime.turnContext.replyDispatcher);
  }

  /**
   * Attach a client-facing dispatcher to the running turn (see
   * {@link canAttachDispatcher}). The EventBridge is re-targeted, not rebuilt:
   * its pre-complete persist callback belongs to this turn and must survive,
   * and the run's phase/round state is what the new dispatcher continues from.
   *
   * The caller owns the dispatcher's transport (the WebUI steer SSE) and is
   * expected to steer the message that made it attach.
   */
  async attachDispatcher(sessionId: string, dispatcher: ReplyDispatcher): Promise<boolean> {
    const runtime = this.runtimes.get(sessionId);
    // No bridge means no live run to re-target: attaching would only leave
    // turnContext pointing at a dispatcher nothing streams through.
    if (
      !runtime?.turnActive ||
      !runtime.bridge ||
      !isSilentDispatcher(runtime.turnContext.replyDispatcher)
    ) {
      return false;
    }
    runtime.turnContext.replyDispatcher = dispatcher;
    runtime.bridge.setDispatcher(dispatcher);
    // The persister reads these off the runtime at agent_end; the attached
    // dispatcher is now the one accumulating the turn's trace and footer. Only
    // overwrite what the dispatcher actually carries: a dispatcher without a
    // trace must not erase the one the turn already accumulated.
    const dispatcherAny = dispatcher as unknown as Record<string, unknown>;
    if (dispatcherAny.turnTrace) {
      runtime.turnTrace = dispatcherAny.turnTrace as typeof runtime.turnTrace;
    }
    if (dispatcherAny.footerConfig) {
      runtime.footerConfig = dispatcherAny.footerConfig as FooterConfig;
    }
    if (!runtime.agentName && dispatcherAny.agentName) {
      runtime.agentName = dispatcherAny.agentName as string;
    }
    const stateModel = runtime.agent.state.model;
    if (stateModel?.provider && stateModel.id) {
      dispatcher.setModel?.(`${stateModel.provider}/${stateModel.id}`);
    }
    const reasoning = getTurnReasoning(runtime.agent);
    if (reasoning) dispatcher.setReasoningStrength?.(reasoning);
    const agentId = this.sessionAgentMap.get(sessionId);
    const agentName = agentId ? this.getServices?.()?.agentManager?.get(agentId)?.name : undefined;
    if (agentName) dispatcher.setAgentName?.(agentName);
    try {
      await dispatcher.onStart?.();
    } catch (err) {
      this.persistence?.logger?.warn({ err, sessionId }, 'attachDispatcher: onStart failed');
    }
    this.persistence?.logger?.info({ sessionId }, 'client dispatcher attached to the running turn');
    return true;
  }

  /**
   * Queue a steering message for mid-execution course correction.
   *
   * Everything typed since the last round boundary is queued as ONE merged
   * message: a second steer that arrives while the first is still waiting JOINS
   * it instead of replacing it. The queue used to be cleared on every steer,
   * which silently dropped the earlier text when two followed quickly — the
   * model then answered only the last one and the user had a question with no
   * reply and no explanation.
   *
   * Pending approvals are auto-rejected. Order matters: the message MUST be in
   * the queue BEFORE the approvals resolve, so the agent loop finds it when it
   * resumes.
   *
   * `clientMsgId` is the WebUI's own bubble id for this message. The turn-end
   * persist writes the row under it, so the local echo the client rendered
   * dedupes by exact id against the persisted copy instead of lingering as a
   * second bubble of the same message.
   */
  steer(
    sessionId: string,
    message: string,
    clientMsgId?: string,
    metadata?: Record<string, unknown>,
  ): boolean {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return false;
    // Nothing else feeds the steering queue, so `hasQueuedMessages()` answers
    // "is the previous steer still waiting for its round boundary?". The check
    // and the re-queue below are synchronous, and pi-mono drains the queue
    // from an async continuation, so no delivery can slip in between them.
    const pending = runtime.pendingSteer;
    const stillQueued = pending !== undefined && runtime.agent.hasQueuedMessages();
    const parts = [
      ...(stillQueued ? pending.parts : []),
      {
        text: message,
        ...(clientMsgId ? { id: clientMsgId } : {}),
        at: Date.now(),
        ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
      },
    ];
    // 1. Exactly one queued steer: the merged text of everything typed so far.
    runtime.agent.clearSteeringQueue();
    // 2. Queue it BEFORE unblocking the agent via reject.
    // `ohmyagentMessageId` rides along on the message object (like the
    // tool-cycle guard's marker) so the persist can reuse the WebUI's id.
    runtime.agent.steer({
      role: 'user',
      content: [{ type: 'text', text: parts.map((part) => part.text).join('\n\n') }],
      // The newest part stamps the message: the boundary a persist splits at is
      // where the user last spoke.
      timestamp: parts[parts.length - 1].at,
      ...(parts.length === 1 && clientMsgId ? { ohmyagentMessageId: clientMsgId } : {}),
      // Marks the row as a steer when it is persisted: the model answers it
      // inside the running turn, so the transcript has to say why this message
      // got no reply of its own (see WebUI `chat.steerBadge`).
      ohmyagentSteer: true,
      ...(parts.length === 1 && metadata ? { ohmyagentSteerMetadata: metadata } : {}),
      // A merge keeps the individual messages (text, id, time) on the message,
      // so the transcript can still write one row per message the user actually
      // sent — and the WebUI echoes dedupe by id — while the model read them as
      // the single instruction they were merged into.
      ...(parts.length > 1 ? { ohmyagentSteerParts: parts } : {}),
    } as AgentMessage);
    runtime.pendingSteer = { parts };
    // 3. Now resolve pending approvals — the message is already in the
    //    steering queue, so the agent loop will find it when it resumes
    this.rejectPendingApprovals(sessionId, 'steered');
    // 4. Also reject any pending user questions (ask_user_question tool)
    const rejectedQuestions = this.rejectPendingQuestions(sessionId);
    if (rejectedQuestions > 0) {
      this.persistence?.logger.info(
        { sessionId, rejected: rejectedQuestions },
        'Pending user questions cancelled by steer',
      );
    }
    return true;
  }

  /**
   * Deliver a system-injected notice into a turn that is already running
   * (OhMyAgent).
   *
   * Deliberately not `steer()`: that one exists for a *human* message — it clears
   * the previous steer and rejects pending approvals and user questions, because a
   * person who types while the model waits for them has answered. A job completion
   * (a background job reporting back, §16.3) is not an answer to anything: queueing
   * it straight onto the agent's steering queue lets the model read it at the next
   * round boundary without cancelling an approval the operator is still deciding.
   *
   * Returns false when the session has no live runtime — the caller then runs a
   * turn of its own.
   */
  notifyRunning(
    sessionId: string,
    message: string,
    kind: 'job_result',
    elapsedMs?: number,
    guardId?: string,
    status?: string,
    title?: string,
  ): boolean {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime?.turnActive) return false;
    runtime.agent.steer({
      role: 'user',
      content: [{ type: 'text', text: message }],
      timestamp: Date.now(),
      ohmyagentGuard: kind,
      ...(typeof elapsedMs === 'number' ? { ohmyagentGuardElapsedMs: elapsedMs } : {}),
      ...(guardId ? { ohmyagentGuardId: guardId } : {}),
      ...(status ? { ohmyagentGuardStatus: status } : {}),
      ...(title ? { ohmyagentGuardTitle: title } : {}),
    });
    // Publish the card NOW, not when the model gets around to reading the notice.
    // The steering queue is drained at a round boundary, which can be minutes
    // away while a long tool call runs: batching the notices there is what made
    // the operator see every job finish, then the cards appear one after the
    // other. The notice itself still rides the queue for the model.
    try {
      const text = message.trim();
      runtime.turnContext.replyDispatcher?.onGuardNotice?.({
        id: guardNoticeId(kind, text, guardId),
        kind,
        text,
        ...(typeof elapsedMs === 'number' ? { elapsedMs } : {}),
        ...(status ? { status } : {}),
      });
    } catch {
      /* best-effort: a live note must never fail the job or the turn */
    }
    return true;
  }

  /**
   * Swap the current ReplyDispatcher / EventBridge to a new card.
   * Finalizes the old card (preserving generated content), then creates
   * a fresh dispatcher that will create a new card when streaming starts.
   *
   * Only the card is swapped — the agent keeps running. Callers should
   * follow up with steer() to inject a message into the running agent.
   */
  async swapCard(sessionId: string, replyToMessageId?: string): Promise<boolean> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime || !runtime.turnContext.chatId) return false;

    // Update old dispatcher's model from the agent's actual state model
    // before finalizing the card. Without this, the footer shows the global
    // default model instead of the agent-specific model (swapCard fires
    // before EventBridge.agent_end, which is where setModel normally runs).
    const stateModel = runtime.agent.state.model;
    if (stateModel?.provider && stateModel?.id) {
      try {
        runtime.turnContext.replyDispatcher?.setModel(`${stateModel.provider}/${stateModel.id}`);
      } catch {
        this.persistence?.logger?.debug(
          { sessionId },
          'swapCard: setModel not supported by dispatcher',
        );
      }
    }

    // Finalize old card so generated content is preserved
    try {
      await runtime.turnContext.replyDispatcher?.onComplete();
    } catch {
      this.persistence?.logger?.debug({ sessionId }, 'swapCard: best-effort finalization failed');
    }

    // Stop old EventBridge
    runtime.bridge?.stop();

    // Create new ReplyDispatcher (new card) replying to the given message
    const agentId = this.sessionAgentMap.get(sessionId);
    const dispatcher = this.replyDispatcherFactory(
      runtime.turnContext.chatId,
      replyToMessageId,
      agentId,
      runtime.channel,
    );
    runtime.turnContext.replyDispatcher = dispatcher;

    // Kick off the new card immediately — the agent is already running so
    // there will not be another agent_start event to trigger onStart().
    await dispatcher.onStart();

    // New EventBridge bound to the fresh dispatcher
    runtime.bridge = new EventBridge(dispatcher, this.persistence?.logger);
    runtime.bridge.start(runtime.agent);

    return true;
  }

  /**
   * Register a one-shot callback that fires when the current agent run ends.
   * Used for cleanup (e.g. removing reaction emoji from /steer messages).
   */
  onNextAgentEnd(sessionId: string, callback: () => void): void {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    const unsub = runtime.agent.subscribe((event) => {
      if (event.type === 'agent_end') {
        unsub();
        callback();
      }
    });
  }

  /**
   * Queue a follow-up message that runs on its own card after the agent becomes idle.
   * Does NOT use the agent's internal followUp queue (which would share the current card).
   * Instead waits for idle, sets up a fresh EventBridge, and calls agent.prompt() directly.
   */
  async followUp(sessionId: string, message: string, replyToMessageId?: string): Promise<boolean> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return false;
    const agentId = this.sessionAgentMap.get(sessionId);
    // fire-and-forget by design (the caller gets `true` as soon as the run is
    // queued), so the rejection must be swallowed here — an unhandled one
    // exits the process.
    this.runOnIdleCard(runtime, message, replyToMessageId, agentId, sessionId).catch((err) => {
      this.persistence?.logger?.warn({ err, sessionId }, 'followUp run failed');
    });
    return true;
  }

  private async runOnIdleCard(
    runtime: NonNullable<ReturnType<typeof this.runtimes.get>>,
    message: string,
    replyToMessageId?: string,
    agentId?: string,
    sessionId?: string,
  ): Promise<void> {
    // P1 M6: bounded settle — a hung turn must not hang /btw dispatch either.
    const settled = await waitForIdleWithTimeout(
      () => runtime.agent.waitForIdle(),
      TURN_SETTLE_GRACE_MS,
    );
    if (!settled) {
      this.persistence?.logger?.warn(
        { sessionId },
        'waitForIdle did not settle within grace period in followUp — abandoning',
      );
      return;
    }
    runtime.bridge?.stop();
    const dispatcher = runtime.turnContext.replyDispatcherFactory
      ? runtime.turnContext.replyDispatcherFactory()
      : this.replyDispatcherFactory(
          runtime.turnContext.chatId ?? '',
          replyToMessageId,
          agentId,
          runtime.channel,
        );
    runtime.turnContext.replyDispatcher = dispatcher;
    runtime.bridge = new EventBridge(dispatcher, this.persistence?.logger);
    runtime.bridge.start(runtime.agent);
    runtime.turnActive = true;
    runtime.lastTouchedAt = Date.now();
    // This idle-card run is a turn of its own: without a fresh boundary the
    // episodic provider would keep excluding everything since the *previous*
    // turn began, silently hiding the exchange just finished.
    runtime.turnContext.turnStartedAt = runtime.lastTouchedAt;
    runtime.turnContext.voiceMode = false;
    runtime.agent
      .prompt(message)
      .catch(() => {
        this.persistence?.logger?.debug({ sessionId }, 'followUp prompt completed with error');
      })
      .finally(() => {
        runtime.turnActive = false;
        runtime.lastTouchedAt = Date.now();
        this.dropUndeliveredSteer(runtime, sessionId);
        if (sessionId) clearPendingReflection(sessionId);
        this.rearmRuntimeInvalidationIfPending();
      });
  }

  /**
   * Drop a steer that was queued but never delivered, at the end of a run.
   *
   * Nothing drains the steering queue outside the agent loop, so a message still
   * sitting in it when the run ends — a steer typed a moment before /stop, an
   * abort, a watchdog timeout — would resurface as the first message of the NEXT
   * run: out of context, out of the blue, answered as if the user had just typed
   * it. A steer is course correction for the turn it was typed into, so it dies
   * with that turn. The transcript keeps only what the model actually saw: the
   * turn-end persist runs after this and no longer finds the message, and the
   * WebUI drops the echo that was never persisted (see chat-stream-store's
   * `pruneAfterRefetch`).
   */
  private dropUndeliveredSteer(
    runtime: NonNullable<ReturnType<typeof this.runtimes.get>>,
    sessionId?: string,
  ): void {
    if (!runtime.pendingSteer) return;
    // Still in the queue means it was never drained; an empty queue means the
    // loop delivered it and the record is just the newest arrival's leftovers.
    const undelivered = runtime.agent.hasQueuedMessages();
    runtime.pendingSteer = undefined;
    if (!undelivered) return;
    runtime.agent.clearSteeringQueue();
    this.persistence?.logger?.info(
      { sessionId },
      'Dropped a steer the turn ended before delivering',
    );
  }

  /**
   * Reset the agent state (clear conversation history) for a session.
   * The Agent instance stays alive; only its internal message buffer is cleared.
   */
  reset(sessionId: string): boolean {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return false;
    runtime.agent.reset();
    runtime.persistedMessageCount = 0;
    this.sessionAgentMap.delete(sessionId);
    clearSessionAgent(sessionId);
    // The cleared transcript must not keep feeding the judge's turn state.
    clearTurnContext(sessionId);
    this.clearedSessions.add(sessionId);
    // A cleared conversation has no compressed past either: keeping the stored
    // summary would hand the next cold reload everything the clear just dropped.
    this.persistence?.contextSummaryRepository?.deleteBySession(sessionId);
    return true;
  }

  /**
   * Destroy the runtime for a session so the next execute() creates a fresh Agent.
   * Cleans up bridge, audit subscriptions, and removes the runtime from the map.
   */
  destroyRuntime(sessionId: string): boolean {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return false;
    // /clear, /new: the session is marked cleared and the next execute() does
    // NOT replay history — no cold rebuild to check.
    this.disposeRuntime(sessionId, runtime);
    this.clearedSessions.add(sessionId);
    return true;
  }

  /**
   * Drop cached runtimes so the next turn rebuilds each Agent with the current
   * tool set (design §7.0 / §13.9).
   *
   * Called when the MCP tool set changes (`onToolsChanged`: a server connected,
   * disconnected or sent `tools/list_changed`). Debounced, because one server
   * connecting registers N tools and rebuilding the runtime N times is waste.
   * A runtime that is mid-turn is left alone — invalidation lands on the turn
   * after it — and unlike {@link destroyRuntime} the session is NOT marked
   * cleared, so the next turn reloads its history from the database.
   */
  invalidateRuntimes(): void {
    if (this.runtimeInvalidationTimer !== undefined) {
      clearTimeout(this.runtimeInvalidationTimer);
    }

    this.runtimeInvalidationTimer = setTimeout(() => {
      this.runtimeInvalidationTimer = undefined;
      this.sweepInvalidRuntimes();
    }, MCP_RUNTIME_INVALIDATE_DEBOUNCE_MS);

    // A deferred tool-set refresh must never keep the process alive.
    this.runtimeInvalidationTimer.unref?.();
  }

  /**
   * Drop every idle runtime, and remember that a busy one still owes a rebuild.
   *
   * The busy runtime is skipped because disposing it would tear down the bridge
   * and dispatcher its in-flight turn is streaming through. It is not forgotten:
   * {@link runtimeInvalidationPending} makes the turn-end paths re-arm the
   * debounced sweep, so the rebuild lands on the next turn (as documented).
   */
  private sweepInvalidRuntimes(): void {
    let invalidated = 0;
    let skipped = 0;
    for (const [sessionId, runtime] of [...this.runtimes]) {
      if (runtime.turnActive || (runtime.agent.state?.isStreaming ?? false)) {
        skipped += 1;
        continue;
      }
      // Swept runtimes are NOT marked cleared: the next execute() replays the
      // transcript from the database, so the disposal is a cold rebuild.
      this.disposeRuntime(sessionId, runtime, { coldRebuild: true });
      invalidated += 1;
    }

    this.runtimeInvalidationPending = skipped > 0;

    if (invalidated > 0) {
      this.persistence?.logger?.info(
        { invalidated },
        'MCP tool set changed — cached agent runtimes invalidated',
      );
    }
    if (skipped > 0) {
      this.persistence?.logger?.debug(
        { skipped },
        'MCP tool set changed — mid-turn runtimes deferred until their turn ends',
      );
    }
  }

  /**
   * Re-arm the debounced sweep when the last one skipped a busy runtime.
   * Called from every place that clears `turnActive` (execute's `finally` and
   * the follow-up card's `finally`), which is the only moment a skipped runtime
   * becomes disposable.
   */
  private rearmRuntimeInvalidationIfPending(): void {
    if (this.runtimeInvalidationPending) {
      this.invalidateRuntimes();
    }
  }

  /**
   * Wait for the MCP manager's initial connect pass, capped at
   * {@link MCP_READY_TIMEOUT_MS}. No manager (MCP off) resolves immediately.
   */
  /**
   * Turn-start judged skills disclosure.
   *
   * Never throws and never rejects: a judge failure is not a reason for a turn
   * to fail, so every error comes back as `undefined` (current behavior stands).
   */
  private async judgeTurnSkills(
    input: string,
    sessionId: string,
    options?: AgentServiceOptions,
  ): Promise<string[] | undefined> {
    const judgeEngine = this.getServices?.()?.judge;
    if (!judgeEngine) return undefined;
    try {
      setTurnTaskHint(sessionId, input.slice(0, 200));
      const skillRegistryForJudge = this.getServices?.()?.skillRegistry;
      const resolvedCandidates =
        skillRegistryForJudge && judgeEngine.modeFor(SKILLS_DISCLOSURE_POINT_ID) !== 'off'
          ? skillRegistryForJudge.resolve(input)
          : [];
      const disclosure = await judgeSkillsDisclosure({
        engine: judgeEngine,
        message: input,
        resolved: resolvedCandidates,
        explicitToolsActive: Array.isArray(options?.tools) && options.tools.length > 0,
        sessionId,
      });
      return disclosure.allowIds;
    } catch (err) {
      this.persistence?.logger?.debug(
        { err, sessionId },
        'Judge turn-start hooks failed — current behavior stands',
      );
      return undefined;
    }
  }

  private waitForMcpReady(): Promise<void> {
    this.mcpReadyWait ??= this.runMcpReadyWait();
    return this.mcpReadyWait;
  }

  private async runMcpReadyWait(): Promise<void> {
    const manager = this.getServices?.()?.mcpManager;
    if (!manager) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        manager.ready().catch((err: unknown) => {
          // `ready()` never rejects by contract; a regression here must not
          // fail the user's turn.
          this.getServices?.()?.logger?.warn({ err }, 'MCP ready() rejected');
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, MCP_READY_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Release the bridge/audit subscription and drop the runtime entry.
   *
   * `coldRebuild` marks the disposals whose next execute() replays the
   * transcript from the database (MCP-invalidate sweep, idle/LRU eviction):
   * the prefix fingerprint is kept (`keepPrefix`) so the rebuilt session's
   * first build is diffed against it as a replay-fidelity check, and the
   * session is marked as a cold rebuild for the transform. A plain disposal
   * (destroyRuntime: /clear, /new) starts from an empty transcript and
   * re-renders the head with nothing to compare against, so all memory is
   * dropped.
   */
  private disposeRuntime(
    sessionId: string,
    runtime: {
      bridge: EventBridge | null;
      auditUnsubscribe?: () => void;
    },
    opts: { coldRebuild?: boolean } = {},
  ): void {
    runtime.bridge?.stop();
    runtime.auditUnsubscribe?.();
    this.runtimes.delete(sessionId);
    if (opts.coldRebuild) {
      // The next turn rebuilds history from the database and re-renders the
      // head; comparing the new head to the evicted runtime's fingerprint
      // would report a head change (or a provider miss) that never happened,
      // but the message-chain prefix is exactly what the replay should
      // reproduce, so it is kept for the fidelity diff.
      forgetHead(sessionId, { keepPrefix: true });
      markColdRebuild(sessionId);
    } else {
      forgetHead(sessionId);
    }
    forgetContextStats(sessionId);
    // Turn-scoped prompt state dies with the runtime: a reflection queued for a
    // request that will never be built, and the unlock log (a rebuild re-renders
    // the head from live config, so the first unlock of the new runtime is a
    // change worth reporting again) — see turn-counter.ts / cache-head.ts.
    clearPendingReflection(sessionId);
    forgetMidTurnUnlocks(sessionId);
  }

  /**
   * Whether a failed turn's live transcript can serve the next request.
   *
   * A turn that dies mid-tool-call leaves an assistant message whose tool calls
   * never got results; providers reject that shape outright and the context
   * trimmer would drop the message anyway, so such a runtime must be rebuilt
   * from the database.
   */
  private runtimeIsResumable(agent: Agent): boolean {
    const messages = agent.state?.messages ?? [];
    const last = messages[messages.length - 1] as { role?: string; content?: unknown } | undefined;
    if (!last || last.role !== 'assistant') return true;
    if (!Array.isArray(last.content)) return true;
    return !last.content.some((block) => (block as { type?: string })?.type === 'toolCall');
  }

  /**
   * Bound the cached runtime map: idle-TTL sweep first, then LRU eviction
   * down to MAX_CACHED_RUNTIMES.
   *
   * Called opportunistically whenever a new session runtime is created — the
   * only place the map grows — so no background timer is needed. A runtime that
   * is mid-turn (turnActive) or still streaming is never evicted; conversation
   * state lives in the DB and execute() reloads it for a cold session, so
   * eviction costs one DB read rather than lost context.
   */
  private enforceRuntimeBudget(keepSessionId: string): void {
    const now = Date.now();
    const evictable = (
      id: string,
      rt: { lastTouchedAt: number; turnActive: boolean; agent: Agent },
    ) => id !== keepSessionId && !rt.turnActive && !(rt.agent.state?.isStreaming ?? false);

    for (const [id, rt] of [...this.runtimes]) {
      if (now - rt.lastTouchedAt > RUNTIME_IDLE_TTL_MS && evictable(id, rt)) {
        this.evictRuntime(id, 'idle');
      }
    }

    if (this.runtimes.size > MAX_CACHED_RUNTIMES) {
      const byAge = [...this.runtimes.entries()]
        .filter(([id, rt]) => evictable(id, rt))
        .sort((a, b) => a[1].lastTouchedAt - b[1].lastTouchedAt);
      for (const [id] of byAge) {
        if (this.runtimes.size <= MAX_CACHED_RUNTIMES) break;
        this.evictRuntime(id, 'capacity');
      }
    }

    this.boundSessionEntries();
  }

  private evictRuntime(sessionId: string, reason: 'idle' | 'capacity'): void {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    // Eviction is a cold rebuild: the next execute() replays history from the
    // database (never marked cleared).
    this.disposeRuntime(sessionId, runtime, { coldRebuild: true });
    this.persistence?.logger?.debug(
      { sessionId, reason, cached: this.runtimes.size },
      'Agent runtime evicted — history reloads from DB on the next message',
    );
  }

  /**
   * Keep the best-effort per-session bookkeeping collections bounded. These
   * hold small scalars (feedback ids, inferred satisfaction, "skip history
   * load" flags), but nothing removed them for sessions that went quiet —
   * Map/Set iterate in insertion order, so the oldest entries are dropped.
   */
  private boundSessionEntries(): void {
    if (this.clearedSessions.size > MAX_SESSION_ENTRIES) {
      for (const id of this.clearedSessions) {
        if (this.clearedSessions.size <= MAX_SESSION_ENTRIES) break;
        this.clearedSessions.delete(id);
      }
    }
    for (const map of [
      this.pendingSatisfaction as Map<string, unknown>,
      this.sessionSatisfaction as Map<string, unknown>,
      this.sessionAgentMap as Map<string, unknown>,
      this.sessionModelMap as Map<string, unknown>,
      this.sessionReasoningLevelMap as Map<string, unknown>,
    ]) {
      if (map.size <= MAX_SESSION_ENTRIES) continue;
      for (const key of [...map.keys()]) {
        if (map.size <= MAX_SESSION_ENTRIES) break;
        map.delete(key);
      }
    }
  }

  /**
   * Whether an agent is currently executing a prompt.
   */
  /**
   * True while a turn owns this session — the signal a caller that must not start
   * a second turn needs.
   *
   * Not `isRunning()`: that one reports `agent.state.isStreaming`, which is false
   * while a tool executes and while the loop is parked on an approval. A completion
   * push arrives exactly in those windows (the dispatching turn is inside
   * `worker_run`/`shell` when its job settles), so a waker asking `isRunning()`
   * concludes "idle", calls `execute()`, and gets `SessionBusyError` — the notice
   * is then dropped instead of steered into the turn that is waiting for it.
   */
  isTurnActive(sessionId: string): boolean {
    return this.runtimes.get(sessionId)?.turnActive ?? false;
  }

  /**
   * Roll back state appended by an aborted speculative voice turn.
   *
   * The caller has already aborted the turn and removed its speculative rows
   * from the message store; restoring the pre-turn message baseline keeps the
   * next real turn's context identical to before the speculative attempt.
   */
  discardSpeculativeTurn(sessionId: string): boolean {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return false;
    if (runtime.turnActive || (runtime.agent.state?.isStreaming ?? false)) return false;
    const baseline = runtime.turnBaselineMessages;
    if (baseline) {
      runtime.agent.state.messages = runtime.agent.state.messages.filter((m) => baseline.has(m));
    }
    runtime.persistedMessageCount = runtime.agent.state.messages.filter(
      (m) => m.role === 'user' || m.role === 'assistant',
    ).length;
    runtime.bridge?.stop();
    runtime.bridge = null;
    runtime.auditUnsubscribe?.();
    runtime.auditUnsubscribe = undefined;
    runtime.turnMessageBaseline = undefined;
    runtime.turnBaselineMessages = undefined;
    runtime.userMessageMetadata = undefined;
    runtime.pendingSteer = undefined;
    runtime.turnContext.voiceMode = false;
    return true;
  }

  isRunning(sessionId?: string): boolean {
    if (sessionId) {
      return this.runtimes.get(sessionId)?.agent.state?.isStreaming ?? false;
    }
    return Array.from(this.runtimes.values()).some(
      (runtime) => runtime.agent.state?.isStreaming ?? false,
    );
  }

  /**
   * Persist agent messages to the database.
   */
  private async persistMessages(
    agent: Agent,
    sessionKey: string,
    runtime: {
      persistedMessageCount: number;
      turnElapsed?: number;
      turnStartedAt?: number;
      lastRowBoundaryAt?: number;
      footerConfig?: FooterConfig;
      agentName?: string;
      /** Channel + transport chat handle captured when the turn started. The
       *  persistence fallback below can create the session row before the
       *  turn-start ensureSession did (e.g. after a runtime eviction), so it
       *  needs the same identity to stamp the channel columns. */
      channel?: string;
      turnContext: { chatId?: string };
      userMessageMetadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    const { messageRepository, logger } = this.persistence!;
    await persistMessages({
      agent,
      sessionKey,
      runtime,
      messageRepository,
      logger,
      ensureSession: (key) =>
        this.ensureSession(key, {
          channel: runtime.channel,
          chatId: runtime.turnContext.chatId,
        }),
    });
  }

  /**
   * Auto-generate a session title from the first user message, reusing the
   * conversation's own model. Fire-and-forget; skips when the session already
   * has a real title (placeholder-only sessions get titled from their FIRST
   * user message so pre-upgrade "New Chat/新对话" rows also improve).
   */
  private maybeAutoTitle(sessionKey: string, input: string, agent: Agent): void {
    if (sessionKey === 'default') return;
    if (this.pendingTitles.has(sessionKey)) return;
    const { sessionRepository, messageRepository, logger } = this.persistence!;

    const session = sessionRepository.findById(sessionKey);
    if (!session) return;
    const metadata = parseSessionMetadata(session.metadata);
    if (!isPlaceholderTitle(typeof metadata.title === 'string' ? metadata.title : undefined)) {
      return;
    }

    this.pendingTitles.add(sessionKey);
    void (async () => {
      try {
        // Fresh session → title from this message. Older placeholder sessions
        // → title from their first user message instead.
        let source = input;
        const earliest = messageRepository.findBySessionId(sessionKey, 50);
        if (earliest.length > 0) {
          const firstUser = earliest.find((m) => m.role === 'user');
          if (!firstUser) return; // No user message persisted — nothing to title from
          source = firstUser.content;
        }

        // Resolve the provider API key the same way the agent loop does
        // (agent.getApiKey covers custom providers → provider_keys → piAi
        // apiKey). The compat completeSimple() used by generateSessionTitle
        // only auto-injects keys for well-known env vars, so custom providers
        // (e.g. agnes) would otherwise fail and silently fall back to the
        // user's first message as the title.
        const state = agent.state as {
          model?: { provider?: string; id?: string; apiKey?: string };
        };
        const model = state.model;
        let apiKey: string | undefined = model?.apiKey;
        if (model?.provider && agent.getApiKey) {
          const resolved = await agent.getApiKey(model.provider);
          if (resolved) apiKey = resolved;
        }

        // Build the fallback chain (global fallback_models). The main agent
        // loop fail-swaps to these models, so without them here a broken
        // primary model silently degrades the title to the raw first message.
        const fallbackModels: TitleModelCandidate[] = [];
        for (const ref of this.getServices?.()?.config?.fallbackModels ?? []) {
          const slashIdx = ref.indexOf('/');
          if (slashIdx <= 0) continue;
          const provider = ref.slice(0, slashIdx);
          const id = ref.slice(slashIdx + 1);
          if (model?.provider === provider && model?.id === id) continue; // primary already tried
          try {
            const fb = getModel(provider, id) as unknown as
              (Record<string, unknown> & { apiKey?: string }) | undefined;
            if (!fb) continue;
            const fbKey =
              (fb as { apiKey?: string }).apiKey ??
              (agent.getApiKey ? await agent.getApiKey(provider) : undefined);
            fallbackModels.push({ model: fb, apiKey: fbKey });
          } catch {
            // Unknown model ref — skip it
          }
        }

        const title = await generateSessionTitle({
          model,
          message: source,
          apiKey,
          fallbackModels,
          logger,
        });
        if (!title) return;

        // Re-check before writing: a manual rename that landed while the LLM
        // was running must never be overwritten.
        const current = sessionRepository.findById(sessionKey);
        if (!current) return;
        const currentMeta = parseSessionMetadata(current.metadata);
        if (
          !isPlaceholderTitle(typeof currentMeta.title === 'string' ? currentMeta.title : undefined)
        ) {
          return;
        }

        sessionRepository.update(sessionKey, {
          metadata: JSON.stringify({ ...currentMeta, title }),
        });
        // Mirror the title into its own column (v9) — the inbox lists sessions
        // without parsing metadata per row. metadata.title stays authoritative
        // for rows written by older releases.
        sessionRepository.setTitle(sessionKey, title);
        logger.info({ sessionKey, title }, 'Session title auto-generated');
      } catch (err) {
        logger.debug({ err, sessionKey }, 'Session title generation skipped');
      } finally {
        this.pendingTitles.delete(sessionKey);
      }
    })();
  }

  /**
   * Trigger summarization when the session accumulates enough new messages.
   */
  private async maybeSummarize(sessionKey: string): Promise<void> {
    const { messageRepository, episodeRepository, memorySummarizer, logger, summarizeInterval } =
      this.persistence!;
    const interval = summarizeInterval ?? 10;

    const totalMessages = messageRepository.countBySessionId(sessionKey);
    const existingEpisodes = episodeRepository.findBySessionId(sessionKey).length;

    const expectedSummaries = Math.floor(totalMessages / interval);

    if (expectedSummaries > existingEpisodes) {
      logger.info(
        { sessionKey, totalMessages, existingEpisodes, expectedSummaries },
        'Triggering session summarization',
      );
      const runtime = this.runtimes.get(sessionKey);
      const channel = runtime?.channel;
      // Attribute the summary to the same agent the recall side used for this
      // session (TDAM v1.0.2 lesson: resolve per-write at the source rather
      // than mutating shared writer state). Mirrors the metadata-persistence
      // fallback chain used elsewhere in this file:
      // live runtime agent → session-pinned selection → 'default'.
      const runtimeAgentId = (runtime?.agent as unknown as { state?: { agentId?: string } })?.state
        ?.agentId;
      const agentId = runtimeAgentId || this.sessionAgentMap.get(sessionKey) || 'default';
      await memorySummarizer.summarizeSession(sessionKey, { channel, agentId });
    }
  }

  /** v9: Check for context overflow and recover via compression + retry. */
  private async _recoverFromOverflow(
    agent: Agent,
    runtime: NonNullable<ReturnType<typeof this.runtimes.get>>,
    sessionId?: string,
  ): Promise<void> {
    if (!sessionId) return;
    const compressCfg = this.factory.getAutoCompressConfig?.();
    if (!compressCfg) return;
    const logger = this.persistence?.logger;
    if (!logger) return;

    await recoverFromOverflow({
      agent,
      sessionId,
      compressCfg,
      logger,
      // Flush what this turn already produced so the compaction cannot orphan it,
      // then restart the counter at the compacted transcript's end: the kept tail
      // is exactly what the database already holds.
      onBeforeCompact: async () => {
        if (this.persistence) await this.persistMessages(agent, sessionId, runtime);
      },
      onStateRebuilt: (persistableCount) => {
        runtime.persistedMessageCount = persistableCount;
      },
      onRetryPersist: async () => {
        if (this.persistence && sessionId) {
          await this.persistMessages(agent, sessionId, runtime);
        }
      },
    });
  }

  /**
   * Create the session row on first use, then keep its activity timestamp fresh.
   *
   * `chat_id` keeps recording the session key on purpose — approvals and card
   * routing read it as the conversation handle. The channel and the real
   * transport handle live in their own columns (v9) so the IM inbox can group
   * and filter sessions without reinterpreting chat_id.
   */
  private ensureSession(sessionKey: string, options?: { channel?: string; chatId?: string }): void {
    const { sessionRepository } = this.persistence!;
    const channel = options?.channel ?? inferChannel(sessionKey, options?.chatId);
    const existingSession = sessionRepository.findById(sessionKey);
    if (!existingSession) {
      sessionRepository.create({
        id: sessionKey,
        // The slot, not the id: since /new rotates the transcript id
        // (`oc_x~2`, see ConversationSessions), chat_id has to stay the chat
        // handle so the next message can find which transcript is current.
        chat_id: conversationSlot(sessionKey),
        user_id: 'unknown',
        channel,
        external_chat_id: options?.chatId ?? null,
      });
    } else {
      sessionRepository.touch(sessionKey);
      // One-time backfill for rows created before v9 (or before the channel
      // was known). Skipped once the column is set, so it never rewrites.
      if (!existingSession.channel) {
        sessionRepository.setChannelIfMissing(sessionKey, channel, options?.chatId ?? null);
      }
    }
  }

  private subscribeToolRunAudit(
    agent: Agent,
    sessionId: string,
    toolRunRepository: ToolRunRepository,
  ): () => void {
    return subscribeToolRunAudit(agent, sessionId, toolRunRepository);
  }

  /**
   * Run the injection reference check at every assistant turn end.
   *
   * Plan §6 K0 item 3, ②「是否被引用」 covers two lanes. Neither is read back
   * through a tool, so the only evidence a memory or an excerpt was used is the
   * answer itself. The transform returns before the answer exists, which is why
   * this has to be a turn-end reader rather than part of the prompt build.
   *
   * The listener lives on the Agent, so it is registered once per Agent instance
   * and dies with it — every path that builds a new one subscribes next to its
   * audit subscription. It is synchronous and cheap (bounded offers, bounded
   * answer window) and swallows its own errors: a metric must never fail a turn.
   */
  private subscribeInjectionReferences(agent: Agent, sessionId: string): () => void {
    return agent.subscribe((event) => {
      if (event.type !== 'turn_end') return;
      try {
        readInjectionReferences({
          agentId: this.sessionAgentMap.get(sessionId),
          sessionKey: sessionId,
          answerText: extractText((event.message as { content?: unknown } | undefined)?.content),
        });
      } catch (err) {
        this.persistence?.logger?.debug(
          { err, sessionId },
          'Injection reference read failed — metric skipped',
        );
      }
    });
  }

  /**
   * Messages added since the current turn started.
   *
   * Uses the object-identity set captured at turn start instead of a length
   * baseline: mid-turn context compression replaces state.messages with a
   * shorter array, so `slice(baseline)` would return nothing and the turn's
   * tool calls would vanish from completion metrics and harness analysis.
   * Compression keeps the same message object references for the retained
   * tail (only the array and the dropped prefix change), so identity
   * filtering survives it; without compression it matches the slice exactly.
   */
  private currentTurnMessages(
    runtime: NonNullable<ReturnType<typeof this.runtimes.get>>,
  ): unknown[] {
    const baselineMessages = runtime.turnBaselineMessages;
    if (baselineMessages) {
      return runtime.agent.state.messages.filter((m) => !baselineMessages.has(m));
    }
    return runtime.agent.state.messages.slice(runtime.turnMessageBaseline ?? 0);
  }

  /**
   * Extract tool calls (and the error count) from agent state messages.
   * Shared by completion metrics backfill and the harness failure context.
   * Callers slice to `runtime.turnMessageBaseline` to only analyze the
   * current turn — otherwise historical failures get re-analyzed.
   */
  private extractToolCalls(messages: unknown[]): {
    toolCalls: ToolCallRecord[];
    errors: Array<{ toolName: string; message: string; timestamp: number }>;
    errorCount: number;
  } {
    const toolCalls: ToolCallRecord[] = [];
    const errors: Array<{ toolName: string; message: string; timestamp: number }> = [];

    for (const rawMsg of messages) {
      const msg = rawMsg as any;
      if (msg.role !== 'toolResult') continue;
      const contentArr = Array.isArray(msg.content)
        ? msg.content
            .filter((b: any) => b.type === 'text')
            .map((b: any) => b.text || '')
            .join('\n')
        : typeof msg.content === 'string'
          ? msg.content
          : '';
      const isError = msg.isError === true;
      toolCalls.push({
        name: msg.toolName ?? 'unknown',
        args: msg.details ?? {},
        result: contentArr,
        isError,
        errorMessage: isError ? contentArr.slice(0, 200) : undefined,
        timestamp: msg.timestamp ?? Date.now(),
      });
      if (isError) {
        errors.push({
          toolName: msg.toolName ?? 'unknown',
          message: contentArr.slice(0, 200),
          timestamp: msg.timestamp ?? Date.now(),
        });
      }
    }
    return { toolCalls, errors, errorCount: errors.length };
  }

  private async detectAndOptimize(
    runtime: NonNullable<ReturnType<typeof this.runtimes.get>>,
    sessionId: string,
    error: unknown,
  ): Promise<void> {
    const harness = this.harness!;

    // Build FailureContext from runtime state — only the current turn's
    // messages (post-baseline) so historical failures are not re-analyzed.
    const { toolCalls, errors } = this.extractToolCalls(this.currentTurnMessages(runtime));

    // Historical usage stats for the active skill (when metrics are
    // reachable), injected so the diagnosis LLM can reason with data
    // beyond the single failing session.
    const skillId = runtime.turnContext?.activatedSkillId;
    let skillStats: SkillStatsInfo | undefined;
    if (skillId) {
      try {
        const stats = this.getServices?.()?.skillMetricsService?.getStats(skillId);
        if (stats) {
          skillStats = {
            totalActivations: stats.totalActivations,
            successRate: stats.successRate,
            avgDurationMs: stats.avgDurationMs,
            topTools: stats.topTools,
          };
        }
      } catch (statsErr) {
        // Non-fatal — stats are a nice-to-have for the diagnosis LLM
        this.persistence?.logger?.debug(
          { err: statsErr, sessionId },
          'skillStats lookup failed — best-effort',
        );
      }
    }

    const failureContext: FailureContext = {
      sessionId,
      skillId,
      skillStats,
      agentId: (runtime.agent as any).state?.agentId || 'default',
      // effectiveMessage carries the user's task with the $skill-id prefix
      // stripped; falls back to the original input.
      taskMessage: runtime.turnContext?.effectiveMessage ?? '',
      toolCalls,
      errors,
      userFeedback: this.sessionSatisfaction.get(sessionId) ?? null,
      durationMs: runtime.turnElapsed ?? 0,
      terminatedEarly: error !== null,
      agentEndReason: error ? 'error' : 'complete',
    };

    // Step 1: Detect failure
    const signal = harness.failureDetector.detect(failureContext);
    if (!signal || !signal.detected) return;

    // Step 2: Check rate limits + cooldown
    if (
      !harness.rateLimiter.canTrigger(
        failureContext.skillId,
        failureContext.agentId,
        signal.pattern,
      )
    )
      return;

    // Step 3: Optimize (async, non-blocking)
    try {
      const proposal = await harness.optimizer.optimize(failureContext);
      if (!proposal) return;

      // Step 4: Evaluate approval policy
      const { action, autoRollback } = harness.approvalPolicy.evaluate(proposal, {
        skillId: failureContext.skillId,
        agentId: failureContext.agentId,
        pattern: signal.pattern,
      });

      // Step 5: Act based on policy
      if (action === 'skip') return;

      if (action === 'auto_apply') {
        // Daily cap on auto-applies — once exhausted, escalate to asking
        // the user instead of silently applying more changes.
        if (!harness.rateLimiter.canAutoApply()) {
          await this.requestHarnessApproval(harness, runtime, proposal, signal);
          return;
        }
        const result = await harness.skillEditor.apply(proposal);
        if (result.success && result.commitHash && autoRollback) {
          harness.autoApplyMonitor.watch(
            proposal.id,
            failureContext.skillId ?? null,
            failureContext.agentId ?? null,
            autoRollback,
            result.commitHash,
          );
          harness.rateLimiter.recordAutoApply();
        }
        return;
      }

      // require_approval: notify via ReplyDispatcher
      await this.requestHarnessApproval(harness, runtime, proposal, signal);
    } catch (optErr) {
      // Optimization failed — log but never throw (non-blocking)
      this.persistence?.logger.warn({ err: optErr }, 'Harness optimization step failed');
    }
  }

  /** Present a proposal for user approval and apply it on approval / edit. */
  private async requestHarnessApproval(
    harness: NonNullable<AgentService['harness']>,
    runtime: NonNullable<ReturnType<typeof this.runtimes.get>>,
    proposal: ImprovementProposal,
    signal: FailureSignal,
  ): Promise<void> {
    const dispatcher = runtime.turnContext.replyDispatcher;
    if (!dispatcher?.requestHarnessApproval) {
      this.persistence?.logger.warn(
        { proposalId: proposal.id },
        'Harness proposal requires approval but channel does not support it — skipping',
      );
      return;
    }

    const interaction = {
      id: proposal.id,
      type: 'harness_improvement' as const,
      title: proposal.title,
      failureSummary: signal.reason,
      detail: proposal.summary,
      diff: proposal.diff,
      impact: {
        scope: proposal.affectedScope,
        riskLevel: proposal.regressionRisk,
        expectedEffect: proposal.expectedEffect,
      },
      actions: [
        { id: 'approve', label: i18n.t('harness:actions.approveApply'), style: 'primary' as const },
        {
          id: 'edit',
          label: i18n.t('harness:actions.editApply'),
          style: 'default' as const,
          inputField: {
            placeholder: i18n.t('harness:actions.editPlaceholder'),
            multiline: true,
            defaultValue: proposal.diff.after,
          },
        },
        { id: 'reject', label: i18n.t('harness:actions.reject'), style: 'danger' as const },
        { id: 'dismiss', label: i18n.t('harness:actions.ignore'), style: 'default' as const },
      ],
    };

    const result = await dispatcher.requestHarnessApproval(interaction, 120_000);

    if (result.decision === 'approve') {
      await harness.skillEditor.apply(proposal);
    } else if (result.decision === 'edit') {
      // Apply the user's edited version when provided; fall back to the
      // original diff for channels that only signal "edit" without a value.
      const editedProposal =
        typeof result.editedValue === 'string' && result.editedValue.length > 0
          ? { ...proposal, diff: { ...proposal.diff, after: result.editedValue } }
          : proposal;
      await harness.skillEditor.apply(editedProposal);
    }
  }
}
