/**
 * Session-scoped chat stream store.
 *
 * The stream does not belong to a component: everything a turn streams —
 * assistant draft text, tool cards, approval cards, the "thinking" indicator —
 * lives here, keyed by session, for as long as the turn runs. A session switch,
 * a route change (Settings, Inbox) or a dropped transport therefore only stops
 * *rendering* it; the reader keeps consuming, and coming back re-renders the
 * live bubble at its current position instead of a blank placeholder.
 *
 * Recovery has two layers, matching the server's `chat-stream-hub`:
 *   1. In-process: the store owns one SSE reader per session, so no component
 *      lifecycle can abort a running turn.
 *   2. Cross-process (page reload, tab closed/reopened, connection death):
 *      `ensureAttached()` opens `GET /api/projects/:id/chat/stream`, which
 *      answers with a compacted `resume` baseline of the in-flight turn. The
 *      baseline events are replayed through the same reducer as live events,
 *      then the live tail continues on that connection.
 *
 * A wake-up (phone unlocked, app switched back to, bfcache restore) always
 * starts a NEW connection instead of trusting the old one: a suspended page
 * cannot tell whether its socket survived, and on iOS it usually did not. The
 * retry loop behind a dropped connection is unbounded, and a turn the gateway
 * no longer has (`idle`) asks for a history refetch — the same shape
 * deepseek-harness uses to rebuild a connection generation, and what keeps a
 * reply from freezing mid-sentence on a phone.
 */
import { createSSEClient, type SSEEvent } from '../utils/sse-client';
import i18n from '../i18n/config';
import { devLog } from '../utils/logger';
import { CHAT_MEDIA_TOOL_NAMES, isChatMediaUrl } from '../utils/chatMedia';
import { toEpochMs } from '../lib/utils';
import { AssistantTimeline } from './assistant-timeline';
import type {
  Message,
  MessageApproval,
  MessageFile,
  MessageFooter,
  MessageImage,
  MessageSegment,
  ToolCall,
  TraceStep,
  TurnTrace,
  UserQuestion,
} from '../types/session';

const sseClient = createSSEClient();

/** Throttle interval for text_delta → subscriber notification (~20fps). */
const DELTA_FLUSH_INTERVAL_MS = 50;

/**
 * Silence (including the server's 15s keepalive pings) beyond which a stream
 * counts as dead. A healthy connection cannot be silent this long while a turn
 * runs — a backgrounded tab, a suspended mobile WebView and a half-open TCP
 * socket all can, and re-attaching recovers the turn.
 */
const STREAM_IDLE_TIMEOUT_MS = 45_000;

/**
 * Shorter silence bar for an explicit wake-up (phone resumed, PWA restored
 * from bfcache, network regained): the server pings every 15s, so 20s of
 * silence at that moment means the connection did not survive. Re-attaching
 * is cheap and lands on the baseline, so bias toward repairing quickly.
 */
const WAKE_IDLE_TIMEOUT_MS = 20_000;

/**
 * Re-attach backoff ceiling. Retries are UNBOUNDED and widen to this cap
 * (1s, 2s, 4s, 8s, 8s, …) — the shape deepseek-harness uses when it rebuilds a
 * lost connection. A phone that slept through a tunnel hand-off, a suspended
 * PWA or a parked laptop must land back on its turn whenever the page returns,
 * no matter how long that took; a fixed attempt budget silently abandoned the
 * turn after ~30s and left the reply frozen mid-sentence. The loop terminates
 * on its own: an attempt the gateway answers with `idle` ends it.
 */
const RESUME_BACKOFF_MAX_MS = 8_000;

/**
 * How long a page must have been hidden before a wake-up starts a NEW
 * connection generation instead of trusting the old one.
 *
 * A suspended page cannot tell whether its socket survived: iOS freezes the
 * process, the pending stream read never errors, and buffered keepalives can
 * even make the connection look healthy while no event ever arrives again.
 * Waiting for a silence heuristic therefore leaves the reply frozen for the
 * whole window (and a half-open socket may never trip it at all), so bias
 * toward rebuilding — re-attaching costs one request and the gateway answers
 * with the compacted baseline of the same turn. A shorter blip keeps the old
 * heuristic so a desktop tab peek does not reconnect needlessly.
 */
const WAKE_FORCE_REATTACH_MS = 3_000;

/** Coalesces the visibility / pageshow / focus events one wake-up fires. */
const WAKE_EVENT_DEBOUNCE_MS = 800;

/** Period of the shared liveness sweep (see {@link ChatStreamStore.ensureAliveWatcher}). */
const ALIVE_SWEEP_MS = 15_000;

/**
 * True for a re-attach failure that will never succeed: the gateway refused the
 * request itself (unknown project or session, auth, bad params). `408`/`429`
 * are the two 4xx that do mean "try again later".
 */
function isPermanentReattachFailure(message: string): boolean {
  const status = /\b(4\d\d)\b/.exec(message)?.[1];
  if (!status) return false;
  return status !== '408' && status !== '429';
}

/**
 * True when the page is (or may be) visible. A hidden tab throttles its timers
 * to ~1/min, which looks exactly like the drift a suspended page produces —
 * without this guard a background tab would reconnect on every tick.
 */
function pageIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

/** Minimum gap between two cheap "is a turn running?" probes for a session. */
const PROBE_MIN_INTERVAL_MS = 10_000;

/** How long a settled session's stream state is kept while nobody views it. */
const SETTLED_RETENTION_MS = 10 * 60_000;

/**
 * One tool call as the activity strip tracks it.
 *
 * `call` is the SAME object the message's `tool_calls` carry — status and
 * output are mutated in one place. The rest is timing and progress.
 */
export interface ActivityTool {
  call: ToolCall;
  /** Epoch ms the gateway reported the call starting. */
  startedAt: number;
  /** Measured duration, set when the call ended. */
  durationMs?: number;
  /** Newest progress line from `tool_progress` (live only). */
  progress?: string;
}

/**
 * One thing the turn did, in the order it happened.
 *
 * The strip is a timeline, not two lanes: a turn reads "thinking → tool →
 * thinking → tool", and concatenating all reasoning into one block (with all
 * tools listed below it) misreported a model that reasoned *about* a tool
 * result as one that thought once and then ran everything. Consecutive
 * reasoning deltas merge into the entry they continue; one arriving after a
 * tool opens a new entry.
 */
export type ActivityEntry =
  | {
      /**
       * A skill activation is a step of the turn, not a card: it belongs in the
       * timeline between two reasoning runs, in the order it was activated.
       */
      kind: 'skill';
      name: string;
      /** Epoch ms the activation was reported. */
      startedAt: number;
    }
  | {
      kind: 'reasoning';
      /** Epoch ms of the first delta of this run. */
      startedAt: number;
      /** Epoch ms of the newest delta — `lastAt - startedAt` is its duration. */
      lastAt: number;
      text: string;
    }
  | { kind: 'tool'; tool: ActivityTool }
  | {
      /**
       * One judge-kernel decision the turn waited for. A row, not a phase: the
       * phase only explains the silence *while* it runs, the row is what makes
       * the decision reviewable afterwards (and in history).
       */
      kind: 'judge';
      pointId: string;
      /** Policy action that was applied (`allow`, `discard`, `keep-all`…). */
      action?: string;
      /** Judged by the model, or the pre-judge fallback. */
      source?: 'judge' | 'fallback';
      /** Why it fell back (`circuit-open`, `gray-zone`, …). */
      fallbackReason?: string;
      startedAt: number;
      durationMs?: number;
    };

/**
 * What the agent is doing right now, as reported by the server's `phase`
 * events (and rebuilt from them on a re-attach baseline).
 *
 * This is the state the running activity strip renders. It exists because a
 * boolean "thinking" flag could only ever describe the start of a turn: the
 * long silent windows that made a live turn look stopped — between two tool
 * rounds, and while a tool itself ran — had no representation at all.
 */
export interface ChatActivity {
  /** Current phase. `awaiting_user` is client-derived: an approval or question
   *  card is on screen and the turn is paused until it is answered. `judging`
   *  is the judge kernel waiting on its own provider — a blocking call the
   *  model is not making, so it must not be labelled "thinking". */
  phase: 'reasoning' | 'composing' | 'tool' | 'awaiting_user' | 'judging';
  /** LLM round within the turn (1-based, 0 until the server reports one). */
  round: number;
  /** Epoch ms this phase started — the strip's per-phase clock. */
  since: number;
  /** Epoch ms the turn started — the strip's total clock. */
  turnStartedAt: number;
  /** Tool running in the `tool` phase, when the server named one. */
  toolName?: string;
  /** Decision point of the `judging` phase, when the server named one. */
  judgePoint?: string;
  /**
   * What the turn has done so far, oldest first: reasoning runs and tool calls
   * interleaved exactly as they happened. Reasoning is a live-only lane — it is
   * not the answer, it never joins the bubble's content, and it is never
   * persisted.
   */
  entries: ActivityEntry[];
}

export interface ChatStreamSnapshot {
  /** Streaming-only bubbles: assistant drafts, tool cards, approval/question cards. */
  messages: Message[];
  /** A turn is running — the composer steers instead of starting a new turn. */
  sending: boolean;
  /** The gateway accepted the turn but no content has arrived yet. */
  thinking: boolean;
  /** Transient retry/fallback status line (null = hidden). */
  retryStatus: string | null;
  /** A live SSE connection (POST or re-attach) is attached right now. */
  live: boolean;
  /** Live agent activity of the running turn (null when nothing is running). */
  activity: ChatActivity | null;
}

const EMPTY_SNAPSHOT: ChatStreamSnapshot = {
  messages: [],
  sending: false,
  thinking: false,
  retryStatus: null,
  live: false,
  activity: null,
};

/** Parameters of one turn started from the chat input. */
export interface SendTurnParams {
  /** Full message content (text plus any file references). */
  content: string;
  /** Client-generated user message id — reused as the persisted message id. */
  clientMsgId: string;
  /** Local echo bubble shown immediately. */
  userMessage: Message;
  agentId?: string;
  /** "provider/modelId" ref; null = back on the configured defaults. */
  model: string | null;
  reasoningLevel: string | null;
  /** Keep the existing streamed content (slash command sent mid-turn). */
  preserveContent?: boolean;
}

/** Random UUID v4 with a fallback for non-secure contexts. */
function uid(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }
}

/**
 * Duplicate detection between a live streaming bubble and the persisted API
 * snapshot (used when ids differ, e.g. assistant bubbles).
 * Only matches when the persisted copy was created at/after the live bubble
 * started (persist happens at turn end) and contents overlap. Short contents
 * are only matched exactly to avoid false positives like "好" vs "好的…".
 */
function fuzzyDuplicate(m: Message, fetched: Message[]): boolean {
  // Assistant-only: user messages dedupe by exact id (clientMsgId echo).
  // Fuzzy-matching users is risky — two identical short messages sent in
  // quick succession (e.g. "继续") would falsely prune the live copy.
  if (m.role !== 'assistant') return false;
  const t = toEpochMs(m.created_at);
  return fetched.some((f) => {
    if (f.role !== 'assistant' || !f.content) return false;
    const ft = toEpochMs(f.created_at);
    if (Math.abs(ft - t) > 30_000) return false;
    if (ft < t - 2_000) return false;
    if (f.content === m.content) return true;
    const shorter = Math.min(f.content.length, m.content.length);
    if (shorter < 16) return false;
    return f.content.startsWith(m.content) || m.content.startsWith(f.content);
  });
}

