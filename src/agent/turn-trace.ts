/**
 * Splitting a turn's work trace at its pause cards.
 *
 * A reply is not one uninterrupted stretch of work: an approval or an
 * `ask_user_question` stops it, the operator answers, and the agent continues.
 * The transcript already reflects that — text streamed before a card keeps its
 * own row above it (live, the stream store closes the bubble; in history, the
 * persister splits the assistant group at each card row). The *trace* has to be
 * split the same way, or the last row's summary counts tool calls that ran
 * before the question it sits under, and the live strip keeps replaying
 * pre-pause steps beneath a card that is already answered.
 *
 * The split rule is the step's server timestamp: a step belongs to the group
 * whose window contains it. `at` is a splitting aid only — it is stripped before
 * the snapshot is emitted on the wire or persisted, because nothing downstream
 * needs it.
 */

/** A step with the server timestamp that placed it inside the turn. */
export type TimedTraceStep =
  | { type: 'thinking'; ms: number; at: number }
  /**
   * `name` is the tool's own name, carried for the case where the call itself
   * never reaches a row: the summary can then still say WHICH tool ran instead
   * of degrading to a bare "tool call (details unavailable)".
   */
  | { type: 'tool'; id: string; at: number; name?: string }
  /**
   * One judge-kernel decision (`id` is the decision point, e.g. `tool.risk`).
   * A judge call is work the turn waited for — blocking the tool or the round
   * for up to `judge.timeoutMs` — so it is a step, not invisible overhead.
   *
   * `action`/`source`/`fallbackReason` are the decision itself. They are carried
   * on the step (not left to the ledger alone) so the settled summary can replay
   * the same row the live strip showed — `tool.risk → ask` — instead of degrading
   * to a bare point id once the turn is reloaded.
   */
  | {
      type: 'judge';
      id: string;
      ms: number;
      at: number;
      /** The policy action that was applied (`allow`, `ask`, `keep-all`…). */
      action?: string;
      /** Judged by the model, or the pre-judge fallback. */
      source?: 'judge' | 'fallback';
      fallbackReason?: string;
    };

/** What the dispatcher accumulates: ordered steps, totals derived from them. */
export interface TurnTraceAccumulator {
  steps: TimedTraceStep[];
}

/** One step as emitted on the wire and stored in `metadata.trace`. */
export type TraceStepSnapshot =
  | { type: 'thinking'; ms: number }
  | { type: 'tool'; id: string; name?: string }
  | {
      type: 'judge';
      id: string;
      ms: number;
      action?: string;
      source?: 'judge' | 'fallback';
      fallbackReason?: string;
    };

/** The shape emitted on the wire and stored in `metadata.trace`. */
export interface TraceSnapshot {
  reasoningMs: number;
  toolCount: number;
  /** Judge decisions this segment waited for (any decision point, any mode). */
  judgeCount: number;
  steps: TraceStepSnapshot[];
}

/**
 * Totals recomputed from a subset of steps.
 *
 * Derived rather than carried, so a slice can never disagree with what it
 * displays. A tool call without an id has no step (the dispatcher counts it but
 * cannot place it in the order), which is the one way the sum can land below
 * the turn's own tool count.
 */
function totalsOf(steps: TimedTraceStep[]): {
  reasoningMs: number;
  toolCount: number;
  judgeCount: number;
} {
  let reasoningMs = 0;
  let toolCount = 0;
  let judgeCount = 0;
  for (const step of steps) {
    if (step.type === 'thinking') reasoningMs += step.ms;
    else if (step.type === 'tool') toolCount += 1;
    else judgeCount += 1;
  }
  return { reasoningMs, toolCount, judgeCount };
}

/**
 * Steps from `index` on — the segment that began there.
 *
 * The live dispatcher tracks segments by position rather than by clock: a tool
 * can start in the same millisecond a card is raised, and a timestamp compare
 * would then put one step on both sides.
 */
export function traceFromIndex(trace: TurnTraceAccumulator, index: number): TurnTraceAccumulator {
  return { steps: trace.steps.slice(index) };
}

/**
 * Split at a pause card: `before` is the work the card interrupted, `after` is
 * everything that happened once the operator answered. Both halves keep their
 * timestamps, so a turn with two cards can be split again.
 */
export function splitTraceAt(
  trace: TurnTraceAccumulator,
  cutoffMs: number,
): { before: TurnTraceAccumulator; after: TurnTraceAccumulator } {
  const before: TimedTraceStep[] = [];
  const after: TimedTraceStep[] = [];
  for (const step of trace.steps) ((step.at ?? 0) < cutoffMs ? before : after).push(step);
  return { before: { steps: before }, after: { steps: after } };
}

/** Public snapshot of an accumulator: timestamps never leave the server. */
export function summarizeTrace(trace: TurnTraceAccumulator): TraceSnapshot {
  return { ...totalsOf(trace.steps), steps: trace.steps.map(stripTimestamp) };
}

function stripTimestamp(step: TimedTraceStep): TraceStepSnapshot {
  if (step.type === 'thinking') return { type: 'thinking', ms: step.ms };
  if (step.type === 'judge') {
    return {
      type: 'judge',
      id: step.id,
      ms: step.ms,
      // Spread-when-present: an older row without a decision keeps its exact
      // shape, and a fallback step is not a `judge` step claiming an action it
      // never produced.
      ...(step.action ? { action: step.action } : {}),
      ...(step.source ? { source: step.source } : {}),
      ...(step.fallbackReason ? { fallbackReason: step.fallbackReason } : {}),
    };
  }
  // Spread-when-present: an older row without a name keeps its exact shape.
  return { type: 'tool', id: step.id, ...(step.name ? { name: step.name } : {}) };
}
