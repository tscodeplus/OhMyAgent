/**
 * Per-turn visibility into judge calls.
 *
 * The judge runs *inside* a turn — tool admission before the model round, the
 * injection screen around a tool result, memory points after the answer — and it
 * spends real wall-clock time on a provider that the chat surface knows nothing
 * about: `judge.timeoutMs` defaults to 5s, so a blocked tool looks exactly like
 * a stalled agent. The engine is process-wide and knows only the session id, so
 * the reporting path is a session-scoped tap: a surface that wants to show the
 * work (the WebUI activity strip) registers a listener for the session it
 * streams, and everything else — IM channels, background sweeps, tests — has no
 * listener and pays one map lookup per call.
 *
 * Reporting is best-effort by construction: a listener that throws must never
 * become a judge failure, because a judge failure is a policy fallback and this
 * is display-only.
 */

import type { FallbackReason, JudgmentSource, JudgeMode } from './types.js';

/** What one judge call is about to do / just did. */
export interface JudgeObservation {
  /** Decision point, e.g. `tool.risk` — what the strip labels the row. */
  pointId: string;
  /** Effective mode of the point (`shadow` still calls the provider). */
  mode: JudgeMode;
}

/** The end of one judge call. */
export interface JudgeVerdictObservation extends JudgeObservation {
  source: JudgmentSource;
  /** Set only when no judgment happened (and why). */
  fallbackReason?: FallbackReason;
  /** Measured by the engine, so the strip and the ledger agree. */
  latencyMs: number;
  /** The policy action that was applied (`allow`, `discard`, `keep-all`…). */
  action?: string;
}

export interface JudgeTurnObserver {
  /**
   * A provider call is about to start for this point. A point that
   * short-circuits locally (circuit open, no key, mode off) never reports a
   * start: nothing was asked, so nothing is in flight to explain.
   */
  onJudgeStart(info: JudgeObservation): void;
  onJudgeEnd(info: JudgeVerdictObservation): void;
}

const listeners = new Map<string, Set<JudgeTurnObserver>>();

/**
 * Watch judge calls of one session. Returns the detach handle — a turn that
 * ends must call it, or the record keeps a dead surface alive.
 */
export function attachJudgeObserver(sessionId: string, observer: JudgeTurnObserver): () => void {
  let set = listeners.get(sessionId);
  if (!set) {
    set = new Set();
    listeners.set(sessionId, set);
  }
  set.add(observer);
  return () => {
    const current = listeners.get(sessionId);
    if (!current) return;
    current.delete(observer);
    if (current.size === 0) listeners.delete(sessionId);
  };
}

/** Number of live listeners — a leak in a long-lived process is a bug, not a cost. */
export function judgeObserverCount(sessionId?: string): number {
  if (sessionId !== undefined) return listeners.get(sessionId)?.size ?? 0;
  let total = 0;
  for (const set of listeners.values()) total += set.size;
  return total;
}

function emit(sessionId: string | undefined, fn: (observer: JudgeTurnObserver) => void): void {
  if (!sessionId) return;
  const set = listeners.get(sessionId);
  if (!set) return;
  for (const observer of set) {
    try {
      fn(observer);
    } catch {
      // Display-only: a broken surface must not turn into a judge verdict.
    }
  }
}

/** Fan out a start to every listener of the session. */
export function notifyJudgeStart(sessionId: string | undefined, info: JudgeObservation): void {
  emit(sessionId, (observer) => observer.onJudgeStart(info));
}

/** Fan out an end to every listener of the session. */
export function notifyJudgeEnd(sessionId: string | undefined, info: JudgeVerdictObservation): void {
  emit(sessionId, (observer) => observer.onJudgeEnd(info));
}
