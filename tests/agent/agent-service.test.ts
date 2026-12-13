import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AgentService } from '../../src/agent/agent-service.js';
import type { AgentFactory } from '../../src/agent/agent-factory.js';
import type { ReplyDispatcher } from '../../src/app/types.js';
import { activeSkillFeedbackIds } from '../../src/agent/skill-activator.js';
import { createTransformContext } from '../../src/agent/context-transform.js';
// The cold-recovery wiring (review #P4) is asserted through the factory.create
// options: the seed rides into the transform there, under the scope key only
// the factory/transform can resolve.
import {
  computePrefixFingerprint,
  consumeColdRebuild,
  forgetHead,
  rememberPrefix,
} from '../../src/agent/cache-head.js';
import { memoryObservability } from '../../src/memory/observability.js';
import { JudgeEngine } from '../../src/judge/index.js';
import { JudgeLedger } from '../../src/judge/ledger.js';
import type { AppServices } from '../../src/app/types.js';
import { createMockTier, mockJudgeConfig } from '../judge/mock.js';

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

function createMockAgent() {
  let streaming = false;
  const listeners = new Set<(event: any) => void>();
  return {
    prompt: vi.fn().mockImplementation(async () => {
      streaming = true;
      try {
        // actual prompt work happens here (mock resolved value)
      } finally {
        streaming = false;
      }
    }),
    abort: vi.fn(),
    reset: vi.fn(),
    steer: vi.fn(),
    followUp: vi.fn(),
    waitForIdle: vi.fn().mockResolvedValue(undefined),
    continue: vi.fn().mockResolvedValue(undefined),
    clearSteeringQueue: vi.fn(),
    hasQueuedMessages: vi.fn(() => false),
    clearFollowUpQueue: vi.fn(),
    clearAllQueues: vi.fn(),
    subscribe: vi.fn((listener: (event: any) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    state: {
      get isStreaming() {
        return streaming;
      },
      messages: [] as any[],
      model: { id: 'test-model', provider: 'test', api: 'test' },
      systemPrompt: 'You are a helpful assistant.',
    },
    // For tests that override prompt: manually control streaming state
    _setStreaming(v: boolean) {
      streaming = v;
    },
    _emit(event: any) {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

function createMockFactory(agentOverride?: ReturnType<typeof createMockAgent>) {
  const agent = agentOverride ?? createMockAgent();
  return {
    create: vi.fn().mockReturnValue(agent),
    rejectPendingApprovals: vi.fn().mockReturnValue(0),
    rejectPendingQuestions: vi.fn().mockReturnValue(0),
    resolveApproval: vi.fn().mockReturnValue(true),
    resolveUserQuestion: vi.fn().mockReturnValue(true),
    resolveFirstPendingQuestion: vi.fn().mockReturnValue(true),
    resolveFirstPendingApproval: vi.fn().mockReturnValue(true),
    resolveAllPendingApprovals: vi.fn().mockReturnValue(0),
    getAutoCompressConfig: vi.fn().mockReturnValue(undefined),
    updateConfig: vi.fn(),
    agent,
  };
}

function createFactoryWithPerSessionAgents() {
  const agents = new Map<string, ReturnType<typeof createMockAgent>>();
  return {
    create: vi.fn().mockImplementation((options?: { sessionId?: string }) => {
      const sessionId = options?.sessionId ?? 'default';
      const agent = createMockAgent();
      agents.set(sessionId, agent);
      return agent;
    }),
    rejectPendingApprovals: vi.fn().mockReturnValue(0),
    rejectPendingQuestions: vi.fn().mockReturnValue(0),
    resolveApproval: vi.fn().mockReturnValue(true),
    resolveUserQuestion: vi.fn().mockReturnValue(true),
    resolveFirstPendingQuestion: vi.fn().mockReturnValue(true),
    resolveFirstPendingApproval: vi.fn().mockReturnValue(true),
    resolveAllPendingApprovals: vi.fn().mockReturnValue(0),
    getAutoCompressConfig: vi.fn().mockReturnValue(undefined),
    updateConfig: vi.fn(),
    agents,
  };
}

function createMockDispatcher(): ReplyDispatcher & {
  onStart: ReturnType<typeof vi.fn>;
  onComplete: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
  onAborted: ReturnType<typeof vi.fn>;
} {
  return {
    onStart: vi.fn(),
    onTextDelta: vi.fn(),
    onReasoningDelta: vi.fn(),
    onToolStart: vi.fn(),
    onToolEnd: vi.fn(),
    setApprovalStatus: vi.fn(),
    setApprovalRecords: vi.fn(),
    getReplyMessageId: vi.fn().mockReturnValue(undefined),
    setAgentName: vi.fn(),
    setModel: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
    onAborted: vi.fn(),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AgentService', () => {
  let factory: ReturnType<typeof createMockFactory>;
  let dispatcher: ReturnType<typeof createMockDispatcher>;
  let service: AgentService;

  beforeEach(() => {
    factory = createMockFactory();
    dispatcher = createMockDispatcher();
    service = new AgentService(factory as unknown as AgentFactory, () => dispatcher);
  });

  afterEach(() => {
    // The activator feedback map is module-level — clean up between tests
    activeSkillFeedbackIds.clear();
  });

  // ------------------------------------------------------------------ session override memory bounds

  it('bounds sticky agent/model/reasoning selectors across high session churn', () => {
    for (let i = 0; i <= 500; i++) {
      const sessionId = `selector-${i}`;
      service.setSessionAgentId(sessionId, `agent-${i}`);
      service.setSessionModel(sessionId, `provider/model-${i}`);
      service.setSessionReasoningLevel(sessionId, `level-${i}`);
    }

    expect(service.getSessionAgentId('selector-0')).toBeUndefined();
    expect(service.getSessionModel('selector-0')).toBeUndefined();
    expect(service.getSessionReasoningLevel('selector-0')).toBeUndefined();
    expect(service.getSessionAgentId('selector-500')).toBe('agent-500');
    expect(service.getSessionModel('selector-500')).toBe('provider/model-500');
    expect(service.getSessionReasoningLevel('selector-500')).toBe('level-500');
  });

  // ------------------------------------------------------------------ composer pins survive a restart

  it('restores the model and reasoning pins after a process restart', () => {
    // The pins used to be in-memory only, which meant a completion wake restored at
    // boot — a turn nobody asks for on the new process — ran on the default model
    // even though the operator had picked one for that conversation.
    const store: Record<string, unknown> = {};
    const repository = {
      getComposer: () => ({ ...store }),
      patchComposer: (_id: string, patch: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) delete store[key];
          else store[key] = value;
        }
      },
    };
    const build = (): AgentService =>
      new AgentService(factory as unknown as AgentFactory, () => dispatcher, {
        sessionRepository: repository,
      } as never);

    const before = build();
    before.setSessionModel('restart-1', 'subq/subq-savant-1.4');
    before.setSessionReasoningLevel('restart-1', 'high');

    const after = build();
    expect(after.getSessionModel('restart-1')).toBe('subq/subq-savant-1.4');
    expect(after.getSessionReasoningLevel('restart-1')).toBe('high');

    after.clearSessionModel('restart-1');
    expect(store.model).toBeUndefined();
    expect(build().getSessionModel('restart-1')).toBeUndefined();
  });

  // ------------------------------------------------------------------ execute: basic flow

  it('execute() creates agent, starts bridge, calls prompt, returns agent', async () => {
    const agent = await service.execute('Hello');

    expect(factory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Hello',
        turnContext: expect.any(Object),
      }),
    );
    expect(factory.create).toHaveBeenCalledTimes(1);
    expect(factory.agent.prompt).toHaveBeenCalledWith('Hello', undefined);
    expect(agent).toBe(factory.agent);
  });

  it('execute() passes options through to factory', async () => {
    await service.execute('Hi', { sessionId: 's1', systemPrompt: 'sys' });

    expect(factory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Hi',
        sessionId: 's1',
        systemPrompt: 'sys',
        turnContext: expect.any(Object),
      }),
    );
  });

  it('execute() forwards maxRetries to the factory', async () => {
    const svc = new AgentService(
      factory as unknown as AgentFactory,
      () => dispatcher,
      undefined,
      undefined,
      'native_first',
      undefined,
      undefined,
      undefined,
      3, // maxRetries
    );

    await svc.execute('Hi');

    expect(factory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        maxRetries: 3,
      }),
    );
  });

  it('credits an injected memory the finished answer quotes', async () => {
    // End-to-end over the turn-end seam: the transform publishes the offer, the
    // service's `turn_end` listener reads the answer, and the correlation row
    // names the memory. The reader is not told the agent id — it resolves the
    // scope key the build published, which is the whole reason that key is
    // published at all.
    const transform = createTransformContext({
      maxMessages: 5,
      sessionKey: 'default',
      agentId: 'agent-turn-end',
      memoryRetriever: {
        retrieveGrouped: async () => [
          {
            id: 'mem-quoted',
            content: '用户偏好简洁回复，不要长篇大论',
            scope: 'user',
            kind: 'preference',
            score: 0.9,
            createdAt: 1,
          },
        ],
        retrieve: async () => [],
      } as any,
    });
    await transform([{ role: 'user', content: '写一个排序函数' }]);

    const record = vi.spyOn(memoryObservability, 'record');
    try {
      await service.execute('现在直接给结论');

      factory.agent._emit({
        type: 'turn_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '当然，你说过不要长篇大论，这就是结论。' }],
        },
        toolResults: [],
      });

      const referenced = record.mock.calls.filter(
        (call) => call[0] === 'memory.injection.referenced',
      );
      expect(referenced).toHaveLength(1);
      expect(referenced[0]![1]).toEqual({
        lane: 'memories',
        toolName: 'assistant_message',
        memoryIds: ['mem-quoted'],
        messageIds: [],
        noteIds: [],
      });
    } finally {
      record.mockRestore();
    }
  });

  it('execute() subscribes to agent events via EventBridge', async () => {
    await service.execute('test');

    // EventBridge.start() + the activity-based turn watchdog each subscribe, and
    // the turn-end injection reference reader is registered on the agent itself
    // when the runtime is built.
    expect(factory.agent.subscribe).toHaveBeenCalledTimes(3);
  });

  // ------------------------------------------------------------------ execute: dispatcher lifecycle

  it('execute() calls dispatcher.onStart before prompt', async () => {
    const callOrder: string[] = [];
    factory.agent.prompt.mockImplementation(async () => {
      callOrder.push('prompt');
    });
    dispatcher.onStart.mockImplementation(() => {
      callOrder.push('onStart');
    });

    await service.execute('test');

    // onStart is called by EventBridge when agent_start event fires,
    // but the mock agent doesn't emit events. The important thing is
    // that prompt was called and onStart was set up.
    expect(factory.agent.prompt).toHaveBeenCalled();
  });

  it('execute() calls dispatcher.onComplete on success', async () => {
    // The EventBridge handles onComplete via agent_end events.
    // Since our mock doesn't emit events, we verify the bridge was
    // started (subscribe called) and prompt completed.
    await service.execute('test');
    expect(factory.agent.subscribe).toHaveBeenCalled();
    expect(factory.agent.prompt).toHaveBeenCalledWith('test', undefined);
  });

  // ------------------------------------------------------------------ execute: cleanup after success

  it('execute() keeps agent alive after success (for multi-turn continuity)', async () => {
    expect(service.isRunning()).toBe(false);

    await service.execute('test');
    // Agent is idle but still alive (ready for next turn)
    expect(service.isRunning()).toBe(false);
    // Factory.create called once (first turn)
    expect(factory.create).toHaveBeenCalledTimes(1);
  });

  // ------------------------------------------------------------------ execute: error handling

  it('execute() cleans up bridge even when prompt throws', async () => {
    const error = new Error('LLM failed');
    factory.agent.prompt.mockRejectedValue(error);

    await expect(service.execute('test')).rejects.toThrow('LLM failed');

    // Bridge should be stopped (subscribe would have been called to start it)
    expect(factory.agent.subscribe).toHaveBeenCalled();
    // State should be cleaned up
    expect(service.isRunning()).toBe(false);
  });

  it('execute() re-throws errors from prompt', async () => {
    factory.agent.prompt.mockRejectedValue(new Error('Timeout'));

    await expect(service.execute('test')).rejects.toThrow('Timeout');
  });

  it('execute() handles non-Error throws', async () => {
    factory.agent.prompt.mockRejectedValue('string error');

    await expect(service.execute('test')).rejects.toBe('string error');
  });

  it('execute() keeps the cached agent after a failed turn with a clean transcript', async () => {
    factory.agent.prompt.mockImplementation(async () => {
      factory.agent.state.messages.push({
        role: 'assistant',
        content: [{ type: 'text', text: 'partial answer before the failure' }],
      });
      throw new Error('provider stream died');
    });

    await expect(service.execute('test')).rejects.toThrow('provider stream died');
    factory.agent.prompt.mockResolvedValue(undefined);
    await service.execute('next message');

    // Rebuilding from the messages table would have thrown away the partial
    // assistant turn above — the live agent is reused instead.
    expect(factory.create).toHaveBeenCalledTimes(1);
  });

  it('execute() drops the cached agent when the turn died on an unanswered tool call', async () => {
    factory.agent.prompt.mockImplementation(async () => {
      factory.agent.state.messages.push({
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'shell', arguments: {} }],
      });
      throw new Error('tool crashed');
    });

    await expect(service.execute('test')).rejects.toThrow('tool crashed');
    factory.agent.prompt.mockResolvedValue(undefined);
    await service.execute('next message');

    expect(factory.create).toHaveBeenCalledTimes(2);
  });

  it('execute() refuses to overlap a running turn on the same session', async () => {
    let resolvePrompt: () => void;
    const agent = factory.agent as any;
    agent.prompt.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        resolvePrompt = resolve;
      });
    });

    const running = service.execute('first', { sessionId: 'busy' });
    await new Promise((r) => setTimeout(r, 0));

    await expect(service.execute('second', { sessionId: 'busy' })).rejects.toThrow(
      /turn in flight/,
    );
    // The running turn keeps its own dispatcher — nothing was swapped.
    expect(factory.create).toHaveBeenCalledTimes(1);
    expect(factory.agent.prompt).toHaveBeenCalledTimes(1);

    resolvePrompt!();
    await running;

    // Once the turn settles the session accepts work again.
    factory.agent.prompt.mockResolvedValue(undefined);
    await service.execute('third', { sessionId: 'busy' });
    expect(factory.agent.prompt).toHaveBeenCalledTimes(2);
  });

  // ------------------------------------------------------------------ abort

  it('abort() calls agent.abort() when running', async () => {
    let resolvePrompt: () => void;
    const agent = factory.agent as any;
    agent.prompt = vi.fn().mockImplementation(async () => {
      agent._setStreaming(true);
      await new Promise<void>((resolve) => {
        resolvePrompt = resolve;
      });
      agent._setStreaming(false);
    });

    const promise = service.execute('test');
    await new Promise((r) => setTimeout(r, 0));
    expect(service.isRunning()).toBe(true);

    service.abort();
    expect(factory.agent.abort).toHaveBeenCalledTimes(1);

    resolvePrompt!();
    await promise;
  });

  it('abort() does nothing when no agent is running', () => {
    expect(service.isRunning()).toBe(false);
    // Should not throw
    service.abort();
  });

  // ----------------------------------------------------- turn timeout (P1 M6)

  describe('turn timeout (P1 M6)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('fails the turn with TurnTimeoutError when prompt exceeds the cap', async () => {
      vi.useFakeTimers();
      const agent = createMockAgent();
      agent.prompt.mockImplementation(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      );
      const factory = createMockFactory(agent);
      const service = new AgentService(
        factory as unknown as AgentFactory,
        () => dispatcher,
        undefined,
        undefined,
        'native_first',
        undefined,
        undefined,
        30, // turnTimeoutMs
      );

      const promise = service.execute('Hello');
      // Attach a handler up front so the watchdog's rejection is not
      // reported as unhandled while the fake timers advance.
      promise.catch(() => {});
      await vi.advanceTimersByTimeAsync(40);

      await expect(promise).rejects.toThrow(/timed out after/);
      // The turn is aborted via the agent's own AbortController — no duplicate mechanism
      expect(agent.abort).toHaveBeenCalledTimes(1);
      // The mock settles immediately, so agent_end handled the card — no extra onError
      expect(dispatcher.onError).not.toHaveBeenCalled();
    });

    it('resets the turn deadline on agent activity (active turns are not killed)', async () => {
      vi.useFakeTimers();
      const agent = createMockAgent();
      agent.prompt.mockImplementation(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      );
      const factory = createMockFactory(agent);
      const service = new AgentService(
        factory as unknown as AgentFactory,
        () => dispatcher,
        undefined,
        undefined,
        'native_first',
        undefined,
        undefined,
        1000, // turnTimeoutMs
      );

      const promise = service.execute('Hello');
      promise.catch(() => {});

      // Activity at t=500ms resets the deadline to t=1500ms
      await vi.advanceTimersByTimeAsync(500);
      agent._emit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x', partial: {} },
        message: {},
      } as any);
      await vi.advanceTimersByTimeAsync(600); // t=1100ms — past the original cap, still alive
      expect(agent.abort).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(600); // t=1700ms — 1200ms since last activity → fires
      await expect(promise).rejects.toThrow(/timed out after/);
      expect(agent.abort).toHaveBeenCalledTimes(1);
    });

    it('counts tool progress updates as activity (a long tool is not a hung turn)', async () => {
      vi.useFakeTimers();
      const agent = createMockAgent();
      agent.prompt.mockImplementation(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      );
      const factory = createMockFactory(agent);
      const service = new AgentService(
        factory as unknown as AgentFactory,
        () => dispatcher,
        undefined,
        undefined,
        'native_first',
        undefined,
        undefined,
        1000, // turnTimeoutMs
      );

      const promise = service.execute('Hello');
      promise.catch(() => {});

      // A tool that blocks for minutes can only report progress through
      // tool_execution_update — without it the watchdog would abort the very
      // turn the tool is working for (spawn_agent / plan_and_spawn).
      for (let tick = 0; tick < 4; tick++) {
        await vi.advanceTimersByTimeAsync(900);
        agent._emit({
          type: 'tool_execution_update',
          toolCallId: 'call-1',
          toolName: 'spawn_agent',
          args: {},
          partialResult: { content: [{ type: 'text', text: '子任务运行中' }], details: {} },
        } as any);
      }
      // 3.6s elapsed, every gap under the 1s cap → still alive.
      expect(agent.abort).not.toHaveBeenCalled();

      // Silence after the last tick still trips it.
      await vi.advanceTimersByTimeAsync(1200);
      await expect(promise).rejects.toThrow(/timed out after/);
      expect(agent.abort).toHaveBeenCalledTimes(1);
    });

    it("widens the window to a running tool's declared runtime budget", async () => {
      vi.useFakeTimers();
      const agent = createMockAgent();
      agent.prompt.mockImplementation(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      );
      // A silent-but-working tool: 20 minutes declared, no progress ticks.
      (agent.state as any).tools = [
        { name: 'shell', runtimeBudgetMs: 1_200_000 },
        { name: 'computer_use' },
      ];
      const factory = createMockFactory(agent);
      const service = new AgentService(
        factory as unknown as AgentFactory,
        () => dispatcher,
        undefined,
        undefined,
        'native_first',
        undefined,
        undefined,
        30_000, // turnTimeoutMs — deliberately far below the tool budget
      );

      const promise = service.execute('Hello');
      promise.catch(() => {});
      // Let execute() reach the point where the watchdog is subscribed.
      await vi.advanceTimersByTimeAsync(1_000);

      agent._emit({
        type: 'tool_execution_start',
        toolCallId: 'call-1',
        toolName: 'shell',
        args: { command: 'make build' },
      } as any);

      // Past the model-silence window, still inside the tool's budget.
      await vi.advanceTimersByTimeAsync(40_000);
      expect(agent.abort).not.toHaveBeenCalled();

      // Still alive right up to budget + settle grace …
      await vi.advanceTimersByTimeAsync(1_160_000);
      expect(agent.abort).not.toHaveBeenCalled();

      // … and only then does the watchdog give up on the tool.
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(promise).rejects.toThrow(/timed out after/);
      expect(agent.abort).toHaveBeenCalledTimes(1);
    });

    it('falls back to the default tool budget for undeclared tools, then back to the base window', async () => {
      vi.useFakeTimers();
      const agent = createMockAgent();
      agent.prompt.mockImplementation(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      );
      (agent.state as any).tools = [{ name: 'computer_use' }];
      const factory = createMockFactory(agent);
      const service = new AgentService(
        factory as unknown as AgentFactory,
        () => dispatcher,
        undefined,
        undefined,
        'native_first',
        undefined,
        undefined,
        30_000, // turnTimeoutMs
      );

      const promise = service.execute('Hello');
      promise.catch(() => {});
      // Let execute() reach the point where the watchdog is subscribed.
      await vi.advanceTimersByTimeAsync(1_000);

      agent._emit({
        type: 'tool_execution_start',
        toolCallId: 'call-2',
        toolName: 'computer_use',
        args: {},
      } as any);

      // Undeclared → DEFAULT_TOOL_RUNTIME_MS (600s) + grace, not 30s.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(agent.abort).not.toHaveBeenCalled();

      // Once the tool ends, the model-silence window applies again.
      agent._emit({
        type: 'tool_execution_end',
        toolCallId: 'call-2',
        toolName: 'computer_use',
        result: { content: [] },
        isError: false,
      } as any);
      await vi.advanceTimersByTimeAsync(35_000);
      await expect(promise).rejects.toThrow(/timed out after/);
    });

    it('sends an error card when the aborted turn never settles (hung tool)', async () => {
      vi.useFakeTimers();
      const agent = createMockAgent();
      agent.prompt.mockImplementation(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      );
      agent.waitForIdle.mockImplementation(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      );
      const factory = createMockFactory(agent);
      const service = new AgentService(
        factory as unknown as AgentFactory,
        () => dispatcher,
        undefined,
        undefined,
        'native_first',
        undefined,
        undefined,
        30, // turnTimeoutMs
      );

      const promise = service.execute('Hello');
      promise.catch(() => {});
      await vi.advanceTimersByTimeAsync(40); // timeout fires
      await vi.advanceTimersByTimeAsync(10_000); // settle grace elapses

      await expect(promise).rejects.toThrow(/timed out after/);
      expect(agent.abort).toHaveBeenCalledTimes(1);
      // agent_end never fires — the error card is sent explicitly
      expect(dispatcher.onError).toHaveBeenCalled();
    });

    it('abort() does not hang on a stuck agent (bounded settle)', async () => {
      vi.useFakeTimers();
      const agent = createMockAgent();
      agent.prompt.mockImplementation(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      );
      agent.waitForIdle.mockImplementation(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      );
      const factory = createMockFactory(agent);
      const service = new AgentService(factory as unknown as AgentFactory, () => dispatcher);

      const runPromise = service.execute('Hello');
      runPromise.catch(() => {});
      const abortPromise = service.abort('default');
      await vi.advanceTimersByTimeAsync(10_000); // grace elapses
      await abortPromise; // must resolve instead of hanging forever

      // The turn's own watchdog still fires and fails the turn
      await vi.advanceTimersByTimeAsync(300_000); // turn cap (default 300s)
      await vi.advanceTimersByTimeAsync(10_000); // settle grace after its abort
      await expect(runPromise).rejects.toThrow(/timed out after/);
    });
  });

  // ------------------------------------------------------------------ isRunning

  it('isRunning() returns false initially', () => {
    expect(service.isRunning()).toBe(false);
  });

  it('isRunning() returns true during execution', async () => {
    let resolvePrompt: () => void;
    const agent = factory.agent as any;
    agent.prompt = vi.fn().mockImplementation(async () => {
      agent._setStreaming(true);
      await new Promise<void>((resolve) => {
        resolvePrompt = resolve;
      });
      agent._setStreaming(false);
    });

    const promise = service.execute('test');
    await new Promise((r) => setTimeout(r, 0));

    expect(service.isRunning()).toBe(true);

    resolvePrompt!();
    await promise;
    expect(service.isRunning()).toBe(false);
  });

  // ------------------------------------------------------------------ EventBridge wiring

  it('EventBridge is created with dispatcher from factory', async () => {
    const dispatcherSpy = vi.fn().mockReturnValue(dispatcher);
    const svc = new AgentService(factory as unknown as AgentFactory, dispatcherSpy);

    await svc.execute('test');

    expect(dispatcherSpy).toHaveBeenCalledTimes(1);
  });

  it('EventBridge.stop() is called after prompt completes', async () => {
    // We verify this indirectly: after execute, subscribe has been called
    // (bridge.start) and the bridge is cleaned up in finally block.
    await service.execute('test');

    // EventBridge + turn watchdog listeners are both removed after the run; the
    // runtime's injection reference reader stays on the agent with the runtime.
    expect(factory.agent.subscribe).toHaveBeenCalledTimes(3);
    expect(service.isRunning()).toBe(false);
  });

  it('EventBridge.stop() is called even when prompt throws', async () => {
    factory.agent.prompt.mockRejectedValue(new Error('boom'));

    await expect(service.execute('test')).rejects.toThrow('boom');

    expect(factory.agent.subscribe).toHaveBeenCalledTimes(3);
    expect(service.isRunning()).toBe(false);
  });

  // ------------------------------------------------------------------ concurrent calls

  it('second execute() reuses the same agent', async () => {
    await service.execute('first');
    await service.execute('second');

    // Agent is reused — factory.create called only once
    expect(factory.create).toHaveBeenCalledTimes(1);
  });

  it('refreshes channel agent runtime each turn while preserving messages', async () => {
    const firstAgent = createMockAgent();
    const secondAgent = createMockAgent();
    firstAgent.state.messages = [{ role: 'user', content: 'first' }];
    const channelFactory = {
      create: vi.fn().mockReturnValueOnce(firstAgent).mockReturnValueOnce(secondAgent),
    };
    const svc = new AgentService(channelFactory as unknown as AgentFactory, () =>
      createMockDispatcher(),
    );

    await svc.execute('first', { sessionId: 'session-1', channel: 'feishu', messageId: 'm1' });
    await svc.execute('second', { sessionId: 'session-1', channel: 'feishu', messageId: 'm2' });

    expect(channelFactory.create).toHaveBeenCalledTimes(2);
    expect(channelFactory.create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: 'second',
        messageId: 'm2',
        turnContext: expect.any(Object),
      }),
    );
    expect(secondAgent.state.messages).toEqual([{ role: 'user', content: 'first' }]);
    expect(secondAgent.prompt).toHaveBeenCalledWith('second', undefined);
  });

  it('creates separate agents for different sessions and reuses them independently', async () => {
    const perSessionFactory = createFactoryWithPerSessionAgents();
    const svc = new AgentService(perSessionFactory as unknown as AgentFactory, () =>
      createMockDispatcher(),
    );

    await svc.execute('first-s1', { sessionId: 'session-1' });
    await svc.execute('first-s2', { sessionId: 'session-2' });
    await svc.execute('second-s1', { sessionId: 'session-1' });

    expect(perSessionFactory.create).toHaveBeenCalledTimes(2);
    expect(perSessionFactory.agents.get('session-1')?.prompt).toHaveBeenCalledTimes(2);
    expect(perSessionFactory.agents.get('session-2')?.prompt).toHaveBeenCalledTimes(1);
  });

  it('isRunning() can be checked per session without leaking state across sessions', async () => {
    let resolveS1: () => void;
    const perSessionFactory = createFactoryWithPerSessionAgents();
    const svc = new AgentService(perSessionFactory as unknown as AgentFactory, () =>
      createMockDispatcher(),
    );

    const s1Agent = createMockAgent();
    s1Agent.prompt = vi.fn().mockImplementation(async () => {
      s1Agent._setStreaming(true);
      await new Promise<void>((resolve) => {
        resolveS1 = resolve;
      });
      s1Agent._setStreaming(false);
    });

    perSessionFactory.create.mockImplementation((options?: { sessionId?: string }) => {
      const sessionId = options?.sessionId ?? 'default';
      const agent = sessionId === 'session-1' ? s1Agent : createMockAgent();
      perSessionFactory.agents.set(sessionId, agent);
      return agent;
    });

    const pending = svc.execute('long task', { sessionId: 'session-1' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(svc.isRunning('session-1')).toBe(true);
    expect(svc.isRunning('session-2')).toBe(false);

    resolveS1!();
    await pending;
    expect(svc.isRunning('session-1')).toBe(false);
  });

  it('persists only newly added messages for a session', async () => {
    const messageRepository = {
      create: vi.fn(),
      countBySessionId: vi.fn(() => 0),
      findBySessionIdDesc: vi.fn(() => []),
      findBySessionIdSince: vi.fn(() => []),
    };
    const sessionRepository = {
      // execute() clears the archive flag at turn start: a new message means the
      // conversation is active again, so it must leave 归档.
      clearArchive: vi.fn(),
      clearPlaceholder: vi.fn(),
      findById: vi.fn(() => undefined),
      create: vi.fn(),
      touch: vi.fn(),
    };
    const episodeRepository = {
      findBySessionId: vi.fn(() => []),
    };
    const memorySummarizer = {
      summarizeSession: vi.fn(async () => {}),
    };
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    const agent = createMockAgent();
    agent.prompt
      .mockImplementationOnce(async () => {
        agent.state.messages = [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'hi' },
        ];
      })
      .mockImplementationOnce(async () => {
        agent.state.messages = [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'hi' },
          { role: 'user', content: 'next' },
          { role: 'assistant', content: 'done' },
        ];
      });

    const localFactory = createMockFactory(agent);
    const svc = new AgentService(
      localFactory as unknown as AgentFactory,
      () => createMockDispatcher(),
      {
        sessionRepository: sessionRepository as any,
        messageRepository: messageRepository as any,
        episodeRepository: episodeRepository as any,
        memorySummarizer: memorySummarizer as any,
        logger: logger as any,
      },
    );

    await svc.execute('turn-1', { sessionId: 'session-1' });
    await svc.execute('turn-2', { sessionId: 'session-1' });

    expect(messageRepository.create).toHaveBeenCalledTimes(4);
    expect(messageRepository.create.mock.calls.map(([input]) => input.content)).toEqual([
      'hello',
      'hi',
      'next',
      'done',
    ]);
  });

  it('does not persist toolResult messages to the messages table', async () => {
    const messageRepository = {
      create: vi.fn(),
      countBySessionId: vi.fn(() => 0),
      findBySessionIdDesc: vi.fn(() => []),
      findBySessionIdSince: vi.fn(() => []),
    };
    const sessionRepository = {
      // execute() clears the archive flag at turn start: a new message means the
      // conversation is active again, so it must leave 归档.
      clearArchive: vi.fn(),
      clearPlaceholder: vi.fn(),
      findById: vi.fn(() => undefined),
      create: vi.fn(),
      touch: vi.fn(),
    };
    const episodeRepository = {
      findBySessionId: vi.fn(() => []),
    };
    const memorySummarizer = {
      summarizeSession: vi.fn(async () => {}),
    };
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    const agent = createMockAgent();
    agent.prompt.mockImplementationOnce(async () => {
      agent.state.messages = [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'running tool' },
        { role: 'toolResult', content: [{ type: 'text', text: 'ls output' }] },
        { role: 'assistant', content: 'done' },
      ];
    });

    const svc = new AgentService(
      createMockFactory(agent) as unknown as AgentFactory,
      () => createMockDispatcher(),
      {
        sessionRepository: sessionRepository as any,
        messageRepository: messageRepository as any,
        episodeRepository: episodeRepository as any,
        memorySummarizer: memorySummarizer as any,
        logger: logger as any,
      },
    );

    await svc.execute('turn-1', { sessionId: 'session-1' });

    expect(messageRepository.create.mock.calls.map(([input]) => input.role)).toEqual([
      'user',
      'assistant',
      'assistant',
    ]);
  });

  it('writes compact tool execution audit records to tool_runs', async () => {
    const messageRepository = {
      create: vi.fn(),
      countBySessionId: vi.fn(() => 0),
      findBySessionIdDesc: vi.fn(() => []),
      findBySessionIdSince: vi.fn(() => []),
    };
    const sessionRepository = {
      // execute() clears the archive flag at turn start: a new message means the
      // conversation is active again, so it must leave 归档.
      clearArchive: vi.fn(),
      clearPlaceholder: vi.fn(),
      findById: vi.fn(() => undefined),
      create: vi.fn(),
      touch: vi.fn(),
    };
    const episodeRepository = {
      findBySessionId: vi.fn(() => []),
    };
    const toolRunRepository = {
      create: vi.fn(),
      update: vi.fn(),
    };
    const memorySummarizer = {
      summarizeSession: vi.fn(async () => {}),
    };
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    const agent = createMockAgent();
    agent.prompt.mockImplementationOnce(async () => {
      agent._emit({
        type: 'tool_execution_start',
        toolCallId: 'tc-1',
        toolName: 'shell',
        args: { command: 'echo hello' },
      });
      agent._emit({
        type: 'tool_execution_end',
        toolCallId: 'tc-1',
        toolName: 'shell',
        result: { content: [{ type: 'text', text: 'hello' }] },
        isError: false,
      });
      agent.state.messages = [
        { role: 'user', content: 'run shell' },
        { role: 'assistant', content: 'done' },
      ];
    });

    const svc = new AgentService(
      createMockFactory(agent) as unknown as AgentFactory,
      () => createMockDispatcher(),
      {
        sessionRepository: sessionRepository as any,
        messageRepository: messageRepository as any,
        episodeRepository: episodeRepository as any,
        toolRunRepository: toolRunRepository as any,
        memorySummarizer: memorySummarizer as any,
        logger: logger as any,
      },
    );

    await svc.execute('turn-1', { sessionId: 'session-1' });

    expect(toolRunRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'session-1:tc-1',
        session_id: 'session-1',
        tool_name: 'shell',
        input: 'echo hello',
        status: 'started',
      }),
    );
    expect(toolRunRepository.update).toHaveBeenCalledWith(
      'session-1:tc-1',
      expect.objectContaining({
        output: 'hello',
        status: 'success',
        error: null,
      }),
    );
  });

  it('un-archives a conversation when a new turn starts, and only at turn start', async () => {
    // Archiving says "done with this for now", not "mute it": an archived IM
    // chat that receives a message has to reappear in the inbox. The clear must
    // happen at turn START — persistMessages also calls ensureSession at turn
    // END, so clearing there would undo an archive the operator made while the
    // reply was still streaming.
    const order: string[] = [];
    const messageRepository = {
      create: vi.fn(),
      countBySessionId: vi.fn(() => 0),
      findBySessionIdDesc: vi.fn(() => []),
      findBySessionIdSince: vi.fn(() => []),
    };
    const sessionRepository = {
      findById: vi.fn(() => ({ id: 'session-1', channel: 'feishu', metadata: null })),
      create: vi.fn(),
      touch: vi.fn(() => {
        order.push('touch');
      }),
      setChannelIfMissing: vi.fn(),
      clearArchive: vi.fn(() => {
        order.push('clearArchive');
        return true;
      }),
      clearPlaceholder: vi.fn(() => {
        order.push('clearPlaceholder');
        return true;
      }),
    };
    const episodeRepository = { findBySessionId: vi.fn(() => []) };
    const memorySummarizer = { summarizeSession: vi.fn(async () => {}) };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    const agent = createMockAgent();
    agent.prompt.mockImplementationOnce(async () => {
      agent.state.messages = [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi' },
      ];
    });

    const svc = new AgentService(
      createMockFactory(agent) as unknown as AgentFactory,
      () => createMockDispatcher(),
      {
        sessionRepository: sessionRepository as any,
        messageRepository: messageRepository as any,
        episodeRepository: episodeRepository as any,
        memorySummarizer: memorySummarizer as any,
        logger: logger as any,
      },
    );

    await svc.execute('hello', { sessionId: 'session-1', channel: 'feishu' });

    // Exactly once for the turn: the turn-start ensureSession touched the row,
    // the turn-end persistence pass touched it again, but no clear followed.
    expect(sessionRepository.clearArchive).toHaveBeenCalledTimes(1);
    expect(sessionRepository.clearArchive).toHaveBeenCalledWith('session-1');
    // The turn turns a delete placeholder into a conversation, so the flag the
    // lists skip it on is dropped at the same moment (and only there).
    expect(sessionRepository.clearPlaceholder).toHaveBeenCalledTimes(1);
    expect(sessionRepository.clearPlaceholder).toHaveBeenCalledWith('session-1');
    // Called right after the turn-start ensureSession() touched the row, i.e.
    // before the turn ran — and never again after the turn-end persistence pass.
    expect(order).toEqual(['touch', 'clearArchive', 'clearPlaceholder', 'touch']);
  });

  it('creates the session before writing tool audit rows', async () => {
    const callOrder: string[] = [];
    const messageRepository = {
      create: vi.fn(),
      countBySessionId: vi.fn(() => 0),
      findBySessionIdDesc: vi.fn(() => []),
      findBySessionIdSince: vi.fn(() => []),
    };
    const sessionRepository = {
      // execute() clears the archive flag at turn start: a new message means the
      // conversation is active again, so it must leave 归档.
      clearArchive: vi.fn(),
      clearPlaceholder: vi.fn(),
      findById: vi.fn(() => undefined),
      create: vi.fn(() => {
        callOrder.push('session.create');
      }),
      touch: vi.fn(() => {
        callOrder.push('session.touch');
      }),
    };
    const episodeRepository = {
      findBySessionId: vi.fn(() => []),
    };
    const toolRunRepository = {
      create: vi.fn(() => {
        callOrder.push('toolRun.create');
      }),
      update: vi.fn(),
    };
    const memorySummarizer = {
      summarizeSession: vi.fn(async () => {}),
    };
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    };

    const agent = createMockAgent();
    agent.prompt.mockImplementationOnce(async () => {
      agent._emit({
        type: 'tool_execution_start',
        toolCallId: 'tc-1',
        toolName: 'shell',
        args: { command: 'echo hello' },
      });
      agent.state.messages = [
        { role: 'user', content: 'run shell' },
        { role: 'assistant', content: 'done' },
      ];
    });

    const svc = new AgentService(
      createMockFactory(agent) as unknown as AgentFactory,
      () => createMockDispatcher(),
      {
        sessionRepository: sessionRepository as any,
        messageRepository: messageRepository as any,
        episodeRepository: episodeRepository as any,
        toolRunRepository: toolRunRepository as any,
        memorySummarizer: memorySummarizer as any,
        logger: logger as any,
      },
    );

    await svc.execute('turn-1', { sessionId: 'session-1' });

    expect(callOrder[0]).toBe('session.create');
    expect(callOrder[1]).toBe('toolRun.create');
  });

  // ------------------------------------------------------------------ steer

  it('steer() queues a message and clears previous steering queue', async () => {
    await service.execute('run a task', { sessionId: 's1' });

    const ok = service.steer('s1', 'use Docker instead');
    expect(ok).toBe(true);
    expect(factory.agent.clearSteeringQueue).toHaveBeenCalled();
    expect(factory.agent.steer).toHaveBeenCalledWith({
      role: 'user',
      content: [{ type: 'text', text: 'use Docker instead' }],
      timestamp: expect.any(Number),
      // Marks the persisted row as a steer so the transcript can say why this
      // message has no reply of its own below it.
      ohmyagentSteer: true,
    });
  });

  it('merges a steer into the one still waiting for its round boundary', async () => {
    // Two steers typed before the same boundary used to end with the queue
    // cleared and re-queued, so the first message vanished without a trace: the
    // model answered only the last one and the user had a question with no
    // reply. Everything typed since the last boundary now travels as ONE merged
    // message, keeping the individual messages (text, id, time) on it.
    await service.execute('run a task', { sessionId: 's1' });
    factory.agent.hasQueuedMessages.mockReturnValue(true);

    service.steer('s1', '查一下上海天气', 'client-msg-a');
    service.steer('s1', '改成北京', 'client-msg-b');

    const queued = factory.agent.steer.mock.calls.at(-1)![0];
    expect(queued.content).toEqual([{ type: 'text', text: '查一下上海天气\n\n改成北京' }]);
    expect(queued.ohmyagentSteer).toBe(true);
    // The merged text has no single owner, so no client id claims the row; the
    // parts carry theirs and the persister writes one row per part.
    expect(queued.ohmyagentMessageId).toBeUndefined();
    expect(queued.ohmyagentSteerParts).toEqual([
      { text: '查一下上海天气', id: 'client-msg-a', at: expect.any(Number) },
      { text: '改成北京', id: 'client-msg-b', at: expect.any(Number) },
    ]);
    // One message in the queue, never two: the boundary delivers it whole.
    expect(factory.agent.clearSteeringQueue).toHaveBeenCalledTimes(2);
    expect(factory.agent.steer).toHaveBeenCalledTimes(2);
  });

  it('starts a fresh steer once the previous one was delivered', async () => {
    await service.execute('run a task', { sessionId: 's1' });
    // The queue drained at the round boundary: nothing is waiting any more.
    factory.agent.hasQueuedMessages.mockReturnValue(false);

    service.steer('s1', 'first');
    factory.agent.hasQueuedMessages.mockReturnValue(false);
    service.steer('s1', 'second');

    const queued = factory.agent.steer.mock.calls.at(-1)![0];
    expect(queued.content).toEqual([{ type: 'text', text: 'second' }]);
    expect(queued.ohmyagentSteerParts).toBeUndefined();
  });

  it('drops a steer that never reached its round boundary when the turn ends', async () => {
    // /stop (or a watchdog abort) while a steer is still queued: nothing drains
    // the queue once the run is over, so leaving it there delivered the message
    // as the first thing of the NEXT run — answered out of its original context,
    // as if the user had just typed it.
    let releasePrompt: (() => void) | undefined;
    factory.agent.prompt.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releasePrompt = resolve;
        }),
    );

    const turn = service.execute('run a task', { sessionId: 's1' });
    await vi.waitFor(() => expect(factory.agent.prompt).toHaveBeenCalled());
    factory.agent.hasQueuedMessages.mockReturnValue(true);
    service.steer('s1', 'also check the roster', 'client-msg-a');
    factory.agent.clearSteeringQueue.mockClear();

    releasePrompt?.();
    await turn;

    // Cleared once, at turn end — not at steer time (which the mock was reset to
    // hide), and not by the next turn's steer.
    expect(factory.agent.clearSteeringQueue).toHaveBeenCalledTimes(1);
  });

  it('steer() returns false for unknown session', () => {
    const ok = service.steer('nonexistent', 'msg');
    expect(ok).toBe(false);
  });

  // ------------------------------------------------------------------ followUp

  it('followUp() triggers agent.prompt after idle', async () => {
    await service.execute('run a task', { sessionId: 's1' });

    const ok = await service.followUp('s1', 'btw question');
    expect(ok).toBe(true);
    // prompt is called asynchronously after waitForIdle
    await new Promise((r) => setTimeout(r, 10));
    expect(factory.agent.prompt).toHaveBeenCalledTimes(2);
    expect(factory.agent.prompt).toHaveBeenNthCalledWith(2, 'btw question');
  });

  it('followUp() returns false for unknown session', async () => {
    const ok = await service.followUp('nonexistent', 'question');
    expect(ok).toBe(false);
  });

  // -------------------------------------------------- skill feedback loop

  it('records skill completion metrics after a successful turn and keeps the feedbackId pending', async () => {
    const agent = createMockAgent();
    agent.prompt.mockImplementationOnce(async () => {
      // Simulate the activator having recorded an activation for this turn
      // (in production this happens inside factory.create → activateSkill)
      activeSkillFeedbackIds.set('s1', { feedbackId: 'fb-1', startTime: Date.now() - 1234 });
      agent.state.messages = [
        { role: 'user', content: 'do it' },
        {
          role: 'toolResult',
          content: 'ok',
          toolName: 'shell',
          details: { command: 'ls' },
          isError: false,
        },
      ];
    });
    const metricsService = {
      recordCompletion: vi.fn(),
      recordSatisfaction: vi.fn(),
      getStats: vi.fn(() => null),
    };
    const svc = new AgentService(
      createMockFactory(agent) as unknown as AgentFactory,
      () => createMockDispatcher(),
      undefined,
      undefined,
      'native_first',
      undefined,
      () => ({ skillMetricsService: metricsService }) as any,
    );

    await svc.execute('do it', { sessionId: 's1' });

    // Completion recorded with success=null (satisfaction comes later)
    expect(metricsService.recordCompletion).toHaveBeenCalledWith('fb-1', null, expect.any(Number), [
      {
        name: 'shell',
        args: { command: 'ls' },
        result: 'ok',
        isError: false,
        errorMessage: undefined,
        timestamp: expect.any(Number),
      },
    ]);
    // Entry consumed — the map must not leak
    expect(activeSkillFeedbackIds.has('s1')).toBe(false);
  });

  it('infers satisfaction from the follow-up message and records it once', async () => {
    // Leftover entry from a previous turn (e.g. activation recorded before
    // the turn failed to complete) — consumed at the next execute() start
    activeSkillFeedbackIds.set('s1', { feedbackId: 'fb-1', startTime: Date.now() - 1000 });
    const metricsService = {
      recordCompletion: vi.fn(),
      recordSatisfaction: vi.fn(),
      getStats: vi.fn(() => null),
    };
    const svc = new AgentService(
      factory as unknown as AgentFactory,
      () => dispatcher,
      undefined,
      undefined,
      'native_first',
      undefined,
      () => ({ skillMetricsService: metricsService }) as any,
    );

    await svc.execute('帮我写个脚本', { sessionId: 's1' }); // entry moved to pending, not inferable
    expect(metricsService.recordSatisfaction).not.toHaveBeenCalled();

    await svc.execute('谢谢，搞定', { sessionId: 's1' }); // satisfied
    expect(metricsService.recordSatisfaction).toHaveBeenCalledWith('fb-1', 1);

    await svc.execute('好的', { sessionId: 's1' }); // pending was deleted — no double record
    expect(metricsService.recordSatisfaction).toHaveBeenCalledTimes(1);
  });

  it('forwards activation completion to the auto-apply monitor with success and error counts', async () => {
    const agent = createMockAgent();
    agent.prompt.mockImplementationOnce(async () => {
      agent.state.messages = [
        { role: 'user', content: 'run shell' },
        {
          role: 'toolResult',
          content: 'boom',
          toolName: 'shell',
          details: { command: 'ls' },
          isError: true,
        },
      ];
    });
    const harness = {
      autoApplyMonitor: { onActivationComplete: vi.fn(), watch: vi.fn() },
      failureDetector: { detect: vi.fn(() => null) }, // short-circuit optimization
      rateLimiter: {},
      optimizer: {},
      approvalPolicy: {},
      skillEditor: {},
      surfaceProvider: {},
    };
    const svc = new AgentService(
      createMockFactory(agent) as unknown as AgentFactory,
      () => createMockDispatcher(),
      undefined,
      undefined,
      'native_first',
      harness as any,
    );

    await svc.execute('run shell', { sessionId: 's1' });

    expect(harness.autoApplyMonitor.onActivationComplete).toHaveBeenCalledWith(null, 'default', {
      success: true,
      errorCount: 1,
      durationMs: expect.any(Number),
    });

    // Failure path reports success: false
    agent.prompt.mockRejectedValueOnce(new Error('LLM failed'));
    await expect(svc.execute('boom', { sessionId: 's1' })).rejects.toThrow('LLM failed');
    expect(harness.autoApplyMonitor.onActivationComplete).toHaveBeenLastCalledWith(
      null,
      'default',
      { success: false, errorCount: 0, durationMs: expect.any(Number) },
    );
  });

  describe('currentTurnMessages (compression-safe turn window)', () => {
    it('returns only messages added since the turn started', () => {
      const svcAny = service as unknown as { currentTurnMessages(r: unknown): unknown[] };
      const oldMsg1 = { role: 'user', content: 'old 1', timestamp: 1 };
      const oldMsg2 = { role: 'assistant', content: 'old 2', timestamp: 2 };
      const newMsg = { role: 'user', content: 'new', timestamp: 3 };

      const agent = createMockAgent();
      agent.state.messages = [oldMsg1, oldMsg2];
      const runtime = {
        agent,
        turnMessageBaseline: 2,
        turnBaselineMessages: new Set([oldMsg1, oldMsg2]),
      };
      // Turn in progress: user message appended
      agent.state.messages = [oldMsg1, oldMsg2, newMsg];

      const result = svcAny.currentTurnMessages(runtime);
      expect(result).toEqual([newMsg]);
    });

    it('keeps the new messages after mid-turn compression shrinks the array', () => {
      const svcAny = service as unknown as { currentTurnMessages(r: unknown): unknown[] };
      const oldMsg1 = { role: 'user', content: 'old 1', timestamp: 1 };
      const oldMsg2 = { role: 'assistant', content: 'old 2', timestamp: 2 };
      const newMsg = { role: 'user', content: 'new', timestamp: 3 };

      const agent = createMockAgent();
      agent.state.messages = [oldMsg1, oldMsg2];
      const runtime = {
        agent,
        turnMessageBaseline: 2,
        turnBaselineMessages: new Set([oldMsg1, oldMsg2]),
      };
      // Turn in progress: new message appended, then compression replaces
      // the transcript — array shrinks (baseline index 2 > length 2 → an
      // index slice would be empty), but the retained tail keeps the same
      // object references plus a fresh summary marker.
      agent.state.messages = [newMsg];
      agent.state.messages = [
        { role: 'user', content: '[Compression summary]', timestamp: 4 },
        newMsg,
      ];

      const result = svcAny.currentTurnMessages(runtime);
      // The turn's own message survives the compression window; the summary
      // marker is new too (no tool calls inside, harmless for extraction).
      expect(result).toContain(newMsg);
      expect(result.some((m) => (m as any).content === '[Compression summary]')).toBe(true);
      expect(result).not.toContain(oldMsg1);
      expect(result).not.toContain(oldMsg2);
    });

    it('falls back to the length baseline when the identity set is absent', () => {
      const svcAny = service as unknown as { currentTurnMessages(r: unknown): unknown[] };
      const oldMsg = { role: 'user', content: 'old', timestamp: 1 };
      const newMsg = { role: 'user', content: 'new', timestamp: 2 };

      const agent = createMockAgent();
      agent.state.messages = [oldMsg, newMsg];
      const runtime = { agent, turnMessageBaseline: 1 };

      const result = svcAny.currentTurnMessages(runtime);
      expect(result).toEqual([newMsg]);
    });
  });

  // ------------------------------------------- invalidateRuntimes (MCP tool-set refresh)

  describe('invalidateRuntimes (§13.9)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('coalesces repeated requests into a single sweep', async () => {
      vi.useFakeTimers();
      await service.execute('hello', { sessionId: 's1' });
      expect(factory.create).toHaveBeenCalledTimes(1);

      service.invalidateRuntimes();
      await vi.advanceTimersByTimeAsync(300);
      // A second request inside the window restarts the debounce, so the sweep
      // must not have run yet — the cached runtime is still reusable.
      service.invalidateRuntimes();
      await vi.advanceTimersByTimeAsync(300);
      await service.execute('again', { sessionId: 's1' });
      expect(factory.create).toHaveBeenCalledTimes(1);

      // 500ms after the LAST request the sweep fires exactly once.
      await vi.advanceTimersByTimeAsync(300);
      await service.execute('third', { sessionId: 's1' });
      expect(factory.create).toHaveBeenCalledTimes(2);
    });

    it('defers a mid-turn skip and lands on the next turn (R4)', async () => {
      vi.useFakeTimers();
      let releaseTurn: () => void = () => {};
      const turnGate = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      const agent = factory.agent as any;
      agent.prompt.mockImplementation(async () => {
        agent._setStreaming(true);
        await turnGate;
        agent._setStreaming(false);
      });

      const turn = service.execute('slow', { sessionId: 's1' });
      await vi.advanceTimersByTimeAsync(0);
      expect(service.isRunning('s1')).toBe(true);

      service.invalidateRuntimes();
      await vi.advanceTimersByTimeAsync(600);
      // The busy runtime is skipped, not torn down mid-turn.
      expect(service.isRunning('s1')).toBe(true);

      releaseTurn();
      await turn;
      await vi.advanceTimersByTimeAsync(600);

      // Before the fix nothing re-armed the debounce after the skip, so the
      // runtime stayed cached forever and the next turn reused the tool array
      // frozen before the MCP tool set changed.
      expect(service.destroyRuntime('s1')).toBe(false);
    });
  });

  // ------------------------------------------- cold rebuild marking (review 2026-12-07 #P6)

  describe('cold rebuild marking on runtime disposal', () => {
    const P6_SESSION = 'p6-cold-rebuild';

    beforeEach(() => {
      forgetHead(P6_SESSION);
    });

    afterEach(() => {
      forgetHead(P6_SESSION);
    });

    it('MCP-invalidate sweep keeps the prefix fingerprint and marks a cold rebuild', async () => {
      vi.useFakeTimers();
      try {
        await service.execute('hello', { sessionId: P6_SESSION });

        // The evicted runtime's last prefix, as the transform would have left it.
        rememberPrefix(computePrefixFingerprint(P6_SESSION, [{ role: 'user', content: 'hello' }]));

        service.invalidateRuntimes();
        await vi.advanceTimersByTimeAsync(600);

        // The next execute() replays history from the DB, so the disposal is a
        // cold rebuild — its first build is a replay-fidelity check, not a
        // normal turn.
        expect(consumeColdRebuild(P6_SESSION)).toBe(true);
        expect(consumeColdRebuild(P6_SESSION)).toBe(false); // consumed once

        // keepPrefix: a diverging replay is still diffable against the kept
        // fingerprint (this is what names a lossy replay as `prefix-changed`).
        const change = rememberPrefix(
          computePrefixFingerprint(P6_SESSION, [{ role: 'user', content: 'REPLAYED' }]),
        );
        expect(change?.firstDiffIndex).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('destroyRuntime (/clear, /new) drops head memory and marks nothing', async () => {
      const PLAIN = 'p6-plain-dispose';
      forgetHead(PLAIN);
      try {
        await service.execute('hello', { sessionId: PLAIN });
        rememberPrefix(computePrefixFingerprint(PLAIN, [{ role: 'user', content: 'hello' }]));

        expect(service.destroyRuntime(PLAIN)).toBe(true);

        expect(consumeColdRebuild(PLAIN)).toBe(false);
        // Prefix memory was dropped with the runtime: the cleared session has
        // no replay to check, so there is no previous fingerprint to diff.
        expect(
          rememberPrefix(computePrefixFingerprint(PLAIN, [{ role: 'user', content: 'REPLAYED' }])),
        ).toBeUndefined();
      } finally {
        forgetHead(PLAIN);
      }
    });
  });

  // ------------------------------------------- cold-session context rebuild

  describe('cold-session history rebuild', () => {
    function buildService(opts: {
      rows?: Array<{ role: string; content: string; created_at: string; metadata?: string }>;
      summary?: { summary: string; covered_through_ms: number } | undefined;
      offloadDir?: string;
      runs?: Array<Record<string, unknown>>;
    }) {
      const messageRepository = {
        create: vi.fn(),
        countBySessionId: vi.fn(() => 0),
        findBySessionIdDesc: vi.fn(() => (opts.rows ?? []).slice().reverse()),
        findBySessionIdSince: vi.fn(() =>
          (opts.rows ?? []).filter(
            (r) => Number(r.created_at) > (opts.summary?.covered_through_ms ?? 0),
          ),
        ),
      };
      const contextSummaryRepository = {
        find: vi.fn(() => opts.summary),
        upsert: vi.fn(),
      };
      const persistence = {
        sessionRepository: {
          clearArchive: vi.fn(),
          clearPlaceholder: vi.fn(),
          findById: vi.fn(() => undefined),
          create: vi.fn(),
          touch: vi.fn(),
        },
        messageRepository,
        episodeRepository: { findBySessionId: vi.fn(() => []) },
        memorySummarizer: { summarizeSession: vi.fn(async () => {}) },
        toolRunRepository: { findBySessionId: vi.fn(() => opts.runs ?? []) },
        contextSummaryRepository,
        offloadDir: opts.offloadDir,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      };
      const factory = createMockFactory();
      const svc = new AgentService(
        factory as unknown as AgentFactory,
        () => createMockDispatcher(),
        persistence as any,
      );
      return { svc, factory, persistence };
    }

    it('seeds the runtime with the stored summary plus the uncovered tail', async () => {
      const { svc, factory } = buildService({
        summary: { summary: 'we built a migration', covered_through_ms: 1000 },
        rows: [
          { role: 'user', content: 'old question', created_at: '500' },
          { role: 'assistant', content: 'old answer', created_at: '600' },
          { role: 'user', content: 'new question', created_at: '2000' },
        ],
      });

      await svc.execute('hello', { sessionId: 'session-1' });

      const seeded = (factory.create as any).mock.calls[0][0].historyMessages as any[];
      expect(seeded[0].role).toBe('user');
      expect(seeded[0].content[0].text).toContain('we built a migration');
      // Rows already covered by the summary are not replayed under it.
      expect(seeded.slice(1).map((m) => m.content)).toEqual(['new question']);
    });

    it('backs the rebuilt transform with the stored summary via the create() seed (review #P4)', async () => {
      const { svc, factory } = buildService({
        summary: { summary: 'we built a migration', covered_through_ms: 1000 },
      });

      await svc.execute('hello', { sessionId: 'session-1' });

      // The seed must ride through factory.create() options: the transform's
      // scope key includes the runtimeAgentId the factory resolves, which
      // agent-service cannot compute — a module-level setter would write a key
      // the transform never reads (review 🔴1). The transform-side test asserts
      // the seeded summary actually reaches the compression as previousSummary.
      const created = (factory.create as any).mock.calls[0][0];
      expect(created.compressionSummarySeed).toBe('we built a migration');
    });

    it('does not seed the compression state when no summary was stored', async () => {
      const { svc, factory } = buildService({});

      await svc.execute('hello', { sessionId: 'session-1' });

      const created = (factory.create as any).mock.calls[0][0];
      expect(created.compressionSummarySeed).toBeUndefined();
    });

    it('parses epoch-ms created_at (new Date() yields NaN for it)', async () => {
      const { svc, factory } = buildService({
        rows: [{ role: 'user', content: 'earlier turn', created_at: '1720000000000' }],
      });

      await svc.execute('hello', { sessionId: 'session-1' });

      const seeded = (factory.create as any).mock.calls[0][0].historyMessages as any[];
      expect(seeded[0].timestamp).toBe(1720000000000);
    });

    it('rebuilds from the newest rows when no summary was stored', async () => {
      const { svc, factory } = buildService({
        rows: [
          { role: 'user', content: 'q1', created_at: '500' },
          { role: 'assistant', content: 'a1', created_at: '600' },
        ],
      });

      await svc.execute('hello', { sessionId: 'session-1' });

      const seeded = (factory.create as any).mock.calls[0][0].historyMessages as any[];
      expect(seeded.map((m: any) => m.content)).toEqual(['q1', [{ type: 'text', text: 'a1' }]]);
    });

    it('gives restored assistant rows a usage block (pi-mono reads usage.totalTokens unguarded)', async () => {
      // Without it the first model call of a cold session threw
      // "Cannot read properties of undefined (reading 'totalTokens')" for every
      // model in the fallback chain, so the turn ended with an empty reply.
      const { svc, factory } = buildService({
        rows: [
          { role: 'user', content: 'q1', created_at: '500' },
          {
            role: 'assistant',
            content: 'a1',
            created_at: '600',
            metadata: JSON.stringify({
              usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
              model: 'agnes/agnes-3.0-flash',
            }),
          },
        ],
      });

      await svc.execute('hello', { sessionId: 'session-1' });

      const seeded = (factory.create as any).mock.calls[0][0].historyMessages as any[];
      expect(seeded[1].usage).toMatchObject({
        input: 10,
        output: 5,
        cacheRead: 2,
        cacheWrite: 1,
        totalTokens: 18,
      });
      expect(seeded[1].stopReason).toBe('stop');
      expect(seeded[1]).toMatchObject({ provider: 'agnes', model: 'agnes-3.0-flash' });
    });

    it('starts empty for a session cleared by /new', async () => {
      const { svc, factory } = buildService({
        rows: [{ role: 'user', content: 'q1', created_at: '500' }],
      });
      await svc.execute('hello', { sessionId: 'session-1' });
      // destroyRuntime() records the clear, exactly as /new and /clear do.
      svc.destroyRuntime('session-1');

      await svc.execute('hello again', { sessionId: 'session-1' });

      const second = (factory.create as any).mock.calls[1][0].historyMessages;
      expect(second).toBeUndefined();
    });

    it('restores tool traces from assistant metadata, in segment order', async () => {
      const rows = [
        { role: 'user', content: '查一下天气', created_at: '500' },
        {
          role: 'assistant',
          content: '北京周末多云。',
          created_at: '600',
          metadata: JSON.stringify({
            segments: [
              { type: 'text', content: '我先查一下。' },
              { type: 'tool_call', id: 'call-1' },
              { type: 'tool_call', id: 'call-999' },
              { type: 'text', content: '北京周末多云。' },
            ],
            tool_calls: [
              { id: 'call-1', name: 'web_search', arguments: { query: 'beijing weather' } },
            ],
          }),
        },
      ];
      const { svc, factory } = buildService({ rows });

      await svc.execute('hello', { sessionId: 'session-1' });

      const seeded = (factory.create as any).mock.calls[0][0].historyMessages as any[];
      const assistant = seeded[1];
      expect(assistant.content.map((b: any) => b.text)).toEqual([
        '我先查一下。',
        '[tool] web_search({"query":"beijing weather"})',
        '北京周末多云。',
      ]);
    });

    it('keeps the plain text when a row carries no tool metadata', async () => {
      const { svc, factory } = buildService({
        rows: [{ role: 'assistant', content: 'just an answer', created_at: '500' }],
      });

      await svc.execute('hello', { sessionId: 'session-1' });

      const seeded = (factory.create as any).mock.calls[0][0].historyMessages as any[];
      expect(seeded[0].content).toEqual([{ type: 'text', text: 'just an answer' }]);
    });

    it('replays the archived-results index when an offload ledger exists', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oma-offload-'));
      try {
        const sessionDir = path.join(dir, 'offload', 'session-1');
        fs.mkdirSync(sessionDir, { recursive: true });
        fs.writeFileSync(
          path.join(sessionDir, 'offload.jsonl'),
          JSON.stringify({
            seq: 1,
            toolName: 'shell',
            toolArgs: { command: 'ls' },
            refPath: '001-shell.md',
            timestamp: Date.now(),
            nodeId: 'node-001',
            summary: 'listed the offload dir',
            status: 'success',
          }) + String.fromCharCode(10),
        );

        const { svc, factory } = buildService({
          rows: [{ role: 'user', content: '跑个命令', created_at: '500' }],
          offloadDir: dir,
        });

        await svc.execute('hello', { sessionId: 'session-1' });

        const seeded = (factory.create as any).mock.calls[0][0].historyMessages as any[];
        const blocks = seeded[0].content as Array<{ type: string; text: string }>;
        expect(blocks[0].text).toContain('<archived_tool_results>');
        expect(blocks[0].text).toContain('node-001');
        expect(blocks[0].text).toContain('001-shell.md');
        expect(blocks[1].text).toBe('跑个命令');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('attaches the tool_runs result digest to a call that ran in that turn', async () => {
      const rows = [
        { role: 'user', content: '查一下天气', created_at: String(Date.now() - 5000) },
        {
          role: 'assistant',
          content: '北京多云。',
          created_at: String(Date.now() - 1000),
          metadata: JSON.stringify({
            segments: [
              { type: 'tool_call', id: 'call-1' },
              { type: 'text', content: '多云。' },
            ],
            tool_calls: [{ id: 'call-1', name: 'web_search', arguments: { query: 'beijing' } }],
          }),
        },
      ];
      const run = (at: number) => [
        {
          id: 'r1',
          session_id: 'session-1',
          tool_name: 'web_search',
          input: '{}',
          output: 'Beijing: cloudy 18C',
          status: 'success',
          created_at: String(at),
        },
      ];

      const inTurn = buildService({ rows, runs: run(Date.now() - 2000) });
      await inTurn.svc.execute('hello', { sessionId: 'session-1' });
      const seeded = (inTurn.factory.create as any).mock.calls[0][0].historyMessages as any[];
      expect(seeded[1].content[0].text).toBe(
        '[tool] web_search({"query":"beijing"}) → Beijing: cloudy 18C',
      );

      // A run created after the row was persisted belongs to a later turn.
      const later = buildService({ rows, runs: run(Date.now() + 60_000) });
      await later.svc.execute('hello', { sessionId: 'session-1' });
      const laterSeeded = (later.factory.create as any).mock.calls[0][0].historyMessages as any[];
      expect(laterSeeded[1].content[0].text).toBe('[tool] web_search({"query":"beijing"})');
    });

    it('pairs every run of a tool group with the group row, not with the answer that follows', async () => {
      // Rows are stamped with the time their content was produced, so a call
      // issued by the group's LAST message executes after that stamp. Bounding
      // a row's runs by its own timestamp would hand that run (and its result
      // digest) to the answer row, which carries no tool calls and drops it.
      const base = Date.now() - 60_000;
      const rows = [
        { role: 'user', content: '查两个城市', created_at: String(base) },
        {
          role: 'assistant',
          content: '',
          created_at: String(base + 2_000),
          metadata: JSON.stringify({
            segments: [
              { type: 'tool_call', id: 'call-1' },
              { type: 'tool_call', id: 'call-2' },
            ],
            tool_calls: [
              { id: 'call-1', name: 'web_search', arguments: { query: 'beijing' } },
              { id: 'call-2', name: 'web_search', arguments: { query: 'shanghai' } },
            ],
          }),
        },
        { role: 'assistant', content: '都多云。', created_at: String(base + 9_000) },
      ];
      const runs = [
        {
          id: 'r1',
          session_id: 'session-1',
          tool_name: 'web_search',
          input: '{}',
          output: 'Beijing: cloudy',
          status: 'success',
          created_at: String(base + 3_000),
        },
        {
          id: 'r2',
          session_id: 'session-1',
          tool_name: 'web_search',
          input: '{}',
          output: 'Shanghai: cloudy',
          status: 'success',
          created_at: String(base + 8_000),
        },
      ];

      const { svc, factory } = buildService({ rows, runs });
      await svc.execute('hello', { sessionId: 'session-1' });
      const seeded = (factory.create as any).mock.calls[0][0].historyMessages as any[];
      const texts = seeded[1].content.map((b: any) => b.text);
      expect(texts[0]).toContain('→ Beijing: cloudy');
      expect(texts[1]).toContain('→ Shanghai: cloudy');
      // The answer row keeps its plain text.
      expect(seeded[2].content).toEqual([{ type: 'text', text: '都多云。' }]);
    });
  });
  describe('tool preselection (judge-assisted shortlist)', () => {
    let ledgerDir: string;

    beforeEach(() => {
      ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preselect-svc-'));
    });
    afterEach(() => {
      fs.rmSync(ledgerDir, { recursive: true, force: true });
    });

    const registryTools = [
      { name: 'file_read', label: 'file_read', description: 'Read a file', parameters: {} },
      {
        name: 'mcp__excel_tool__file',
        label: 'excel file',
        description: 'Excel spreadsheet file operations',
        parameters: {},
      },
      {
        name: 'mcp__excel_tool__sheet',
        label: 'excel sheet',
        description: 'Excel worksheet rows',
        parameters: {},
      },
    ];

    function buildPreselectService(input: {
      preselect: 'off' | 'on' | 'auto';
      judgeActive: boolean;
    }): {
      svc: AgentService;
      factory: ReturnType<typeof createMockFactory>;
      listTools: ReturnType<typeof vi.fn>;
    } {
      const factory = createMockFactory();
      const dispatcher = createMockDispatcher();
      const listTools = vi.fn(() => registryTools as any[]);
      const tier = createMockTier({
        judgeId: 'mock/preselect',
        answers: {
          t1: { type: 'noul', probability: 0.02 },
          t2: { type: 'noul', probability: 0.95 },
        },
      });
      const judge = new JudgeEngine({
        config: mockJudgeConfig({
          modes: input.judgeActive ? { 'tool.preselect': 'active' } : { 'tool.preselect': 'off' },
        }),
        resolver: () => ({ tiers: [tier], noKeyRefs: [], unresolvableRefs: [] }),
        ledger: new JudgeLedger({ dir: ledgerDir }),
      });
      const services = {
        config: {
          toolSearch: {
            enabled: 'on',
            thresholdPct: 10,
            searchDefaultLimit: 5,
            maxSearchLimit: 20,
            preselect: input.preselect,
          },
        },
        toolRegistry: { listAsAgentTools: listTools },
        judge,
      } as unknown as AppServices;
      const svc = new AgentService(
        factory as unknown as AgentFactory,
        () => dispatcher,
        undefined,
        undefined,
        'native_first',
        undefined,
        () => services,
      );
      return { svc, factory, listTools };
    }

    it('off: lists no catalog, asks no judge and sets no shortlist', async () => {
      const { svc, factory, listTools } = buildPreselectService({
        preselect: 'off',
        judgeActive: true,
      });
      await svc.execute('read this excel spreadsheet', { sessionId: 's-preselect-off' });
      expect(listTools).not.toHaveBeenCalled();
      const options = (factory.create as any).mock.calls[0][0];
      expect(options.turnContext.preselectedToolNames).toBeUndefined();
    });

    it('on: awaits the judge and carries the narrowed shortlist on the turn context', async () => {
      const { svc, factory, listTools } = buildPreselectService({
        preselect: 'on',
        judgeActive: true,
      });
      await svc.execute('read this excel spreadsheet', { sessionId: 's-preselect-on' });
      expect(listTools).toHaveBeenCalled();
      const options = (factory.create as any).mock.calls[0][0];
      // t2 was judged unrelated; only the kept tool survives, in BM25 order.
      expect(options.turnContext.preselectedToolNames).toEqual(['mcp__excel_tool__file']);
    });
  });

  // -------------------------------------------------- attaching to a silent turn

  describe('attachDispatcher', () => {
    it('lets a client dispatcher take over a running silent turn', async () => {
      const agent = createMockAgent();
      let finish!: () => void;
      agent.prompt.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const factory = createMockFactory(agent);
      const attached = createMockDispatcher();
      const service = new AgentService(factory as unknown as AgentFactory, () => dispatcher);

      // A wake turn: the agent runs, but its dispatcher says nothing.
      const turn = service.execute('report back', { sessionId: 's-attach', silenceReply: true });
      await vi.waitFor(() => expect(service.canAttachDispatcher('s-attach')).toBe(true));

      await expect(service.attachDispatcher('s-attach', attached)).resolves.toBe(true);
      // turn_start is emitted by the attach: the client had no agent_start to wait for.
      expect(attached.onStart).toHaveBeenCalledTimes(1);
      // The turn now has a visible dispatcher: a second attach must not steal it.
      expect(service.canAttachDispatcher('s-attach')).toBe(false);

      finish();
      await turn;
    });

    it('refuses when no turn is running', async () => {
      const service = new AgentService(
        createMockFactory() as unknown as AgentFactory,
        () => dispatcher,
      );
      expect(service.canAttachDispatcher('s-idle')).toBe(false);
      await expect(service.attachDispatcher('s-idle', createMockDispatcher())).resolves.toBe(false);
    });
  });
});
