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

interface OpenCall {
  url: string;
  onEvent: (event: Record<string, unknown>) => void;
  onEnd?: () => void;
}

const mock = vi.hoisted(() => ({ calls: [] as StartCall[], opens: [] as OpenCall[] }));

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
    open: (
      url: string,
      onEvent: (event: Record<string, unknown>) => void,
      _onError?: (error: Error) => void,
      _onChunk?: () => void,
      onEnd?: () => void,
    ) => {
      mock.opens.push({ url, onEvent, onEnd });
      return new AbortController();
    },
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

describe('chat stream store — live activity strip', () => {
  /** Tool rows of the strip, in the order they happened. */
  const toolRows = (sessionId = 'session-1') =>
    (chatStreamStore.snapshot(sessionId).activity?.entries ?? []).flatMap((entry) =>
      entry.kind === 'tool' ? [entry.tool] : [],
    );
  /** Reasoning runs of the strip, concatenated (the timeline keeps them apart). */
  const reasoningText = (sessionId = 'session-1') =>
    (chatStreamStore.snapshot(sessionId).activity?.entries ?? [])
      .flatMap((entry) => (entry.kind === 'reasoning' ? [entry.text] : []))
      .join('');

  beforeEach(() => {
    mock.calls.length = 0;
  });

  afterEach(() => {
    chatStreamStore.reset();
  });

  it('moves through phases instead of going silent between rounds', () => {
    // The old snapshot could only say "thinking", and cleared it on the first
    // answer token. What made a live turn look stopped was the unmodelled
    // middle: a tool running, and the gap after its result.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 1, since: Date.now() });
    expect(chatStreamStore.snapshot('session-1').activity).toMatchObject({
      phase: 'reasoning',
      round: 1,
    });

    send.onEvent({ type: 'phase', phase: 'tool', round: 1, toolName: 'shell' });
    expect(chatStreamStore.snapshot('session-1').activity).toMatchObject({
      phase: 'tool',
      toolName: 'shell',
    });

    send.onEvent({ type: 'phase', phase: 'reasoning', round: 2 });
    const after = chatStreamStore.snapshot('session-1').activity;
    expect(after).toMatchObject({ phase: 'reasoning', round: 2 });
    // A stale tool name must not survive into the next round's thinking.
    expect(after?.toolName).toBeUndefined();
  });

  it('keeps reasoning in its own lane and out of the bubble content', () => {
    vi.useFakeTimers();
    try {
      chatStreamStore.subscribe('session-1', () => {});
      chatStreamStore.send('session-1', 'project-1', sendParams());
      const send = mock.calls[0]!;
      send.onEvent({ type: 'turn_start' });
      send.onEvent({ type: 'phase', phase: 'reasoning', round: 1 });
      send.onEvent({ type: 'thinking', data: '先看 ' });
      send.onEvent({ type: 'thinking', data: 'chat-routes' });
      vi.advanceTimersByTime(60);

      expect(reasoningText()).toBe('先看 chat-routes');

      send.onEvent({ type: 'text_delta', data: '答案' });
      send.onEvent({ type: 'done', footer: {} });
      const bubble = chatStreamStore
        .snapshot('session-1')
        .messages.find((m) => m.role === 'assistant');
      // Reasoning is displayed, never merged: the answer is the answer.
      expect(bubble?.content).toBe('答案');
      expect(JSON.stringify(bubble)).not.toContain('chat-routes');
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens a dispatch card at the call start and fills its job in at the end', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({
      type: 'tool_call_start',
      toolName: 'worker_run',
      toolCallId: 'c1',
      data: { title: 'deploy the shop', prompt: 'deploy' },
    });

    // The card is there while the call runs: the dispatch waits up to its
    // grace for the job, so anchoring at the end would show it after the task.
    const bubble = () =>
      chatStreamStore.snapshot('session-1').messages.find((m) => m.role === 'assistant');
    expect(bubble()?.segments).toEqual([
      { type: 'task', toolCallId: 'c1', title: 'deploy the shop' },
    ]);

    send.onEvent({
      type: 'tool_call_end',
      toolName: 'worker_run',
      toolCallId: 'c1',
      data: 'dispatched',
      task: { jobId: 'job_1', title: 'deploy the shop' },
    });
    // Filled in place: one card, now backed by a job.
    expect(bubble()?.segments).toEqual([
      { type: 'task', toolCallId: 'c1', jobId: 'job_1', title: 'deploy the shop' },
    ]);
  });

  it('binds the dispatch card to its job as soon as the job exists', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({
      type: 'tool_call_start',
      toolName: 'worker_run',
      toolCallId: 'c1',
      data: { title: 'deploy the shop' },
    });
    send.onEvent({
      type: 'task_started',
      toolCallId: 'c1',
      task: { jobId: 'job_1', title: 'deploy the shop' },
    });

    const bubble = () =>
      chatStreamStore.snapshot('session-1').messages.find((m) => m.role === 'assistant');
    expect(bubble()?.segments).toEqual([
      { type: 'task', toolCallId: 'c1', jobId: 'job_1', title: 'deploy the shop' },
    ]);

    // The call's own result must not add a second card for the same job.
    send.onEvent({
      type: 'tool_call_end',
      toolName: 'worker_run',
      toolCallId: 'c1',
      data: 'dispatched',
      task: { jobId: 'job_1', title: 'deploy the shop' },
    });
    expect(bubble()?.segments).toHaveLength(1);
  });

  it('draws the card from the announcement alone when a wrapper tool dispatched', () => {
    // tool_search(invoke) runs worker_exec inside itself: the outer call is not
    // a dispatch tool, so there is no placeholder - the announcement is first.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'tool_call_start', toolName: 'tool_search', toolCallId: 'c0', data: {} });
    send.onEvent({
      type: 'task_started',
      toolCallId: 'c0',
      task: { jobId: 'job_1', title: 'deploy the shop' },
    });

    const bubble = () =>
      chatStreamStore.snapshot('session-1').messages.find((m) => m.role === 'assistant');
    expect(bubble()?.segments).toEqual([
      { type: 'task', toolCallId: 'c0', jobId: 'job_1', title: 'deploy the shop' },
    ]);

    // The call's own result repeats the same job: one card.
    send.onEvent({
      type: 'tool_call_end',
      toolName: 'tool_search',
      toolCallId: 'c0',
      data: 'dispatched',
      task: { jobId: 'job_1', title: 'deploy the shop' },
    });
    expect(bubble()?.segments).toHaveLength(1);
  });

  it('draws one card when a guard splits the bubble between job and call end', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'tool_call_start', toolName: 'worker_exec', toolCallId: 'c1', data: {} });
    send.onEvent({
      type: 'task_started',
      toolCallId: 'c1',
      task: { jobId: 'job_1', title: 'deploy the shop' },
    });
    // The job settles while its call is still running: the notice closes the
    // bubble, and the call's own result lands in the NEXT one.
    send.onEvent({ type: 'guard', id: 'job_1', kind: 'job_result', text: 'done' });
    send.onEvent({
      type: 'tool_call_end',
      toolName: 'worker_exec',
      toolCallId: 'c1',
      data: 'done',
      task: { jobId: 'job_1', title: 'deploy the shop' },
    });

    const cards = chatStreamStore
      .snapshot('session-1')
      .messages.flatMap((m) => m.segments ?? [])
      .filter((seg) => seg.type === 'task');
    // One task, one card - the second bubble must not redraw it.
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ jobId: 'job_1' });
  });

  it('retires the dispatch card when the call produced no job', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({
      type: 'tool_call_start',
      toolName: 'worker_exec',
      toolCallId: 'c1',
      data: { command: 'rm -rf /' },
    });
    send.onEvent({
      type: 'tool_call_end',
      toolName: 'worker_exec',
      toolCallId: 'c1',
      isError: true,
      data: 'denied by policy',
    });

    const bubble = chatStreamStore
      .snapshot('session-1')
      .messages.find((m) => m.role === 'assistant');
    // The card does not keep promising a task that will never arrive.
    expect(bubble?.segments?.[0]).toMatchObject({ type: 'task', failed: true });
    expect(bubble?.segments?.[0]?.jobId).toBeUndefined();
  });

  it('drops a dispatched task into the bubble at the call, not at the end of the turn', () => {
    vi.useFakeTimers();
    try {
      chatStreamStore.subscribe('session-1', () => {});
      chatStreamStore.send('session-1', 'project-1', sendParams());
      const send = mock.calls[0]!;
      send.onEvent({ type: 'turn_start' });
      send.onEvent({ type: 'text_delta', data: 'starting the job' });
      send.onEvent({ type: 'tool_call_start', toolName: 'worker_run', toolCallId: 'c1', data: {} });
      send.onEvent({
        type: 'tool_call_end',
        toolName: 'worker_run',
        toolCallId: 'c1',
        data: 'dispatched',
        task: { jobId: 'job_1', title: 'deploy the shop' },
      });
      send.onEvent({ type: 'text_delta', data: 'meanwhile, the answer continues' });
      // Text deltas are flushed on a throttle; the segment boundary is not.
      vi.advanceTimersByTime(60);

      const bubble = chatStreamStore
        .snapshot('session-1')
        .messages.find((m) => m.role === 'assistant');
      // In the timeline, between the text written before and after it.
      expect(bubble?.segments?.map((seg) => seg.type)).toEqual(['text', 'task', 'text']);
      expect(bubble?.segments?.[1]).toMatchObject({ jobId: 'job_1', title: 'deploy the shop' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('collapses to the server-measured trace summary when the turn settles', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 1 });
    send.onEvent({ type: 'thinking', data: 'pondering' });
    send.onEvent({ type: 'text_delta', data: 'done' });
    send.onEvent({
      type: 'done',
      trace: { reasoningMs: 12_400, toolCount: 3 },
      footer: { elapsed: 41_000 },
    });

    const snapshot = chatStreamStore.snapshot('session-1');
    // The strip is gone; the bubble now carries the one-line summary that
    // survives into history.
    expect(snapshot.activity).toBeNull();
    const bubble = snapshot.messages.find((m) => m.role === 'assistant');
    expect(bubble?.trace).toEqual({ reasoningMs: 12_400, toolCount: 3, elapsedMs: 41_000 });
  });

  it('keeps showing the work while a parallel batch still has a call running', () => {
    // The gateway ends the tool ROUND per call: with two calls in flight, the
    // first end published `reasoning`, so the strip claimed the agent had gone
    // back to thinking while the second call was still executing.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'tool_call_start', toolName: 'bash', toolCallId: 'c1', data: {} });
    send.onEvent({ type: 'tool_call_start', toolName: 'read', toolCallId: 'c2', data: {} });

    send.onEvent({ type: 'tool_call_end', toolName: 'bash', toolCallId: 'c1', data: 'ok' });
    expect(chatStreamStore.snapshot('session-1').activity).toMatchObject({
      phase: 'tool',
      toolName: 'read',
    });

    // A late `reasoning` phase for the same round must not win over the live
    // call: the client knows more than the phase event does.
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 1 });
    expect(chatStreamStore.snapshot('session-1').activity?.phase).toBe('tool');

    send.onEvent({ type: 'tool_call_end', toolName: 'read', toolCallId: 'c2', data: 'ok' });
    expect(chatStreamStore.snapshot('session-1').activity?.phase).toBe('reasoning');
  });

  it('lets a reasoning delta not steal the phase from a running call', () => {
    // The `phase` handler already refused to believe `reasoning` while a call was
    // in flight; the `thinking` handler did not, so one delta arriving during a
    // parallel batch flipped the header back to 思考中 while a tool still ran.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'tool', round: 1, since: 5_000, toolName: 'bash' });
    send.onEvent({ type: 'tool_call_start', toolName: 'bash', toolCallId: 'c1', data: {} });
    const beforeDelta = chatStreamStore.snapshot('session-1').activity!.since;
    send.onEvent({ type: 'thinking', data: '顺便想一下' });

    const activity = chatStreamStore.snapshot('session-1').activity!;
    expect(activity.phase).toBe('tool');
    expect(activity.toolName).toBe('bash');
    // The phase clock still belongs to the call that opened it.
    expect(activity.since).toBe(beforeDelta);
  });

  it('collects the turn tool calls as rows with server-measured durations', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({
      type: 'tool_call_start',
      toolName: 'bash',
      toolCallId: 'call-1',
      data: { command: 'pnpm test' },
      startedAt: Date.now() - 12_000,
    });
    const running = toolRows()[0]!;
    expect(running.call.name).toBe('bash');
    expect(running.call.status).toBe('running');
    expect(running.durationMs).toBeUndefined();

    send.onEvent({
      type: 'tool_call_end',
      toolName: 'bash',
      toolCallId: 'call-1',
      data: 'ok',
      durationMs: 12_400,
    });
    const done = toolRows()[0]!;
    // The row and the card share one ToolCall object, so status/duration can
    // never disagree between the strip and the bubble.
    expect(done.durationMs).toBe(12_400);
    expect(done.call.status).toBe('success');
    expect(done.call.durationMs).toBe(12_400);
  });

  it('interleaves reasoning and tool calls in the order they happened', () => {
    // The strip used to be two lanes: one concatenated block of thinking, then
    // every tool call. A turn that reasoned *about* a tool result looked like it
    // thought once and then ran everything. The timeline keeps the real order:
    // thinking → tool → thinking → tool.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 1 });
    send.onEvent({ type: 'thinking', data: '先看仓库' });
    send.onEvent({ type: 'phase', phase: 'tool', round: 1, toolName: 'bash' });
    send.onEvent({ type: 'tool_call_start', toolName: 'bash', toolCallId: 'c1', data: {} });
    send.onEvent({ type: 'tool_call_end', toolCallId: 'c1', data: 'ok', durationMs: 10 });
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 2 });
    send.onEvent({ type: 'thinking', data: '再看测试' });
    send.onEvent({ type: 'phase', phase: 'tool', round: 2, toolName: 'bash' });
    send.onEvent({ type: 'tool_call_start', toolName: 'bash', toolCallId: 'c2', data: {} });

    const entries = chatStreamStore.snapshot('session-1').activity!.entries;
    const shape = entries.map((e) =>
      e.kind === 'tool'
        ? `tool:${e.tool.call.id}`
        : e.kind === 'skill'
          ? `k:${e.name}`
          : e.kind === 'judge'
            ? `j:${e.pointId}`
            : `r:${e.text}`,
    );
    expect(shape).toEqual(['r:先看仓库', 'tool:c1', 'r:再看测试', 'tool:c2']);
  });

  it('closes the segment at a pause card and restarts the strip below it', () => {
    // The card is a boundary in the turn: the bubble above it keeps the work
    // that led to the card (as its collapsed summary), and the strip below
    // starts empty instead of replaying steps the user just watched happen —
    // which is what made the card look like it was filed under later work.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 1 });
    send.onEvent({ type: 'thinking', data: '先看临时目录' });
    send.onEvent({ type: 'phase', phase: 'tool', round: 1, toolName: 'bash' });
    send.onEvent({ type: 'tool_call_start', toolName: 'bash', toolCallId: 'c1', data: {} });

    // The approval sender publishes the segment with the card.
    send.onEvent({
      type: 'approval_required',
      approvalId: 'a1',
      command: 'rm -rf /tmp/build',
      risk: 'high',
      trace: {
        reasoningMs: 900,
        toolCount: 1,
        steps: [
          { type: 'thinking', ms: 900 },
          { type: 'tool', id: 'c1' },
        ],
      },
    });

    // The bubble above the card carries the summary of that segment.
    const above = chatStreamStore
      .snapshot('session-1')
      .messages.find((m) => m.role === 'assistant' && m.trace);
    expect(above?.trace).toMatchObject({ reasoningMs: 900, toolCount: 1 });

    // The strip restarted: the reasoning run that led to the card is gone (the
    // bubble above now carries it), but the call the card is FOR is still
    // executing after the user answers — `tool_call_start` arrived before the
    // card and no second one will ever arrive, so its row has to stay or the
    // strip shows nothing at all while it runs.
    const activity = chatStreamStore.snapshot('session-1').activity!;
    expect(
      activity.entries.map((e) => (e.kind === 'tool' ? `tool:${e.tool.call.id}` : e.kind)),
    ).toEqual(['tool:c1']);
    expect(activity.phase).toBe('awaiting_user');
  });

  it('keeps the gated tool visible while it executes after the approval', () => {
    // The bug this pins: `approval_required` cleared the whole segment, so the
    // approved call had no row and `phaseForTools()` saw no running tool — the
    // strip claimed `reasoning` (header: 思考中) for the entire execution of the
    // very command the user had just approved, and its progress lines were
    // dropped by `findToolEntry`.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 1 });
    send.onEvent({ type: 'thinking', data: '跑一下测试' });
    send.onEvent({ type: 'phase', phase: 'tool', round: 1, toolName: 'shell' });
    send.onEvent({
      type: 'tool_call_start',
      toolName: 'shell',
      toolCallId: 'c1',
      data: { command: 'pnpm test' },
    });
    send.onEvent({
      type: 'approval_required',
      approvalId: 'a1',
      command: 'pnpm test',
      risk: 'high',
    });
    send.onEvent({ type: 'approval_resolved', approvalId: 'a1', decision: 'approve_once' });

    const activity = chatStreamStore.snapshot('session-1').activity!;
    expect(activity.phase).toBe('tool');
    expect(activity.toolName).toBe('shell');
    const row = toolRows()[0]!;
    expect(row.call.name).toBe('shell');
    expect(row.call.status).toBe('running');

    // Progress and the measured duration still reach that row.
    send.onEvent({ type: 'tool_progress', toolCallId: 'c1', data: 'running 42 tests' });
    expect(toolRows()[0]!.progress).toBe('running 42 tests');
    send.onEvent({
      type: 'tool_call_end',
      toolName: 'shell',
      toolCallId: 'c1',
      data: 'ok',
      durationMs: 90_000,
    });
    expect(toolRows()[0]!.durationMs).toBe(90_000);
    // Only now is the model back in charge.
    expect(chatStreamStore.snapshot('session-1').activity?.phase).toBe('reasoning');
  });

  it('keeps a dispatch progress line out of the strip', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'tool_call_start', toolName: 'worker_exec', toolCallId: 'w1', data: {} });
    send.onEvent({ type: 'tool_progress', toolCallId: 'w1', data: 'tick 1' });
    // The task card shows the same ticks live; the strip stays a step list.
    expect(toolRows()[0]!.progress).toBeUndefined();

    send.onEvent({ type: 'tool_call_start', toolName: 'bash', toolCallId: 'b1', data: {} });
    send.onEvent({ type: 'tool_progress', toolCallId: 'b1', data: 'running 42 tests' });
    // An ordinary tool keeps its line.
    expect(toolRows()[1]!.progress).toBe('running 42 tests');
  });

  it('shows the judge as a phase, a row, and hands the strip back where it was', () => {
    // A judge call blocks the turn on its own provider. It is neither the
    // model thinking nor the tool running, so it gets its own phase — with the
    // interrupted phase restored afterwards, because a tool that started 3s
    // ago must not look like it just started.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'tool', round: 1, since: 1_000, toolName: 'shell' });
    send.onEvent({ type: 'tool_call_start', toolName: 'shell', toolCallId: 'c1', data: {} });
    const beforeJudge = chatStreamStore.snapshot('session-1').activity!.since;

    send.onEvent({ type: 'phase', phase: 'judging', round: 1, judgePoint: 'tool.risk' });
    const judging = chatStreamStore.snapshot('session-1').activity!;
    expect(judging.phase).toBe('judging');
    expect(judging.judgePoint).toBe('tool.risk');

    send.onEvent({
      type: 'judge_decision',
      pointId: 'tool.risk',
      mode: 'active',
      source: 'judge',
      action: 'ask',
      latencyMs: 420,
      startedAt: Date.now() - 420,
    });
    const after = chatStreamStore.snapshot('session-1').activity!;
    // Back inside the tool, on its original clock.
    expect(after.phase).toBe('tool');
    expect(after.toolName).toBe('shell');
    expect(after.since).toBe(beforeJudge);
    expect(after.judgePoint).toBeUndefined();
    // The decision is a row of the timeline, in the order it happened.
    const judge = after.entries.find((e) => e.kind === 'judge');
    expect(judge).toMatchObject({ pointId: 'tool.risk', action: 'ask', durationMs: 420 });
    expect(after.entries.map((e) => e.kind)).toEqual(['tool', 'judge']);
  });

  it('summarises judge decisions in the settled trace of a turn', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'composing', round: 1 });
    send.onEvent({ type: 'text_delta', data: '答案' });
    send.onEvent({
      type: 'done',
      trace: {
        reasoningMs: 0,
        toolCount: 0,
        judgeCount: 1,
        steps: [
          { type: 'judge', id: 'memory.inject', ms: 300, action: 'keep-all', source: 'judge' },
        ],
      },
    });

    // A turn that only waited on the judge still has something to summarise.
    const bubble = chatStreamStore
      .snapshot('session-1')
      .messages.filter((m) => m.role === 'assistant')
      .at(-1);
    expect(bubble?.trace).toMatchObject({
      judgeCount: 1,
      // The decision is kept with the step so the settled card can name it.
      steps: [{ type: 'judge', id: 'memory.inject', ms: 300, action: 'keep-all', source: 'judge' }],
    });
  });

  it('records a skill activation as a step of the timeline, not a card', () => {
    // The activation is process, like a tool call: it sits between the reasoning
    // runs, in the order it fired, and the bubble stays prose.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 1 });
    send.onEvent({ type: 'skill_activated', data: 'pdf' });
    send.onEvent({ type: 'thinking', data: '看技能说明' });

    const entries = chatStreamStore.snapshot('session-1').activity!.entries;
    expect(entries.map((e) => e.kind)).toEqual(['skill', 'reasoning']);
    expect(entries[0]).toMatchObject({ kind: 'skill', name: 'pdf' });
    // No skill segment in the streaming bubble: it would render as a card.
    const bubble = chatStreamStore
      .snapshot('session-1')
      .messages.find((m) => m.role === 'assistant');
    expect(bubble?.segments?.some((s) => s.type === 'skill')).toBeFalsy();
  });

  it('opens no empty bubble for a tool-only round', () => {
    // Tool cards are not part of the transcript any more, so a call with no
    // answer text has nothing to put in a bubble — the strip is the surface.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'tool_call_start', toolName: 'shell', toolCallId: 'call-9', data: '{}' });

    expect(chatStreamStore.snapshot('session-1').messages.map((m) => m.role)).toEqual(['user']);
    expect(toolRows()).toHaveLength(1);
  });

  it('keeps only the newest progress line on a running tool row', () => {
    vi.useFakeTimers();
    try {
      chatStreamStore.subscribe('session-1', () => {});
      chatStreamStore.send('session-1', 'project-1', sendParams());
      const send = mock.calls[0]!;
      send.onEvent({ type: 'turn_start' });
      send.onEvent({
        type: 'tool_call_start',
        toolName: 'bash',
        toolCallId: 'call-1',
        data: { command: 'make' },
      });
      send.onEvent({ type: 'tool_progress', toolCallId: 'call-1', data: 'step 1' });
      vi.advanceTimersByTime(60);
      send.onEvent({ type: 'tool_progress', toolCallId: 'call-1', data: 'step 2' });
      vi.advanceTimersByTime(60);

      expect(toolRows()[0]!.progress).toBe('step 2');

      send.onEvent({
        type: 'tool_call_end',
        toolName: 'bash',
        toolCallId: 'call-1',
        data: 'ok',
        durationMs: 900,
      });
      // A finished tool has no progress line: it would read as still running.
      expect(toolRows()[0]!.progress).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses the strip while an approval card waits for the user', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'tool', round: 1, toolName: 'bash' });
    send.onEvent({ type: 'approval_required', approvalId: 'a1', command: 'rm -rf /tmp/x' });
    expect(chatStreamStore.snapshot('session-1').activity?.phase).toBe('awaiting_user');

    send.onEvent({ type: 'approval_resolved', approvalId: 'a1', decision: 'approve_once' });
    expect(chatStreamStore.snapshot('session-1').activity?.phase).toBe('reasoning');
  });

  it('omits the summary row for a turn that did no visible work', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'text_delta', data: 'hi' });
    send.onEvent({
      type: 'done',
      trace: { reasoningMs: 0, toolCount: 0 },
      footer: { elapsed: 900 },
    });

    const bubble = chatStreamStore
      .snapshot('session-1')
      .messages.find((m) => m.role === 'assistant');
    expect(bubble?.trace).toBeUndefined();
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
    // The turn streamed text and a call; the refetch (taken before that call was
    // persisted) knows only an older answer. Pruning on "all my tool calls are
    // already in the snapshot" would delete live work that is not there yet.
    vi.useFakeTimers();
    try {
      chatStreamStore.subscribe('session-1', () => {});
      chatStreamStore.send('session-1', 'project-1', sendParams());
      const send = mock.calls[0]!;
      send.onEvent({ type: 'turn_start' });
      send.onEvent({ type: 'text_delta', data: '正在跑测试' });
      vi.advanceTimersByTime(60);
      send.onEvent({
        type: 'tool_call_start',
        toolName: 'shell',
        toolCallId: 'call-2',
        data: '{}',
      });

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
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('chat stream store — a suspended page rebuilds its transport', () => {
  /** Tool rows of the strip, in the order they happened. */
  const toolRows = (sessionId = 'session-1') =>
    (chatStreamStore.snapshot(sessionId).activity?.entries ?? []).flatMap((entry) =>
      entry.kind === 'tool' ? [entry.tool] : [],
    );
  /** Reasoning runs of the strip, concatenated (the timeline keeps them apart). */
  const reasoningText = (sessionId = 'session-1') =>
    (chatStreamStore.snapshot(sessionId).activity?.entries ?? [])
      .flatMap((entry) => (entry.kind === 'reasoning' ? [entry.text] : []))
      .join('');

  beforeEach(() => {
    mock.calls.length = 0;
    mock.opens.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    chatStreamStore.reset();
  });

  it('re-attaches on wake-up and rebuilds the reply from the baseline', () => {
    // A locked phone / app switch freezes the page. The socket behind the
    // stream is dead by the time it comes back, but it never errors and its
    // buffered keepalives can even make it look healthy — so waiting for a
    // silence timeout left the reply frozen mid-sentence. A wake-up must open
    // a new connection instead, and the gateway answers with the compacted
    // baseline of the same turn.
    vi.useFakeTimers();
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;
    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'text_delta', data: '前半段' });
    vi.advanceTimersByTime(60);
    expect(chatStreamStore.snapshot('session-1').live).toBe(true);

    chatStreamStore.handleWake('session-1', 'project-1', true);
    vi.advanceTimersByTime(1_000);
    expect(mock.opens).toHaveLength(1);
    expect(mock.opens[0]!.url).toContain('/chat/stream');

    mock.opens[0]!.onEvent({
      type: 'resume',
      live: true,
      events: [
        { type: 'turn_start' },
        { type: 'text_delta', data: '前半段' },
        { type: 'text_delta', data: '后半段' },
      ],
    });
    // The replayed deltas ride the same throttled flush as live ones.
    vi.advanceTimersByTime(60);

    const snapshot = chatStreamStore.snapshot('session-1');
    expect(snapshot.sending).toBe(true);
    expect(snapshot.messages.at(-1)?.content).toBe('前半段后半段');
  });

  it('rebuilds the activity strip from the baseline after a reconnect', () => {
    // The strip is state, so a re-attach must land on the same picture the live
    // stream had: phase, round, reasoning lane and the tool rows (with their
    // measured durations) all ride in the hub's compacted log.
    vi.useFakeTimers();
    try {
      const now = Date.now();
      chatStreamStore.subscribe('session-1', () => {});
      chatStreamStore.send('session-1', 'project-1', sendParams());
      mock.calls[0]!.onEvent({ type: 'turn_start' });

      chatStreamStore.handleWake('session-1', 'project-1', true);
      vi.advanceTimersByTime(1_000);
      mock.opens[0]!.onEvent({
        type: 'resume',
        live: true,
        startedAt: now - 30_000,
        events: [
          { type: 'turn_start' },
          { type: 'phase', phase: 'reasoning', round: 1, since: now - 30_000 },
          { type: 'thinking', data: '先看 ' },
          { type: 'thinking', data: 'chat-routes' },
          {
            type: 'tool_call_start',
            toolName: 'bash',
            toolCallId: 'c1',
            data: { command: 'pnpm test' },
            startedAt: now - 20_000,
          },
          {
            type: 'tool_call_end',
            toolName: 'bash',
            toolCallId: 'c1',
            data: 'ok',
            durationMs: 12_000,
          },
          { type: 'phase', phase: 'reasoning', round: 2, since: now - 5_000 },
        ],
      });

      const activity = chatStreamStore.snapshot('session-1').activity!;
      expect(activity.phase).toBe('reasoning');
      expect(activity.round).toBe(2);
      expect(reasoningText()).toBe('先看 chat-routes');
      expect(activity.turnStartedAt).toBe(now - 30_000);
      const rows = toolRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ durationMs: 12_000, startedAt: now - 20_000 });
      expect(rows[0]!.call.status).toBe('success');
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for a history refetch when the turn ended while the page was away', () => {
    // The terminal event is gone for good in that case: without this the store
    // clears its spinner but the frozen partial bubble stays on screen until a
    // manual reload.
    vi.useFakeTimers();
    const completes: number[] = [];
    chatStreamStore.subscribeTurnComplete('session-1', () => completes.push(Date.now()));
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    mock.calls[0]!.onEvent({ type: 'turn_start' });
    mock.calls[0]!.onEvent({ type: 'text_delta', data: '前半段' });
    vi.advanceTimersByTime(60);

    chatStreamStore.handleWake('session-1', 'project-1', true);
    vi.advanceTimersByTime(1_000);
    mock.opens[0]!.onEvent({ type: 'idle' });

    expect(completes).toHaveLength(1);
    expect(chatStreamStore.snapshot('session-1').sending).toBe(false);
  });

  it('keeps retrying instead of abandoning the turn after a fixed attempt budget', () => {
    // 1s, 2s, 4s, 8s, 8s … forever: a mobile hand-off or a long suspend can
    // outlast any fixed window, and giving up left the turn unstreamable until
    // its completion push arrived.
    vi.useFakeTimers();
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    mock.calls[0]!.onEvent({ type: 'turn_start' });

    chatStreamStore.handleWake('session-1', 'project-1', true);
    vi.advanceTimersByTime(1_000);
    for (let i = 0; i < 10; i += 1) {
      mock.opens.at(-1)!.onEnd?.();
      vi.advanceTimersByTime(9_000);
    }

    expect(mock.opens.length).toBeGreaterThan(6);
    expect(chatStreamStore.snapshot('session-1').sending).toBe(true);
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

    // The call the approval gated started on the CLOSED bubble. No card renders
    // it any more, but the record must still reach its final status — that is
    // what the settled summary row reads.
    const toolCall = messages[1]!.tool_calls?.find((c) => c.id === 'call-1');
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

describe('chat stream store — a steer keeps the running turn visible', () => {
  /** Tool rows of the strip, in the order they happened. */
  const toolRows = (sessionId = 'session-1') =>
    (chatStreamStore.snapshot(sessionId).activity?.entries ?? []).flatMap((entry) =>
      entry.kind === 'tool' ? [entry.tool] : [],
    );

  const steerEcho = () => {
    chatStreamStore.echo(
      'session-1',
      'project-1',
      [
        {
          id: 'steer-1',
          session_id: 'session-1',
          role: 'user',
          content: '换个方向',
          // ChatInput marks its steer echo (see MessageBubble's badge).
          steer: true,
          created_at: new Date().toISOString(),
        },
      ],
      false,
    );
  };

  beforeEach(() => {
    mock.calls.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    chatStreamStore.reset();
  });

  it('keeps the trace card, its clock and its tool rows across a steer', () => {
    // Reported: steering mid-turn made the live trace card disappear and show
    // up again only minutes later. A steer does not end the turn — the gateway
    // delivers it at the next round boundary of the SAME run — so clearing the
    // strip here described a turn that was in fact still working.
    vi.useFakeTimers();
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    vi.advanceTimersByTime(5_000);
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 1 });
    send.onEvent({
      type: 'tool_call_start',
      toolName: 'bash',
      toolCallId: 'call-1',
      data: { command: 'pnpm build' },
    });
    const before = chatStreamStore.snapshot('session-1').activity;

    chatStreamStore.noteSteer('session-1', 'project-1');
    steerEcho();

    const after = chatStreamStore.snapshot('session-1').activity;
    expect(after).not.toBeNull();
    expect(after).toMatchObject({ phase: 'tool', toolName: 'bash' });
    // The turn clock is the turn's, not the steer's.
    expect(after?.turnStartedAt).toBe(before?.turnStartedAt);
    expect(toolRows()).toHaveLength(1);

    // The running call keeps its ticker: `tool_progress` is routed to the row.
    send.onEvent({ type: 'tool_progress', toolCallId: 'call-1', data: 'compiling 42%' });
    vi.advanceTimersByTime(60);
    expect(toolRows()[0]!.progress).toBe('compiling 42%');

    // ... and its end still closes it.
    send.onEvent({ type: 'tool_call_end', toolCallId: 'call-1', data: 'ok', durationMs: 1_200 });
    expect(toolRows()[0]!.call.status).toBe('success');
    expect(chatStreamStore.snapshot('session-1').activity?.phase).toBe('reasoning');
  });

  it('splits the reply below the echoed steer message and ends on the run’s single done', () => {
    vi.useFakeTimers();
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'composing', round: 1 });
    send.onEvent({ type: 'text_delta', data: '第一段' });
    vi.advanceTimersByTime(60);

    chatStreamStore.noteSteer('session-1', 'project-1');
    steerEcho();
    send.onEvent({ type: 'text_delta', data: '第二段' });
    vi.advanceTimersByTime(60);
    // One run: its only `done` ends the turn, spinner included.
    send.onEvent({ type: 'done', footer: {} });

    const snapshot = chatStreamStore.snapshot('session-1');
    expect(snapshot.messages.map((m) => (m.role === 'user' ? m.content : m.content))).toEqual([
      'hi',
      '第一段',
      '换个方向',
      '第二段',
    ]);
    expect(snapshot.sending).toBe(false);
    expect(snapshot.activity).toBeNull();
  });

  it('opens no empty bubble when the steer lands in a tool-only round', () => {
    // The strip already shows the call; publishing the bubble it was opened for
    // would leave a blank assistant row that no later event can fill.
    vi.useFakeTimers();
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'tool_call_start', toolName: 'bash', toolCallId: 'call-1', data: {} });
    chatStreamStore.noteSteer('session-1', 'project-1');
    steerEcho();
    send.onEvent({ type: 'tool_call_end', toolCallId: 'call-1', data: 'ok' });
    send.onEvent({ type: 'text_delta', data: '结果' });
    vi.advanceTimersByTime(60);
    send.onEvent({ type: 'done', footer: {} });

    expect(
      chatStreamStore.snapshot('session-1').messages.map((m) => `${m.role}:${m.content}`),
    ).toEqual(['user:hi', 'user:换个方向', 'assistant:结果']);
  });

  it('drops a steer echo the refetch proves the gateway never delivered', () => {
    // /stop before the steer's round boundary: the gateway drops the queued
    // steer with the turn (it cannot be delivered after the run), so no row is
    // ever written for it. The echo must go with it — otherwise the transcript
    // keeps a bubble claiming it was injected into a turn that never saw it.
    vi.useFakeTimers();
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'text_delta', data: '正在查' });
    vi.advanceTimersByTime(60);
    chatStreamStore.noteSteer('session-1', 'project-1');
    steerEcho();
    expect(chatStreamStore.snapshot('session-1').messages.map((m) => m.id)).toContain('steer-1');

    // The user stops the turn: it ends, and the refetch carries only what the
    // model actually saw.
    send.onEvent({ type: 'done', footer: {} });
    chatStreamStore.pruneAfterRefetch('session-1', [
      {
        id: 'client-msg-0001',
        session_id: 'session-1',
        role: 'user',
        content: 'hi',
        created_at: new Date().toISOString(),
      },
    ]);

    expect(chatStreamStore.snapshot('session-1').messages.map((m) => m.id)).not.toContain(
      'steer-1',
    );
  });

  it('keeps a non-steer echo the refetch does not know yet', () => {
    // Only steers are proven-dropped by absence: their row is written before the
    // turn's done, so a refetch that does not have it means it was never
    // delivered. Any other echo could simply be racing the persist.
    chatStreamStore.echo(
      'session-1',
      'project-1',
      [
        {
          id: 'fwd-1',
          session_id: 'session-1',
          role: 'user',
          content: '来自命令的转发',
          created_at: new Date().toISOString(),
        },
      ],
      false,
    );

    chatStreamStore.pruneAfterRefetch('session-1', []);

    expect(chatStreamStore.snapshot('session-1').messages.map((m) => m.id)).toEqual(['fwd-1']);
  });

  it('does not count a turn boundary of the same run as a new turn', () => {
    // A `turn_start` after the steer belongs to the run that is already
    // counted: counting it again would leave the spinner running after the
    // single `done`, and resetting the strip there would blank the card again.
    vi.useFakeTimers();
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    const send = mock.calls[0]!;

    send.onEvent({ type: 'turn_start' });
    send.onEvent({ type: 'phase', phase: 'reasoning', round: 1 });
    send.onEvent({ type: 'thinking', data: '先看看' });
    vi.advanceTimersByTime(60);
    chatStreamStore.noteSteer('session-1', 'project-1');
    steerEcho();

    send.onEvent({ type: 'turn_start' });
    expect(chatStreamStore.snapshot('session-1').activity).not.toBeNull();

    send.onEvent({ type: 'text_delta', data: '按新方向来' });
    vi.advanceTimersByTime(60);
    send.onEvent({ type: 'done', footer: {} });

    const snapshot = chatStreamStore.snapshot('session-1');
    expect(snapshot.sending).toBe(false);
    expect(snapshot.activity).toBeNull();
  });
});

