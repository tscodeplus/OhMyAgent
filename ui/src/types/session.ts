import type { HarnessImprovementProposal } from '../components/chat/HarnessImprovementCard';

export interface Session {
  id: string;
  project_id: string;
  chat_id: string;
  /**
   * The channel that wrote this transcript (`webui`, `feishu`, …), and the
   * transport handle a bot binding names for it. Both are null/absent on rows
   * written before those columns existed.
   */
  channel?: string | null;
  external_chat_id?: string | null;
  title?: string;
  /** INTEGER ms (from SQLite Date.now()) or legacy TEXT timestamp. */
  created_at: number | string;
  /** INTEGER ms (from SQLite Date.now()) or legacy TEXT timestamp. */
  updated_at: number | string;
  metadata?: Record<string, unknown>;
}

/**
 * One page of a project's own chats (`GET /api/projects/:id/sessions`).
 *
 * Ordered by last activity, newest first, and paged with the same
 * `(updated_at, id)` cursor the inbox and archive use — see
 * `sessionCursorWhere()` on the server.
 */
export interface SessionListPage {
  items: Session[];
  hasMore: boolean;
}

export interface MessageImage {
  url: string;
  alt?: string;
}

export interface MessageFile {
  name: string;
  path: string;
  size?: number;
}

/** Archived WAV clip for a voice-turn message (user upload or spoken reply). */
export interface MessageVoiceAudio {
  url: string;
  role: 'user' | 'assistant';
  durationMs: number;
  sampleRate: number;
}

/**
 * A worker dispatch anchored to the message that made the call.
 *
 * Written by the server beside the tool call, so the task card is drawn where
 * the task started (and stays after a reload) instead of only in the later wake
 * notice.
 */
export interface TaskAnchor {
  jobId: string;
  /** Human title of the task, when the dispatch had one. */
  title?: string;
  /** The tool call this task belongs to, for placing it in the timeline. */
  toolCallId?: string;
}

export interface Message {
  id: string;
  session_id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  /** Collapsed summary of the work that produced this reply (durations and
   *  counts only). Written by the server when the turn settles and rendered as
   *  a one-line row above the bubble, replacing the live activity strip. The
   *  reasoning text itself is never persisted. */
  trace?: TurnTrace;
  tool_calls?: ToolCall[];
  /** Chronological timeline of text and tool calls within this message.
   *  When present, the UI renders segments in order (interleaved text and
   *  tool cards) instead of rendering all text first then all tool calls
   *  at the bottom. Set on streaming messages and reconstructed by the API
   *  for persisted history from block-order metadata. */
  segments?: MessageSegment[];
  /**
   * Worker dispatches started by this message, anchored to their tool call.
   *
   * Persisted beside the call so the task card survives a reload at the point
   * the task started; the later wake notice only references it.
   */
  tasks?: TaskAnchor[];
  footer?: MessageFooter;
  created_at: number | string;
  /** Approval request data (shown as ApprovalCard in the message list). */
  approval?: MessageApproval;
  /** User question data (shown as UserQuestionCard in the message list). */
  userQuestion?: UserQuestion;
  /** Self-Harness improvement proposal (shown as HarnessImprovementCard in the message list). */
  harnessImprovement?: HarnessImprovementProposal;
  /** Images generated or referenced by the agent. */
  images?: MessageImage[];
  /** Files generated or referenced by the agent (download links). */
  files?: MessageFile[];
  /** Playable historical voice clip (voice turns only). */
  voiceAudio?: MessageVoiceAudio;
  /** Skill name that was activated for this message (from metadata). */
  skill_activated?: string;
  /**
   * This user message was a steer: it was injected into the turn that was
   * already running (instead of starting one of its own), so the model answered
   * it inside the reply above and there is no separate reply below.
   */
  steer?: boolean;
  /** Provider/stream error that ended this message's turn (from metadata).
   *  Legacy rows store a raw string; new rows store a structured object. */
  error?: string | ChatProviderError;
}

/** Category of a provider/stream failure, for friendly WebUI surfacing. */
export type ProviderErrorKind = 'rate_limited' | 'model_not_found' | 'auth' | 'network' | 'unknown';

/** Structured provider error shown in the chat bubble (friendly + raw detail). */
export interface ChatProviderError {
  kind: ProviderErrorKind;
  /** Raw provider error, e.g. "404 status code (no body)" — shown in a collapsible detail. */
  rawError: string;
  /** Models attempted before failure, e.g. ["nvidia/moonshotai/kimi-k2.6"]. */
  failedModels?: string[];
}

export interface MediaSegmentItem {
  url: string;
  alt?: string;
  name?: string;
  type: 'image' | 'video' | 'file';
  size?: number;
}

