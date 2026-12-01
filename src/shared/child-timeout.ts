// ---------------------------------------------------------------------------
// Child-agent (sub-agent) timeout policy
//
// Shared by `spawn_agent`, `plan_and_spawn` and the DAG executor so the
// default, the per-call override and the "no cap" sentinel mean the same thing
// everywhere. `smart_agent_team.child_timeout_sec` supplies the configured
// default; the tool call's own `timeoutSec` wins when present.
// ---------------------------------------------------------------------------

/** Default wall-clock cap for one child agent when config does not say. */
export const DEFAULT_CHILD_TIMEOUT_MS = 1_800_000; // 30 minutes

/** Grace period to wait for an aborted child to unwind before abandoning it. */
export const DEFAULT_CHILD_SETTLE_TIMEOUT_MS = 15_000; // 15s

/**
 * setTimeout stores its delay in a signed 32-bit int: a larger value fires
 * immediately, which would turn "give it a week" into an instant timeout.
 */
const MAX_TIMEOUT_MS = 2_147_483_647; // ~24.8 days

/**
 * Resolve the wall-clock cap for one child agent from a per-call `timeoutSec`
 * and the configured default.
 *
 * - omitted / non-numeric / negative → the configured default
 * - `0` → no cap at all (the caller is expected to keep the parent turn alive
 *   with progress heartbeats, see `progress-heartbeat.ts`)
 * - anything else → seconds × 1000, clamped to the setTimeout ceiling
 */
export function resolveChildTimeoutMs(
  requestedSec: unknown,
  fallbackMs: number | undefined,
): number {
  const fallback = fallbackMs ?? DEFAULT_CHILD_TIMEOUT_MS;
  if (requestedSec === undefined || requestedSec === null) return fallback;
  const sec = typeof requestedSec === 'number' ? requestedSec : Number(requestedSec);
  if (!Number.isFinite(sec) || sec < 0) return fallback;
  if (sec === 0) return 0;
  return Math.min(Math.round(sec * 1000), MAX_TIMEOUT_MS);
}

/**
 * Short, model-facing label for a resolved cap: `"300s"`, or `"unlimited"`
 * when the cap is disabled.
 */
export function formatTimeoutLabel(timeoutMs: number): string {
  return timeoutMs === 0 ? 'unlimited' : `${Math.round(timeoutMs / 1000)}s`;
}
