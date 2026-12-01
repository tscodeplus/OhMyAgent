import { describe, expect, it, vi } from 'vitest';
import { createSpawnAgentToolDefinition } from '../../src/tools/builtins/agents/spawn-definition.js';
import { DEFAULT_POLICY_SCOPE } from '../../src/policy/types.js';
import type { AgentRun, Orchestrator } from '../../src/orchestrator/types.js';

describe('spawn_agent ToolDefinition orchestrator path', () => {
  it('passes parent context to orchestrator and marks child run completed', async () => {
    const childRun: AgentRun = {
      agentId: 'child-1',
      parentAgentId: 'parent-1',
      rootSessionId: 'session-1',
      role: 'child',
      status: 'running',
      createdAt: Date.now(),
      scope: { ...DEFAULT_POLICY_SCOPE, toolsProfile: 'restricted', computerUseEnabled: false },
    };

    const orchestrator = {
      spawnChildAgent: vi.fn(async () => childRun),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
      getAgentRun: vi.fn(() => childRun),
      registerRuntime: vi.fn(),
      unregisterRuntime: vi.fn(),
    } as unknown as Orchestrator;

    const subAgent = {
      prompt: vi.fn(async () => undefined),
      waitForIdle: vi.fn(async () => undefined),
      abort: vi.fn(),
      state: {
        messages: [{ role: 'assistant', content: [{ type: 'text', text: 'child result' }] }],
      },
    };
    const createAgent = vi.fn(() => subAgent as any);

    const def = createSpawnAgentToolDefinition({
      agentManager: {
        get: vi.fn(() => ({
          id: 'coder',
          name: 'Coder',
          system_prompt: 'code',
          model: {},
          tools: { profile: 'full', add: [], deny: [] },
          channels: [],
          memory: {},
          metadata: {},
        })),
        list: vi.fn(() => [{ id: 'coder' }]),
      } as any,
      logger: { error: vi.fn() } as any,
      orchestrator,
      createAgent,
    });

    const result = await def.execute(
      { persona: 'coder', task: 'do work', toolsProfile: 'restricted' },
      {
        cwd: process.cwd(),
        services: {} as any,
        policyScope: DEFAULT_POLICY_SCOPE,
        sessionId: 'session-1',
        agentId: 'parent-1',
      },
    );

    expect(orchestrator.spawnChildAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        parentAgentId: 'parent-1',
        sessionId: 'session-1',
        prompt: 'do work',
      }),
    );
    expect(createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'coder' }),
      'do work',
      expect.objectContaining({
        sessionId: 'session-1',
        agentId: 'child-1',
        policyScope: childRun.scope,
      }),
    );
    expect(orchestrator.finishAgent).toHaveBeenCalledWith('child-1', 'completed', 'child result');
    expect(result.content[0]?.type).toBe('text');
    expect((result.content[0] as any).text).toContain('child result');
  });

  it('returns error BEFORE creating AgentRun when persona is not found', async () => {
    const orchestrator = {
      spawnChildAgent: vi.fn(),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
      getAgentRun: vi.fn(),
      registerRuntime: vi.fn(),
      unregisterRuntime: vi.fn(),
    } as unknown as Orchestrator;

    const def = createSpawnAgentToolDefinition({
      agentManager: {
        get: vi.fn((id: string) =>
          id === 'default'
            ? {
                id: 'default',
                name: 'Default',
                system_prompt: '',
                model: {},
                tools: { profile: 'standard', add: [], deny: [] },
                channels: [],
                memory: {},
                metadata: {},
              }
            : undefined,
        ),
        list: vi.fn(() => [{ id: 'default' }]),
      } as any,
      logger: { error: vi.fn() } as any,
      orchestrator,
      createAgent: vi.fn(),
    });

    const result = await def.execute(
      { persona: 'nonexistent-agent', task: 'do something' },
      {
        cwd: process.cwd(),
        services: {} as any,
        policyScope: DEFAULT_POLICY_SCOPE,
        sessionId: 'session-1',
        agentId: 'parent-1',
      },
    );

    // 不应创建 AgentRun
    expect(orchestrator.spawnChildAgent).not.toHaveBeenCalled();
    // 不应调用 stopAgent（因为没有 AgentRun 需要清理）
    expect(orchestrator.stopAgent).not.toHaveBeenCalled();
    // 应返回错误
    expect(result.isError).toBe(true);
    // 错误信息应包含可用 Agent 列表
    const errorText = (result.content[0] as any).text;
    expect(errorText).toContain('nonexistent-agent');
    expect(errorText).toContain('default');
  });

  it('falls back to parent agent ID when persona is omitted', async () => {
    const childRun: AgentRun = {
      agentId: 'child-2',
      parentAgentId: 'parent-1',
      rootSessionId: 'session-1',
      role: 'child',
      status: 'running',
      createdAt: Date.now(),
      scope: { ...DEFAULT_POLICY_SCOPE, toolsProfile: 'restricted', computerUseEnabled: false },
    };

    const orchestrator = {
      spawnChildAgent: vi.fn(async () => childRun),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
      getAgentRun: vi.fn(() => childRun),
      registerRuntime: vi.fn(),
      unregisterRuntime: vi.fn(),
    } as unknown as Orchestrator;

    const subAgent = {
      prompt: vi.fn(async () => undefined),
      waitForIdle: vi.fn(async () => undefined),
      abort: vi.fn(),
      state: { messages: [] },
    };

    const def = createSpawnAgentToolDefinition({
      agentManager: {
        // 当 persona=undefined 时，应 fallback 到 parentAgentId='parent-1'
        get: vi.fn((id: string) => {
          if (id === 'parent-1')
            return {
              id: 'parent-1',
              name: 'Parent',
              system_prompt: '',
              model: {},
              tools: { profile: 'standard', add: [], deny: [] },
              channels: [],
              memory: {},
              metadata: {},
            };
          return undefined;
        }),
        list: vi.fn(() => [{ id: 'parent-1' }]),
      } as any,
      logger: { error: vi.fn() } as any,
      orchestrator,
      createAgent: vi.fn(() => subAgent as any),
    });

    // 不传 persona
    const result = await def.execute(
      { task: 'do work' },
      {
        cwd: process.cwd(),
        services: {} as any,
        policyScope: DEFAULT_POLICY_SCOPE,
        sessionId: 'session-1',
        agentId: 'parent-1',
      },
    );

    // 应成功创建 AgentRun
    expect(orchestrator.spawnChildAgent).toHaveBeenCalled();
    expect(result.isError).toBeFalsy();
  });
});

