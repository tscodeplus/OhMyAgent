import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventBridge } from '../../src/agent/event-bridge.js';
import { changeI18nLocale } from '../../src/i18n/i18n-service.js';
import type { ReplyDispatcher } from '../../src/app/types.js';
import {
  computeHeadFingerprint,
  attachHeadFingerprint,
  forgetHead,
} from '../../src/agent/cache-head.js';
// Spy on the calibration writer so the pairing call (review #P13) can be
// asserted; every other export stays real.
vi.mock('../../src/agent/token-calibration.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/token-calibration.js')>();
  return { ...actual, recordActualPromptTokens: vi.fn() };
});
import { recordActualPromptTokens } from '../../src/agent/token-calibration.js';

/**
 * Minimal mock of pi-mono Agent that exposes a subscribe() method.
 * The real Agent class subscribes a listener and returns an unsubscribe fn.
 */
function createMockAgent() {
  let listener: ((event: any, signal: AbortSignal) => void | Promise<void>) | undefined;

  return {
    subscribe: vi.fn((cb: (event: any, signal: AbortSignal) => void | Promise<void>) => {
      listener = cb;
      return () => {
        listener = undefined;
      };
    }),
    /** Helper: emit an event as if the real Agent did. */
    async emit(event: any) {
      if (!listener) throw new Error('No listener subscribed');
      await listener(event, new AbortController().signal);
    },
  };
}

function createMockDispatcher(): ReplyDispatcher {
  return {
    onStart: vi.fn(),
    onTextDelta: vi.fn(),
    onReasoningDelta: vi.fn(),
    onPhase: vi.fn(),
    onToolProgress: vi.fn(),
    onToolStart: vi.fn(),
    onToolEnd: vi.fn(),
    onStreamRetry: vi.fn(),
    setApprovalStatus: vi.fn(),
    setModel: vi.fn(),
    setAgentName: vi.fn(),
    setApprovalRecords: vi.fn(),
    getReplyMessageId: vi.fn(() => undefined),
    onComplete: vi.fn(),
    onError: vi.fn(),
    onAborted: vi.fn(),
  };
}

