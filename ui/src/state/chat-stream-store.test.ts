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