/**
 * True when a persisted row already carries one of this bubble's tool calls.
 *
 * Tool-call ids are minted once by the model and stored verbatim on both sides,
 * so a shared id is proof that the fetched row IS this bubble's persisted copy —
 * no content heuristics involved. That matters for a bubble whose own text is
 * empty (a turn that only ran tools): the content-overlap test can never match
 * it, so it used to survive every refetch and re-render its tool cards at the
 * end of the conversation, right after the persisted copy.
 */
function sharesToolCalls(m: Message, fetched: Message[]): boolean {
  if (!m.tool_calls?.length) return false;
  const ids = new Set(m.tool_calls.map((tc) => tc.id).filter(Boolean));
  if (ids.size === 0) return false;
  return fetched.some((f) => f.tool_calls?.some((tc) => tc.id && ids.has(tc.id)));
}

/** True for cards that exist only while streaming and must survive pruning. */
function isStreamOnlyCard(m: Message): boolean {
  if (m.approval) return true;
  return !!m.userQuestion && m.userQuestion.status !== 'answered';
}

/**
 * Prefix of the streaming row a live guard notice occupies.
 *
 * A guard is not a chat row: it is the live half of a trace note the server
 * persists INSIDE the next assistant row. So the live row is keyed by the same
 * id the persisted segment carries (`guard-<id>`), which is what lets a refetch
 * retire it by identity instead of by guessing at its content.
 */
const GUARD_MESSAGE_PREFIX = 'guard-';

/**
 * Tools whose call dispatches a background task.
 *
 * The card is anchored to the call, and the call is visible from its start: a
 * dispatch that waits up to its 30 s grace before returning would otherwise
 * show the card only after the task it started is already over.
 */
const DISPATCH_TOOLS = new Set(['worker_run', 'worker_exec']);

function guardIdOf(m: Message): string | undefined {
  return m.id.startsWith(GUARD_MESSAGE_PREFIX)
    ? m.id.slice(GUARD_MESSAGE_PREFIX.length)
    : undefined;
}

/**
 * True for cards still waiting for the user, which are pinned to the END of the
 * streaming list: they are a pause point, so anything streamed after them would
 * otherwise render below the buttons.
 *
 * A RESOLVED card is not pinned. Once the user answers, the turn continues and
 * the reply that follows has to sit BELOW the card — pinning it to the end made
 * the tail of the answer jump above the decision it happened after.
 */
function isPinnedCard(m: Message): boolean {
  if (m.approval) return !m.approval.status || m.approval.status === 'pending';
  return !!m.userQuestion && m.userQuestion.status !== 'answered';
}

/**
 * A bubble that a pause card (approval / question) ended.
 *
 * It is already published; the record is kept so a tool call that started on it
 * can still flip from `running` to its final status when the tool actually runs
 * — that event arrives only AFTER the approval, i.e. after the bubble closed.
 */
interface ClosedBubble {
  id: string;
  createdAt: string;
  timeline: AssistantTimeline;
  toolCalls: ToolCall[];
}

/**
 * Stream state of one session: the reducer, the transport, and the snapshot
 * React reads. One instance per session, created on demand.
 */
class SessionStream {
  readonly sessionId: string;
  projectId: string;

  /** Streaming-only bubbles (merged exactly like the old ChatView handler). */
  private messages: Message[] = [];

  private sendingFlag = false;
  private thinkingFlag = false;
  private retryStatusValue: string | null = null;
  private liveFlag = false;

  // ── Live activity (the running trace strip) ──
  /** Current phase, round and phase clock, or null while nothing runs. */
  private activity: ChatActivity | null = null;
  /**
   * Ordered activity of the current turn (see {@link ActivityEntry}). Kept
   * apart from the bubble's text accumulator because it is a different lane:
   * text is the answer (persisted), this is the model's working (live only).
   */
  private activityEntries: ActivityEntry[] = [];
  /**
   * The phase a judge call interrupted. Restored when the decision arrives:
   * judging is a detour inside a tool or a round, not a phase the turn moves
   * on from.
   */
  private phaseBeforeJudge?: {
    phase: ChatActivity['phase'];
    round: number;
    since: number;
    toolName?: string;
  };
  /** Epoch ms the current turn started — the strip's total elapsed clock. */
  private turnStartedAt = 0;
  /** Throttles activity-only notifications (reasoning arrives per token). */
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Current turn accumulator (previously ChatInput refs) ──
  private assistantId = '';
  /**
   * Ordered text/tool/skill/media run of the current bubble. Fragment
   * boundaries flush explicitly, so a replayed baseline (no throttled flush
   * between events) produces exactly the same segments as live streaming.
   *
   * A pause card (approval / user question) closes the bubble: the reply that
   * continues after the user answers must be its own message, or it is merged
   * into a bubble stamped BEFORE the card and renders above it.
   */
  private timeline = new AssistantTimeline();
  private assistantCreatedAt = '';
  private toolCalls: ToolCall[] = [];
  /** Bubbles closed by a pause card, oldest first (see {@link ClosedBubble}). */
  private closedBubbles: ClosedBubble[] = [];
  private runningTools = new Map<string, ToolCall>();
  /**
   * A steer was queued during the current run and its turn boundary has not
   * been seen yet (see {@link noteSteer}). The next `turn_start` belongs to the
   * same run, so it must neither restart the strip nor count as a new turn.
   */
  private steerPending = false;
  private approvalMessages = new Map<string, Message>();
  private questionMessages = new Map<string, Message>();
  /**
   * Guard ids a refetch proved persisted (their trace note is in a saved row).
   * A replayed baseline must not resurrect the live card it replaced.
   */
  private settledGuards = new Set<string>();
  /**
   * Jobs already drawn as a task card in this turn.
   *
   * A turn splits into several bubbles (a guard notice closes one and the
   * continuation opens the next), and the same job can be reported in more
   * than one of them - the announcement before the notice, the tool result
   * after it. The set is what keeps one task to one card across that split;
   * it is turn-scoped, so a rerun in the next turn draws its own.
   */
  private drawnJobs = new Set<string>();
  /** Turn nesting count — `done` only stops the spinner on the last one. */
  private activeTurns = 0;

  /** Bubbles whose turn emitted done/error: persisted before the event. */
  private completedBubbles = new Set<string>();
  /**
   * Ids of echoed steer messages. Their absence from a refetch means the gateway
   * never delivered them (the turn ended first) — see {@link pruneAfterRefetch}.
   */
  private steerEchoes = new Set<string>();
  /**
   * The turn request whose POST is in flight, kept so a `SessionBusyError` can
   * be retried as a steer instead of being reported as a dead turn: the UI only
   * starts a new turn when it believes the session is idle, so a busy answer
   * means its view was stale (a wake turn runs the conversation after the
   * stream it was watching ended).
   */
  private lastSend?: SendTurnParams;
  /** One steer retry per turn: a second busy rejection is a real error. */
  private steerRetried = false;
  /** Fresh-turn retries after a steer that found the session already idle. */
  private busyRetries = 0;

  private abort: AbortController | null = null;
  /**
   * Generation of the attached transport. Handlers from a superseded or
   * aborted transport must not touch state: aborting a reader resolves its
   * callbacks a microtask later, which can land after a new turn started.
   */
  private transportGen = 0;
  private deltaTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private gcTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeAttempts = 0;
  /** Last time the server proved the connection is alive (event or ping). */
  private lastActivity = 0;
  /** Timestamp of the last cheap live-turn probe (throttles re-probing). */
  private lastProbeAt = 0;
  /**
   * True while a `resume` baseline is being replayed. A record that holds more
   * than one turn (the first one settled, a steer opened the next) replays its
   * earlier `done`/`error` in the middle of the log — that must update the
   * bubbles without tearing down the transport the replay itself arrived on.
   */
  private replaying = false;
  /** Time the current wake-up check started from — avoids re-attach storms. */
  private lastVisibleCheck = 0;
  /** Time of the last forced rebuild (see {@link reattach}). */
  private lastReattachAt = 0;

  private listeners = new Set<() => void>();
  private turnListeners = new Set<() => void>();

  private revision = 0;
  private messagesRevision = 0;
  private cached: { revision: number; snapshot: ChatStreamSnapshot } | null = null;
  private cachedMessages: Message[] = [];
  private cachedMessagesRevision = -1;

  constructor(sessionId: string, projectId: string) {
    this.sessionId = sessionId;
    this.projectId = projectId;
  }