describe('EventBridge', () => {
  let agent: ReturnType<typeof createMockAgent>;
  let dispatcher: ReplyDispatcher;
  let bridge: EventBridge;

  beforeEach(() => {
    agent = createMockAgent();
    dispatcher = createMockDispatcher();
    bridge = new EventBridge(dispatcher);
  });

  // ------------------------------------------------------------------ start / stop
  it('start() subscribes to the agent', () => {
    bridge.start(agent as any);
    expect(agent.subscribe).toHaveBeenCalledTimes(1);
  });

  it('stop() unsubscribes from the agent', () => {
    bridge.start(agent as any);
    bridge.stop();
    // After stop, emitting should throw because the listener was removed
    return expect(agent.emit({ type: 'agent_start' })).rejects.toThrow('No listener subscribed');
  });

  it('calling stop() multiple times is safe', () => {
    bridge.start(agent as any);
    bridge.stop();
    bridge.stop(); // should not throw
  });

  // ------------------------------------------------------------------ agent_start
  it('agent_start -> onStart()', async () => {
    bridge.start(agent as any);
    await agent.emit({ type: 'agent_start' });
    expect(dispatcher.onStart).toHaveBeenCalledTimes(1);
  });

  it('stream_retry forwards the server-side retry reason without the raw error', async () => {
    bridge.start(agent as any);
    await agent.emit({
      type: 'stream_retry',
      scope: 'retry',
      failedProvider: 'commandcode',
      failedModel: 'z-ai/glm-5.3-flash',
      provider: 'commandcode',
      model: 'z-ai/glm-5.3-flash',
      attempt: 1,
      maxRetries: 2,
      delayMs: 2000,
      errorMessage:
        '429: {"message":"Upstream model provider is temporarily unavailable.","type":"rate_limit_error"}',
    });
    expect(dispatcher.onStreamRetry).toHaveBeenCalledWith({
      scope: 'retry',
      failedModel: 'commandcode/z-ai/glm-5.3-flash',
      model: 'commandcode/z-ai/glm-5.3-flash',
      attempt: 1,
      maxRetries: 2,
      delayMs: 2000,
      reason: 'rate_limit',
    });
  });

  // ------------------------------------------------------------------ message_update: text
  it('message_update with text_delta -> onTextDelta(delta)', async () => {
    bridge.start(agent as any);
    await agent.emit({
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: 'Hello',
        partial: { role: 'assistant', content: [] },
      },
    });
    expect(dispatcher.onTextDelta).toHaveBeenCalledWith('Hello');
    expect(dispatcher.onReasoningDelta).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------ message_update: thinking
  it('message_update with thinking_delta -> onReasoningDelta(delta)', async () => {
    bridge.start(agent as any);
    await agent.emit({
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'Let me think...',
        partial: { role: 'assistant', content: [] },
      },
    });
    expect(dispatcher.onReasoningDelta).toHaveBeenCalledWith('Let me think...');
    expect(dispatcher.onTextDelta).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------ message_update: ignored sub-types
  it('message_update with non-delta sub-types is ignored', async () => {
    bridge.start(agent as any);
    await agent.emit({
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'text_start',
        contentIndex: 0,
        partial: { role: 'assistant', content: [] },
      },
    });
    expect(dispatcher.onTextDelta).not.toHaveBeenCalled();
    expect(dispatcher.onReasoningDelta).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------ tool_execution_start
  it('tool_execution_start -> onToolStart(name, args)', async () => {
    bridge.start(agent as any);
    const args = { command: 'ls -la' };
    await agent.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-1',
      toolName: 'shell',
      args,
    });
    expect(dispatcher.onToolStart).toHaveBeenCalledWith('shell', args, 'tc-1');
  });

  // ------------------------------------------------------------------ tool_execution_end
  it('tool_execution_end -> onToolEnd(name, result)', async () => {
    bridge.start(agent as any);
    const result = { content: [{ type: 'text', text: 'done' }], details: null };
    await agent.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-1',
      toolName: 'shell',
      result,
      isError: false,
    });
    expect(dispatcher.onToolEnd).toHaveBeenCalledWith('shell', result, false, 'tc-1');
  });

  // ------------------------------------------------------------------ agent_end: success
  it('agent_end with successful message -> onComplete(usage)', async () => {
    bridge.start(agent as any);
    await agent.emit({
      type: 'agent_end',
      messages: [
        {
          role: 'assistant',
          stopReason: 'stop',
          usage: {
            input: 100,
            output: 50,
            cacheRead: 10,
            cacheWrite: 5,
            totalTokens: 165,
            cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
          },
          content: [],
          api: 'openai-chat',
          provider: 'openai',
          model: 'gpt-4o',
          timestamp: Date.now(),
        },
      ],
    });
    expect(dispatcher.onComplete).toHaveBeenCalledWith({
      input: 100,
      output: 50,
      cacheRead: 10,
      cacheWrite: 5,
      totalTokens: 165,
      cost: 0.003,
      cacheHitRate: 10 / 115,
    });
    expect(dispatcher.onError).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------ agent_end: no messages
  it('agent_end with empty messages -> onComplete(undefined)', async () => {
    bridge.start(agent as any);
    await agent.emit({ type: 'agent_end', messages: [] });
    expect(dispatcher.onComplete).toHaveBeenCalledWith(undefined);
  });

  // ------------------------------------------------------------------ agent_end: error
  it('agent_end with error stopReason -> onError(error)', async () => {
    bridge.start(agent as any);
    await agent.emit({
      type: 'agent_end',
      messages: [
        {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'Rate limit exceeded',
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [],
          api: 'openai-chat',
          provider: 'openai',
          model: 'gpt-4o',
          timestamp: Date.now(),
        },
      ],
    });
    expect(dispatcher.onError).toHaveBeenCalledTimes(1);
    const err = (dispatcher.onError as any).mock.calls[0][0];
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('Rate limit exceeded');
    expect(err.message).toContain('openai/gpt-4o');
    expect(dispatcher.onComplete).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------ agent_end: aborted
  it('agent_end with aborted stopReason -> onAborted()', async () => {
    bridge.start(agent as any);
    await agent.emit({
      type: 'agent_end',
      messages: [
        {
          role: 'assistant',
          stopReason: 'aborted',
          content: [],
          api: 'openai-chat',
          provider: 'openai',
          model: 'gpt-4o',
          timestamp: Date.now(),
        },
      ],
    });
    expect(dispatcher.onAborted).toHaveBeenCalledTimes(1);
    expect(dispatcher.onComplete).not.toHaveBeenCalled();
    expect(dispatcher.onError).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------ agent_end: error without message
  it('agent_end with error and no errorMessage -> onError with default', async () => {
    bridge.start(agent as any);
    await agent.emit({
      type: 'agent_end',
      messages: [
        {
          role: 'assistant',
          stopReason: 'error',
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [],
          api: 'openai-chat',
          provider: 'openai',
          model: 'gpt-4o',
          timestamp: Date.now(),
        },
      ],
    });
    const err = (dispatcher.onError as any).mock.calls[0][0];
    expect(err.message).toContain('Agent error');
  });

  // ---------------------------------------------------- terminal dispatch per run

  function endEvent(stopReason: 'stop' | 'error') {
    return {
      type: 'agent_end',
      messages: [
        {
          role: 'assistant',
          stopReason,
          errorMessage: stopReason === 'error' ? 'Rate limit exceeded' : undefined,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [],
          api: 'openai-chat',
          provider: 'openai',
          model: 'gpt-4o',
          timestamp: Date.now(),
        },
      ],
    };
  }

  it('a second agent_end within one run does not dispatch a second terminal', async () => {
    bridge.start(agent as any);
    await agent.emit(endEvent('stop'));
    await agent.emit(endEvent('error')); // agent's catch-all failure handler
    expect(dispatcher.onComplete).toHaveBeenCalledTimes(1);
    expect(dispatcher.onError).not.toHaveBeenCalled();
  });

  it('agent_start re-arms the terminal guard so a retry run still reports its result', async () => {
    bridge.start(agent as any);
    await agent.emit(endEvent('error'));
    await agent.emit({ type: 'agent_start' }); // overflow-recovery retry
    await agent.emit(endEvent('stop'));
    expect(dispatcher.onError).toHaveBeenCalledTimes(1);
    expect(dispatcher.onComplete).toHaveBeenCalledTimes(1);
  });

  // ------------------------------------------------------------------ multiple events in sequence
  it('forwards a full agent lifecycle in order', async () => {
    bridge.start(agent as any);

    await agent.emit({ type: 'agent_start' });
    await agent.emit({
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi', partial: {} },
    });
    await agent.emit({
      type: 'tool_execution_start',
      toolCallId: 'tc-1',
      toolName: 'search',
      args: { q: 'test' },
    });
    await agent.emit({
      type: 'tool_execution_end',
      toolCallId: 'tc-1',
      toolName: 'search',
      result: { content: [], details: null },
      isError: false,
    });
    await agent.emit({
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: '...', partial: {} },
    });
    await agent.emit({
      type: 'agent_end',
      messages: [
        {
          role: 'assistant',
          stopReason: 'stop',
          usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [],
          api: 'openai-chat',
          provider: 'openai',
          model: 'gpt-4o',
          timestamp: Date.now(),
        },
      ],
    });

    expect(dispatcher.onStart).toHaveBeenCalledTimes(1);
    expect(dispatcher.onTextDelta).toHaveBeenCalledWith('Hi');
    expect(dispatcher.onToolStart).toHaveBeenCalledWith('search', { q: 'test' }, 'tc-1');
    expect(dispatcher.onToolEnd).toHaveBeenCalledWith(
      'search',
      { content: [], details: null },
      false,
      'tc-1',
    );
    expect(dispatcher.onReasoningDelta).toHaveBeenCalledWith('...');
    expect(dispatcher.onComplete).toHaveBeenCalledTimes(1);
  });

  it('routes onStart failures through onError instead of throwing', async () => {
    const startError = new Error('placeholder failed');
    dispatcher = createMockDispatcher();
    dispatcher.onStart = vi.fn().mockRejectedValue(startError);
    dispatcher.onError = vi.fn().mockResolvedValue(undefined);
    bridge = new EventBridge(dispatcher);
    bridge.start(agent as any);

    await expect(agent.emit({ type: 'agent_start' })).resolves.toBeUndefined();
    expect(dispatcher.onError).toHaveBeenCalledWith(startError);
  });

  it('swallows onComplete failures after invoking onError', async () => {
    const completeError = new Error('complete failed');
    dispatcher = createMockDispatcher();
    dispatcher.onComplete = vi.fn().mockRejectedValue(completeError);
    dispatcher.onError = vi.fn().mockResolvedValue(undefined);
    bridge = new EventBridge(dispatcher);
    bridge.start(agent as any);

    await expect(agent.emit({ type: 'agent_end', messages: [] })).resolves.toBeUndefined();
    expect(dispatcher.onError).toHaveBeenCalledWith(completeError);
  });

  // ---------------------------------------------------- <plan> display localization

  function emitText(delta: string) {
    return agent.emit({
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta,
        partial: { role: 'assistant', content: [] },
      },
    });
  }

  function emittedText(): string {
    return vi
      .mocked(dispatcher.onTextDelta)
      .mock.calls.map((c) => c[0])
      .join('');
  }

  it('localizes well-known English plan headers/keywords under zh-CN', async () => {
    await changeI18nLocale('zh-CN');
    try {
      bridge.start(agent as any);
      await emitText(
        '<plan>\n### Subtask Decomposition\n1. Search files\n\n### Parallel Strategy\nSequential (1 then 2)\n</plan>done',
      );
      const out = emittedText();
      expect(out).toContain('### 子任务拆解');
      expect(out).toContain('### 并行策略');
      expect(out).toContain('顺序执行 (1 then 2)');
      expect(out).not.toContain('Subtask Decomposition');
      expect(out).not.toContain('Parallel Strategy');
      // Content outside the <plan> block passes through untouched
      expect(out.endsWith('done')).toBe(true);
    } finally {
      await changeI18nLocale('en');
    }
  });

  it('localizes headers/keywords case-insensitively under zh-CN', async () => {
    await changeI18nLocale('zh-CN');
    try {
      bridge.start(agent as any);
      await emitText(
        '<plan>\n### subtask decomposition\n1. Search files\n\n### parallel strategy\nsequential (1 then 2), mixed later\n</plan>',
      );
      const out = emittedText();
      expect(out).toContain('### 子任务拆解');
      expect(out).toContain('### 并行策略');
      expect(out).toContain('顺序执行 (1 then 2)');
      expect(out).toContain('混合');
      expect(out).not.toContain('sequential');
      expect(out).not.toContain('decomposition');
    } finally {
      await changeI18nLocale('en');
    }
  });

  it('localizes plan headers split across streaming deltas', async () => {
    await changeI18nLocale('zh-CN');
    try {
      bridge.start(agent as any);
      await emitText('<plan>\n### Subtask Decomposit');
      await emitText('ion\n1. Search files\n</plan>');
      const out = emittedText();
      expect(out).toContain('### 子任务拆解');
      expect(out).not.toContain('Decomposition');
    } finally {
      await changeI18nLocale('en');
    }
  });

  it('never leaks a </plan> tag split across streaming deltas', async () => {
    bridge.start(agent as any);
    // The tail `</pl` used to stay in the line buffer while the strip loop
    // sliced unrelated characters off the emitted output, so the rendered card
    // ended with `…随后合并成</pl</pla</plan` — the final `>` was missing
    // because it arrived in a later delta.
    const text =
      '<plan>\n### Parallel Strategy\nAll-parallel (independent), then merge</plan>After';
    for (const ch of text) await emitText(ch);
    const out = emittedText();
    expect(out).not.toContain('<');
    expect(out).not.toContain('</pl');
    expect(out).toContain('All-parallel (independent), then merge');
    expect(out.trimEnd().endsWith('After')).toBe(true);
  });

  it('keeps plan text intact when the close tag is split at every offset', async () => {
    const text = '<plan>\n### Plan body line\n</plan> tail';
    const cut = text.indexOf('</plan>');
    for (let i = 1; i < 7; i++) {
      // Fresh bridge per split point so per-run filter state stays isolated.
      dispatcher = createMockDispatcher();
      bridge = new EventBridge(dispatcher);
      bridge.start(agent as any);
      await emitText(text.slice(0, cut + i));
      await emitText(text.slice(cut + i));
      const out = emittedText();
      expect(out).not.toContain('<');
      expect(out).toContain('### Plan body line');
      expect(out.trimEnd().endsWith('tail')).toBe(true);
    }
  });

  it('never leaks a <think> tag split across streaming deltas', async () => {
    bridge.start(agent as any);
    for (const ch of '<think>hidden</think>visible') await emitText(ch);
    expect(emittedText()).toBe('visible');
  });

  it('leaves plan content unchanged under the en locale', async () => {
    bridge.start(agent as any);
    await emitText('<plan>\n### Subtask Decomposition\n1. Search files\n</plan>');
    const out = emittedText();
    expect(out).toContain('### Subtask Decomposition');
    expect(out).toContain('**Plan**');
  });

  // ---------------------------------------------------- think tag filtering

  it('strips a complete think block and keeps the answer', async () => {
    bridge.start(agent as any);
    await emitText('<think>hidden reasoning</think> visible answer');
    expect(emittedText()).toBe(' visible answer');
  });

  // ---------------------------------------------------- live activity phases
  //
  // A phase is what the WebUI activity strip renders. Its whole purpose is to
  // keep the surface showing movement in the two windows the old boolean
  // "thinking" flag could not describe: while a tool runs, and in the gap
  // between a tool result and the next answer token.

  function phases(): string[] {
    return vi.mocked(dispatcher.onPhase!).mock.calls.map((c) => c[0]);
  }

  it('opens a round as reasoning and moves to composing on answer text', async () => {
    bridge.start(agent as any);
    await agent.emit({ type: 'agent_start' });
    await agent.emit({ type: 'turn_start' });
    await emitText('答案');

    expect(phases()).toEqual(['reasoning', 'composing']);
    // Round counter is published with the phase, not derived by the client.
    expect(vi.mocked(dispatcher.onPhase!).mock.calls[0][1]).toMatchObject({ round: 1 });
  });

  it('reports a tool phase before the call itself', async () => {
    // The phase is what the strip's header says while the tool runs; it is
    // published before onToolStart so a 60s bash call never looks like a frozen
    // conversation, not even in the window before its row appears.
    bridge.start(agent as any);
    await agent.emit({ type: 'agent_start' });
    await agent.emit({ type: 'turn_start' });
    await agent.emit({
      type: 'tool_execution_start',
      toolCallId: 't1',
      toolName: 'shell',
      args: { command: 'pnpm test' },
    });
    await agent.emit({
      type: 'tool_execution_end',
      toolCallId: 't1',
      toolName: 'shell',
      result: 'ok',
      isError: false,
    });

    expect(phases()).toEqual(['reasoning', 'tool', 'reasoning']);
    expect(vi.mocked(dispatcher.onPhase!).mock.calls[1][1]).toMatchObject({
      toolName: 'shell',
      round: 1,
    });
  });

  it('forwards a tool partial output as progress', async () => {
    bridge.start(agent as any);
    await agent.emit({ type: 'agent_start' });
    await agent.emit({ type: 'turn_start' });
    await agent.emit({
      type: 'tool_execution_update',
      toolCallId: 't1',
      toolName: 'bash',
      args: {},
      partialResult: { content: [{ type: 'text', text: 'building…' }] },
    });

    expect(dispatcher.onToolProgress).toHaveBeenCalledWith('bash', expect.anything(), 't1');
  });

  it('counts model rounds across tool rounds', async () => {
    bridge.start(agent as any);
    await agent.emit({ type: 'agent_start' });
    await agent.emit({ type: 'turn_start' });
    await agent.emit({
      type: 'tool_execution_start',
      toolCallId: 't1',
      toolName: 'shell',
      args: {},
    });
    await agent.emit({
      type: 'tool_execution_end',
      toolCallId: 't1',
      toolName: 'shell',
      result: 'ok',
      isError: false,
    });
    await agent.emit({ type: 'turn_start' });

    const rounds = vi.mocked(dispatcher.onPhase!).mock.calls.map((c) => c[1]?.round);
    expect(rounds.at(-1)).toBe(2);
  });

  it('does not swallow the answer when a stray closing think tag arrives', async () => {
    bridge.start(agent as any);
    // A closing tag with no matching opener must be stripped, not treated as
    // the start of a block — otherwise every later delta is buffered into the
    // think buffer and the card is truncated mid-sentence.
    await emitText('</think>');
    await emitText('still here');
    await emitText(' and still here');
    expect(emittedText()).toBe('still here and still here');
  });

  // ------------------------------------------------------------------ token calibration pairing (review #P13)
  // ------------------------------------------------------------------ guard notices
  describe('guard notices', () => {
    it('publishes a job notice with the job id as its identity', async () => {
      const onGuardNotice = vi.fn();
      dispatcher.onGuardNotice = onGuardNotice;
      bridge.start(agent as never);
      await agent.emit({
        type: 'message_end',
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[system] Background job j1 has finished' }],
          timestamp: 1,
          ohmyagentGuard: 'job_result',
          ohmyagentGuardId: 'j1',
          ohmyagentGuardElapsedMs: 89_000,
        },
      });
      expect(onGuardNotice).toHaveBeenCalledWith({
        id: 'j1',
        kind: 'job_result',
        text: '[system] Background job j1 has finished',
        elapsedMs: 89_000,
      });
    });

    it('falls back to the wording as the identity when the notice has none', async () => {
      const onGuardNotice = vi.fn();
      dispatcher.onGuardNotice = onGuardNotice;
      bridge.start(agent as never);
      await agent.emit({
        type: 'message_end',
        message: {
          role: 'user',
          content: '[system] The same tool call has succeeded 3 times in a row.',
          timestamp: 1,
          ohmyagentGuard: 'repeat_success',
        },
      });
      // Same key the persister dedupes on, so live and history agree.
      expect(onGuardNotice).toHaveBeenCalledWith({
        id: 'repeat_success\u0000[system] The same tool call has succeeded 3 times in a row.',
        kind: 'repeat_success',
        text: '[system] The same tool call has succeeded 3 times in a row.',
      });
    });

    it('ignores a user message that is not a guard', async () => {
      const onGuardNotice = vi.fn();
      dispatcher.onGuardNotice = onGuardNotice;
      bridge.start(agent as never);
      await agent.emit({
        type: 'message_end',
        message: { role: 'user', content: 'hello', timestamp: 1 },
      });
      expect(onGuardNotice).not.toHaveBeenCalled();
    });
  });

  describe('token calibration pairing on agent_end', () => {
    const CAL_SESSION = 'sess-calibration';

    beforeEach(() => {
      vi.mocked(recordActualPromptTokens).mockClear();
      forgetHead(CAL_SESSION);
    });

    afterEach(() => {
      forgetHead(CAL_SESSION);
    });

    async function emitSuccessfulEnd(usage: Record<string, number> | undefined) {
      bridge.start(agent as any);
      attachHeadFingerprint(agent as any, computeHeadFingerprint(CAL_SESSION, 'sys', []));
      await agent.emit({
        type: 'agent_end',
        messages: [
          {
            role: 'assistant',
            stopReason: 'stop',
            ...(usage
              ? {
                  usage: {
                    ...usage,
                    totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                }
              : {}),
            content: [],
            api: 'openai-chat',
            provider: 'openai',
            model: 'gpt-4o',
            timestamp: Date.now(),
          },
        ],
      });
    }

    it('pairs the actual prompt tokens of the response (input + cacheRead + cacheWrite)', async () => {
      await emitSuccessfulEnd({ input: 100, output: 50, cacheRead: 10, cacheWrite: 5 });
      expect(recordActualPromptTokens).toHaveBeenCalledWith(CAL_SESSION, 115);
    });

    it('skips the pairing without a head fingerprint or without usage', async () => {
      // No head attached: the session key is unknown, so nothing is recorded.
      bridge.start(agent as any);
      await agent.emit({
        type: 'agent_end',
        messages: [
          {
            role: 'assistant',
            stopReason: 'stop',
            usage: {
              input: 100,
              output: 50,
              cacheRead: 10,
              cacheWrite: 5,
              totalTokens: 165,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            content: [],
            timestamp: Date.now(),
          },
        ],
      });
      expect(recordActualPromptTokens).not.toHaveBeenCalled();

      // Head attached but the turn ended without usage (no assistant usage).
      attachHeadFingerprint(agent as any, computeHeadFingerprint(CAL_SESSION, 'sys', []));
      await agent.emit({ type: 'agent_end', messages: [] });
      expect(recordActualPromptTokens).not.toHaveBeenCalled();
    });
  });
});
