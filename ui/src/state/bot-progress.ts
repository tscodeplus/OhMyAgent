/**
 * `bots.job.updated` — the live half of the job board (MyDocs/BOT_FEATURE_PLAN.md
 * §16.7).
 *
 * What arrives on the socket is a *line of text* the server already formatted for
 * a chat, not a job row: it carries `jobId`, `phase` and the text. Two
 * consequences shape this module:
 *
 *  - **The board keeps one event per job, not a feed.** A 20-minute job emits a
 *    line every 3 s; storing them all would grow a list nobody reads. `record`
 *    replaces the entry for that `jobId`, and the map is capped so a long-lived
 *    tab cannot remember jobs it will never show again.
 *  - **The event is also a change signal.** Pages refetch on it (debounced), which
 *    is what keeps jobs the socket did not mention — a queue slot freeing up, a
 *    status settling — in sync without a second polling scheme while the socket is
 *    healthy. When it is not healthy the pages poll (§16.7's 5 s fallback).
 *
 * The text is never parsed for structure when the frame carries structure: a
 * newer frame has `stage`/`stageHistory`, so the stage line and timeline come
 * straight from the payload. For a legacy frame (text only) the header line is
 * dropped and the last remaining line is shown, because that is the progress
 * line for a `progress` frame and the conclusion line for a `final` one — and
 * both survive a server locale the browser does not share.
 */

import { useSyncExternalStore } from 'react';
import type { BotJobEvent, StageSegment } from '../types/bots';

/** How many jobs a tab remembers. One board shows tens; this is slack, not a log. */
const MAX_JOBS = 50;

/** Statuses after which a job is over, even if the frame is still a progress one. */
const SETTLED_JOB_STATUSES = new Set([
  'success',
  'error',
  'timeout',
  'cancelled',
  'orphaned',
  'rejected',
]);

const EMPTY_EVENTS: BotJobEvent[] = [];

const events = new Map<string, BotJobEvent>();
const listeners = new Set<() => void>();
/**
 * One immutable snapshot for `useSyncExternalStore`.
 *
 * `getSnapshot` must return the same reference until something changes, so the
 * list is rebuilt on a write rather than on every read (a fresh array per call
 * would make React re-render forever).
 */
let eventList: BotJobEvent[] = [];

function notify(): void {
  eventList = [...events.values()].reverse();
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* a subscriber that throws must not break the socket handler for the rest */
    }
  }
}

/**
 * Remember one event for its job, dropping the oldest entries past {@link MAX_JOBS}.
 *
 * `Map` keeps insertion order, and an update re-inserts (delete + set) so the
 * eviction order follows *last activity* rather than first sighting.
 */
export function recordBotJobEvent(event: BotJobEvent): void {
  events.delete(event.jobId);
  events.set(event.jobId, event);
  while (events.size > MAX_JOBS) {
    const oldest = events.keys().next();
    if (oldest.done) break;
    events.delete(oldest.value);
  }
  notify();
}

/** The last event for one job, or `undefined` if this tab never saw one. */
export function getBotJobEvent(jobId: string): BotJobEvent | undefined {
  return events.get(jobId);
}

/** Every remembered event, most recently active first (a stable snapshot). */
export function listBotJobEvents(): BotJobEvent[] {
  return eventList;
}

/**
 * Is this event still describing a live job?
 *
 * A `final` frame is over by definition, and a progress frame whose status is
 * already one of the settled values is the last tick of a job that just ended
 * (the completion follows). Anything else — queued, running, no status yet — is
 * live and belongs in the activity dock.
 */
export function isRunningJobEvent(event: BotJobEvent): boolean {
  if (event.phase === 'final') return false;
  return !SETTLED_JOB_STATUSES.has(event.status ?? 'running');
}

/**
 * The running events of one conversation, newest activity first.
 *
 * A job's frame carries the chat that dispatched it; a composer only shows its
 * own. A frame from an older gateway has no chat id and is kept (hiding a live
 * task we cannot attribute is worse than showing it).
 */
export function runningJobEvents(events: BotJobEvent[], chatId?: string): BotJobEvent[] {
  return events.filter(
    (event) => isRunningJobEvent(event) && (!chatId || !event.chatId || event.chatId === chatId),
  );
}

/** Subscribe to any event (pages use it to schedule a debounced refetch). */
export function subscribeBotJobEvents(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Forget every remembered event (tests, and leaving the bot pages). */
export function clearBotJobEvents(): void {
  if (events.size === 0) return;
  events.clear();
  notify();
}

/**
 * The one line a card shows for a job's newest event.
 *
 * `progress` frames are `header\nline`; `final` frames are `header\n<output…>`.
 * Dropping the first line therefore leaves the progress line in the first case and
 * the last output line in the second — without matching on the server's wording.
 */
export function progressLineFromEvent(text: string | null | undefined): string | null {
  if (!text) return null;
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  const candidate = (lines.length > 1 ? lines[lines.length - 1] : lines[0]) ?? null;
  if (!candidate) return null;
  return candidate.length > 300 ? `${candidate.slice(0, 300)}…` : candidate;
}

/**
 * The live line of one event, preferring the structured stage.
 *
 * A newer frame says which stage the job is in, so nothing has to be recovered
 * from the preformatted text. {@link progressLineFromEvent} remains only for a
 * legacy frame that has no stage field.
 */
export function stageLineFromEvent(event: BotJobEvent | null | undefined): string | null {
  if (!event) return null;
  if (typeof event.stage === 'string' && event.stage.length > 0) return event.stage;
  return progressLineFromEvent(event.text);
}

/**
 * The stage timeline of one event.
 *
 * A server that sends `stageHistory` owns the segmentation (a stage can repeat,
 * so the boundaries are its knowledge, not the UI's). A frame that only carries
 * the current stage still gets a one-entry timeline instead of nothing.
 */
export function stageHistoryFromEvent(event: BotJobEvent | null | undefined): StageSegment[] {
  if (!event) return [];
  if (event.stageHistory && event.stageHistory.length > 0) return event.stageHistory;
  const stage = typeof event.stage === 'string' && event.stage.length > 0 ? event.stage : null;
  return stage ? [{ stage, startedAt: event.timestamp }] : [];
}

/**
 * The newest event for one job as a React value.
 *
 * `useSyncExternalStore` rather than state + effect: the snapshot is the stored
 * object, so a re-render only happens when *this* job's event was replaced.
 */
export function useBotJobEvent(jobId: string | undefined): BotJobEvent | undefined {
  return useSyncExternalStore(
    subscribeBotJobEvents,
    () => (jobId ? getBotJobEvent(jobId) : undefined),
    () => undefined,
  );
}

/** Every remembered event as a React value, most recently active first. */
export function useBotJobEvents(): BotJobEvent[] {
  return useSyncExternalStore(subscribeBotJobEvents, listBotJobEvents, () => EMPTY_EVENTS);
}

/** This conversation's running tasks - what the activity dock and the composer show. */
export function useRunningTasks(chatId?: string): BotJobEvent[] {
  return runningJobEvents(useBotJobEvents(), chatId);
}