  // ── Subscription (React) ──

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (this.gcTimer) {
      clearTimeout(this.gcTimer);
      this.gcTimer = null;
    }
    if (this.listeners.size === 1) {
      // Someone is looking again: repair a stream that died while unwatched
      // (backgrounded tab, route away, suspended WebView) so the conversation
      // picks up where the turn actually is.
      if (this.sendingFlag && !this.liveFlag && !this.resumeTimer) this.scheduleResume();
      else this.checkAlive(true);
    }
    return () => {
      this.listeners.delete(listener);
      this.scheduleGc();
    };
  }

  onTurnComplete(listener: () => void): () => void {
    this.turnListeners.add(listener);
    return () => this.turnListeners.delete(listener);
  }

  getSnapshot(): ChatStreamSnapshot {
    if (this.cached && this.cached.revision === this.revision) return this.cached.snapshot;
    if (this.cachedMessagesRevision !== this.messagesRevision) {
      this.cachedMessages = Object.freeze([...this.messages]) as Message[];
      this.cachedMessagesRevision = this.messagesRevision;
    }
    const snapshot: ChatStreamSnapshot = {
      messages: this.cachedMessages,
      sending: this.sendingFlag,
      thinking: this.thinkingFlag,
      retryStatus: this.retryStatusValue,
      live: this.liveFlag,
      activity: this.activity,
    };
    this.cached = { revision: this.revision, snapshot };
    return snapshot;
  }

  isSending(): boolean {
    return this.sendingFlag;
  }

  /** True while a transport is attached or the store still expects events. */
  isBusy(): boolean {
    return this.sendingFlag || this.liveFlag;
  }

  private notify(): void {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  private notifyTurnComplete(): void {
    for (const listener of this.turnListeners) listener();
  }

  private messagesChanged(): void {
    this.messagesRevision += 1;
  }

  // ── Public actions ──

  /** Start a turn: local echo, then the POST SSE stream. */
  send(params: SendTurnParams): void {
    devLog('[chatStream] starting turn', {
      sessionId: this.sessionId.slice(0, 8),
      preview: params.content.slice(0, 40),
    });
    // A new turn supersedes whatever this session's previous stream was.
    this.abortTransport();
    this.clearTimers();
    this.resumeAttempts = 0;
    this.sendingFlag = true;
    this.thinkingFlag = false;
    this.retryStatusValue = null;
    this.steerPending = false;
    this.lastSend = params;
    this.steerRetried = false;
    this.busyRetries = 0;
    this.resetActivity();
    this.lastActivity = Date.now();
    if (!params.preserveContent) {
      // Regular send: the new user message clears the previous turn's bubbles
      // (pending approval/question cards are kept by the merge below).
      this.applyMessages([params.userMessage], true);
    } else {
      this.applyMessages([params.userMessage], false);
    }

    this.lastProbeAt = Date.now();
    this.liveFlag = true;
    this.notify();

    const url = `/api/projects/${this.projectId}/chat`;
    this.openTransport((handlers) =>
      sseClient.start(
        url,
        {
          sessionId: this.sessionId,
          message: params.content,
          clientMsgId: params.clientMsgId,
          agentId: params.agentId,
          // Null (not undefined) signals "user is back on the defaults" — the
          // server clears the session pin. A value pins it to the session.
          model: params.model,
          reasoningLevel: params.reasoningLevel,
        },
        handlers.onEvent,
        handlers.onError,
        handlers.onChunk,
        handlers.onEnd,
      ),
    );
  }

  /**
   * Echo a message that is not carried by the SSE stream itself (steer,
   * slash command routed through /chat/steer).
   */
  echo(messages: Message[], clearPrevious = false): void {
    // Remember which of these were steers: a steer the gateway never delivers
    // (the user stopped the turn first) is never persisted, and the refetch is
    // what tells the two cases apart (see pruneAfterRefetch).
    for (const m of messages) {
      if (m.steer) this.steerEchoes.add(m.id);
    }
    this.applyMessages(messages, clearPrevious);
  }

  /**
   * A steer message was queued while the turn is still running.
   *
   * A steer does not end the turn and does not open one: the gateway delivers
   * it at the next round boundary of the SAME run, and that run's single
   * `done` arrives afterwards (one `agent_start` per run, so no second
   * `turn_start` ever reaches this stream). The live activity strip must
   * therefore survive untouched — clearing it here is what made the card
   * vanish for the rest of the turn and reappear only with the model's next
   * round minutes later, and it also reset the strip's own turn clock.
   *
   * Only the bubble is split, exactly like a pause card does: the reply that
   * follows the steer becomes its own message, stamped after the echoed user
   * message, instead of being merged into a bubble created before it.
   */
  noteSteer(): void {
    // Split the bubble the way a pause card does — the reply that follows the
    // steer belongs below the echoed message — but keep the strip, which
    // describes a run that has not stopped.
    if (this.timeline.isEmpty) this.discardBubble();
    else this.closeBubble();
    this.steerPending = true;
    this.sendingFlag = true;
    this.notify();
  }

  /**
   * Attach to an in-flight turn recorded by the server (page load, woken
   * phone, restored PWA, another tab, network regained).
   *
   * `liveOnly` adds `probe=1`, which makes the server answer `idle` for a turn
   * that already settled instead of replaying it. Cheap re-probes therefore
   * cannot resurrect a finished reply over the fetched history.
   */
  resume(opts: { liveOnly?: boolean } = {}): void {
    if (this.liveFlag) return;
    this.lastProbeAt = Date.now();
    this.liveFlag = true;
    this.notify();

    const url =
      `/api/projects/${this.projectId}/chat/stream` +
      `?sessionId=${encodeURIComponent(this.sessionId)}` +
      (opts.liveOnly ? '&probe=1' : '');
    devLog('[chatStream] attaching to the server baseline', {
      sessionId: this.sessionId.slice(0, 8),
      liveOnly: opts.liveOnly === true,
    });

    this.openTransport((handlers) =>
      sseClient.open(url, handlers.onEvent, handlers.onError, handlers.onChunk, handlers.onEnd),
    );
  }

  /** True when a live-turn probe ran recently enough to skip another one. */
  probeIsFresh(): boolean {
    return Date.now() - this.lastProbeAt < PROBE_MIN_INTERVAL_MS;
  }

  /**
   * Network regained: retry a stalled stream right away instead of waiting out
   * the backoff. Resets the attempt budget — the previous failures were the
   * network's, not the server's.
   */
  retryNow(): void {
    if (!this.sendingFlag || this.liveFlag) return;
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    this.resumeAttempts = 0;
    this.resume();
  }

  /**
   * Prune streaming bubbles the API snapshot superseded. A bubble is dropped
   * only when its persisted copy is known to exist: exact id (user messages
   * share the clientMsgId), a completed turn (persisted before done), or a
   * conservative content overlap for connections lost without a terminal event.
   *
   * The steer echo is the one bubble whose absence is proof: the server persists
   * a steer under that exact id before the turn's `done`, so a steer the refetch
   * does not know was never delivered — the user stopped the turn before its
   * round boundary, and the gateway dropped it with the turn instead of leaking
   * it into the next one. Keeping it would leave a bubble claiming to have been
   * injected into a turn that never saw it.
   */
  pruneAfterRefetch(fetched: Message[]): void {
    const fetchedIds = new Set(fetched.map((m) => m.id));
    // Guard notices are not rows of their own in history: they are segments of
    // the assistant row that followed them. Collect their ids from there, and
    // remember them so a replayed baseline cannot bring the live card back.
    const persistedGuards = new Set<string>();
    for (const m of fetched) {
      for (const seg of m.segments ?? []) {
        // Same key the live notice uses: an explicit id when the notice has an
        // identity (a job), its wording otherwise.
        if (seg.type === 'guard') {
          persistedGuards.add(seg.id ?? `${seg.kind || 'unknown'}\u0000${seg.text || ''}`);
        }
      }
    }
    for (const id of persistedGuards) this.settledGuards.add(id);
    const kept = this.messages.filter((m) => {
      const guardId = guardIdOf(m);
      if (guardId !== undefined) return !persistedGuards.has(guardId);
      if (isStreamOnlyCard(m)) return true;
      if (fetchedIds.has(m.id)) return false;
      if (this.steerEchoes.has(m.id)) return false;
      if (this.completedBubbles.has(m.id)) return false;
      if (fetched.length > 0 && sharesToolCalls(m, fetched)) return false;
      if (fetched.length > 0 && fuzzyDuplicate(m, fetched)) return false;
      return true;
    });
    for (const id of fetchedIds) this.steerEchoes.delete(id);
    if (this.steerEchoes.size > 0) {
      // Forget the records of bubbles that are gone for any other reason.
      const liveIds = new Set(this.messages.map((m) => m.id));
      for (const id of [...this.steerEchoes]) if (!liveIds.has(id)) this.steerEchoes.delete(id);
    }
    if (kept.length !== this.messages.length) {
      devLog('[chatStream] pruned streaming bubbles', {
        before: this.messages.length,
        after: kept.length,
      });
      this.setMessages(kept);
    }
    if (this.completedBubbles.size > 100) this.completedBubbles.clear();
    // Same hygiene for settled guard ids: they only exist to suppress a replay
    // of a notice the transcript already holds.
    if (this.settledGuards.size > 200) this.settledGuards.clear();
  }

  /**
   * Wake-up check: is the stream we believe is live actually still alive?
   * @param aggressive - called from an explicit wake-up (visibility, pageshow,
   *   online) rather than the periodic sweep: use the shorter silence bar.
   */
  checkAlive(aggressive = false): void {
    if (!this.liveFlag || !this.sendingFlag) return;
    if (this.listeners.size === 0) return; // nobody is watching — leave it be
    const now = Date.now();
    if (now - this.lastVisibleCheck < 5_000) return;
    this.lastVisibleCheck = now;
    const idleLimit = aggressive ? WAKE_IDLE_TIMEOUT_MS : STREAM_IDLE_TIMEOUT_MS;
    if (now - this.lastActivity < idleLimit) return;
    this.reattach(`silent stream (${now - this.lastActivity}ms)`);
  }

  /**
   * The page woke up: visible again after a suspend, restored from bfcache, or
   * focused again.
   *
   * The transport is rebuilt rather than trusted. Nothing is streaming → there
   * is nothing to repair (the history fetch owns the view). A short blip → the
   * old heuristic, which only acts on real silence.
   *
   * @param hiddenForMs - how long the page was hidden; `0` when unknown.
   * @param force - the carrier reported a genuine resume (persisted pageshow).
   */
  wake(hiddenForMs: number, force = false): void {
    if (!this.sendingFlag) return;
    if (this.listeners.size === 0) return;
    if (force || hiddenForMs >= WAKE_FORCE_REATTACH_MS) {
      this.reattach(`page woke after ${hiddenForMs}ms hidden`);
      return;
    }
    this.checkAlive(true);
  }

  /**
   * Cut the current connection and attach a fresh one.
   *
   * The turn lives on the gateway, not on the socket, so a new connection
   * replays the compacted baseline of the SAME turn: the client lands exactly
   * where the turn is instead of waiting on a socket that may already be
   * half-open (what a suspended iOS PWA leaves behind).
   */
  private reattach(reason: string): void {
    // One resume fires several signals (visibility, focus, and the liveness
    // sweep's wall-clock jump) — rebuild once, not three times.
    if (Date.now() - this.lastReattachAt < 2_000) return;
    this.lastReattachAt = Date.now();
    devLog('[chatStream] re-attaching', {
      sessionId: this.sessionId.slice(0, 8),
      reason,
    });
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    this.resumeAttempts = 0;
    this.lastVisibleCheck = Date.now();
    this.abortTransport();
    // Not immediate: right after a wake-up the radio is often still coming
    // back, and a POST sent a heartbeat ago may not have reached the gateway
    // yet. The backoff path re-tries on its own if this one fails.
    this.scheduleResume();
  }

  /** Drop everything (tests, session deletion). */
  dispose(): void {
    this.abortTransport();
    this.clearTimers();
    if (this.gcTimer) clearTimeout(this.gcTimer);
    this.steerEchoes.clear();
    this.listeners.clear();
    this.turnListeners.clear();
  }

  // ── Transport plumbing ──

  private touchActivity(): void {
    this.lastActivity = Date.now();
  }

  /**
   * Attach one transport, fencing its callbacks to the current generation so a
   * superseded stream cannot resume, notify or end the turn that replaced it.
   */
  private openTransport(
    open: (handlers: {
      onEvent: (event: SSEEvent) => void;
      onError: (error: Error) => void;
      onChunk: () => void;
      onEnd: () => void;
    }) => AbortController,
  ): void {
    this.transportGen += 1;
    const gen = this.transportGen;
    this.abort = open({
      onEvent: (event) => {
        if (gen !== this.transportGen) return;
        this.handleEvent(event);
      },
      onError: (error) => {
        if (gen !== this.transportGen) return;
        this.onTransportError(error);
      },
      onChunk: () => {
        if (gen !== this.transportGen) return;
        this.touchActivity();
      },
      onEnd: () => {
        if (gen !== this.transportGen) return;
        this.onTransportEnd();
      },
    });
  }

  private abortTransport(): void {
    // Bump the generation first: the abort resolves the reader callbacks
    // asynchronously and they must see a stale generation by then.
    this.transportGen += 1;
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    const abort = this.abort;
    this.abort = null;
    this.liveFlag = false;
    abort?.abort();
  }

  private clearTimers(): void {
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
  }

  private onTransportError(error: Error): void {
    devLog('[chatStream] transport error', { message: error.message });
    this.liveFlag = false;
    if (!this.sendingFlag) {
      this.notify();
      return;
    }
    if (isPermanentReattachFailure(error.message)) {
      // Retrying forever cannot help a turn the gateway refuses to serve
      // (session deleted, project gone, token rejected). Stop streaming and let
      // the history refetch settle the view.
      this.activeTurns = 0;
      this.sendingFlag = false;
      this.thinkingFlag = false;
      this.retryStatusValue = null;
      this.notify();
      this.notifyTurnComplete();
      this.scheduleGc();
      return;
    }
    this.scheduleResume();
  }

  /** The response body ended (server closed, network died, or abort). */
  private onTransportEnd(): void {
    this.liveFlag = false;
    if (this.sendingFlag) {
      // No terminal event arrived — the turn may well still be running on the
      // gateway. Re-attach and continue from its baseline.
      this.scheduleResume();
    } else {
      this.notify();
      this.scheduleGc();
    }
  }

  private scheduleResume(): void {
    if (this.resumeTimer || !this.sendingFlag) return;
    this.resumeAttempts += 1;
    // 1s, 2s, 4s, then the 8s cap — long enough to ride out a mobile hand-off,
    // and still running when the same hand-off lasts minutes.
    const delay = Math.min(1000 * 2 ** (this.resumeAttempts - 1), RESUME_BACKOFF_MAX_MS);
    if (this.resumeAttempts % 10 === 1) {
      devLog('[chatStream] re-attach attempt', {
        sessionId: this.sessionId.slice(0, 8),
        attempt: this.resumeAttempts,
      });
    }
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      if (!this.sendingFlag) return;
      this.liveFlag = false;
      this.resume();
    }, delay);
  }

  private scheduleGc(): void {
    if (this.gcTimer) clearTimeout(this.gcTimer);
    if (this.listeners.size > 0 || this.isBusy()) return;
    this.gcTimer = setTimeout(() => {
      this.gcTimer = null;
      if (this.listeners.size > 0 || this.isBusy()) return;
      chatStreamStore.drop(this.sessionId, this);
    }, SETTLED_RETENTION_MS);
  }

  // ── Bubble plumbing ──

  private setMessages(next: Message[]): void {
    this.messages = next;
    this.syncClosedBubbles();
    this.messagesChanged();
    this.notify();
  }

  /**
   * Drop records of bubbles that no longer exist in the stream (a new turn
   * cleared them, or the refetch pruned them). Keeping the records is what lets
   * a late `tool_call_end` reach a bubble a pause card already closed, but a
   * bubble that is gone can never be republished.
   */
  private syncClosedBubbles(): void {
    if (this.closedBubbles.length === 0) return;
    const live = new Set(this.messages.map((m) => m.id));
    this.closedBubbles = this.closedBubbles.filter((b) => live.has(b.id));
  }

  /**
   * Merge messages into the streaming list. Mirrors the old ChatView handler:
   * a new user message clears the previous turn's bubbles (steer keeps them),
   * same-id updates replace in place, and pending cards are pinned last.
   */
  private applyMessages(msgs: Message[], clearPrevious = true): void {
    if (msgs.length === 0) return;
    this.touchActivity();

    const hasNewUser = msgs.some((m) => m.role === 'user');
    const shouldClear = clearPrevious !== false;
    const base =
      hasNewUser && shouldClear ? this.messages.filter((m) => isStreamOnlyCard(m)) : this.messages;

    const existing = new Map(base.map((m) => [m.id, m]));
    for (const msg of msgs) {
      const old = existing.get(msg.id);
      // Preserve tool_calls from the old message if this update (e.g.
      // text_delta) doesn't carry them — keeps tool cards in place.
      if (old?.tool_calls && !msg.tool_calls) {
        msg.tool_calls = old.tool_calls;
      }
      existing.set(msg.id, msg);
    }
    const merged = Array.from(existing.values()).sort(
      (a, b) => toEpochMs(a.created_at) - toEpochMs(b.created_at),
    );
    // Pin cards that are still waiting for input to the END of the list: they
    // are a pause point, so text streamed before them must render above them.
    // A resolved card is ordered by its own timestamp instead — the answer
    // continued after it and belongs below it.
    const pinned = merged.filter((m) => isPinnedCard(m));
    const next =
      pinned.length > 0 ? [...merged.filter((m) => !isPinnedCard(m)), ...pinned] : merged;

    this.setMessages(next);
  }

  /** Start a fresh assistant bubble for this turn. */
  private beginTurn(): void {
    this.startBubble();
    this.drawnJobs.clear();
    this.activeTurns += 1;
  }

  /**
   * Open a new (empty) assistant bubble without touching the turn counter.
   *
   * Used both by `beginTurn` and after a pause card so the continuation is a
   * separate message stamped at its own time.
   */
  private startBubble(): void {
    this.assistantId = uid();
    this.timeline = new AssistantTimeline();
    this.assistantCreatedAt = new Date().toISOString();
    this.toolCalls = [];
  }

  /** Create the bubble lazily — the first content event after a pause. */
  private ensureBubble(): void {
    if (this.assistantId) return;
    // Keep the current timeline: a text delta may already have landed in it
    // before the bubble was opened (the throttled flush is what opens it), and
    // replacing it here would silently drop that text.
    this.assistantId = uid();
    this.assistantCreatedAt = new Date().toISOString();
  }

  /**
   * Close the current bubble at a pause card (approval / user question).
   *
   * Text streamed from here on gets a new bubble with a LATER `created_at`, so
   * the timeline renders `text → card → text` instead of collapsing the whole
   * turn into one bubble that sorts above the card it was interrupted by.
   * The closed bubble is remembered: a tool card it holds may still be waiting
   * for its `tool_call_end` (which only arrives after the approval).
   */
  /** Does a task card already report this call's progress? */
  private ownsTaskProgress(toolCallId: string): boolean {
    if (this.timeline.segments.some((seg) => seg.type === 'task' && seg.toolCallId === toolCallId))
      return true;
    // Before the card exists (a wrapper tool that has not announced yet), the
    // call's own name is the only signal.
    const running = this.runningTools.get(toolCallId);
    return running !== undefined && DISPATCH_TOOLS.has(running.name);
  }

  /** Remove task segments that never learned a job (call refused or gated). */
  private dropPendingTasks(): void {
    const segments = this.timeline.segments;
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const seg = segments[i]!;
      if (seg.type === 'task' && !seg.jobId) segments.splice(i, 1);
    }
  }

  private closeBubble(trace?: TurnTrace): void {
    if (!this.assistantId) return;
    if (!this.timeline.isEmpty || this.toolCalls.length > 0) {
      // Publish the tail first: a delta may still be sitting in the throttle
      // window, and it belongs to the bubble ABOVE the card.
      if (this.deltaTimer) {
        clearTimeout(this.deltaTimer);
        this.deltaTimer = null;
      }
      this.timeline.flushText();
      this.applyMessages([
        this.buildAssistantMessage({
          content: this.timeline.cleaned,
          // The work that led to the card: the server closes the turn's trace
          // segment when it publishes the card, so this bubble's summary covers
          // only what happened before the pause — never the answer afterwards.
          trace,
        }),
      ]);
      this.closedBubbles.push({
        id: this.assistantId,
        createdAt: this.assistantCreatedAt,
        timeline: this.timeline,
        toolCalls: this.toolCalls,
      });
    }
    this.discardBubble();
  }

  /**
   * Forget the open bubble without publishing it.
   *
   * The bubble that a steer splits is only published when it holds text: a round
   * that produced nothing but tool calls is already on screen in the strip, and
   * emitting an empty assistant row for it would leave a blank bubble in the
   * transcript that no later event can fill.
   */
  private discardBubble(): void {
    this.assistantId = '';
    this.assistantCreatedAt = '';
    this.timeline = new AssistantTimeline();
    this.toolCalls = [];
  }

  /**
   * Drop the steps shown so far and keep the strip's clock/phase.
   *
   * A pause card ends a trace segment: everything before it is summarised on
   * the bubble above, so the strip below must not keep displaying it. The turn's
   * clock deliberately keeps running — the turn has not ended, it is waiting.
   *
   * A call that is STILL RUNNING is the exception, and the reason this filter
   * exists: an approval-gated tool publishes `tool_call_start` BEFORE the card
   * and actually executes after it (approval runs inside the tool's prepare
   * step), so clearing its row left the strip with no row at all for the whole
   * execution — the header fell back to `思考中`, `tool_progress` lines were
   * dropped by `findToolEntry`, and `phaseForTools()` claimed the model had gone
   * back to thinking while `bash` was running for two minutes.
   */
  private resetActivitySegment(): void {
    this.activityEntries = this.activityEntries.filter(
      (entry) => entry.kind === 'tool' && entry.tool.call.status === 'running',
    );
    this.phaseBeforeJudge = undefined;
    if (this.activity) {
      this.activity = { ...this.activity, entries: this.activityEntries };
    }
  }

  /** End the current turn. Returns true if this was the last active turn. */
  private endTurn(): boolean {
    this.activeTurns -= 1;
    if (this.activeTurns <= 0) {
      this.activeTurns = 0;
      return true;
    }
    return false;
  }

  /** Reset the accumulator before replaying a `resume` baseline. */
  private resetForReplay(): void {
    // Persisted history never lives in this list, and user echoes are client
    // side — the baseline replays only the assistant side of the turn, so
    // keep those and rebuild everything else from the log.
    this.setMessages(
      this.messages.filter(
        (m) => m.role === 'user' || isStreamOnlyCard(m) || m.harnessImprovement || guardIdOf(m),
      ),
    );
    this.activeTurns = 0;
    this.steerPending = false;
    this.assistantId = '';
    this.timeline = new AssistantTimeline();
    this.assistantCreatedAt = '';
    this.toolCalls = [];
    this.closedBubbles = [];
    this.drawnJobs.clear();
    this.runningTools.clear();
    this.activity = null;
    this.activityEntries = [];
  }

  private buildAssistantMessage(extra?: Partial<Message>): Message {
    return this.buildMessage(
      this.assistantId,
      this.assistantCreatedAt,
      this.timeline,
      this.toolCalls,
      extra,
    );
  }

  /** Materialize one bubble (the live one, or one a pause card closed). */
  private buildMessage(
    id: string,
    createdAt: string,
    timeline: AssistantTimeline,
    toolCalls: ToolCall[],
    extra?: Partial<Message>,
  ): Message {
    return {
      id,
      session_id: this.sessionId,
      role: 'assistant',
      content: timeline.cleaned,
      tool_calls: toolCalls.length > 0 ? [...toolCalls] : undefined,
      segments: [...timeline.segments],
      created_at: createdAt,
      ...extra,
    };
  }

  private buildMessageFor(bubble: ClosedBubble, extra?: Partial<Message>): Message {
    return this.buildMessage(bubble.id, bubble.createdAt, bubble.timeline, bubble.toolCalls, extra);
  }

  /**
   * Flush pending text into the timeline, then publish the bubble. The flush is
   * what makes segment order independent of flush timing.
   */
  private emitAssistantUpdate(): void {
    // First content after a pause card: open the continuation bubble now, so
    // its `created_at` is the time of this content (after the card).
    this.ensureBubble();
    this.timeline.flushText();
    this.applyMessages([this.buildAssistantMessage({ content: this.timeline.cleaned })]);
  }

  // ── Live activity ──

  /** Start a fresh activity record for a new turn (nothing is known yet). */
  private resetActivity(): void {
    this.activity = null;
    this.activityEntries = [];
    this.phaseBeforeJudge = undefined;
    this.turnStartedAt = Date.now();
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
  }

  /**
   * Append reasoning, extending the run it belongs to.
   *
   * Consecutive deltas are one entry; a delta that arrives after a tool opens a
   * new one — that is what turns the strip into a timeline instead of one
   * concatenated block of thinking above a list of calls.
   */
  private appendReasoning(delta: string): void {
    const now = Date.now();
    const last = this.activityEntries[this.activityEntries.length - 1];
    if (last?.kind === 'reasoning') {
      last.text += delta;
      last.lastAt = now;
      return;
    }
    this.activityEntries.push({ kind: 'reasoning', startedAt: now, lastAt: now, text: delta });
  }

  /** The entry carrying a tool call, if any. */
  private findToolEntry(toolCallId: string): ActivityTool | undefined {
    for (let i = this.activityEntries.length - 1; i >= 0; i -= 1) {
      const entry = this.activityEntries[i]!;
      if (entry.kind === 'tool' && entry.tool.call.id === toolCallId) return entry.tool;
    }
    return undefined;
  }

  /**
   * Replace the activity record with the current phase.
   *
   * Every field is explicit so the state stays a pure function of the events
   * seen — that is what makes a replayed `resume` baseline render the same
   * strip as the live stream did: the entry list comes from the reducer state
   * the replay is rebuilding, never from whatever the previous render held.
   */
  private setActivity(patch: {
    phase: ChatActivity['phase'];
    round?: number;
    since?: number;
    toolName?: string;
    judgePoint?: string;
  }): void {
    const prev = this.activity;
    this.activity = {
      phase: patch.phase,
      round: patch.round ?? prev?.round ?? 0,
      since: patch.since ?? Date.now(),
      // A tool name belongs to the `tool` phase only: carrying it into
      // `reasoning` would leave a stale "running bash" line under a model that
      // already got its result back.
      toolName: patch.toolName ?? (patch.phase === 'tool' ? prev?.toolName : undefined),
      judgePoint: patch.phase === 'judging' ? patch.judgePoint : undefined,
      turnStartedAt: this.turnStartedAt,
      entries: this.activityEntries,
    };
  }

  /**
   * The tool that is still executing, if any.
   *
   * Parallel tool calls make "the tool round ended" a per-call fact, not a
   * per-turn one: the gateway publishes `reasoning` after EACH call finishes,
   * and flipping the strip there would claim the agent went back to thinking
   * while a sibling call is still running.
   */
  private runningTool(): ActivityTool | undefined {
    for (const entry of this.activityEntries) {
      if (entry.kind === 'tool' && entry.tool.call.status === 'running') return entry.tool;
    }
    return undefined;
  }

  /** Phase to report for the tool list as it stands now. */
  private phaseForTools(): { phase: 'tool' | 'reasoning'; toolName?: string } {
    const running = this.runningTool();
    return running ? { phase: 'tool', toolName: running.call.name } : { phase: 'reasoning' };
  }

  /**
   * Notify subscribers at most once per {@link DELTA_FLUSH_INTERVAL_MS}.
   * Reasoning arrives per token and never touches a message, so it must not
   * take the message path (which re-publishes the bubble and re-parses its
   * markdown).
   */
  private notifyThrottled(): void {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.notify();
    }, DELTA_FLUSH_INTERVAL_MS);
  }

  // ── Reducer ──

  /**
   * Fold one event. Live and replayed (`resume` baseline) events take exactly
   * the same path — replay is what makes a reconnect deterministic.
   */
  private handleEvent(event: SSEEvent): void {
    this.touchActivity();

    switch (event.type) {
      case 'resume': {
        // Opening frame of a re-attach: replace state from the compacted log.
        this.resetForReplay();
        // The baseline replays events but not the moment the turn started, so
        // the strip's total clock comes from the frame itself.
        const turnStartedAt =
          typeof event.startedAt === 'number' && event.startedAt > 0 ? event.startedAt : Date.now();
        const replayedEvents = event.events ?? [];
        this.replaying = true;
        try {
          for (const replayed of replayedEvents) {
            this.applyEvent(replayed);
          }
        } finally {
          this.replaying = false;
        }
        // Applied AFTER the replay: a replayed `turn_start` stamps its own
        // `Date.now()` (it is the start of a turn as far as a live stream
        // knows), and the hub's frame is the authoritative clock — the strip
        // must show the real elapsed time of a turn that began before we
        // re-attached.
        this.turnStartedAt = turnStartedAt;
        if (this.activity) this.activity = { ...this.activity, turnStartedAt };
        const live = event.live === true;
        this.sendingFlag = live;
        this.liveFlag = live;
        if (!live) {
          this.thinkingFlag = false;
          this.retryStatusValue = null;
          // Nothing is running: the replayed bubble carries the collapsed
          // summary, so a settled baseline must not leave a live strip behind.
          this.activity = null;
          this.activityEntries = [];
        }
        this.notify();
        // The reducer's own turn-complete notification is suppressed while
        // replaying, so a finished baseline asks for the history refetch here
        // exactly once (that is what prunes the replayed bubble afterwards).
        if (!live) this.notifyTurnComplete();
        break;
      }

      case 'steer_delivered': {
        // The steer went into a turn another client is rendering: the message
        // is delivered, but nothing streams back here and there is nothing to
        // retry. Settle quietly.
        this.activeTurns = 0;
        this.sendingFlag = false;
        this.thinkingFlag = false;
        this.liveFlag = false;
        this.steerPending = false;
        this.activity = null;
        this.activityEntries = [];
        this.abortTransport();
        this.notify();
        this.notifyTurnComplete();
        this.scheduleGc();
        break;
      }

      case 'idle':
      case 'resume_unavailable': {
        // The steer's own stream answered idle: the turn ended between the busy
        // rejection and the attach, so the message was never delivered. The
        // session is idle now, so retry it as a fresh turn instead of dropping
        // it. Bounded: a second idle settles normally.
        if (event.type === 'idle' && this.steerRetried && this.lastSend && this.busyRetries < 1) {
          this.busyRetries += 1;
          this.steerRetried = false;
          this.restartTurn(this.lastSend);
          break;
        }
        // Nothing to recover on the server: stop pretending we are streaming.
        // The turn we thought was live finished (or was lost) while this page
        // was away, so its terminal event is gone for good — the persisted
        // reply is now the only truth, and a history refetch is what replaces
        // the frozen partial bubble with it.
        const wasSending = this.sendingFlag;
        this.activeTurns = 0;
        this.sendingFlag = false;
        this.thinkingFlag = false;
        this.retryStatusValue = null;
        this.liveFlag = false;
        this.activity = null;
        this.notify();
        if (wasSending) this.notifyTurnComplete();
        this.scheduleGc();
        break;
      }

      default:
        this.applyEvent(event);
        break;
    }
  }

  private applyEvent(event: SSEEvent): void {
    switch (event.type) {
      case 'turn_start':
        this.thinkingFlag = true;
        if (this.steerPending) {
          // The steer was just delivered at a round boundary of the run that is
          // already counted: the strip keeps its clock and its steps, and the
          // post-steer bubble is opened lazily by the first content event, at
          // its own (later) timestamp.
          this.steerPending = false;
        } else {
          // A new agent run: its activity record starts empty, and its phase
          // arrives with the first `phase` event (pi-mono's `turn_start`).
          this.resetActivity();
          this.beginTurn();
        }
        // turn_start publishes no bubble, and React reads the snapshot through
        // a revision cache — without this notification the flag stayed false
        // in the snapshot and the "thinking…" row never appeared (the first
        // text_delta that did notify had already cleared the flag again).
        this.notify();
        break;

      case 'judge_decision': {
        const pointId = typeof event.pointId === 'string' ? event.pointId : '';
        if (!pointId) {
          this.notify();
          break;
        }
        const latencyMs = typeof event.latencyMs === 'number' ? event.latencyMs : 0;
        this.activityEntries.push({
          kind: 'judge',
          pointId,
          startedAt: typeof event.startedAt === 'number' ? event.startedAt : Date.now(),
          ...(typeof event.action === 'string' ? { action: event.action } : {}),
          ...(event.source === 'judge' || event.source === 'fallback'
            ? { source: event.source }
            : {}),
          ...(typeof event.fallbackReason === 'string'
            ? { fallbackReason: event.fallbackReason }
            : {}),
          ...(latencyMs > 0 ? { durationMs: latencyMs } : {}),
        });
        // Back to the interrupted phase, with its original clock: the tool or
        // the round was paused, not restarted.
        const previous = this.phaseBeforeJudge;
        this.phaseBeforeJudge = undefined;
        if (this.activity?.phase === 'judging' && previous) {
          this.setActivity({
            phase: previous.phase,
            round: previous.round,
            since: previous.since,
            ...(previous.toolName ? { toolName: previous.toolName } : {}),
          });
        } else if (this.activity?.phase === 'judging') {
          this.setActivity({ phase: this.runningTool() ? 'tool' : 'reasoning' });
        }
        if (this.activity) this.activity.entries = this.activityEntries;
        this.notify();
        break;
      }

      case 'skill_activated': {
        // Skill activation is a response — stop the "thinking" indicator.
        this.thinkingFlag = false;
        this.retryStatusValue = null;
        const skillName = event.data || '';
        if (skillName) {
          // A step of the strip's timeline, like a tool call: no card goes into
          // the bubble any more, and the settled summary replays it from the
          // message's `skill_activated` metadata.
          this.activityEntries.push({ kind: 'skill', name: skillName, startedAt: Date.now() });
          if (this.activity) {
            this.activity = { ...this.activity, entries: this.activityEntries };
          } else {
            // A skill can activate before the first phase event.
            this.setActivity({ phase: 'reasoning' });
          }
          this.notify();
        } else {
          // Nothing to record — still surface the cleared flag (see turn_start).
          this.notify();
        }
        break;
      }

      case 'guard': {
        // A guard notice (OhMyAgent). It is a timeline boundary, exactly like
        // the persisted transcript splits the row there: close the bubble so
        // the answer that follows the notice renders BELOW it.
        //
        // The same notice arrives twice by design: once when the job settles
        // (so the card is live, not batched behind a long tool call) and once
        // when the model actually reads the steer at a round boundary. The id
        // is what makes the second one a no-op instead of a jump.
        const guardId = event.id || `${event.kind || 'unknown'}\u0000${event.text || ''}`;
        if (this.settledGuards.has(guardId)) break;
        const msgId = `${GUARD_MESSAGE_PREFIX}${guardId}`;
        const existing = this.messages.find((m) => m.id === msgId);
        if (!existing) {
          this.closeBubble(summarizeTurnTrace(event));
          this.resetActivitySegment();
        }
        const guardMsg: Message = {
          id: msgId,
          session_id: this.sessionId,
          role: 'assistant',
          content: '',
          segments: [
            {
              type: 'guard',
              id: guardId,
              kind: event.kind,
              text: event.text,
              ...(typeof event.elapsedMs === 'number' ? { elapsedMs: event.elapsedMs } : {}),
              ...(event.status ? { status: event.status } : {}),
            },
          ],
          // Keep the first stamp: the card marks when the job settled, and a
          // re-delivery at the round boundary must not move it down the list.
          created_at: existing?.created_at ?? new Date().toISOString(),
        };
        this.applyMessages([guardMsg]);
        break;
      }

      case 'text_delta': {
        this.timeline.appendText(event.data || '');
        // Cleared here, rendered by the throttled flush below — same 20fps
        // budget as the text itself.
        this.thinkingFlag = false;
        this.retryStatusValue = null;
        // Throttled flush: every update re-renders and re-parses the whole
        // markdown of the active bubble. The trailing timer guarantees the
        // final delta renders.
        this.emitAssistantUpdateThrottled();
        break;
      }

      case 'stream_retry': {
        this.thinkingFlag = false;
        this.retryStatusValue = this.describeRetry(event);
        this.notify();
        break;
      }

      case 'task_started': {
        // The job a dispatch just created, while the call is still running.
        // The card opened at the call's start learns its identity here, so it
        // is live (status, stage, elapsed) for the rest of the task instead of
        // showing a placeholder until the call returns.
        const task = event.task;
        if (!task?.jobId || this.drawnJobs.has(task.jobId)) break;
        const index = this.timeline.segments.findIndex(
          (seg) => seg.type === 'task' && seg.toolCallId === event.toolCallId && !seg.jobId,
        );
        this.drawnJobs.add(task.jobId);
        if (index >= 0) {
          this.timeline.segments[index] = {
            type: 'task',
            toolCallId: event.toolCallId,
            jobId: task.jobId,
            ...(task.title ? { title: task.title } : {}),
          };
        } else if (
          // No placeholder to fill: the dispatch came through a wrapper tool
          // (tool_search invoking worker_exec), so this frame is the first
          // word of the task. Draw it here, at the moment the job exists.
          !this.timeline.segments.some((seg) => seg.type === 'task' && seg.jobId === task.jobId)
        ) {
          this.timeline.beginFragment({
            type: 'task',
            toolCallId: event.toolCallId,
            jobId: task.jobId,
            ...(task.title ? { title: task.title } : {}),
          });
        } else {
          break;
        }
        this.emitAssistantUpdate();
        break;
      }

      case 'tool_call_start': {
        this.thinkingFlag = false;
        this.retryStatusValue = null;
        const tc: ToolCall = {
          id: event.toolCallId || uid(),
          name: event.toolName || 'unknown',
          // Malformed JSON args must not throw — an exception here would break
          // the reducer for the rest of the turn.
          arguments: (() => {
            try {
              return (typeof event.data === 'string' ? JSON.parse(event.data) : event.data) || {};
            } catch {
              return { _raw: event.data };
            }
          })(),
          status: 'running',
        };
        this.runningTools.set(tc.id, tc);
        this.toolCalls.push(tc);
        // The strip's timeline is turn-scoped (the message's `tool_calls` are
        // bubble-scoped: a pause card splits the bubble, never the turn).
        this.activityEntries.push({
          kind: 'tool',
          tool: {
            call: tc,
            startedAt: typeof event.startedAt === 'number' ? event.startedAt : Date.now(),
          },
        });
        // The strip is where a call is visible — live and settled. Nothing is
        // appended to the bubble's timeline: no tool card is rendered there any
        // more, so a `tool_call` segment would only be dropped at render.
        this.setActivity({ phase: 'tool', toolName: tc.name });
        if (DISPATCH_TOOLS.has(tc.name)) {
          // The task card opens here, not when the call returns: the title the
          // model passed is already known, and the job id follows with the
          // result. `tool_call_end` fills it in on this same segment.
          const title = (tc.arguments as { title?: unknown }).title;
          this.timeline.beginFragment({
            type: 'task',
            toolCallId: tc.id,
            ...(typeof title === 'string' && title.trim() ? { title: title.trim() } : {}),
          });
          this.emitAssistantUpdate();
        } else {
          this.notify();
        }
        break;
      }

      case 'tool_call_end': {
        const toolCallId = event.toolCallId;
        const existing = toolCallId ? this.runningTools.get(toolCallId) : undefined;
        if (existing && toolCallId) {
          existing.status = event.isError ? 'error' : 'success';
          existing.output = event.data ?? '';
          if (typeof event.durationMs === 'number') existing.durationMs = event.durationMs;
          this.runningTools.delete(toolCallId);
        }
        if (toolCallId) {
          const row = this.findToolEntry(toolCallId);
          if (row) {
            if (typeof event.durationMs === 'number') row.durationMs = event.durationMs;
            // The running tool's progress line is stale the moment it ends.
            row.progress = undefined;
          }
        }
        // Back to the model's turn — but only when nothing else is still
        // executing. Publishing this after the bookkeeping (not before it) is
        // what keeps a parallel batch showing "running" until its last call
        // returns; the old order announced `reasoning` after the first one.
        this.setActivity(this.phaseForTools());

        // No card to finish in the bubble — but a media-producing tool's
        // output *is* bubble content, and it belongs where the call happened:
        // appended to the current text run instead of after a card that no
        // longer exists.
        if (
          existing &&
          (existing.name === 'webui_send_media' || existing.name === 'computer_use') &&
          existing.status === 'success' &&
          existing.output
        ) {
          const media = extractMediaSegment(existing.output);
          if (media) {
            this.timeline.beginFragment(media);
            this.emitAssistantUpdate();
            break;
          }
        }
        // A worker dispatch: the gateway sends the same anchor the persisted
        // row will carry. The card was opened at `tool_call_start`; this is
        // where it learns its job (or that there is none).
        const pendingIndex = toolCallId
          ? this.timeline.segments.findIndex(
              (seg) => seg.type === 'task' && seg.toolCallId === toolCallId && !seg.jobId,
            )
          : -1;
        const alreadyDrawn = event.task?.jobId ? this.drawnJobs.has(event.task.jobId) : false;
        if (pendingIndex >= 0) {
          const pending = this.timeline.segments[pendingIndex]!;
          this.timeline.segments[pendingIndex] = event.task?.jobId
            ? {
                type: 'task',
                toolCallId,
                jobId: event.task.jobId,
                ...(event.task.title ? { title: event.task.title } : {}),
              }
            : { ...pending, failed: true };
          if (event.task?.jobId) this.drawnJobs.add(event.task.jobId);
          this.emitAssistantUpdate();
          break;
        }
        if (event.task?.jobId && !alreadyDrawn) {
          this.drawnJobs.add(event.task.jobId);
          this.timeline.beginFragment({
            type: 'task',
            jobId: event.task.jobId,
            ...(event.task.title ? { title: event.task.title } : {}),
          });
          this.emitAssistantUpdate();
          break;
        }
        // Nothing on the live bubble to publish: emitting here would open an
        // empty bubble at the end of a turn that only resumed a paused tool.
        if (this.assistantId) this.emitAssistantUpdate();
        else this.notify();
        break;
      }

      case 'approval_required': {
        // The call is gated, so no job exists yet: the pending task card would
        // promise one above the approval and then reappear below it after the
        // decision. Retire it here; a real dispatch anchors its own card later.
        this.dropPendingTasks();
        // The approval is a pause in the reply: close the bubble so what comes
        // after the user's decision is a separate message BELOW the card.
        this.closeBubble(summarizeTurnTrace(event));
        // The strip restarts empty on the far side of the card — the steps it
        // just showed are summarised on the bubble above, and replaying them
        // below the approval would read as work done after it.
        this.resetActivitySegment();
        const approvalData: MessageApproval = {
          approvalId: event.approvalId || '',
          command: event.command || event.toolName || '',
          risk: event.risk || 'medium',
          reason: event.reason,
          status: 'pending',
        };
        const approvalMsg: Message = {
          id: `approval-${approvalData.approvalId}`,
          session_id: this.sessionId,
          role: 'assistant',
          content: '',
          approval: approvalData,
          created_at: new Date().toISOString(),
        };
        // The turn is paused on a human decision. Client-derived (the approval
        // sender publishes outside the dispatcher), and replayed identically
        // from a reconnect baseline.
        this.setActivity({ phase: 'awaiting_user' });
        this.approvalMessages.set(approvalData.approvalId, approvalMsg);
        this.applyMessages([approvalMsg]);
        break;
      }

      case 'approval_resolved': {
        const aid = event.approvalId || '';
        const existing = this.approvalMessages.get(aid);
        if (existing && existing.approval) {
          const resolved: Message = {
            ...existing,
            approval: {
              ...existing.approval,
              status: (event.decision || '').startsWith('approve') ? 'approved' : 'rejected',
              decision: event.decision,
              timeoutReason: event.reason || existing.approval.timeoutReason,
            },
          };
          this.approvalMessages.set(aid, resolved);
          this.applyMessages([resolved]);
        }
        // The pause is over — the turn resumes on the gateway. If the gated
        // tool is now executing, say so; otherwise the model is thinking again.
        if (this.sendingFlag) this.setActivity(this.phaseForTools());
        break;
      }

      case 'user_question': {
        // Same pause semantics as an approval (see approval_required).
        this.closeBubble(summarizeTurnTrace(event));
        this.resetActivitySegment();
        const questionData: UserQuestion = {
          requestId: event.requestId || '',
          question: event.question || '',
          options: event.options || [],
          status: 'pending',
        };
        const questionMsg: Message = {
          id: `question-${questionData.requestId}`,
          session_id: this.sessionId,
          role: 'assistant',
          content: '',
          userQuestion: questionData,
          created_at: new Date().toISOString(),
        };
        this.questionMessages.set(questionData.requestId, questionMsg);
        this.setActivity({ phase: 'awaiting_user' });
        this.applyMessages([questionMsg]);
        break;
      }

      case 'user_question_resolved': {
        const qid = event.requestId || '';
        const existing = this.questionMessages.get(qid);
        if (existing && existing.userQuestion) {
          const resolved: Message = {
            ...existing,
            userQuestion: {
              ...existing.userQuestion,
              status: 'answered',
              answer: event.answer,
            },
          };
          this.questionMessages.set(qid, resolved);
          this.applyMessages([resolved]);
        }
        if (this.sendingFlag) this.setActivity(this.phaseForTools());
        break;
      }

      case 'harness_improvement': {
        if (!event.proposal) break;
        this.applyMessages([
          {
            id: `harness-${event.proposal.id}`,
            session_id: this.sessionId,
            role: 'assistant',
            content: '',
            harnessImprovement: event.proposal,
            created_at: new Date().toISOString(),
          },
        ]);
        break;
      }

      case 'thinking':
        // Reasoning is a live-only lane. It joins the activity timeline (the
        // strip renders it streaming, in the position it happened) but never
        // the bubble's content and never the database: history keeps only the
        // measured durations.
        this.appendReasoning(event.data || '');
        if (this.activity && this.activity.phase === 'reasoning') {
          // Same phase — only the text grew, so the phase clock must not move.
          this.activity = { ...this.activity, entries: this.activityEntries };
        } else if (this.runningTool()) {
          // A parallel batch: reasoning must not claim the strip while a call is
          // still executing (the `phase` handler applies the same rule — this
          // one did not, so a stray delta flipped the header back to `思考中`).
          this.setActivity({
            ...this.phaseForTools(),
            round: this.activity?.round,
            since: this.activity?.since,
          });
        } else {
          this.setActivity({ phase: 'reasoning' });
        }
        this.thinkingFlag = false;
        this.retryStatusValue = null;
        this.notifyThrottled();
        break;

      case 'phase': {
        // Phase transitions are the whole point: they are what keeps the strip
        // alive during the two windows that used to look frozen — a tool
        // running, and the gap between a tool result and the next answer token.
        if (event.phase === 'judging') {
          // A judge call is a detour, not a phase change: remember what it
          // interrupted so `judge_decision` (or a reconnect baseline's next
          // phase) puts the strip back where it was.
          this.thinkingFlag = false;
          this.retryStatusValue = null;
          if (this.activity && this.activity.phase !== 'judging') {
            this.phaseBeforeJudge = {
              phase: this.activity.phase,
              round: this.activity.round,
              since: this.activity.since,
              toolName: this.activity.toolName,
            };
          }
          this.setActivity({
            phase: 'judging',
            round: typeof event.round === 'number' ? event.round : undefined,
            since: typeof event.since === 'number' ? event.since : undefined,
            judgePoint: typeof event.judgePoint === 'string' ? event.judgePoint : undefined,
          });
          this.notify();
          break;
        }
        const phase =
          event.phase === 'tool' || event.phase === 'composing' ? event.phase : 'reasoning';
        this.thinkingFlag = false;
        this.retryStatusValue = null;
        // A real phase event supersedes whatever a judge call interrupted.
        this.phaseBeforeJudge = undefined;
        const round = typeof event.round === 'number' ? event.round : undefined;
        const since = typeof event.since === 'number' ? event.since : undefined;
        if (phase === 'reasoning' && this.runningTool()) {
          // The gateway ends the tool ROUND per call; a parallel batch is still
          // running. Keep showing the work, named by the call that remains.
          this.setActivity({ ...this.phaseForTools(), round, since });
        } else {
          this.setActivity({
            phase,
            round,
            since,
            ...(typeof event.toolName === 'string' ? { toolName: event.toolName } : {}),
          });
        }
        this.notify();
        break;
      }

      case 'tool_progress': {
        // One throttled line per running tool: where the tool is right now.
        // Not a log — the row has room for a ticker, and the full output is
        // kept on the call itself.
        const id = event.toolCallId;
        if (!id || typeof event.data !== 'string' || !event.data) break;
        // A dispatch's progress belongs to its task card: the card shows the
        // same ticks, stages and elapsed live, and the strip would repeat them
        // one line lower.
        if (this.ownsTaskProgress(id)) break;
        const row = this.findToolEntry(id);
        if (!row) break;
        row.progress = event.data;
        // The row lives inside the activity object; a shallow clone keeps React
        // seeing a new value when only progress changed (the phase did not).
        if (this.activity) this.activity = { ...this.activity, entries: this.activityEntries };
        this.notifyThrottled();
        break;
      }

      case 'done': {
        this.finishTurn(event);
        break;
      }

      case 'error': {
        if (this.steerAfterBusy(event)) break;
        this.failTurn(event);
        break;
      }

      default:
        break;
    }
  }

  private emitAssistantUpdateThrottled(): void {
    if (this.deltaTimer) return;
    this.deltaTimer = setTimeout(() => {
      this.deltaTimer = null;
      this.emitAssistantUpdate();
    }, DELTA_FLUSH_INTERVAL_MS);
  }

  private describeRetry(event: SSEEvent): string | null {
    try {
      const info = (typeof event.data === 'string' ? JSON.parse(event.data) : event.data) as
        | {
            scope?: string;
            failedModel?: string;
            model?: string;
            attempt?: number;
            maxRetries?: number;
          }
        | null
        | undefined;
      if (!info || typeof info !== 'object') return null;
      const failed = info.failedModel || '';
      if (info.scope === 'fallback') {
        return tr('chat.streamRetryFallback', { failed, model: info.model || '' });
      }
      return tr('chat.streamRetryRetry', {
        failed,
        attempt: info.attempt ?? 1,
        max: (info.maxRetries ?? 0) + 1,
      });
    } catch {
      return null;
    }
  }

  private finishTurn(event: SSEEvent): void {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    // The throttled flush was just cancelled — fold the trailing text in now,
    // or the bubble would end one chunk short (segments render, content is
    // only the fallback for text-only bubbles).
    this.timeline.flushText();
    this.retryStatusValue = null;
    const footer = event.footer as MessageFooter | undefined;

    const images: MessageImage[] = [];
    const imgRegex = /!\[([^\[\]]*)\]\(([^)\s]+)\)/g;
    const extractImages = (text: string) => {
      imgRegex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = imgRegex.exec(text)) !== null) {
        // Only locally-served chat media renders as images — arbitrary external
        // URLs (e.g. from web_search snippets) must not flood the chat.
        const url = match[2];
        if (url && isChatMediaUrl(url)) {
          images.push({ alt: match[1] || undefined, url });
        }
      }
    };
    const finalText = this.timeline.cleaned;
    extractImages(finalText);
    // Tool calls of the whole turn, including those that ran before a pause
    // card split the reply: the media/files they produced still belong to this
    // turn's tail.
    const allToolCalls = [...this.closedBubbles.flatMap((b) => b.toolCalls), ...this.toolCalls];
    for (const tc of allToolCalls) {
      // Only media-emitting tools may surface images in chat.
      if (tc.status === 'success' && tc.output && CHAT_MEDIA_TOOL_NAMES.has(tc.name)) {
        extractImages(tc.output);
      }
    }

    const files: MessageFile[] = [];
    const seenFiles = new Set<string>();
    // [^\[\]]+ avoids a greedy match from JSON array brackets in tool output.
    const linkRegex =
      /\[([^\[\]]+)\]\((\/(?:api\/files\/(?:serve|download)\?[^)\s]+|dl\/[^)\s]+|desktop-bridge-download\?[^)\s]+))\)/g;
    let linkMatch: RegExpExecArray | null;
    while ((linkMatch = linkRegex.exec(finalText)) !== null) {
      const label = (linkMatch[1] ?? '').trim();
      const url = linkMatch[2];
      if (url && !seenFiles.has(url)) {
        seenFiles.add(url);
        files.push({ name: label, path: url });
      }
    }
    for (const tc of allToolCalls) {
      if (tc.status === 'success' && tc.output) {
        linkRegex.lastIndex = 0;
        while ((linkMatch = linkRegex.exec(tc.output)) !== null) {
          const url = linkMatch[2];
          if (url && !seenFiles.has(url)) {
            seenFiles.add(url);
            files.push({ name: (linkMatch[1] ?? '').trim(), path: url });
          }
        }
      }
    }

    // Deduplicate: remove images/files already shown as inline media segments.
    const mediaUrls = new Set<string>();
    for (const seg of this.timeline.segments) {
      if (seg.type === 'media' && seg.media?.url) mediaUrls.add(seg.media.url);
    }
    const dedupedImages = mediaUrls.size > 0 ? images.filter((i) => !mediaUrls.has(i.url)) : images;
    const dedupedFiles = mediaUrls.size > 0 ? files.filter((f) => !mediaUrls.has(f.path)) : files;

    // Nothing is open when the reply ended right at a pause card (the user
    // approved and the model had nothing left to say): publishing here would
    // add an empty bubble below the card.
    const hasOpenBubble =
      !!this.assistantId && (!this.timeline.isEmpty || this.toolCalls.length > 0);
    // The collapsed summary row that takes over from the live activity strip.
    // The server's numbers are used because the persisted row records the same
    // ones — a client-side reconstruction would drift from history.
    const trace = summarizeTurnTrace(event, footer);
    if (hasOpenBubble) {
      this.applyMessages([
        this.buildAssistantMessage({
          content: finalText,
          footer: footer || undefined,
          trace,
          images: dedupedImages.length > 0 ? dedupedImages : undefined,
          files: dedupedFiles.length > 0 ? dedupedFiles : undefined,
          // Keep the original creation time so this bubble stays in its correct
          // chronological position relative to user messages.
          created_at: this.assistantCreatedAt || new Date().toISOString(),
        }),
      ]);

      // The server persisted this turn's content BEFORE dispatching done, so
      // the bubble can be pruned once the refetch returns the persisted copy.
      this.completedBubbles.add(this.assistantId);
    }

    if (this.endTurn()) {
      this.sendingFlag = false;
      this.thinkingFlag = false;
      this.liveFlag = false;
      this.steerPending = false;
      // The strip is gone: the bubble now carries the collapsed row, and the
      // history row that replaces it holds the same record.
      this.activity = null;
      // The entries were display state for the strip; the persisted `trace`
      // (steps + durations) is what the settled summary row renders from.
      this.activityEntries = [];
      // A settled turn replayed from a live baseline is history for this
      // connection, not its end: the reopen handler decides what follows.
      if (!this.replaying) {
        this.lastSend = undefined;
        this.abortTransport();
        this.notify();
        this.notifyTurnComplete();
        this.scheduleGc();
      }
    } else {
      this.notify();
    }
  }

  /**
   * The POST was rejected because the session already has a turn in flight
   * (`SessionBusyError`). The UI only starts a new turn when it believes the
   * session is idle, so a busy answer proves its view was stale: a wake turn
   * (a finished background job reporting back) can run the conversation after
   * the stream it was watching ended.
   *
   * Instead of settling a dead turn, retry the same message as a steer on a
   * stream of its own. The server attaches it to the running turn when nothing
   * else is rendering it (`POST /chat/steer` with `stream: true`), so the
   * answer streams back here exactly like a normal reply.
   */
  private steerAfterBusy(event: SSEEvent): boolean {
    const errorText = String(event.error ?? '');
    if (!/turn in flight/i.test(errorText)) return false;
    const params = this.lastSend;
    if (!params || this.steerRetried) return false;
    this.steerRetried = true;
    devLog('[chatStream] POST rejected as busy — retrying the message as a steer', {
      sessionId: this.sessionId.slice(0, 8),
    });
    this.abortTransport();
    // The rejected turn never opened a bubble (execute threw before agent_start),
    // so the turn counter starts clean for the stream we are about to attach.
    this.activeTurns = 0;
    this.sendingFlag = true;
    this.thinkingFlag = true;
    this.liveFlag = true;
    this.steerPending = true;
    this.lastActivity = Date.now();
    this.openTransport((handlers) =>
      sseClient.start(
        `/api/projects/${this.projectId}/chat/steer`,
        {
          sessionId: this.sessionId,
          message: params.content,
          clientMsgId: params.clientMsgId,
          stream: true,
        },
        handlers.onEvent,
        handlers.onError,
        handlers.onChunk,
        handlers.onEnd,
      ),
    );
    this.notify();
    return true;
  }

  /**
   * Re-send the turn's message as a fresh turn on a new POST stream.
   *
   * Used when a steer missed its turn: the session is idle again, so the
   * request that was rejected as busy would now be accepted. The user message
   * is already in the list under its client id, so it is not applied again.
   */
  private restartTurn(params: SendTurnParams): void {
    devLog('[chatStream] steer missed its turn — retrying the message as a new turn');
    this.abortTransport();
    this.activeTurns = 0;
    this.steerPending = false;
    this.sendingFlag = true;
    this.thinkingFlag = true;
    this.liveFlag = true;
    this.lastActivity = Date.now();
    this.openTransport((handlers) =>
      sseClient.start(
        `/api/projects/${this.projectId}/chat`,
        {
          sessionId: this.sessionId,
          message: params.content,
          clientMsgId: params.clientMsgId,
          agentId: params.agentId,
          model: params.model,
          reasoningLevel: params.reasoningLevel,
        },
        handlers.onEvent,
        handlers.onError,
        handlers.onChunk,
        handlers.onEnd,
      ),
    );
    this.notify();
  }

  private failTurn(event: SSEEvent): void {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    this.timeline.flushText();
    this.retryStatusValue = null;
    this.activeTurns = 0;
    this.sendingFlag = false;
    this.thinkingFlag = false;
    this.liveFlag = false;
    this.steerPending = false;
    this.activity = null;
    this.activityEntries = [];
    this.lastSend = undefined;
    if (!this.replaying) this.abortTransport();

    const errorText = event.error || '';
    // Deliberately NOT marking this bubble as persisted: the EventBridge error
    // path persists first, but the route-level catch path sends 'error'
    // WITHOUT persisting. The fuzzy match in pruneAfterRefetch covers the
    // persisted case instead.
    // User-initiated stops arrive as "Aborted" — expected, not worth stamping.
    if (errorText && errorText !== 'Aborted' && this.assistantCreatedAt) {
      this.applyMessages([
        {
          id: this.assistantId,
          session_id: this.sessionId,
          role: 'assistant',
          content: this.timeline.cleaned,
          tool_calls: this.toolCalls.length > 0 ? [...this.toolCalls] : undefined,
          segments: [...this.timeline.segments],
          error: errorText,
          created_at: this.assistantCreatedAt || new Date().toISOString(),
        },
      ]);
    }
    this.notify();
    if (!this.replaying) {
      this.notifyTurnComplete();
      this.scheduleGc();
    }
  }
}