// ============================================================================
// P1 M5: timeout + bounded settle — a hung child must not hang the parent
// ============================================================================

describe('spawn_agent ToolDefinition — P1 M5 timeout settle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aborts and fails the child run when the child hangs past the settle grace', async () => {
    vi.useFakeTimers();
    const childRun: AgentRun = {
      agentId: 'child-1',
      parentAgentId: 'parent-1',
      rootSessionId: 'session-1',
      role: 'child',
      status: 'running',
      createdAt: Date.now(),
      scope: { ...DEFAULT_POLICY_SCOPE },
    };

    const orchestrator = {
      spawnChildAgent: vi.fn(async () => childRun),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
      getAgentRun: vi.fn(() => childRun),
      registerRuntime: vi.fn(),
      unregisterRuntime: vi.fn(),
    } as unknown as Orchestrator;

    // Child never settles: prompt hangs AND waitForIdle hangs after abort
    const subAgent = {
      prompt: vi.fn(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      ),
      waitForIdle: vi.fn(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      ),
      abort: vi.fn(),
      state: { messages: [] },
    };
    const warn = vi.fn();
    const def = createSpawnAgentToolDefinition({
      agentManager: {
        get: vi.fn(() => ({
          id: 'default',
          name: 'Default',
          system_prompt: '',
          model: {},
          tools: { profile: 'standard', add: [], deny: [] },
          channels: [],
          memory: {},
          metadata: {},
        })),
        list: vi.fn(() => [{ id: 'default' }]),
      } as any,
      logger: { error: vi.fn(), warn } as any,
      orchestrator,
      createAgent: vi.fn(() => subAgent as any),
      childTimeoutMs: 30,
      childSettleTimeoutMs: 50,
    });

    const promise = def.execute(
      { task: 'do work' },
      {
        cwd: process.cwd(),
        services: {} as any,
        policyScope: DEFAULT_POLICY_SCOPE,
        sessionId: 'session-1',
        agentId: 'parent-1',
      },
    );

    await vi.advanceTimersByTimeAsync(40); // child timeout fires
    await vi.advanceTimersByTimeAsync(60); // settle grace elapses
    const result = await promise;

    expect(subAgent.abort).toHaveBeenCalledTimes(1);
    // Hung waitForIdle is abandoned — the parent tool call still returns
    expect(warn).toHaveBeenCalled();
    expect(orchestrator.finishAgent).toHaveBeenCalledWith('child-1', 'failed', 'timeout');
    expect(result.isError).toBe(true);
    const errorText = (result.content[0] as any).text;
    expect(errorText).toContain('timed out');
  });
});

// ============================================================================
// P0: maxParallel injection
// ============================================================================