export interface MessageSegment {
  type: 'text' | 'tool_call' | 'media' | 'skill' | 'guard' | 'task';
  content?: string;
  toolCall?: ToolCall;
  media?: MediaSegmentItem;
  /** Skill name for 'skill' type segments. */
  name?: string;
  /** Guard notice kind for 'guard' segments: budget_warning | budget_halt |
   *  repeat_failure | repeat_success | job_result. Rendered as a localized trace note. */
  kind?: string;
  /** Model-facing wording of a 'guard' notice (tooltip / unknown-kind fallback). */
  text?: string;
  /** Identity shared with the live notice (see the `guard` SSE event): the
   *  client drops its live card once a row carries this id. */
  id?: string;
  /** Wall-clock of the job a `job_result` notice reports, for the trace label. */
  elapsedMs?: number;
  /** Verdict of the job a `job_result` notice reports (`success`, `error`, …). */
  status?: string;
  /** Human title of the task, so the notice names it instead of leading with its id. */
  title?: string;
  /** Job a 'task' segment anchors (the live twin of `TaskAnchor`). */
  jobId?: string;
  /**
   * The tool call a 'task' segment belongs to. Set while the call runs, so the
   * end of the call can fill in the job id (or retire the card).
   */
  toolCallId?: string;
  /** The dispatch produced no job (refused, errored): the card says so instead
   *  of promising a task that will never arrive. */
  failed?: boolean;
}

export interface MessageApproval {
  approvalId: string;
  command: string;
  risk: 'low' | 'medium' | 'high';
  reason?: string;
  status: 'pending' | 'approved' | 'rejected';
  decision?: string;
  /** Set when auto-rejected by timeout/expiry (e.g. 'timeout', 'expired_before_recovery'). */
  timeoutReason?: string;
}

export interface UserQuestion {
  requestId: string;
  question: string;
  options: Array<{ label: string; value: string }>;
  /** 'pending' | 'answered' */
  status: 'pending' | 'answered';
  answer?: string;
}

export interface MessageFooter {
  model?: string;
  agentName?: string;
  completed?: boolean;
  elapsed?: number;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  showUsage?: boolean;
  showCacheHitRate?: boolean;
  /** Whether this message should render its reasoning strength. */
  showReasoning?: boolean;
  /**
   * Strength the turn ran at. `policy` is what the turn asked for (`auto` or a
   * concrete level), `level` is what the gateway actually applied — so an
   * `auto` turn renders as `自动→高`. `level` can itself be `auto` for a model
   * that decides its own strength, which collapses to the plain `自动` label.
   */
  reasoning?: { policy: string; level: string };
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  output?: string;
  status: 'running' | 'success' | 'error';
  /** Wall-clock duration the call took. Measured by the gateway, so a replayed
   *  stream and the persisted history agree on it. */
  durationMs?: number;
}

/**
 * One turn's work in two numbers.
 *
 * Live, the WebUI shows the full trace (reasoning text, tool rows, elapsed
 * clock); once the turn settles only this record survives — a single line the
 * user can read at a glance, and the reason a reloaded conversation still says
 * "this answer took 12s of thinking and 4 tool calls" without storing a
 * thinking transcript in the database.
 */
export interface TurnTrace {
  /** Time spent streaming reasoning, summed over the turn's phases. */
  reasoningMs: number;
  /** Tool calls executed in the turn. */
  toolCount: number;
  /**
   * Judge-kernel decisions the turn waited for. Work, not overhead: each is a
   * blocking classifier call (up to `judge.timeoutMs`) the answer was gated on.
   * Absent on rows persisted by older builds.
   */
  judgeCount?: number;
  /** Wall-clock length of the turn, when the footer reported one. */
  elapsedMs?: number;
  /**
   * The turn's phases in the order they ran — what the expanded summary row
   * replays. The reasoning TEXT is never part of this record (live only), so a
   * thinking step carries its duration and nothing else.
   */
  steps?: TraceStep[];
}

export type TraceStep =
  | { type: 'thinking'; ms: number }
  /**
   * `id` joins the step to a persisted call in the same message's `tool_calls`.
   * `name` is the tool's own name, kept for rows whose call never landed: the
   * timeline can then still say which tool ran.
   */
  | { type: 'tool'; id: string; name?: string }
  /**
   * `id` is the judge decision point (`tool.risk`, `memory.inject`, …). The
   * decision itself (`action`, `source`, `fallbackReason`) is stored with the
   * step so a reloaded conversation shows what the judge answered, not only
   * that it was asked.
   */
  | {
      type: 'judge';
      id: string;
      ms?: number;
      action?: string;
      source?: 'judge' | 'fallback';
      fallbackReason?: string;
    };
