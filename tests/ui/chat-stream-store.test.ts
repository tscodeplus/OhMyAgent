import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The stream store is the only writer of the WebUI's "thinking…" row: it owns
 * `thinking` in the snapshot React reads through `useSyncExternalStore`. The
 * snapshot is memoised by a revision counter, so a flag flipped without a
 * `notify()` is invisible — that is exactly how the indicator disappeared
 * when streaming moved out of the component: `turn_start` published no bubble,
 * the next notification came from the first `text_delta`, which had already
 * cleared the flag.
 */

interface StartCall {
  url: string;
  body: Record<string, unknown>;
  onEvent: (event: Record<string, unknown>) => void;
  onEnd?: () => void;
}

const mock = vi.hoisted(() => ({ calls: [] as StartCall[] }));

vi.mock('../../ui/src/utils/sse-client', () => ({
  createSSEClient: () => ({
    start: (
      url: string,
      body: Record<string, unknown>,
      onEvent: (event: Record<string, unknown>) => void,
      _onError?: (error: Error) => void,
      _onChunk?: () => void,
      onEnd?: () => void,
    ) => {
      mock.calls.push({ url, body, onEvent, onEnd });
      return new AbortController();
    },
    open: () => new AbortController(),
  }),
}));

// The store imports the browser i18n instance for its retry line; the node
// test environment has no localStorage/navigator.
vi.mock('../../ui/src/i18n/config', () => ({
  default: { t: (key: string) => key },
}));

const { chatStreamStore } = await import('../../ui/src/state/chat-stream-store');

function sendParams() {
  return {
    content: 'hi',
    clientMsgId: 'client-msg-0001',
    userMessage: {
      id: 'client-msg-0001',
      session_id: 'session-1',
      role: 'user' as const,
      content: 'hi',
      created_at: new Date().toISOString(),
    },
    model: null,
    reasoningLevel: null,
  };
}

describe('chat stream store — thinking indicator', () => {
  beforeEach(() => {
    mock.calls.length = 0;
  });

  afterEach(() => {
    chatStreamStore.reset();
  });

  it('raises the thinking flag on turn_start and notifies subscribers', () => {
    const seen: boolean[] = [];
    chatStreamStore.subscribe('session-1', () =>
      seen.push(chatStreamStore.snapshot('session-1').thinking),
    );

    chatStreamStore.send('session-1', 'project-1', sendParams());
    expect(chatStreamStore.snapshot('session-1').thinking).toBe(false);

    seen.length = 0;
    mock.calls[0]!.onEvent({ type: 'turn_start' });

    // Both the cached snapshot React renders and the notification that makes
    // React read it again must carry the flag.
    expect(chatStreamStore.snapshot('session-1').thinking).toBe(true);
    expect(seen.at(-1)).toBe(true);
  });

  it('clears the flag with the first content event, on the delta flush', () => {
    vi.useFakeTimers();
    try {
      chatStreamStore.subscribe('session-1', () => {});
      chatStreamStore.send('session-1', 'project-1', sendParams());

      mock.calls[0]!.onEvent({ type: 'turn_start' });
      expect(chatStreamStore.snapshot('session-1').thinking).toBe(true);

      mock.calls[0]!.onEvent({ type: 'text_delta', data: '你' });
      // The render rides the same throttled flush as the text (DELTA_FLUSH).
      vi.advanceTimersByTime(60);
      expect(chatStreamStore.snapshot('session-1').thinking).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the flag again when the turn settles', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());

    mock.calls[0]!.onEvent({ type: 'turn_start' });
    mock.calls[0]!.onEvent({ type: 'done', footer: {} });

    const snapshot = chatStreamStore.snapshot('session-1');
    expect(snapshot.thinking).toBe(false);
    expect(snapshot.sending).toBe(false);
  });
});

describe('chat stream store — pruning streamed bubbles against the snapshot', () => {
  beforeEach(() => {
    mock.calls.length = 0;
  });

  afterEach(() => {
    chatStreamStore.reset();
  });

  it('drops a tool-only bubble whose tool call the snapshot already holds', () => {
    // A turn that only ran tools streams a bubble with NO text, so the
    // content-overlap test can never match it. When the `done` event never made
    // it back (dropped transport, woken phone), the bubble survived every
    // refetch and re-rendered its tool cards at the end of the conversation —
    // right after the persisted copy of the very same turn.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'tool_call_start', toolName: 'shell', toolCallId: 'call-1', data: '{}' });
    send.onEvent({ type: 'tool_call_end', toolName: 'shell', toolCallId: 'call-1', data: 'ok' });

    expect(chatStreamStore.snapshot('session-1').messages).toHaveLength(2); // echo + bubble

    chatStreamStore.pruneAfterRefetch('session-1', [
      {
        id: 'persisted-1',
        session_id: 'session-1',
        role: 'assistant',
        content: '',
        created_at: '1793928579009.0',
        tool_calls: [{ id: 'call-1', name: 'shell', arguments: {}, status: 'success' }],
      },
    ]);

    expect(chatStreamStore.snapshot('session-1').messages.map((m) => m.role)).toEqual(['user']);
  });

  it('keeps a bubble whose tool calls are not in the snapshot yet', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'tool_call_start', toolName: 'shell', toolCallId: 'call-2', data: '{}' });

    chatStreamStore.pruneAfterRefetch('session-1', [
      {
        id: 'persisted-0',
        session_id: 'session-1',
        role: 'assistant',
        content: 'an older answer',
        created_at: '1793928500000.0',
        tool_calls: [{ id: 'call-old', name: 'shell', arguments: {}, status: 'success' }],
      },
    ]);

    expect(chatStreamStore.snapshot('session-1').messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
    ]);
  });
});

