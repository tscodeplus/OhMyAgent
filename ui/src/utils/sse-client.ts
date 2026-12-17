import { getToken } from './api';
import type { HarnessImprovementProposal } from '../components/chat/HarnessImprovementCard';

export type SSEEventType =
  | 'text_delta'
  | 'tool_call_start'
  | 'tool_call_end'
  /**
   * The job a dispatch tool just created (OhMyAgent): `task` is the anchor the
   * persisted row will carry, `toolCallId` the call whose card it belongs to.
   * Sent as soon as the job exists, not when the call returns.
   */
  | 'task_started'
  /** Partial output of the tool in flight, throttled by the gateway (one line). */
  | 'tool_progress'
  | 'thinking'
  /**
   * Live agent phase (OhMyAgent): `phase` carries what the agent is doing
   * inside the turn (`reasoning` | `composing` | `tool`), the model round it
   * belongs to, when it started, and the tool name for a `tool` phase. It is
   * state, not progress: the activity strip renders it and ticks its own clock.
   */
  | 'phase'
  /**
   * Judge-kernel decision (OhMyAgent): one row for the activity strip, carrying
   * the decision point, the policy action, the measured latency and whether a
   * model judged it or the hard-coded fallback answered.
   */
  | 'judge_decision'
  | 'done'
  | 'error'
  | 'turn_start'
  | 'approval_required'
  | 'approval_resolved'
  | 'approval_status'
  | 'skill_activated'
  /**
   * A guard notice entered the model's context (OhMyAgent): `id` is the
   * identity the persisted trace note carries too, `kind` the label, `text`
   * the model-facing wording, `elapsedMs` the job's wall clock and `status` its
   * verdict. Rendered as
   * a trace note in the timeline, then replaced by the saved row.
   */
  | 'guard'
  | 'stream_retry'
  | 'user_question'
  | 'user_question_resolved'
  | 'harness_improvement'
  /**
   * Re-attach frames (GET .../chat/stream). `resume` opens with a compact
   * baseline of the in-flight turn — its events are replayed through the same
   * reducer that consumed them live, so the client rebuilds the stream state
   * it lost. `idle` means there is no turn to recover; `resume_unavailable`
   * means the server's baseline outgrew its cap.
   */
  | 'resume'
  | 'idle'
  | 'resume_unavailable'
  /**
   * A streaming steer found the turn already owned by another client: the
   * message was injected there, so this connection has nothing left to show.
   */
  | 'steer_delivered';

export interface SSEEvent {
  type: SSEEventType;
  data?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  /** Measured wall-clock duration of a finished tool call. */
  durationMs?: number;
  error?: string;
  message?: string;
  // Approval-related fields
  approvalId?: string;
  command?: string;
  risk?: 'low' | 'medium' | 'high';
  reason?: string;
  decision?: string;
  footer?: Record<string, unknown>;
  /** Live phase fields (see the `phase` event). `judging` is the judge kernel
   *  waiting on its provider — a pause the model is not responsible for. */
  phase?: 'reasoning' | 'composing' | 'tool' | 'judging';
  /** Decision point of a `judging` phase or a `judge_decision` row. */
  judgePoint?: string;
  pointId?: string;
  /** Judge verdict fields (`judge_decision`): who answered, what was applied. */
  source?: 'judge' | 'fallback';
  action?: string;
  fallbackReason?: string;
  latencyMs?: number;
  mode?: string;
  /** LLM round within the turn, 1-based. */
  round?: number;
  /** Epoch ms the phase started (server clock). */
  since?: number;
  /** Turn summary attached to `done` (counts and durations, never text). */
  trace?: { reasoningMs?: number; toolCount?: number; judgeCount?: number; steps?: unknown[] };
  /** Guard notice fields (see the `guard` event). */
  id?: string;
  kind?: string;
  text?: string;
  elapsedMs?: number;
  /** Verdict of the job a `job_result` notice reports (`success`, `error`, …). */
  status?: string;
  /**
   * The worker dispatch a finished tool call started (`tool_call_end`): the
   * live twin of the persisted task anchor, so the card renders at the call
   * instead of waiting for the row at the end of the turn.
   */
  task?: { jobId: string; title?: string };
  // User question fields
  requestId?: string;
  question?: string;
  options?: Array<{ label: string; value: string }>;
  answer?: string;
  // Self-Harness improvement proposal fields
  proposal?: HarnessImprovementProposal;
  /** Re-attach (`resume`) fields. */
  streamId?: string;
  /** Monotone index of the newest event folded into the baseline. */
  index?: number;
  /** False when the replayed turn already finished (its log ends with done/error). */
  live?: boolean;
  /** Epoch ms: the turn start on a `resume` frame, the call start on
   *  `tool_call_start`. Server clock either way. */
  startedAt?: number;
  /** Compacted event log replaying the turn from its start. */
  events?: SSEEvent[];
}

