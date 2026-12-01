import { describe, expect, it, vi } from 'vitest';
import { AgentToolAdapterImpl } from '../../src/tools/platform/agent-tool-adapter';
import { ToolPlatformRegistryImpl } from '../../src/tools/platform/registry';
import { ToolRegistryImpl } from '../../src/tools/registry';
import { createToolSearchToolDefinition } from '../../src/tools/builtins/session/tool-search-definition';
import { createFileWriteToolDefinition } from '../../src/tools/builtins/files/write-definition';
import type { PolicyCenter } from '../../src/policy/types';
import { extractToolText } from '../helpers/tool-result';

describe('AgentToolAdapterImpl', () => {
  it('injects runtime services into ToolDefinition execution', async () => {
    const legacyRegistry = new ToolRegistryImpl();
    let platformRegistry: ToolPlatformRegistryImpl;
    const adapter = new AgentToolAdapterImpl({
      getServices: () => ({ toolPlatformRegistry: platformRegistry }) as any,
    });
    platformRegistry = new ToolPlatformRegistryImpl(legacyRegistry, adapter);
    platformRegistry.registerDefinition(createToolSearchToolDefinition());

    const tool = legacyRegistry.get('tool_search');
    expect(tool).toBeDefined();

    const result = await tool!.execute('call-1', {});
    expect(extractToolText(result)).toContain('tool_search');
  });

  it('blocks hard policy denials in the adapter path', async () => {
    const policyCenter = {
      evaluateToolCall: vi.fn(async () => ({
        allowed: false,
        requiresApproval: false,
        reason: 'blocked by test policy',
      })),
    } as unknown as PolicyCenter;

    const adapter = new AgentToolAdapterImpl({ policyCenter });
    const tool = adapter.toAgentTool(createFileWriteToolDefinition());

    const result = await tool.execute('call-1', {
      filePath: '/tmp/blocked.txt',
      content: 'blocked',
    });

    expect(extractToolText(result)).toContain('blocked by test policy');
    expect(policyCenter.evaluateToolCall).toHaveBeenCalledOnce();
  });

  // F3: Approval invariants
  it('blocks tool when requiresApproval and no approval gate configured', async () => {
    const policyCenter = {
      evaluateToolCall: vi.fn(async () => ({
        allowed: false,
        requiresApproval: true,
        reason: 'needs approval',
      })),
    } as unknown as PolicyCenter;

    const adapter = new AgentToolAdapterImpl({ policyCenter });
    const tool = adapter.toAgentTool(createFileWriteToolDefinition());

    const result = await tool.execute('call-1', {
      filePath: '/tmp/test.txt',
      content: 'test',
    });

    expect(extractToolText(result)).toContain('blocked');
    expect(policyCenter.evaluateToolCall).toHaveBeenCalledOnce();
  });

  it('allows execution when policyCenter returns allowed', async () => {
    const policyCenter = {
      evaluateToolCall: vi.fn(async () => ({
        allowed: true,
        requiresApproval: false,
      })),
    } as unknown as PolicyCenter;

    const adapter = new AgentToolAdapterImpl({ policyCenter });
    const tool = adapter.toAgentTool(createFileWriteToolDefinition());

    const result = await tool.execute('call-1', {
      filePath: '/tmp/test.txt',
      content: 'test',
    });

    expect(result.isError).toBeFalsy();
    expect(policyCenter.evaluateToolCall).toHaveBeenCalledOnce();
  });

  it('throws on requiresApproval when approvalGate is absent from services', async () => {
    const policyCenter = {
      evaluateToolCall: vi.fn(async () => ({
        allowed: false,
        requiresApproval: true,
        reason: 'needs approval',
      })),
    } as unknown as PolicyCenter;

    const adapter = new AgentToolAdapterImpl({
      policyCenter,
      getServices: () => ({}) as any,
    });
    const tool = adapter.toAgentTool(createFileWriteToolDefinition());

    const result = await tool.execute('call-1', {
      filePath: '/tmp/test.txt',
      content: 'test',
    });

    expect(extractToolText(result)).toContain('blocked');
    expect(extractToolText(result)).toContain('requires approval');
    expect(policyCenter.evaluateToolCall).toHaveBeenCalledOnce();
  });

  it('does not treat a configured approvalGate as proof of approval', async () => {
    const policyCenter = {
      evaluateToolCall: vi.fn(async () => ({
        allowed: false,
        requiresApproval: true,
        reason: 'needs approval',
      })),
    } as unknown as PolicyCenter;

    const adapter = new AgentToolAdapterImpl({
      policyCenter,
      getServices: () => ({ approvalGate: {} }) as any,
    });
    const tool = adapter.toAgentTool(createFileWriteToolDefinition());

    const result = await tool.execute('call-1', {
      filePath: '/tmp/test.txt',
      content: 'test',
    });

    expect(extractToolText(result)).toContain('requires approval before execution');
    expect(policyCenter.evaluateToolCall).toHaveBeenCalledOnce();
  });

  it('forwards the run abort signal into the tool execution context', async () => {
    let capturedSignal: AbortSignal | undefined;
    const definition = {
      name: 'signal_probe',
      label: 'Signal Probe',
      description: 'probe',
      category: 'session',
      parametersSchema: {},
      capability: {
        category: 'session',
        readOnly: true,
        readsFiles: false,
        writesFiles: false,
        usesShell: false,
        usesNetwork: false,
        usesComputerUse: false,
        pathAccess: 'none',
        approvalDefault: 'none',
      },
      execute: async (_args: unknown, ctx: any) => {
        capturedSignal = ctx.signal;
        return { content: [{ type: 'text', text: 'ok' }], isError: false };
      },
    };
    const adapter = new AgentToolAdapterImpl({});
    const tool = adapter.toAgentTool(definition as any);

    const controller = new AbortController();
    await tool.execute('call-1', {}, controller.signal);
    expect(capturedSignal).toBe(controller.signal);
  });

  it('allows requiresApproval only when runtime approval handling is marked complete', async () => {
    const policyCenter = {
      evaluateToolCall: vi.fn(async () => ({
        allowed: false,
        requiresApproval: true,
        reason: 'needs approval',
      })),
    } as unknown as PolicyCenter;

    const adapter = new AgentToolAdapterImpl({
      policyCenter,
      getContextOverrides: () => ({ approvalAlreadyHandled: true }),
    });
    const tool = adapter.toAgentTool(createFileWriteToolDefinition());

    const result = await tool.execute('call-1', {
      filePath: '/tmp/adapter-approval-handled.txt',
      content: 'test',
    });

    expect(extractToolText(result)).toContain('Successfully wrote');
    expect(policyCenter.evaluateToolCall).toHaveBeenCalledOnce();
  });
});