/**
 * The collapsed summary row of a finished turn, or undefined when the turn did
 * no visible work (a one-shot answer has nothing to summarize).
 *
 * Comes from the `done` event's `trace`, which the server accumulates while the
 * turn runs — the same record the message persister stores, so the live
 * collapse and the reloaded history agree to the number.
 */
function summarizeTurnTrace(event: SSEEvent, footer?: MessageFooter): TurnTrace | undefined {
  const raw = event.trace as
    | { reasoningMs?: unknown; toolCount?: unknown; judgeCount?: unknown; steps?: unknown }
    | undefined;
  const reasoningMs = typeof raw?.reasoningMs === 'number' ? raw.reasoningMs : 0;
  const toolCount = typeof raw?.toolCount === 'number' ? raw.toolCount : 0;
  const judgeCount = typeof raw?.judgeCount === 'number' ? raw.judgeCount : 0;
  if (reasoningMs <= 0 && toolCount <= 0 && judgeCount <= 0) return undefined;
  // Steps keep the settled summary in the order the turn ran (thinking → tool
  // → thinking). Malformed entries are dropped rather than trusted: the list
  // is rendered as-is and a bad one would throw at render time.
  const steps = Array.isArray(raw?.steps)
    ? raw.steps.flatMap((step): TraceStep[] => {
        if (!step || typeof step !== 'object') return [];
        const s = step as {
          type?: unknown;
          ms?: unknown;
          id?: unknown;
          action?: unknown;
          source?: unknown;
          fallbackReason?: unknown;
        };
        if (s.type === 'thinking' && typeof s.ms === 'number') {
          return [{ type: 'thinking', ms: s.ms }];
        }
        if (s.type === 'tool' && typeof s.id === 'string') return [{ type: 'tool', id: s.id }];
        if (s.type === 'judge' && typeof s.id === 'string') {
          return [
            {
              type: 'judge',
              id: s.id,
              ...(typeof s.ms === 'number' ? { ms: s.ms } : {}),
              // The decision travels with the step so the settled card can say
              // `tool.risk → ask` like the live row did.
              ...(typeof s.action === 'string' ? { action: s.action } : {}),
              ...(s.source === 'judge' || s.source === 'fallback' ? { source: s.source } : {}),
              ...(typeof s.fallbackReason === 'string' ? { fallbackReason: s.fallbackReason } : {}),
            },
          ];
        }
        return [];
      })
    : [];
  return {
    reasoningMs,
    toolCount,
    ...(judgeCount > 0 ? { judgeCount } : {}),
    elapsedMs: footer?.elapsed ?? 0,
    ...(steps.length > 0 ? { steps } : {}),
  };
}