describe('chat stream store — epoch-ms created_at ordering', () => {
  afterEach(() => {
    chatStreamStore.reset();
  });

  it('orders bubbles by the digit-string timestamps the API returns', () => {
    // `messages.created_at` comes back as TEXT epoch millis ("1793928579009.0").
    // `new Date()` returns Invalid Date for it, so the old comparator produced
    // NaN, which sort() treats as "equal" — the merge kept whatever order it was
    // handed instead of interleaving the live bubble with the history.
    chatStreamStore.echo('session-1', 'project-1', [
      {
        id: 'late',
        session_id: 'session-1',
        role: 'assistant',
        content: 'late bubble',
        created_at: '1793928600000.0',
      },
      {
        id: 'early',
        session_id: 'session-1',
        role: 'assistant',
        content: 'early bubble',
        created_at: '1793928500000.0',
      },
    ]);

    expect(chatStreamStore.snapshot('session-1').messages.map((m) => m.id)).toEqual([
      'early',
      'late',
    ]);
  });
});

describe('chat stream store — pause cards keep the timeline', () => {
  beforeEach(() => {
    mock.calls.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    chatStreamStore.reset();
  });

  it('renders the reply that follows an approval BELOW the resolved card', () => {
    // The reported bug: text streamed after the user approved kept riding in the
    // bubble created before the card, and the card was pinned to the end — so the
    // turn rendered as "answer (all of it) → approved" with no timeline.
    vi.useFakeTimers();
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'text_delta', data: '先删掉构建目录' });
    send.onEvent({
      type: 'tool_call_start',
      toolName: 'shell',
      toolCallId: 'call-1',
      data: '{"command":"rm -rf /tmp/build"}',
    });
    vi.advanceTimersByTime(60);
    send.onEvent({
      type: 'approval_required',
      approvalId: 'ap-1',
      command: 'rm -rf /tmp/build',
      risk: 'high',
    });
    send.onEvent({ type: 'approval_resolved', approvalId: 'ap-1', decision: 'approve_once' });
    send.onEvent({ type: 'tool_call_end', toolCallId: 'call-1', data: 'ok' });
    send.onEvent({ type: 'text_delta', data: '已经清理完成' });
    vi.advanceTimersByTime(60);
    send.onEvent({ type: 'done', footer: {} });

    const messages = chatStreamStore.snapshot('session-1').messages;
    expect(messages.map((m) => (m.approval ? `card:${m.approval.status}` : m.role))).toEqual([
      'user',
      'assistant',
      'card:approved',
      'assistant',
    ]);
    expect(messages[1]!.content).toBe('先删掉构建目录');
    expect(messages[3]!.content).toBe('已经清理完成');

    // The tool card the approval gated lives on the CLOSED bubble and must
    // still reach its final status instead of staying "running" forever.
    const toolCall = messages[1]!.segments?.find((s) => s.type === 'tool_call')?.toolCall;
    expect(toolCall?.status).toBe('success');
  });

  it('keeps a pending card pinned last and the reply above it', () => {
    vi.useFakeTimers();
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'text_delta', data: '需要你批准' });
    vi.advanceTimersByTime(60);
    send.onEvent({
      type: 'approval_required',
      approvalId: 'ap-2',
      command: 'rm -rf /tmp/build',
      risk: 'high',
    });

    const messages = chatStreamStore.snapshot('session-1').messages;
    expect(messages.map((m) => (m.approval ? `card:${m.approval.status}` : m.role))).toEqual([
      'user',
      'assistant',
      'card:pending',
    ]);
  });
});
