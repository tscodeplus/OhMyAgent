// ---------------------------------------------------------------------------
// Progress heartbeat for long-running tool executions
//
// The turn watchdog in `agent-service.ts` is an *inactivity* timer: it aborts
// the turn when the agent emits no event for `agent.turn_timeout_sec` seconds.
// A tool that blocks for minutes (waiting on child agents) emits nothing of its
// own, so a child cap at or above the watchdog window would be killed by the
// parent's own watchdog before the child ever got its chance — and a cap set
// *above* the watchdog window would be unreachable.
//
// Tools that wait on external work therefore tick a progress update: each tick
// becomes a `tool_execution_update` agent event, which the watchdog counts as
// activity (see ACTIVITY_EVENTS in `AgentService.runTurnWithTimeout`).
// ---------------------------------------------------------------------------

/** Default tick interval. Comfortably below the 300s watchdog default. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

export interface ProgressHeartbeat {
  /** Stop ticking. Idempotent; safe to call in a `finally`. */
  stop(): void;
}

const NOOP_HEARTBEAT: ProgressHeartbeat = { stop() {} };

/**
 * Start ticking progress updates while a tool is blocked.
 *
 * @param onProgress Sink supplied by the runtime (undefined when the caller
 *   has no update channel — then this is a no-op).
 * @param buildMessage Builds the tick text from the elapsed milliseconds.
 * @param intervalMs Tick interval; values <= 0 disable ticking.
 */
export function startProgressHeartbeat(
  onProgress: ((text: string) => void) | undefined,
  buildMessage: (elapsedMs: number) => string,
  intervalMs: number = DEFAULT_HEARTBEAT_INTERVAL_MS,
): ProgressHeartbeat {
  if (!onProgress || intervalMs <= 0) return NOOP_HEARTBEAT;

  const startedAt = Date.now();
  const timer = setInterval(() => {
    try {
      onProgress(buildMessage(Date.now() - startedAt));
    } catch {
      // A progress sink must never break the tool it reports on.
    }
  }, intervalMs);
  // A heartbeat must not be the reason the process stays alive.
  timer.unref?.();

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
