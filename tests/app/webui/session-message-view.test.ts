/**
 * The session transcript projection (`formatMessageRows`).
 *
 * The one behaviour worth pinning here is the segments repair: a skill-activated
 * reply persisted by the old fast path carries a segments array holding ONLY the
 * skill card, so the WebUI rendered the card and dropped every word of the
 * answer — the answer "disappeared" right after the post-turn refetch replaced
 * the streamed bubble with the persisted row.
 */

import { describe, it, expect } from 'vitest';
import { formatMessageRows } from '../../../src/app/webui/session-message-view';

function assistantRow(content: string, metadata: unknown) {
  return {
    id: 'a1',
    session_id: 's1',
    role: 'assistant',
    content,
    created_at: '1793666311573.0',
    metadata: JSON.stringify(metadata),
  };
}

describe('formatMessageRows — skill segments', () => {
  it('restores the answer text for skill-only segments written before the fix', () => {
    const [row] = formatMessageRows([
      assistantRow('⚡️ 技能激活：**Researcher**\n\n调研结论在这里', {
        skill_activated: 'Researcher',
        segments: [{ type: 'skill', name: 'Researcher' }],
      }),
    ]);

    expect(row.segments).toEqual([
      { type: 'skill', name: 'Researcher' },
      { type: 'text', content: '调研结论在这里' },
    ]);
    // The flat content keeps the banner for text-only channels.
    expect(row.content).toContain('⚡️');
  });

  it('does not duplicate text that the persister already wrote as a segment', () => {
    const [row] = formatMessageRows([
      assistantRow('⚡️ 技能激活：**Researcher**\n\n调研结论在这里', {
        skill_activated: 'Researcher',
        segments: [
          { type: 'skill', name: 'Researcher' },
          { type: 'text', content: '调研结论在这里' },
        ],
      }),
    ]);

    expect(row.segments).toEqual([
      { type: 'skill', name: 'Researcher' },
      { type: 'text', content: '调研结论在这里' },
    ]);
  });

  it('adds nothing when the row has no answer body', () => {
    const [row] = formatMessageRows([
      assistantRow('⚡️ 技能激活：**Researcher**\n\n', {
        skill_activated: 'Researcher',
        segments: [{ type: 'skill', name: 'Researcher' }],
      }),
    ]);

    expect(row.segments).toEqual([{ type: 'skill', name: 'Researcher' }]);
  });

  it('leaves a normal segmented reply untouched', () => {
    const [row] = formatMessageRows([
      assistantRow('first\n\nsecond', {
        segments: [
          { type: 'text', content: 'first' },
          { type: 'text', content: 'second' },
        ],
      }),
    ]);

    expect(row.segments).toEqual([
      { type: 'text', content: 'first' },
      { type: 'text', content: 'second' },
    ]);
  });

  it('projects a tool-cycle guard notice as a trace segment, not a message', () => {
    // Guards are persisted only inside `segments`; the projection must carry
    // kind+text through so the WebUI can localize the note and keep the raw
    // model-facing wording as a tooltip.
    const [row] = formatMessageRows([
      assistantRow('已经查完', {
        segments: [
          {
            type: 'guard',
            kind: 'budget_halt',
            text: '[system] The agent has reached its tool-call budget (5 rounds).',
          },
          { type: 'text', content: '已经查完' },
        ],
      }),
    ]);

    expect(row.segments).toEqual([
      {
        type: 'guard',
        kind: 'budget_halt',
        text: '[system] The agent has reached its tool-call budget (5 rounds).',
      },
      { type: 'text', content: '已经查完' },
    ]);
  });

  it('carries the job wall clock through the projection', () => {
    // The trace note reads "后台作业结束已返回结果，耗时 5m 06s" — the duration lives on the
    // segment, and a projection that drops it silently falls back to the old
    // "a job settled" wording.
    const [row] = formatMessageRows([
      assistantRow('列完了', {
        segments: [
          {
            type: 'guard',
            kind: 'job_result',
            text: '[system] Background job job_1 has finished: success after 305s',
            elapsedMs: 305_691,
          },
          { type: 'text', content: '列完了' },
        ],
      }),
    ]);

    expect(row.segments?.[0]).toMatchObject({ type: 'guard', elapsedMs: 305_691 });
  });

  it('carries the guard notice identity through the projection', () => {
    // The live WebUI card is keyed by the same id; a projection that drops it
    // leaves the client matching on wording to retire the card it already drew.
    const [row] = formatMessageRows([
      assistantRow('跑完了', {
        segments: [
          {
            type: 'guard',
            id: 'job_42',
            kind: 'job_result',
            text: '[system] Background job job_42 has finished',
            elapsedMs: 12_000,
          },
          { type: 'text', content: '跑完了' },
        ],
      }),
    ]);

    expect(row.segments?.[0]).toMatchObject({ type: 'guard', id: 'job_42' });
  });

  it('projects the recorded reasoning strength into the footer', () => {
    // `auto` is resolved per turn, so a historical row must carry BOTH the
    // policy and the level it resolved to — otherwise reopening a session
    // could only render the user's original choice.
    const [row] = formatMessageRows([
      assistantRow('答案', {
        model: 'deepseek/deepseek-chat',
        footerConfig: {
          showAgentName: true,
          showModel: true,
          showElapsed: true,
          showReasoning: true,
        },
        reasoning: { policy: 'auto', level: 'high' },
      }),
    ]);

    expect(row.footer?.showReasoning).toBe(true);
    expect(row.footer?.reasoning).toEqual({ policy: 'auto', level: 'high' });
  });

  it('keeps the footer silent about reasoning when the snapshot had it off', () => {
    const [row] = formatMessageRows([
      assistantRow('答案', {
        model: 'deepseek/deepseek-chat',
        footerConfig: { showAgentName: true, showModel: true, showElapsed: true },
        reasoning: { policy: 'auto', level: 'high' },
      }),
    ]);

    expect(row.footer?.showReasoning).toBe(false);
    // The value is still projected — the flag is what decides rendering, so a
    // later toggle never rewrites what an old message showed.
    expect(row.footer?.reasoning).toEqual({ policy: 'auto', level: 'high' });
  });
});

