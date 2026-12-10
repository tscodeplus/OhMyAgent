/**
 * Keeping a bot page fresh: socket events when they arrive, polling when they do
 * not (MyDocs/BOT_FEATURE_PLAN.md §16.7).
 *
 * The socket carries `bots.job.updated`, which is a *line of text* per job rather
 * than a patch: it is enough to know "something about this job changed", and the
 * page's own endpoint is the only place the counts, statuses and queue positions
 * come from. So the event triggers a refetch instead of being spliced into state —
 * one source of truth per page, and a board whose numbers cannot disagree with the
 * database.
 *
 * Two timings, both deliberate:
 *
 *  - **Debounced 1 s after the last event.** The plane emits at most one line per
 *    job per 3 s (§16.4), but several jobs can land in the same second; a
 *    per-event refetch would multiply that by the number of running jobs.
 *  - **Every 5 s while the socket is down.** Stricter than the inbox's 30 s because
 *    these are running jobs — a card whose elapsed time froze for half a minute
 *    reads as "the board is broken".
 */

import { useEffect, useRef } from 'react';
import { useWebSocket } from '../../contexts/WebSocketContext';
import { subscribeBotJobEvents } from '../../state/bot-progress';

/** Fallback cadence while `bots.job.updated` cannot reach this tab. */
export const BOT_POLL_INTERVAL_MS = 5_000;
/** Trailing debounce for socket events. */
export const BOT_EVENT_DEBOUNCE_MS = 1_000;

/**
 * Call `refetch` after bot socket events (debounced) and on an interval while the
 * socket is disconnected.
 *
 * The callback is held in a ref so a component can pass an inline function without
 * rescheduling everything on each render.
 */
export function useBotsLiveRefresh(refetch: () => void, enabled = true): void {
  const { connected } = useWebSocket();
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribeBotJobEvents(() => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        refetchRef.current();
      }, BOT_EVENT_DEBOUNCE_MS);
    });
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled || connected) return;
    const interval = setInterval(() => refetchRef.current(), BOT_POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [enabled, connected]);
}
