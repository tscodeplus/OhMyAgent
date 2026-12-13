import { describe, expect, it, vi } from 'vitest';
import { ChatStreamStore } from './chat-stream-store';
import type { Message } from '../types/session';

function msg(over: Partial<Message> & { id: string }): Message {
  return {
    session_id: 's1',
    role: 'assistant',
    content: '',
    created_at: 1_000,
    ...over,
  } as Message;
}

describe('ChatStreamStore', () => {
  it('merges by id instead of appending a duplicate', () => {
    const store = new ChatStreamStore();
    store.echo('s1', 'p1', [msg({ id: 'm1', content: 'first' })]);
    store.echo('s1', 'p1', [msg({ id: 'm1', content: 'streamed more' })]);

    const messages = store.snapshot('s1').messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe('streamed more');
  });

  it('keeps tool calls an update does not carry', () => {
    const store = new ChatStreamStore();
    store.echo('s1', 'p1', [
      msg({
        id: 'm1',
        tool_calls: [{ id: 't1', name: 'shell', arguments: {}, status: 'success' }],
      }),
    ]);
    // A text delta for the same message: no tool_calls field at all.
    store.echo('s1', 'p1', [msg({ id: 'm1', content: 'after the tool' })]);

    const only = store.snapshot('s1').messages[0];
    expect(only?.tool_calls).toHaveLength(1);
    expect(only?.content).toBe('after the tool');
  });

  it('orders by timestamp', () => {
    const store = new ChatStreamStore();
    store.echo('s1', 'p1', [
      msg({ id: 'late', created_at: 2_000 }),
      msg({ id: 'early', created_at: 1_000 }),
    ]);

    expect(store.snapshot('s1').messages.map((m) => m.id)).toEqual(['early', 'late']);
  });

  it('ignores an empty echo', () => {
    const store = new ChatStreamStore();
    store.echo('s1', 'p1', [msg({ id: 'm1' })]);
    store.echo('s1', 'p1', []);
    expect(store.snapshot('s1').messages).toHaveLength(1);
  });

  it('drops messages the refetch already has', () => {
    const store = new ChatStreamStore();
    store.echo('s1', 'p1', [msg({ id: 'a' }), msg({ id: 'b' })]);
    store.pruneAfterRefetch('s1', [msg({ id: 'a' })]);

    expect(store.snapshot('s1').messages.map((m) => m.id)).toEqual(['b']);
  });

  // Guard notices: the live half of a trace note. `applyEvent` is private on
  // purpose (the transport owns it), so the reducer is driven through it here
  // rather than through a production seam added only for tests.
  const applyEvent = (store: ChatStreamStore, event: Record<string, unknown>): void => {
    store.echo('s1', 'p1', []);
    const stream = store.peek('s1') as unknown as { applyEvent: (e: unknown) => void };
    stream.applyEvent(event);
  };

  it('renders a guard notice as its own row and closes the bubble above it', () => {
    const store = new ChatStreamStore();
    applyEvent(store, { type: 'turn_start' });
    applyEvent(store, { type: 'text_delta', data: 'before the notice' });
    applyEvent(store, {
      type: 'guard',
      id: 'j1',
      kind: 'job_result',
      text: '[system] job j1 finished',
      elapsedMs: 89_000,
    });

    const messages = store.snapshot('s1').messages;
    const guard = messages.find((m) => m.id === 'guard-j1');
    expect(guard?.segments).toEqual([
      {
        type: 'guard',
        id: 'j1',
        kind: 'job_result',
        text: '[system] job j1 finished',
        elapsedMs: 89_000,
      },
    ]);
    // The answer that follows belongs below the notice, so the text streamed
    // before it was published as the bubble above.
    const before = messages.find((m) => m.content === 'before the notice');
    expect(before).toBeDefined();
    expect(messages.indexOf(before!)).toBeLessThan(messages.indexOf(guard!));
  });

  it('keeps a re-delivered guard notice in place', () => {
    // The notice is published when the job settles and again when the model
    // reads it; the second delivery must not move the card or add a second one.
    const store = new ChatStreamStore();
    const notice = { type: 'guard', id: 'j1', kind: 'job_result', text: 'done', elapsedMs: 1000 };
    applyEvent(store, notice);
    const first = store.snapshot('s1').messages.find((m) => m.id === 'guard-j1')!;
    applyEvent(store, notice);
    const messages = store.snapshot('s1').messages;
    expect(messages.filter((m) => m.id === 'guard-j1')).toHaveLength(1);
    expect(messages.find((m) => m.id === 'guard-j1')!.created_at).toBe(first.created_at);
  });

  it('retires the live guard row once the refetch carries the same id', () => {
    const store = new ChatStreamStore();
    applyEvent(store, { type: 'guard', id: 'j1', kind: 'job_result', text: 'done' });
    expect(store.snapshot('s1').messages.map((m) => m.id)).toEqual(['guard-j1']);

    store.pruneAfterRefetch('s1', [
      msg({
        id: 'answer',
        segments: [{ type: 'guard', id: 'j1', kind: 'job_result', text: 'done' }],
      }),
    ]);
    expect(store.snapshot('s1').messages).toHaveLength(0);
  });

  it('retires a guard with no id by the wording key the server dedupes on', () => {
    const store = new ChatStreamStore();
    applyEvent(store, {
      type: 'guard',
      kind: 'repeat_success',
      text: 'same call succeeded 3 times',
    });
    const liveId = `guard-repeat_success\u0000same call succeeded 3 times`;
    expect(store.snapshot('s1').messages.map((m) => m.id)).toEqual([liveId]);

    store.pruneAfterRefetch('s1', [
      msg({
        id: 'answer',
        segments: [{ type: 'guard', kind: 'repeat_success', text: 'same call succeeded 3 times' }],
      }),
    ]);
    expect(store.snapshot('s1').messages).toHaveLength(0);
  });

  it('returns the same snapshot object until something changes', () => {
    const store = new ChatStreamStore();
    store.echo('s1', 'p1', [msg({ id: 'm1' })]);

    const first = store.snapshot('s1');
    expect(store.snapshot('s1')).toBe(first);

    store.echo('s1', 'p1', [msg({ id: 'm2', created_at: 2_000 })]);
    const second = store.snapshot('s1');
    expect(second).not.toBe(first);
    expect(second.messages).not.toBe(first.messages);
  });

  it('keeps sessions apart', () => {
    const store = new ChatStreamStore();
    store.echo('s1', 'p1', [msg({ id: 'a' })]);
    store.echo('s2', 'p1', [msg({ id: 'b' })]);

    expect(store.snapshot('s1').messages.map((m) => m.id)).toEqual(['a']);
    expect(store.snapshot('s2').messages.map((m) => m.id)).toEqual(['b']);
  });

  it('notifies subscribers and stops after unsubscribe', () => {
    const store = new ChatStreamStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe('s1', listener);

    store.echo('s1', 'p1', [msg({ id: 'm1' })]);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    store.echo('s1', 'p1', [msg({ id: 'm2', created_at: 2_000 })]);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