/** Pull an inline media segment out of a tool output's markdown link. */
function extractMediaSegment(output: string): MessageSegment | null {
  // Match both /api/files/serve?path=... and /dl/<token>/<filename> URLs.
  // [^\[\]] (exclude both brackets) instead of [^\]] prevents a greedy match
  // from JSON array brackets like [{...}] in the output.
  const imgMatch = output.match(
    /!\[([^\[\]]*)\]\((\/(?:api\/files\/serve\?path=[^)\s]+|dl\/[^)\s]+|desktop-bridge-download\?[^)\s]+))\)/,
  );
  const linkMatch =
    !imgMatch &&
    output.match(
      /\[([^\[\]]+)\]\((\/(?:api\/files\/serve\?path=[^)\s]+|dl\/[^)\s]+|desktop-bridge-download\?[^)\s]+))\)/,
    );
  const match = imgMatch || linkMatch;
  if (!match) return null;
  const alt = match[1] || '';
  const serveUrl = match[2];
  if (!serveUrl) return null;
  const fileName = (() => {
    try {
      if (serveUrl.startsWith('/dl/')) {
        return decodeURIComponent(serveUrl.split('/').pop() || alt);
      }
      const params = new URLSearchParams(new URL(serveUrl, window.location.origin).search);
      return (
        decodeURIComponent(params.get('path') || '')
          .split('/')
          .pop() || alt
      );
    } catch {
      return alt;
    }
  })();
  const isImage = !!imgMatch;
  const isVideo = /\.(mp4|webm|mov|avi|mkv)$/i.test(fileName);
  return {
    type: 'media',
    media: {
      url: serveUrl,
      alt: alt || fileName,
      name: fileName,
      type: isVideo ? 'video' : isImage ? 'image' : 'file',
    },
  };
}