type EventHandler = (event: SSEEvent) => void;

export interface SSEClient {
  start: (
    url: string,
    body: unknown,
    onEvent: EventHandler,
    onError?: (error: Error) => void,
    /** Called on every received chunk — including keepalive comment lines.
     *  Use this to feed a heartbeat so long silent phases (running tools,
     *  approval waits) don't trip client-side no-event timeouts. */
    onChunk?: () => void,
    /** Called when the response body ends (server closed, network died, or the
     *  caller aborted). Lets the caller tell a finished turn from a dropped
     *  transport. */
    onEnd?: () => void,
  ) => AbortController;
  /**
   * Open a server-push stream with GET (no request body). Used for re-attaching
   * to an in-flight turn: the server answers with the `resume` baseline or
   * `idle` and then keeps the connection open for the live tail.
   */
  open: (
    url: string,
    onEvent: EventHandler,
    onError?: (error: Error) => void,
    onChunk?: () => void,
    onEnd?: () => void,
  ) => AbortController;
}

/** Read an SSE response body, invoking the handlers for each parsed frame. */
async function consume(
  response: Response,
  onEvent: EventHandler,
  onError: (error: Error) => void,
  onChunk?: () => void,
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) {
    onError(new Error('No response body'));
    return;
  }

  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      // Feed the heartbeat for ANY received data (including the server's
      // ": ping" keepalive comments) before parsing.
      onChunk?.();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') {
          onEvent({ type: 'done' });
          continue;
        }
        try {
          onEvent(JSON.parse(data) as SSEEvent);
        } catch {
          // Skip unparseable lines
        }
      }
    }
  } catch (err) {
    if ((err as Error).name !== 'AbortError') {
      onError(err as Error);
    }
  }
}

export function createSSEClient(): SSEClient {
  return {
    start(url, body, onEvent, onError, onChunk, onEnd) {
      const controller = new AbortController();
      const token = getToken();

      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
        .then(async (response) => {
          if (!response.ok) {
            const err = await response.json().catch(() => ({ message: 'SSE connection failed' }));
            onError?.(new Error(err.message || 'SSE connection failed'));
            return;
          }
          await consume(response, onEvent, onError ?? (() => {}), onChunk);
        })
        .catch((err) => {
          if (err.name !== 'AbortError') {
            onError?.(err);
          }
        })
        .finally(() => onEnd?.());

      return controller;
    },

    open(url, onEvent, onError, onChunk, onEnd) {
      const controller = new AbortController();
      const token = getToken();

      fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: controller.signal,
      })
        .then(async (response) => {
          if (!response.ok) {
            onError?.(new Error(`SSE re-attach failed (${response.status})`));
            return;
          }
          await consume(response, onEvent, onError ?? (() => {}), onChunk);
        })
        .catch((err) => {
          if (err.name !== 'AbortError') {
            onError?.(err);
          }
        })
        .finally(() => onEnd?.());

      return controller;
    },
  };
}
