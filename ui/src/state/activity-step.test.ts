import { describe, expect, it } from 'vitest';
import { describeCurrentStep } from './activity-step';
import type { ActivityEntry, ChatActivity } from './chat-stream-store';

function activity(over: Partial<ChatActivity> = {}): ChatActivity {
  return {
    phase: 'reasoning',
    round: 1,
    since: 1_000,
    turnStartedAt: 1_000,
    entries: [],
    ...over,
  };
}

function tool(status: 'running' | 'success', startedAt = 1_000): ActivityEntry {
  return {
    kind: 'tool',
    tool: {
      call: { id: `t-${startedAt}`, name: 'bash', arguments: { command: 'ls' }, status },
      startedAt,
    },
  };
}

function judge(pointId: string, startedAt = 2_000): ActivityEntry {
  return { kind: 'judge', pointId, startedAt };
}

describe('describeCurrentStep', () => {
  it('returns null without an activity', () => {
    expect(describeCurrentStep(null)).toBeNull();
    expect(describeCurrentStep(undefined)).toBeNull();
  });

  it('names the running tool even when rows were appended after it', () => {
    // The regression this rule exists for: a judge verdict lands after the
    // call, and the header used to switch to the newest row, losing the tool
    // the user was actually waiting on.
    const step = describeCurrentStep(
      activity({ phase: 'tool', entries: [tool('running'), judge('tool.risk')] }),
    );
    expect(step).toMatchObject({ kind: 'tool', title: 'bash' });
  });

  it('prefers the newest skill when no call is running', () => {
    const step = describeCurrentStep(
      activity({
        phase: 'reasoning',
        entries: [tool('success'), { kind: 'skill', name: 'deploy', startedAt: 3_000 }],
      }),
    );
    expect(step).toEqual({ kind: 'skill', title: 'deploy' });
  });

  it('names the judge row while judging, falling back to the phase point', () => {
    expect(
      describeCurrentStep(activity({ phase: 'judging', entries: [judge('tool.risk')] })),
    ).toEqual({ kind: 'judge', pointId: 'tool.risk' });
    expect(
      describeCurrentStep(activity({ phase: 'judging', judgePoint: 'memory.inject' })),
    ).toEqual({ kind: 'judge', pointId: 'memory.inject' });
  });

  it('names the tool phase with no usable row', () => {
    expect(describeCurrentStep(activity({ phase: 'tool', toolName: 'web_search' }))).toEqual({
      kind: 'tool',
      title: 'web_search',
      label: expect.any(String),
    });
  });

  it('uses the newest tool row over the phase name', () => {
    const step = describeCurrentStep(
      activity({ phase: 'tool', toolName: 'web_search', entries: [tool('success')] }),
    );
    expect(step).toMatchObject({ kind: 'tool', title: 'bash' });
  });

  it('has no current step while a reasoning phase has nothing to name', () => {
    expect(
      describeCurrentStep(activity({ phase: 'reasoning', entries: [tool('success')] })),
    ).toBeNull();
  });
});