/**
 * Translation for module-level code (the store cannot use React hooks).
 * The i18n instance is initialised by main.tsx before any stream can start.
 */
function tr(key: string, options: Record<string, unknown>): string {
  try {
    return String(i18n.t(`common:${key}`, options));
  } catch {
    return '';
  }
}

/**
 * Singleton registry of per-session stream state.
 *
 * Registered on the module (not in React context) on purpose: the streams must
 * outlive route changes, including leaving the chat screen entirely.
 */
export class ChatStreamStore {
  private sessions = new Map<string, SessionStream>();
  private aliveTimer: ReturnType<typeof setInterval> | null = null;
  private visibilityBound = false;
  /** When the page last went hidden (null = visible since the last wake-up). */
  private hiddenSince: number | null = null;
  /** Last wake-up already handled — coalesces the events one resume fires. */
  private lastWakeAt = 0;

  private stream(sessionId: string, projectId: string): SessionStream {
    let stream = this.sessions.get(sessionId);
    if (!stream) {
      stream = new SessionStream(sessionId, projectId);
      this.sessions.set(sessionId, stream);
    } else if (projectId) {
      stream.projectId = projectId;
    }
    return stream;
  }

  /** Read-only access that never creates state (React render path). */
  peek(sessionId?: string): SessionStream | undefined {
    return sessionId ? this.sessions.get(sessionId) : undefined;
  }

