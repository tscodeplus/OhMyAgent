/**
 * `BotsLiveBridge` — the one subscriber to `bots.job.updated` (§16.7).
 *
 * The board's live half is a socket frame, and without a subscriber the frame is
 * dropped: no card progress line, no debounced refetch. This pins the wiring the
 * pages assume, and the guard that keeps a foreign broadcast out of the store.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import '../../i18n/config';
import BotsLiveBridge from './BotsLiveBridge';
import {
  clearBotJobEvents,
  getBotJobEvent,
  progressLineFromEvent,
  subscribeBotJobEvents,
} from '../../state/bot-progress';

const { subscribe } = vi.hoisted(() => ({ subscribe: vi.fn() }));

vi.mock('../../contexts/WebSocketContext', () => ({
  useWebSocket: () => ({
    connected: true,
    lastMessage: null,
    subscribe,
    sendMessage: () => {},
  }),
}));

/** The handler the bridge registered for `bots.job.updated`. */
function frameHandler(): (data: unknown) => void {
  const call = subscribe.mock.calls.find(([channel]) => channel === 'bots.job.updated');
  if (!call) throw new Error('the bridge did not subscribe to bots.job.updated');
  return call[1] as (data: unknown) => void;
}

describe('BotsLiveBridge', () => {
  beforeEach(() => {
    clearBotJobEvents();
    subscribe.mockReset();
  });

  afterEach(() => {
    clearBotJobEvents();
    vi.clearAllMocks();
  });

  it('records a frame in the store and notifies the pages', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeBotJobEvents(listener);
    render(<BotsLiveBridge />);

    act(() => {
      frameHandler()({
        jobId: 'job_7f3a',
        phase: 'progress',
        text: 'job_7f3a · 12m\n正在跑测试 (4/7)',
        timestamp: 1_700_000_000_000,
        title: 'fix the build',
        rootJobId: 'job_root',
        round: 2,
        status: 'running',
        elapsedMs: 720_000,
        stage: 'tool:bash',
        stageHistory: [{ stage: 'thinking', startedAt: 1, endedAt: 2 }],
        silenceMs: 15_000,
        outputChars: 1_204,
      });
    });

    const event = getBotJobEvent('job_7f3a');
    expect(event?.phase).toBe('progress');
    // The structured half is kept as sent: the card prefers it to the text.
    expect(event).toMatchObject({
      title: 'fix the build',
      rootJobId: 'job_root',
      round: 2,
      stage: 'tool:bash',
      silenceMs: 15_000,
      outputChars: 1_204,
    });
    expect(progressLineFromEvent(event?.text)).toBe('正在跑测试 (4/7)');
    // The notifying half is what schedules the debounced refetch.
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it('replaces a job’s entry instead of growing a feed', () => {
    render(<BotsLiveBridge />);
    const handler = frameHandler();

    act(() => {
      handler({ jobId: 'job_1', phase: 'progress', text: 'one', timestamp: 1 });
      handler({ jobId: 'job_1', phase: 'final', text: 'two', timestamp: 2 });
    });

    expect(getBotJobEvent('job_1')).toMatchObject({ phase: 'final', text: 'two' });
  });

  it('ignores a broadcast that is not a job event', () => {
    render(<BotsLiveBridge />);

    act(() => {
      frameHandler()({ type: 'cron_delivery', title: '提醒', text: '喝水' });
      frameHandler()(null);
    });

    // Nothing was keyed under `undefined`, and the store stayed empty.
    expect(getBotJobEvent('undefined')).toBeUndefined();
  });
});
