/**
 * Context-window telemetry — how close each session is to needing a trim.
 *
 * The trim is silent when it does not fire, which is exactly the state an
 * operator wants to verify ("is my 55k-token turn actually near the budget?")
 * and used to be impossible to answer without a debug log per turn. This keeps
 * the last plan per session in memory (bounded) so `/api/health` can report the
 * peaks without a line of logging per turn.
 */

export interface ContextTurnStats {
  sessionId: string;
  /** Entries in the transcript handed to the transform. */
  transcriptMessages: number;
  /** Entries actually sent (after the window trim). */
  sentMessages: number;
  /** Estimated conversation tokens sent. */
  tokens: number;
  /** Budget the plan was made against. */
  budgetTokens: number;
  /** Fraction of the budget in use, 0..1+. */
  pressure: number;
  trimmed: boolean;
  at: number;
}

export interface ContextStatsSnapshot {
  sessions: number;
  /** Sessions whose last request needed a trim. */
  trimmedSessions: number;
  /** Highest budget pressure seen, with the session it came from. */
  worstPressure: ContextTurnStats | undefined;
  /** The most transcript entries a single request has had to carry. */
  maxTranscriptMessages: number;
}

const MAX_SESSIONS = 500;
const bySession = new Map<string, ContextTurnStats>();

/** Record one plan. Called once per LLM request. */
export function recordContextTurn(stats: Omit<ContextTurnStats, 'pressure' | 'at'>): void {
  const entry: ContextTurnStats = {
    ...stats,
    pressure: stats.budgetTokens > 0 ? stats.tokens / stats.budgetTokens : 0,
    at: Date.now(),
  };
  bySession.delete(entry.sessionId);
  bySession.set(entry.sessionId, entry);
  if (bySession.size > MAX_SESSIONS) {
    const oldest = bySession.keys().next();
    if (!oldest.done) bySession.delete(oldest.value);
  }
}

export function getContextStatsSnapshot(): ContextStatsSnapshot {
  let trimmedSessions = 0;
  let worstPressure: ContextTurnStats | undefined;
  let maxTranscriptMessages = 0;
  for (const stats of bySession.values()) {
    if (stats.trimmed) trimmedSessions++;
    if (!worstPressure || stats.pressure > worstPressure.pressure) worstPressure = stats;
    if (stats.transcriptMessages > maxTranscriptMessages) {
      maxTranscriptMessages = stats.transcriptMessages;
    }
  }
  return { sessions: bySession.size, trimmedSessions, worstPressure, maxTranscriptMessages };
}

/** Forget a session (eviction) so the snapshot does not hold dead chat ids. */
export function forgetContextStats(sessionId: string): void {
  bySession.delete(sessionId);
}

/** Reset (tests). */
export function resetContextStats(): void {
  bySession.clear();
}