describe('chat stream store — a busy rejection is retried as a steer', () => {
  beforeEach(() => {
    mock.calls.length = 0;
  });

  afterEach(() => {
    chatStreamStore.reset();
  });

  it('retries a SessionBusyError as a streaming steer on its own stream', () => {
    // A wake turn keeps the session busy after the stream the tab was watching
    // ended, so the tab believes it is idle and POSTs a new turn. The server
    // rejects it: the message has to become a steer instead of a dead bubble.
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());

    mock.calls[0]!.onEvent({
      type: 'error',
      error: 'Session already has a turn in flight: session-1',
    });

    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[1]!.url).toBe('/api/projects/project-1/chat/steer');
    expect(mock.calls[1]!.body).toMatchObject({
      sessionId: 'session-1',
      message: 'hi',
      clientMsgId: 'client-msg-0001',
      stream: true,
    });
    expect(chatStreamStore.snapshot('session-1').sending).toBe(true);
  });

  it('reports a second busy rejection as a real error', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    mock.calls[0]!.onEvent({ type: 'error', error: 'Session already has a turn in flight' });
    mock.calls[1]!.onEvent({ type: 'error', error: 'Session already has a turn in flight' });

    expect(mock.calls).toHaveLength(2);
    expect(chatStreamStore.snapshot('session-1').sending).toBe(false);
  });
});

