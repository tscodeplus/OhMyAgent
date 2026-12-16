import { afterEach, describe, expect, it } from 'vitest';
import {
  clearBotJobEvents,
  getBotJobEvent,
  progressLineFromEvent,
  recordBotJobEvent,
  runningJobEvents,
  stageHistoryFromEvent,
  stageLineFromEvent,
  subscribeBotJobEvents,
} from './bot-progress';

afterEach(() => {
  clearBotJobEvents();
});

describe('runningJobEvents', () => {
  it('keeps live frames of this conversation only', () => {
    const events = [
      { jobId: 'job_here', phase: 'progress' as const, text: '', timestamp: 1, chatId: 'webui:p1' },
      {
        jobId: 'job_there',
        phase: 'progress' as const,
        text: '',
        timestamp: 2,
        chatId: 'webui:p2',
      },
      { jobId: 'job_done', phase: 'final' as const, text: '', timestamp: 3, chatId: 'webui:p1' },
      // An older gateway sends no chat id: keep it rather than hide a live task.
      { jobId: 'job_legacy', phase: 'progress' as const, text: '', timestamp: 4 },
    ];

    expect(runningJobEvents(events, 'webui:p1').map((event) => event.jobId)).toEqual([
      'job_here',
      'job_legacy',
    ]);
  });
});

describe('bot job progress store', () => {
  it('keeps the last event per job instead of a feed', () => {
    recordBotJobEvent({ jobId: 'job_1', phase: 'progress', text: 'h\nfirst', timestamp: 1 });
    recordBotJobEvent({ jobId: 'job_1', phase: 'progress', text: 'h\nsecond', timestamp: 2 });
    recordBotJobEvent({ jobId: 'job_2', phase: 'progress', text: 'h\nother', timestamp: 3 });

    expect(getBotJobEvent('job_1')?.text).toBe('h\nsecond');
    expect(getBotJobEvent('job_2')?.text).toBe('h\nother');
  });

  it('caps how many jobs a tab remembers, dropping the least recently updated', () => {
    for (let i = 0; i < 60; i += 1) {
      recordBotJobEvent({ jobId: `job_${i}`, phase: 'progress', text: `h\n${i}`, timestamp: i });
    }
    // 50 retained, oldest 10 gone.
    expect(getBotJobEvent('job_0')).toBeUndefined();
    expect(getBotJobEvent('job_9')).toBeUndefined();
    expect(getBotJobEvent('job_10')).toBeDefined();
    expect(getBotJobEvent('job_59')).toBeDefined();
  });

  it('an update re-inserts, so eviction follows last activity', () => {
    recordBotJobEvent({ jobId: 'job_new', phase: 'progress', text: 'h\nx', timestamp: 1 });
    for (let i = 0; i < 49; i += 1) {
      recordBotJobEvent({ jobId: `job_${i}`, phase: 'progress', text: `h\n${i}`, timestamp: i });
    }
    // Full; touching the oldest keeps it at the cost of the next-oldest.
    recordBotJobEvent({ jobId: 'job_new', phase: 'progress', text: 'h\ny', timestamp: 99 });
    recordBotJobEvent({ jobId: 'job_99', phase: 'progress', text: 'h\nz', timestamp: 100 });

    expect(getBotJobEvent('job_new')?.text).toBe('h\ny');
    expect(getBotJobEvent('job_0')).toBeUndefined();
  });

  it('notifies subscribers and stops after unsubscribe', () => {
    let calls = 0;
    const unsubscribe = subscribeBotJobEvents(() => {
      calls += 1;
    });
    recordBotJobEvent({ jobId: 'job_1', phase: 'progress', text: 'h\nx', timestamp: 1 });
    expect(calls).toBe(1);
    unsubscribe();
    recordBotJobEvent({ jobId: 'job_1', phase: 'progress', text: 'h\ny', timestamp: 2 });
    expect(calls).toBe(1);
  });
});

describe('progressLineFromEvent', () => {
  it('drops the server-rendered header line of a progress frame', () => {
    // `⏳ job_1 · 12m\n正在跑测试 (4/7)` — the locale is the server's, so the header
    // is skipped by position rather than matched by wording.
    expect(progressLineFromEvent('⏳ job_1 · 12m\n正在跑测试 (4/7)')).toBe('正在跑测试 (4/7)');
  });

  it('takes the last output line of a final frame', () => {
    expect(progressLineFromEvent('✓ job_1 — success\n\nPASS 7 tests\nexit 0')).toBe('exit 0');
  });

  it('handles a single line and empty input', () => {
    expect(progressLineFromEvent('only a line')).toBe('only a line');
    expect(progressLineFromEvent('')).toBeNull();
    expect(progressLineFromEvent(null)).toBeNull();
  });

  it('clips a very long line', () => {
    const long = 'x'.repeat(500);
    const line = progressLineFromEvent(`header\n${long}`);
    expect(line?.length).toBe(301);
    expect(line?.endsWith('…')).toBe(true);
  });
});

describe('structured stage', () => {
  it('prefers the stage the frame carries over parsing its text', () => {
    expect(
      stageLineFromEvent({
        jobId: 'job_1',
        phase: 'progress',
        text: 'header\ntool: bash · npm test',
        timestamp: 1,
        stage: 'tool:bash',
      }),
    ).toBe('tool:bash');
  });

  it('falls back to the legacy text when the frame has no stage', () => {
    // An older server sends no stage field at all; the header-dropping rule is
    // the only thing left that can turn its text into a line.
    expect(
      stageLineFromEvent({
        jobId: 'job_1',
        phase: 'progress',
        text: 'job_1 · 12m\n正在跑测试 (4/7)',
        timestamp: 1,
      }),
    ).toBe('正在跑测试 (4/7)');
  });

  it('builds a timeline from stageHistory, or from the current stage alone', () => {
    const history = [
      { stage: 'thinking', startedAt: 10, endedAt: 20 },
      { stage: 'tool:bash', startedAt: 20 },
    ];
    expect(
      stageHistoryFromEvent({
        jobId: 'job_1',
        phase: 'progress',
        text: '',
        timestamp: 1,
        stageHistory: history,
      }),
    ).toEqual(history);
    expect(
      stageHistoryFromEvent({
        jobId: 'job_1',
        phase: 'progress',
        text: '',
        timestamp: 42,
        stage: 'tool:bash',
      }),
    ).toEqual([{ stage: 'tool:bash', startedAt: 42 }]);
    expect(stageHistoryFromEvent(undefined)).toEqual([]);
  });
});