  snapshot(sessionId?: string): ChatStreamSnapshot {
    if (!sessionId) return EMPTY_SNAPSHOT;
    return this.sessions.get(sessionId)?.getSnapshot() ?? EMPTY_SNAPSHOT;
  }

  isSending(sessionId?: string): boolean {
    if (!sessionId) return false;
    return this.sessions.get(sessionId)?.isSending() ?? false;
  }

  subscribe(sessionId: string, listener: () => void): () => void {
    const stream = this.stream(sessionId, '');
    return stream.subscribe(listener);
  }

  subscribeTurnComplete(sessionId: string, listener: () => void): () => void {
    return this.stream(sessionId, '').onTurnComplete(listener);
  }

  /** Start a turn from the chat input. */
  send(sessionId: string, projectId: string, params: SendTurnParams): void {
    this.stream(sessionId, projectId).send(params);
    this.ensureAliveWatcher();
  }

  /** Local echo for messages that arrive outside the SSE stream (steer). */
  echo(sessionId: string, projectId: string, messages: Message[], clearPrevious = false): void {
    this.stream(sessionId, projectId).echo(messages, clearPrevious);
  }

  /** A steer message was queued: keep the running turn's strip, split the bubble. */
  noteSteer(sessionId: string, projectId: string): void {
    this.stream(sessionId, projectId).noteSteer();
    this.ensureAliveWatcher();
  }