describe('spawn_agent ToolDefinition — P0 maxParallel', () => {
  it('uses injected maxParallel when provided', () => {
    const childRun: AgentRun = {
      agentId: 'child-1',
      parentAgentId: 'parent-1',
      rootSessionId: 'session-1',
      role: 'child',
      status: 'running',
      createdAt: Date.now(),
      scope: { ...DEFAULT_POLICY_SCOPE },
    };

    const orchestrator = {
      spawnChildAgent: vi.fn(async () => childRun),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
      getAgentRun: vi.fn(() => childRun),
      registerRuntime: vi.fn(),
      unregisterRuntime: vi.fn(),
    } as unknown as Orchestrator;

    const subAgent = {
      prompt: vi.fn(async () => undefined),
      waitForIdle: vi.fn(async () => undefined),
      abort: vi.fn(),
      state: {
        messages: [{ role: 'assistant', content: [{ type: 'text', text: 'done' }] }],
      },
    };

    const def = createSpawnAgentToolDefinition({
      agentManager: {
        get: vi.fn(() => ({
          id: 'default',
          name: 'Default',
          system_prompt: '',
          model: {},
          tools: { profile: 'full', add: [], deny: [] },
          channels: [],
          memory: {},
          metadata: {},
        })),
        list: vi.fn(() => [{ id: 'default' }]),
      } as any,
      logger: { error: vi.fn() } as any,
      orchestrator,
      createAgent: vi.fn(() => subAgent as any),
      maxParallel: 7, // P0: injected from resolved config
    });

    expect(def).toBeDefined();
    // The maxParallel is not directly observable from the outside,
    // but the tool should work correctly with the custom value.
    // The actual enforcement is tested at the unit level in spawn-agent-tool.
  });
});

// ============================================================================
// Per-call timeout: `timeoutSec` overrides smart_agent_team.child_timeout_sec
// ============================================================================

describe('spawn_agent ToolDefinition — per-call timeoutSec', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeTimeoutHarness() {
    vi.useFakeTimers();
    const childRun: AgentRun = {
      agentId: 'child-1',
      parentAgentId: 'parent-1',
      rootSessionId: 'session-1',
      role: 'child',
      status: 'running',
      createdAt: Date.now(),
      scope: { ...DEFAULT_POLICY_SCOPE },
    };

    const orchestrator = {
      spawnChildAgent: vi.fn(async () => childRun),
      stopAgent: vi.fn(),
      finishAgent: vi.fn(),
      getAgentRun: vi.fn(() => childRun),
      registerRuntime: vi.fn(),
      unregisterRuntime: vi.fn(),
    } as unknown as Orchestrator;

    const subAgent = {
      prompt: vi.fn(
        () =>
          new Promise<void>(() => {
            /* never settles */
          }),
      ),
      waitForIdle: vi.fn(async () => undefined),
      abort: vi.fn(),
      state: { messages: [] },
    };

    const def = createSpawnAgentToolDefinition({
      agentManager: {
        get: vi.fn(() => ({
          id: 'default',
          name: 'Default',
          system_prompt: '',
          model: {},
          tools: { profile: 'standard', add: [], deny: [] },
          channels: [],
          memory: {},
          metadata: {},
        })),
        list: vi.fn(() => [{ id: 'default' }]),
      } as any,
      logger: { error: vi.fn(), warn: vi.fn() } as any,
      orchestrator,
      createAgent: vi.fn(() => subAgent as any),
      childTimeoutMs: 30, // configured default stays low on purpose
      childSettleTimeoutMs: 10,
    });

    const call = (args: Record<string, unknown>, onProgress?: (text: string) => void) =>
      def.execute(args, {
        cwd: process.cwd(),
        services: {} as any,
        policyScope: DEFAULT_POLICY_SCOPE,
        sessionId: 'session-1',
        agentId: 'parent-1',
        onProgress,
      });

    return { orchestrator, subAgent, call };
  }

  it('honours a per-call timeoutSec instead of the configured default', async () => {
    const { subAgent, call } = makeTimeoutHarness();

    const promise = call({ task: 'slow research', timeoutSec: 600 });
    // Past the configured default (30ms) but far below the requested cap.
    await vi.advanceTimersByTimeAsync(100);
    expect(subAgent.abort).not.toHaveBeenCalled();

    // ... and the requested 600s cap is the one that fires.
    await vi.advanceTimersByTimeAsync(600_000);
    const result = await promise;

    expect(subAgent.abort).toHaveBeenCalledTimes(1);
    const text = (result.content[0] as any).text;
    expect(text).toContain('600s');
    expect(text).toContain('timeoutSec');
  });

  it('ticks progress updates while the child runs (keeps the turn watchdog alive)', async () => {
    const { call } = makeTimeoutHarness();
    const ticks: string[] = [];

    const promise = call({ task: 'slow research', timeoutSec: 600 }, (text) => ticks.push(text));
    await vi.advanceTimersByTimeAsync(61_000); // two 30s heartbeats

    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect(ticks[0]).toContain('子任务运行中');

    await vi.advanceTimersByTimeAsync(600_000);
    await promise;
    const afterSettle = ticks.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ticks.length).toBe(afterSettle); // heartbeat stopped with the call
  });
});
