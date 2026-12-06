/**
 * What the running strip's header names.
 *
 * The header kept losing the tool that was actually holding the turn up: it
 * asked "is the NEWEST timeline entry a tool?" and ignored `activity.toolName`
 * unless the timeline was still empty. Anything appended after a call — a
 * `tool.risk` verdict row, a skill, the reasoning run that follows the result —
 * answered that question with "no", and the header fell back to the phase label
 * (思考中 / 调用工具) while `shell` was running.
 */

import { describe, it, expect } from 'vitest';
import { describeCurrentStep } from '../../ui/src/state/activity-step';
import type {
  ActivityEntry,
  ActivityTool,
  ChatActivity,
} from '../../ui/src/state/chat-stream-store';

function toolCall(id: string, name: string, status: 'running' | 'success' = 'running') {
  return { id, name, arguments: { command: `run ${id}` }, status } as ActivityTool['call'];
}

function toolRow(
  id: string,
  name: string,
  status: 'running' | 'success' = 'running',
): ActivityEntry {
  return { kind: 'tool', tool: { call: toolCall(id, name, status), startedAt: 1_000 } };
}

function activity(patch: Partial<ChatActivity> = {}): ChatActivity {
  return {
    phase: 'reasoning',
    round: 1,
    since: 1_000,
    turnStartedAt: 1_000,
    entries: [],
    ...patch,
  };
}

describe('describeCurrentStep', () => {
  it('names the running call even when a judge row landed after it', () => {
    const step = describeCurrentStep(
      activity({
        phase: 'tool',
        toolName: 'shell',
        entries: [
          toolRow('c1', 'shell'),
          {
            kind: 'judge',
            pointId: 'tool.risk',
            action: 'ask',
            source: 'judge',
            startedAt: 2_000,
            durationMs: 420,
          },
        ],
      }),
    );
    expect(step).toEqual({ kind: 'tool', title: 'shell', label: 'run c1' });
  });

  it('names a running call that a later reasoning run pushed off the end', () => {
    const step = describeCurrentStep(
      activity({
        phase: 'reasoning',
        entries: [
          toolRow('c1', 'bash'),
          { kind: 'reasoning', startedAt: 2_000, lastAt: 2_500, text: '再看一下输出' },
        ],
      }),
    );
    expect(step).toMatchObject({ kind: 'tool', title: 'bash' });
  });

  it('falls back to the phase tool name when the timeline has no usable row', () => {
    // The gated-call window: the row is gone (or not created yet) but the phase
    // still says which tool the turn is waiting on.
    const step = describeCurrentStep(activity({ phase: 'tool', toolName: 'shell', entries: [] }));
    expect(step).toEqual({ kind: 'tool', title: 'shell', label: '' });
  });

  it('does not name a call once the model is reasoning again', () => {
    // A finished call is history, not the current step: the phase label is the
    // honest answer for the gap between a result and the next answer token.
    const step = describeCurrentStep(
      activity({
        phase: 'reasoning',
        entries: [toolRow('c1', 'read', 'success')],
      }),
    );
    expect(step).toBeNull();
  });

  it('names a skill activation as the step', () => {
    const step = describeCurrentStep(
      activity({
        entries: [
          toolRow('c1', 'read', 'success'),
          { kind: 'skill', name: 'drawing-takeoff', startedAt: 3_000 },
        ],
      }),
    );
    expect(step).toEqual({ kind: 'skill', title: 'drawing-takeoff' });
  });

  it('names the judge while the kernel blocks the turn', () => {
    expect(
      describeCurrentStep(activity({ phase: 'judging', judgePoint: 'memory.recall' })),
    ).toEqual({ kind: 'judge', pointId: 'memory.recall' });

    // The row arrives with the verdict; the header keeps the same answer.
    expect(
      describeCurrentStep(
        activity({
          phase: 'judging',
          judgePoint: 'memory.recall',
          entries: [{ kind: 'judge', pointId: 'memory.recall', startedAt: 2_000 }],
        }),
      ),
    ).toEqual({ kind: 'judge', pointId: 'memory.recall' });
  });

  it('names nothing during a cold start or an answered card', () => {
    expect(describeCurrentStep(null)).toBeNull();
    expect(describeCurrentStep(activity())).toBeNull();
    expect(describeCurrentStep(activity({ phase: 'awaiting_user' }))).toBeNull();
  });
});
