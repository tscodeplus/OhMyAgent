import type { HarnessImprovementProposal } from '../components/chat/HarnessImprovementCard';

export interface Session {
  id: string;
  project_id: string;
  chat_id: string;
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

export interface Message {
  id: string;
  session_id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  /** Chronological timeline of text and tool calls within this message.
   *  When present, the UI renders segments in order (interleaved text and
   *  tool cards) instead of rendering all text first then all tool calls
   *  at the bottom. Set on streaming messages and reconstructed by the API
   *  for persisted history from block-order metadata. */
  segments?: MessageSegment[];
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
  /** Skill name that was activated for this message (from metadata). */
  skill_activated?: string;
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
  type: 'text' | 'tool_call' | 'media' | 'skill' | 'guard';
  content?: string;
  toolCall?: ToolCall;
  media?: MediaSegmentItem;
  /** Skill name for 'skill' type segments. */
  name?: string;
  /** Guard notice kind for 'guard' segments: budget_warning | budget_halt |
   *  repeat_failure | repeat_success. Rendered as a localized trace note. */
  kind?: string;
  /** Model-facing wording of a 'guard' notice (tooltip / unknown-kind fallback). */
  text?: string;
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
}
