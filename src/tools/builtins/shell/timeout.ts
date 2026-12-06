// ---------------------------------------------------------------------------
// Shell per-call timeouts
//
// Kept out of `shell-tool.ts` because that module is the spawn boundary: tests
// mock it wholesale, so anything a caller needs must not live behind the mock.
//
// The ceiling is the same 10 minutes `DEFAULT_TOOL_RUNTIME_MS` already assumes
// for an undeclared tool — a call may ask for less, never for longer than the
// watchdog is willing to wait.
// ---------------------------------------------------------------------------

import { i18n } from '../../../i18n/index.js';

/** Shortest timeout a call may ask for — below this the spawn itself dominates. */
export const MIN_CALL_TIMEOUT_MS = 1_000;

/** Longest timeout a call may ask for, absent an explicit ceiling. */
export const DEFAULT_MAX_CALL_TIMEOUT_MS = 600_000;

/**
 * Clamp a model-supplied `timeout_ms` into `[MIN_CALL_TIMEOUT_MS, ceiling]`.
 *
 * Returns undefined when the call did not ask for a timeout (or asked with
 * something that is not a number), so the tool's configured default keeps
 * applying.
 */
export function clampCallTimeoutMs(
  requested: unknown,
  ceilingMs = DEFAULT_MAX_CALL_TIMEOUT_MS,
): number | undefined {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return undefined;
  const max = Math.max(ceilingMs, MIN_CALL_TIMEOUT_MS);
  return Math.min(Math.max(Math.round(requested), MIN_CALL_TIMEOUT_MS), max);
}

/**
 * Human form of a timeout: whole seconds, or one decimal when it is not a
 * whole number of seconds (a 1500ms request must not be reported as "2s").
 */
export function formatTimeoutSeconds(ms: number): string {
  return ms % 1000 === 0 ? String(ms / 1000) : (ms / 1000).toFixed(1);
}

/** Outcome of resolving one call's timeout, including what was asked for. */
export interface ResolvedCallTimeout {
  /** Timeout actually applied to this call. */
  ms: number;
  /** Rounded value the call asked for; absent when it asked for none. */
  requestedMs?: number;
  /**
   * True when the applied value differs from the request.
   *
   * The tool result reports this, because a call that asked for 15 minutes and
   * silently got 10 cannot tell "my command hung" from "my request was capped"
   * — it just sees a timeout at a time it did not choose.
   */
  clamped: boolean;
}

/**
 * Resolve the effective timeout for one call.
 *
 * `clampCallTimeoutMs` answers "what number applies"; this adds "and what did
 * the caller ask for", which is the part the result has to be able to say out
 * loud.
 */
export function resolveCallTimeout(
  requested: unknown,
  defaultMs: number,
  ceilingMs = DEFAULT_MAX_CALL_TIMEOUT_MS,
): ResolvedCallTimeout {
  const applied = clampCallTimeoutMs(requested, ceilingMs);
  if (applied === undefined) return { ms: defaultMs, clamped: false };
  const requestedMs = Math.round(requested as number);
  return { ms: applied, requestedMs, clamped: applied !== requestedMs };
}

/**
 * The model-facing text for a call that hit its limit.
 *
 * One implementation for both execution paths: the local child and the
 * desktop-bridged child must report the same thing, or the model learns two
 * different stories from the same failure.
 */
export function timeoutNotice(call: ResolvedCallTimeout): string {
  const applied = formatTimeoutSeconds(call.ms);
  let text = i18n.t('tools-builtins:shell.timedOut', { seconds: applied });
  // Say so when the request was overridden: otherwise the model has to infer
  // from a timeout it did not choose that its own number was cut.
  if (call.clamped && call.requestedMs !== undefined) {
    text +=
      ' ' +
      i18n.t('tools-builtins:shell.timeoutClamped', {
        requested: formatTimeoutSeconds(call.requestedMs),
        applied,
      });
  }
  return text;
}
