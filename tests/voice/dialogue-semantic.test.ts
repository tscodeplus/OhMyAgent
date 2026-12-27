import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SUMMARY_MAX_CHARS,
  TOOL_PROGRESS_THROTTLE_MS,
  createSemanticTracker,
} from '../../src/voice/dialogue/semantic.js';
import type { SemanticEvent } from '../../src/voice/dialogue/types.js';

function makeTracker(turnId = 'turn-1', userText = 'fix the bug') {
  const events: SemanticEvent[] = [];
  const tracker = createSemanticTracker({
    turnId,
    userText,
    emit: (evt) => events.push(evt),
  });
  return { tracker, events };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createSemanticTracker', () => {
  it('emits task.started once on the first observed event', () => {
    const { tracker, events } = makeTracker('turn-a', 'check the tests');

    tracker.observe({ type: 'skill_activated', data: 'ignored' });
    tracker.observe({ type: 'turn_start' });
    tracker.observe({ type: 'phase', phase: 'reasoning' });

    expect(events).toEqual([
      { type: 'task.started', turnId: 'turn-a', userText: 'check the tests' },
      { type: 'phase.changed', turnId: 'turn-a', phase: 'reasoning' },
    ]);
  });

  it('maps phase, tool lifecycle, and accumulated text into one success digest', () => {
    const { tracker, events } = makeTracker();

    tracker.observe({ type: 'turn_start' });
    tracker.observe({ type: 'phase', phase: 'acting', toolName: 'read_file' });
    tracker.observe({
      type: 'tool_call_start',
      toolName: 'read_file',
      toolCallId: 'tc-1',
      data: 'edit src/a.ts with 3\nlines',
    });
    tracker.observe({
      type: 'tool_call_end',
      toolName: 'read_file',
      toolCallId: 'tc-1',
      data: 'ok; 2\nchecks',
      isError: false,
      durationMs: 42,
    });
    tracker.observe({ type: 'text_delta', data: 'Changed ' });
    tracker.observe({ type: 'text_delta', text: 'src/a.ts ' });
    tracker.observe({ type: 'text_delta', delta: '3 files' });
    tracker.observe({ type: 'done' });

    expect(events.map((evt) => evt.type)).toEqual([
      'task.started',
      'phase.changed',
      'tool.started',
      'tool.finished',
      'task.digest',
    ]);
    expect(events[1]).toEqual({
      type: 'phase.changed',
      turnId: 'turn-1',
      phase: 'acting',
      toolName: 'read_file',
    });
    expect(events[2]).toEqual({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'read_file',
      toolCallId: 'tc-1',
      argsSummary: 'edit src/a.ts with 3 lines',
    });
    expect(events[3]).toEqual({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolName: 'read_file',
      toolCallId: 'tc-1',
      isError: false,
      durationMs: 42,
      resultSummary: 'ok; 2 checks',
    });

    const digestEvt = events[4]!;
    expect(digestEvt.type).toBe('task.digest');
    if (digestEvt.type !== 'task.digest') return;
    expect(digestEvt.screenText).toBe('Changed src/a.ts 3 files');
    expect(digestEvt.digest).toEqual({
      turnId: 'turn-1',
      status: 'success',
      facts: { files: ['src/a.ts'], numbers: ['3', '2'] },
      screen: { hasDetails: true },
    });
  });

  it('sanitizes summaries to one line and caps them at 240 chars', () => {
    const { tracker, events } = makeTracker();
    const longLine = `start\n${'x'.repeat(300)}\nend`;

    tracker.observe({
      type: 'tool_call_start',
      toolName: 'bash',
      toolCallId: 'tc-long',
      data: longLine,
    });
    tracker.observe({
      type: 'tool_call_end',
      toolName: 'bash',
      toolCallId: 'tc-long',
      data: { nested: 'value\nwith newline' },
      isError: true,
    });

    const started = events.find((evt) => evt.type === 'tool.started');
    const finished = events.find((evt) => evt.type === 'tool.finished');
    expect(started?.type).toBe('tool.started');
    expect(finished?.type).toBe('tool.finished');
    if (started?.type !== 'tool.started' || finished?.type !== 'tool.finished') return;

    expect(started.argsSummary).toBeDefined();
    expect(started.argsSummary!.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(started.argsSummary!.length).toBe(SUMMARY_MAX_CHARS);
    expect(started.argsSummary!.includes('\n')).toBe(false);
    expect(started.argsSummary!.endsWith('…')).toBe(true);

    expect(finished.isError).toBe(true);
    expect(finished.resultSummary).toBe('{"nested":"value\\nwith newline"}');
  });

  it('throttles tool_progress per toolCallId and clears throttling on tool end', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(100_000));

    const { tracker, events } = makeTracker();
    tracker.observe({
      type: 'tool_call_start',
      toolName: 'bash',
      toolCallId: 'tc-progress',
      data: 'ls',
    });

    tracker.observe({ type: 'tool_progress', toolCallId: 'tc-progress', data: 'line 1' });
    vi.advanceTimersByTime(200);
    tracker.observe({ type: 'tool_progress', toolCallId: 'tc-progress', data: 'line 2' });
    vi.advanceTimersByTime(TOOL_PROGRESS_THROTTLE_MS - 200);
    tracker.observe({ type: 'tool_progress', toolCallId: 'tc-progress', data: 'line\n3' });

    // A different call id has its own throttle bucket.
    tracker.observe({ type: 'tool_progress', toolCallId: 'tc-other', data: 'other output' });

    tracker.observe({
      type: 'tool_call_end',
      toolName: 'bash',
      toolCallId: 'tc-progress',
      data: 'done',
      isError: false,
    });
    // Ending the tool clears the throttle for that call id.
    tracker.observe({ type: 'tool_progress', toolCallId: 'tc-progress', data: 'after end' });

    const progress = events.filter(
      (evt): evt is Extract<SemanticEvent, { type: 'tool.progress' }> =>
        evt.type === 'tool.progress',
    );
    expect(progress).toEqual([
      {
        type: 'tool.progress',
        turnId: 'turn-1',
        toolName: 'bash',
        toolCallId: 'tc-progress',
        summary: 'line 1',
      },
      {
        type: 'tool.progress',
        turnId: 'turn-1',
        toolName: 'bash',
        toolCallId: 'tc-progress',
        summary: 'line 3',
      },
      {
        type: 'tool.progress',
        turnId: 'turn-1',
        toolName: 'tool',
        toolCallId: 'tc-other',
        summary: 'other output',
      },
      {
        type: 'tool.progress',
        turnId: 'turn-1',
        toolName: 'bash',
        toolCallId: 'tc-progress',
        summary: 'after end',
      },
    ]);
  });

  it('maps aborted errors and event type to task.aborted and never emits a digest after terminal', () => {
    const abortedByError = makeTracker();
    abortedByError.tracker.observe({ type: 'text_delta', data: 'partial' });
    abortedByError.tracker.observe({ type: 'error', error: 'Aborted' });
    abortedByError.tracker.observe({ type: 'done' });
    abortedByError.tracker.finish();
    expect(abortedByError.events.map((evt) => evt.type)).toEqual(['task.started', 'task.aborted']);
    expect(abortedByError.events[1]).toEqual({ type: 'task.aborted', turnId: 'turn-1' });

    const abortedByEvent = makeTracker();
    abortedByEvent.tracker.observe({ type: 'aborted' });
    abortedByEvent.tracker.observe({ type: 'error', error: 'boom' });
    expect(abortedByEvent.events.map((evt) => evt.type)).toEqual(['task.started', 'task.aborted']);

    const failed = makeTracker();
    failed.tracker.observe({ type: 'error', error: 'boom' });
    failed.tracker.observe({ type: 'text_delta', data: 'late' });
    failed.tracker.observe({ type: 'done' });
    failed.tracker.finish('error');
    expect(failed.events.map((evt) => evt.type)).toEqual(['task.started', 'task.failed']);
    expect(failed.events[1]).toEqual({ type: 'task.failed', turnId: 'turn-1', error: 'boom' });
  });

  it('emits one digest on done and ignores later terminal or finish calls', () => {
    const { tracker, events } = makeTracker();
    tracker.observe({ type: 'text_delta', data: 'hello' });
    tracker.observe({ type: 'done' });
    tracker.observe({ type: 'text_delta', data: ' ignored' });
    tracker.observe({ type: 'done' });
    tracker.finish('error');

    expect(events).toHaveLength(2);
    const digestEvt = events[1]!;
    expect(digestEvt.type).toBe('task.digest');
    if (digestEvt.type !== 'task.digest') return;
    expect(digestEvt.screenText).toBe('hello');
    expect(digestEvt.digest.status).toBe('success');
    expect(digestEvt.digest.screen.hasDetails).toBe(true);
  });

  it('uses finish() as a safety net for a turn that never emitted done', () => {
    const { tracker, events } = makeTracker();
    tracker.observe({ type: 'turn_start' });
    tracker.observe({ type: 'text_delta', data: 'partial answer' });
    tracker.finish('success');
    tracker.finish('error');

    expect(events.map((evt) => evt.type)).toEqual(['task.started', 'task.digest']);
    const digestEvt = events[1]!;
    if (digestEvt.type !== 'task.digest') return;
    expect(digestEvt.screenText).toBe('partial answer');
    expect(digestEvt.digest.status).toBe('success');
  });

  it('swallows emit errors and keeps tracking later events', () => {
    const emit = vi.fn(() => {
      throw new Error('listener boom');
    });
    const tracker = createSemanticTracker({
      turnId: 'turn-throw',
      userText: 'hi',
      emit,
    });

    expect(() => {
      tracker.observe({ type: 'turn_start' });
      tracker.observe({ type: 'phase', phase: 'acting' });
      tracker.observe({ type: 'done' });
      tracker.finish();
    }).not.toThrow();

    expect(emit).toHaveBeenCalledTimes(3);
    expect(emit).toHaveBeenNthCalledWith(1, {
      type: 'task.started',
      turnId: 'turn-throw',
      userText: 'hi',
    });
    expect(emit).toHaveBeenNthCalledWith(2, {
      type: 'phase.changed',
      turnId: 'turn-throw',
      phase: 'acting',
    });
    expect(emit).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        type: 'task.digest',
        digest: expect.objectContaining({ turnId: 'turn-throw', status: 'success' }),
      }),
    );
  });
});
