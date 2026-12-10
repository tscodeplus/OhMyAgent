/**
 * The one subscription to `bots.job.updated` (§16.7).
 *
 * The socket frame is the board's live half: `JobCard` shows the newest event for
 * its job, and the pages refetch on it — which is also the only reason
 * `useBotsLiveRefresh`'s 5 s poll is a *fallback* rather than the mechanism. With
 * nobody subscribed the frame is dropped, and both the card's progress line and
 * the board's refresh are dead exactly while the socket is healthy.
 *
 * Mounted once by the shell, not per page: the store keeps one entry per job, so a
 * subscription per page would multiply the writes and leave a stale one behind on
 * navigation.
 */

import { useEffect } from 'react';
import { useWebSocket } from '../../contexts/WebSocketContext';
import { recordBotJobEvent } from '../../state/bot-progress';
import type { BotJobEvent } from '../../types/bots';

export default function BotsLiveBridge() {
  const { subscribe } = useWebSocket();

  useEffect(
    () =>
      subscribe('bots.job.updated', (data) => {
        const frame = data as Partial<BotJobEvent> | null | undefined;
        // The channel is shared with every other server broadcast; a frame that is
        // not a job event must not be recorded as one (the store keys on `jobId`).
        if (typeof frame?.jobId !== 'string' || typeof frame.text !== 'string') return;
        recordBotJobEvent(frame as BotJobEvent);
      }),
    [subscribe],
  );

  return null;
}
