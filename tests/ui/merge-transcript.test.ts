/**
 * The transcript merge: history and the live stream can describe the same thing
 * twice, and the rendered list must not.
 */

import { describe, expect, it, vi } from 'vitest';

// The merge module reaches the browser i18n instance through lib/utils; the node
// test environment has no localStorage/navigator.
vi.mock('../../ui/src/i18n/config', () => ({
  default: { t: (key: string) => key },
}));

const { mergeTranscript } = await import('../../ui/src/components/chat/merge-transcript');
import type { Message } from '../../ui/src/types/session';

function msg(over: Partial<Message> & { id: string }): Message {
  return {
    session_id: 's1',
    role: 'assistant',
    content: '',
    created_at: 1_000,
    ...over,
  } as Message;
}

describe('mergeTranscript', () => {
  it('keeps one copy of a message both sides know', () => {
    const merged = mergeTranscript(
      [msg({ id: 'a', created_at: 1 }), msg({ id: 'b', created_at: 2 })],
      [msg({ id: 'b', content: 'stream copy', created_at: 2 }), msg({ id: 'c', created_at: 3 })],
    );

    expect(merged.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    // The history row wins: it is the durable copy.
    expect(merged[1].content).toBe('');
  });

  it('hides the live task segment once a row anchors the same job', () => {
    const live = msg({
      id: 'live-1',
      created_at: 3,
      segments: [
        { type: 'text', content: 'answer' },
        { type: 'task', toolCallId: 'c1', jobId: 'job_1', title: 'deploy' },
      ],
    });
    const row = msg({ id: 'row-1', created_at: 2, tasks: [{ jobId: 'job_1', toolCallId: 'c1' }] });

    const merged = mergeTranscript([row], [live]);
    const liveMerged = merged.find((m) => m.id === 'live-1')!;

    // The text survives; only the duplicate card goes.
    expect(liveMerged.segments).toEqual([{ type: 'text', content: 'answer' }]);
  });

  it('keeps the live card while no row anchors it', () => {
    const live = msg({
      id: 'live-1',
      segments: [{ type: 'task', toolCallId: 'c1', jobId: 'job_1' }],
    });

    const merged = mergeTranscript([msg({ id: 'row-1' })], [live]);
    expect(merged.find((m) => m.id === 'live-1')?.segments).toHaveLength(1);
  });

  it('never edits the messages it was given', () => {
    const live = msg({
      id: 'live-1',
      segments: [{ type: 'task', toolCallId: 'c1', jobId: 'job_1' }],
    });
    const row = msg({ id: 'row-1', tasks: [{ jobId: 'job_1' }] });
    const before = JSON.stringify([row, live]);

    mergeTranscript([row], [live]);

    expect(JSON.stringify([row, live])).toBe(before);
  });
});
