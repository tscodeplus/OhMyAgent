/**
 * Token-estimate calibration — per-session correction from provider truth.
 *
 * `estimateTokensForText` is a CJK-aware heuristic; the provider's tokenizer is
 * the ground truth. Both the compression trigger (context-transform.ts) and the
 * trim budget (context-budget.ts) size themselves off the estimate, so a
 * systematic drift delays compression until the provider rejects the request or
 * trims earlier than needed — a re-billed cache anchor in both cases.
 *
 * The loop closes where the truth already arrives: `event-bridge.ts` reads the
 * usage of every response for the cache verdict. This module pairs that actual
 * prompt-token count with the transform's estimate for the same request and
 * keeps a per-session exponential moving average of `actual / estimated`.
 *
 * Pairing is by recency, not by request id: per session the LLM calls are
 * sequential (the agent loop awaits each tool cycle), so the invariant is
 *   estimate(N) → usage(N) → estimate(N+1) → usage(N+1) …
 * and "the pending estimate at the moment the usage arrives" is the right pair.
 * A usage with no pending estimate is skipped, never guessed.
 *
 * The factor is consumed ONLY by the compression trigger. The trim budget
 * deliberately stays on the nominal estimate: it is resolved once per runtime
 * and pins the cache anchor (`context-budget.ts`), so letting a moving average
 * move it would re-pin on calibration drift — one full re-bill per drift step —
 * exactly what the pin exists to prevent.
 */

/** Ratio clamp: a sample outside this is a pairing artifact, not drift. */
const RATIO_MIN = 0.5;
const RATIO_MAX = 2.0;

/** The published factor clamps tighter than the sample clamp. */
const FACTOR_MIN = 0.7;
const FACTOR_MAX = 1.5;

/** Samples before the factor is trusted (published as 1 until then). */
const MIN_SAMPLES = 4;

/** EMA weight of a new sample. */
const SAMPLE_WEIGHT = 0.2;

/** Bounded — one entry per live chat. */
const MAX_SESSIONS = 500;

interface PendingEstimate {
  estimated: number;
  at: number;
}

const pendingBySession = new Map<string, PendingEstimate>();
const factorBySession = new Map<string, number>();
const samplesBySession = new Map<string, number>();

function evictOldest(map: Map<string, unknown>): void {
  if (map.size <= MAX_SESSIONS) return;
  const oldest = map.keys().next();
  if (!oldest.done) map.delete(oldest.value);
}

/**
 * Record the transform's estimate for the request about to be sent. Called once
 * per LLM request, right before the prompt leaves the transform.
 */
export function recordContextEstimate(sessionId: string, estimatedTokens: number): void {
  if (!sessionId || !(estimatedTokens > 0)) return;
  pendingBySession.set(sessionId, { estimated: estimatedTokens, at: Date.now() });
  evictOldest(pendingBySession);
}

/**
 * Record the provider's actual prompt tokens for the response that just
 * arrived. Pairs with the most recent pending estimate (see pairing invariant
 * above); without one it is a no-op — an unpaired actual must never move the
 * factor, because there is no saying which estimate it belongs to.
 */
export function recordActualPromptTokens(sessionId: string, actualPromptTokens: number): void {
  if (!sessionId || !(actualPromptTokens > 0)) return;
  const pending = pendingBySession.get(sessionId);
  if (!pending) return;
  pendingBySession.delete(sessionId);

  const ratio = actualPromptTokens / pending.estimated;
  if (!Number.isFinite(ratio) || ratio < RATIO_MIN || ratio > RATIO_MAX) return;

  const samples = (samplesBySession.get(sessionId) ?? 0) + 1;
  samplesBySession.set(sessionId, samples);
  evictOldest(samplesBySession);

  const previous = factorBySession.get(sessionId);
  const next =
    previous === undefined ? ratio : previous * (1 - SAMPLE_WEIGHT) + ratio * SAMPLE_WEIGHT;
  factorBySession.set(sessionId, Math.min(FACTOR_MAX, Math.max(FACTOR_MIN, next)));
  evictOldest(factorBySession);
}

/**
 * Calibration multiplier for `sessionId`'s estimates: >1 means the estimates
 * run low (trigger earlier), <1 means they run high. Until {@link MIN_SAMPLES}
 * have paired, the estimate is trusted as-is.
 */
export function calibrationFactor(sessionId: string): number {
  const factor = factorBySession.get(sessionId);
  if (factor === undefined) return 1;
  const samples = samplesBySession.get(sessionId) ?? 0;
  return samples >= MIN_SAMPLES ? factor : 1;
}

/** Test/debug view of the session's calibration state. */
export function getCalibrationState(sessionId: string): {
  factor: number;
  samples: number;
  pending: boolean;
} {
  return {
    factor: calibrationFactor(sessionId),
    samples: samplesBySession.get(sessionId) ?? 0,
    pending: pendingBySession.has(sessionId),
  };
}

/** Reset (tests). */
export function resetTokenCalibration(): void {
  pendingBySession.clear();
  factorBySession.clear();
  samplesBySession.clear();
}