  /**
   * Ask the server whether this session still has a LIVE turn and attach to it
   * if so. Called when a session is opened, and again when the page wakes up
   * (visibility, bfcache restore, network regained) — the moments a reload, a
   * backgrounded phone, a suspended PWA or a turn started in another tab
   * become visible again.
   *
   * The probe is `liveOnly`, so a settled turn inside the hub's retention
   * window answers `idle` instead of being replayed over fetched history; that
   * is what makes repeated probing safe on mobile (where the app may never
   * reload). Throttled per session and skipped while this store already owns a
   * stream.
   */
  ensureAttached(sessionId: string, projectId: string): void {
    const stream = this.stream(sessionId, projectId);
    if (stream.isBusy()) return;
    if (stream.probeIsFresh()) return;
    stream.resume({ liveOnly: true });
    this.ensureAliveWatcher();
  }

  /**
   * The page woke up. Repair a stream that looks dead and, for the session the
   * user is looking at, re-probe for a turn that started while we were away.
   *
   * @param force - the carrier reported a genuine resume (persisted pageshow).
   */
  handleWake(currentSessionId?: string, projectId?: string, force = false): void {
    const now = Date.now();
    const hiddenFor = this.hiddenSince === null ? 0 : now - this.hiddenSince;
    this.hiddenSince = null;
    // Probing is throttled on its own and is the only path that discovers a
    // turn started elsewhere, so it runs even when the wake-up is coalesced
    // with a sibling event (visibilitychange + focus + pageshow).
    if (currentSessionId && projectId) this.ensureAttached(currentSessionId, projectId);
    if (now - this.lastWakeAt < WAKE_EVENT_DEBOUNCE_MS) return;
    this.lastWakeAt = now;
    for (const stream of this.sessions.values()) stream.wake(hiddenFor, force);
  }

  /** The network came back: retry stalled streams immediately. */
  handleOnline(): void {
    for (const stream of this.sessions.values()) stream.retryNow();
  }

  pruneAfterRefetch(sessionId: string | undefined, fetched: Message[]): void {
    if (!sessionId) return;
    this.sessions.get(sessionId)?.pruneAfterRefetch(fetched);
  }

  /** Test/teardown seam. */
  drop(sessionId: string, expected?: SessionStream): void {
    const stream = this.sessions.get(sessionId);
    if (!stream) return;
    if (expected && stream !== expected) return;
    stream.dispose();
    this.sessions.delete(sessionId);
  }

  reset(): void {
    for (const sessionId of [...this.sessions.keys()]) this.drop(sessionId);
    if (this.aliveTimer) {
      clearInterval(this.aliveTimer);
      this.aliveTimer = null;
    }
    this.hiddenSince = null;
    this.lastWakeAt = 0;
  }

  /**
   * Wake-up / timeout watchdog shared by all sessions. Browsers throttle
   * timers in a background tab, so `visibilitychange` is the reliable trigger;
   * the interval only covers a tab that stays visible while its socket died.
   */
  private ensureAliveWatcher(): void {
    if (typeof document !== 'undefined' && !this.visibilityBound) {
      this.visibilityBound = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') {
          this.hiddenSince = Date.now();
          return;
        }
        this.handleWake();
      });
      // bfcache restore (iOS/Android return to a suspended page) and a
      // regained network are both "the world changed" moments for a stream.
      window.addEventListener('pageshow', (event) => {
        this.handleWake(undefined, undefined, (event as PageTransitionEvent).persisted === true);
      });
      // A standalone PWA resumed from the app switcher does not always report a
      // visibility round-trip; focus is the belt to that braces.
      window.addEventListener('focus', () => this.handleWake());
      window.addEventListener('online', () => this.handleOnline());
    }
    if (this.aliveTimer) return;
    if (typeof setInterval === 'undefined') return;
    let lastTick = Date.now();
    this.aliveTimer = setInterval(() => {
      if (this.sessions.size === 0) {
        if (this.aliveTimer) clearInterval(this.aliveTimer);
        this.aliveTimer = null;
        return;
      }
      const now = Date.now();
      const drift = now - lastTick - ALIVE_SWEEP_MS;
      lastTick = now;
      if (drift >= WAKE_FORCE_REATTACH_MS && pageIsVisible()) {
        // Wall-clock drift: timers do not run while the app is suspended, so a
        // tick that should have been 15s ago is how a frozen page announces
        // itself on the way back. iOS does not always report a visibility
        // round-trip in standalone mode, so this is the fallback that still
        // rebuilds the transport after a lock-screen or an app switch.
        for (const stream of this.sessions.values()) stream.wake(drift);
        return;
      }
      for (const stream of this.sessions.values()) stream.checkAlive();
    }, ALIVE_SWEEP_MS);
  }
}

/** Module-level singleton — streams outlive every component. */
export const chatStreamStore = new ChatStreamStore();