describe('formatMessageRows — steer rows', () => {
  const userRow = (content: string, metadata: unknown) => ({
    id: 'u1',
    session_id: 's1',
    role: 'user',
    content,
    created_at: '1793666311573.0',
    metadata: metadata === null ? null : JSON.stringify(metadata),
  });

  it('projects the steer marker so the transcript can explain the missing reply', () => {
    // A steered message is answered inside the turn that was already running, so
    // it has no reply of its own below it. Without the marker the transcript
    // just looks like the agent ignored two of the three questions.
    const [row] = formatMessageRows([userRow('都有谁参加', { steer: true })]);
    expect(row.steer).toBe(true);
  });

  it('leaves an ordinary message unmarked', () => {
    expect(formatMessageRows([userRow('国乒下一次的重大赛事是什么时候？', null)])[0].steer).toBe(
      undefined,
    );
  });
});

describe('formatMessageRows — task anchors', () => {
  it('projects the persisted task anchors', () => {
    const [row] = formatMessageRows([
      assistantRow('派发完成', {
        tasks: [
          { jobId: 'j1', title: 'deploy the shop', toolCallId: 'tc1' },
          { jobId: 'j2', toolCallId: 'tc2' },
        ],
      }),
    ]);

    expect(row.tasks).toEqual([
      { jobId: 'j1', title: 'deploy the shop', toolCallId: 'tc1' },
      { jobId: 'j2', toolCallId: 'tc2' },
    ]);
  });

  it('drops malformed task entries instead of throwing', () => {
    // The metadata is JSON from the persister, but a row can be old or edited
    // by hand: one bad entry must cost that card, not the whole transcript.
    const [row] = formatMessageRows([
      assistantRow('x', {
        tasks: [
          null,
          'nope',
          [],
          { title: 'no id' },
          { jobId: 42 },
          { jobId: '' },
          { jobId: 'j1', title: 7, toolCallId: '' },
        ],
      }),
    ]);

    expect(row.tasks).toEqual([{ jobId: 'j1' }]);
  });

  it('omits tasks when the metadata has none', () => {
    const [row] = formatMessageRows([assistantRow('x', {})]);
    expect(row.tasks).toBeUndefined();
  });
});
