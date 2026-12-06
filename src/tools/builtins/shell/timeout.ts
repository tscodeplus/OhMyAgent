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