describe('chat stream store — a steer that missed its turn is re-sent', () => {
  beforeEach(() => {
    mock.calls.length = 0;
  });

  afterEach(() => {
    chatStreamStore.reset();
  });

  it('retries the message as a new turn when the steer finds the session idle', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    // Busy rejection -> the message is retried as a steer.
    mock.calls[0]!.onEvent({ type: 'error', error: 'Session already has a turn in flight' });
    expect(mock.calls[1]!.url).toBe('/api/projects/project-1/chat/steer');
    // The turn ended before the attach: the steer answers idle.
    mock.calls[1]!.onEvent({ type: 'idle' });

    expect(mock.calls).toHaveLength(3);
    expect(mock.calls[2]!.url).toBe('/api/projects/project-1/chat');
    expect(mock.calls[2]!.body).toMatchObject({ message: 'hi', clientMsgId: 'client-msg-0001' });
    expect(chatStreamStore.snapshot('session-1').sending).toBe(true);
  });

  it('settles after one retry instead of looping', () => {
    chatStreamStore.subscribe('session-1', () => {});
    chatStreamStore.send('session-1', 'project-1', sendParams());
    mock.calls[0]!.onEvent({ type: 'error', error: 'Session already has a turn in flight' });
    mock.calls[1]!.onEvent({ type: 'idle' });
    // Second round: busy again, steer again, idle again -> no third POST.
    mock.calls[2]!.onEvent({ type: 'error', error: 'Session already has a turn in flight' });
    mock.calls[3]!.onEvent({ type: 'idle' });

    expect(mock.calls).toHaveLength(4);
    expect(chatStreamStore.snapshot('session-1').sending).toBe(false);
  });
});