describe('AgentToolAdapterImpl — progress forwarding', () => {
  it('exposes the loop update sink to tools as ctx.onProgress', async () => {
    const adapter = new AgentToolAdapterImpl({});
    let seen: string | undefined;
    const def = {
      name: 'progress_probe',
      label: 'Probe',
      description: 'reports progress',
      category: 'agent' as const,
      parametersSchema: { type: 'object', properties: {} } as any,
      capability: {
        category: 'agent' as const,
        readOnly: true,
        readsFiles: false,
        writesFiles: false,
        usesShell: false,
        usesNetwork: false,
        usesComputerUse: false,
        pathAccess: 'none' as const,
        approvalDefault: 'safe' as const,
      },
      execute: async (_args: unknown, ctx: any) => {
        ctx.onProgress?.('halfway');
        seen = 'called';
        return { content: [{ type: 'text' as const, text: 'done' }] };
      },
    };

    const tool = adapter.toAgentTool(def as any);
    const updates: any[] = [];
    const result = await tool.execute('call-1', {}, undefined, (partial) => updates.push(partial));

    expect(seen).toBe('called');
    expect(updates).toHaveLength(1);
    expect(updates[0].content[0]).toEqual({ type: 'text', text: 'halfway' });
    expect(extractToolText(result)).toContain('done');
  });

  it('omits ctx.onProgress when the caller has no update channel', async () => {
    const adapter = new AgentToolAdapterImpl({});
    let progress: unknown = 'unset';
    const def = {
      name: 'progress_probe',
      label: 'Probe',
      description: 'reports progress',
      category: 'agent' as const,
      parametersSchema: { type: 'object', properties: {} } as any,
      capability: {
        category: 'agent' as const,
        readOnly: true,
        readsFiles: false,
        writesFiles: false,
        usesShell: false,
        usesNetwork: false,
        usesComputerUse: false,
        pathAccess: 'none' as const,
        approvalDefault: 'safe' as const,
      },
      execute: async (_args: unknown, ctx: any) => {
        progress = ctx.onProgress;
        return { content: [{ type: 'text' as const, text: 'done' }] };
      },
    };

    await adapter.toAgentTool(def as any).execute('call-1', {});
    expect(progress).toBeUndefined();
  });
});

describe('AgentToolAdapterImpl — runtime budget publication', () => {
  function makeDef(extra: Record<string, unknown>) {
    return {
      name: 'budget_probe',
      label: 'Probe',
      description: 'declares a runtime budget',
      category: 'shell' as const,
      parametersSchema: { type: 'object', properties: {} } as any,
      capability: {
        category: 'shell' as const,
        readOnly: false,
        readsFiles: false,
        writesFiles: false,
        usesShell: true,
        usesNetwork: false,
        usesComputerUse: false,
        pathAccess: 'none' as const,
        approvalDefault: 'safe' as const,
      },
      execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
      ...extra,
    };
  }

  it('publishes a declared budget so the turn watchdog can extend its window', () => {
    const adapter = new AgentToolAdapterImpl({});
    const tool = adapter.toAgentTool(makeDef({ runtimeBudgetMs: 65_000 }) as any);
    expect((tool as any).runtimeBudgetMs).toBe(65_000);

    const dynamic = adapter.toAgentTool(
      makeDef({
        runtimeBudgetMs: (args: any) => args?.timeoutSec && args.timeoutSec * 1000,
      }) as any,
    );
    expect(typeof (dynamic as any).runtimeBudgetMs).toBe('function');
  });

  it('omits the field entirely when the tool declares nothing', () => {
    const adapter = new AgentToolAdapterImpl({});
    const tool = adapter.toAgentTool(makeDef({}) as any);
    expect('runtimeBudgetMs' in (tool as any)).toBe(false);
  });
});
