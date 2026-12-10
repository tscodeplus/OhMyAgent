/**
 * Per-bot `deny_tools` (MyDocs/BOT_FEATURE_PLAN.md §15.4).
 *
 * The key exists to make the worker plane the only path: `shell` plus a
 * readable SSH key is a complete bypass of audit, budget and `/bot kill`, so an
 * operator has to be able to take `shell` away from a bot. Two properties are
 * load-bearing here:
 *
 *  1. **It is enforcement, not visibility.** The tool list drops the name, but
 *     the tool_search catalog is built inside the pipeline and still holds it;
 *     invoking through `tool_search {invoke:true}` must therefore be REJECTED
 *     by the policy gate with the deny message, not executed.
 *  2. **It is per chat.** The list lives on the turn's policy scope, built from
 *     the bot the router resolved, so a non-bot turn in the same process and a
 *     second bot with a different list are both unaffected.
 */

import { describe, it, expect, vi } from 'vitest';
import { createAgentFactory } from '../../src/agent/agent-factory';
import { PolicyCenterImpl } from '../../src/policy/policy-center';
import { ToolVisibilityPolicyImpl } from '../../src/policy/tool-visibility';
import type { AgentPolicyScope } from '../../src/policy/types';
import { AgentToolAdapterImpl } from '../../src/tools/platform/agent-tool-adapter';
import type { ToolDefinition } from '../../src/tools/platform/tool-definition';
import type { ToolExecutionContext } from '../../src/tools/platform/tool-context';
import type { ToolExecutionResult } from '../../src/tools/platform/tool-result';
import type { ResolvedAgentConfig } from '../../src/agent/config-types';
import type { AppConfig, AppServices } from '../../src/app/types';
import type { ResolvedBot } from '../../src/channel/bot-router';

vi.mock('../../src/provider/pi-ai-setup.js', () => ({
  getDefaultModel: vi.fn(() => ({
    id: 'test-model',
    name: 'Test Model',
    api: 'openai',
    provider: 'test-provider',
    baseUrl: '',
    reasoning: false,
    input: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 2048,
  })),
}));

function makeConfig(): AppConfig {
  return {
    piAi: { provider: 'deepseek', model: 'deepseek-chat', apiKey: 'k' },
    database: { path: './data/test.db' },
    tools: {
      shellEnabled: true,
      defaultTimeoutMs: 60_000,
      maxOutputLength: 12_000,
      shellApprovalWhitelist: [],
      shellApprovalMode: 'balanced',
      fileRead: {
        allowedRoots: [],
        deniedPatterns: [],
        allowPathTraversal: false,
        allowHomeReference: false,
      },
    },
    smart_agent_team: { enabled: false },
    orchestrator: { enabled: false },
    memory: {
      autoRecall: false,
      autoRecallFrequency: 'first',
      autoCapture: false,
      recallTopK: 3,
      summarizeInterval: 20,
      outputLanguage: 'Auto',
    },
    fallbackModels: [],
    rateLimit: { webhookMaxRequests: 100, webhookWindowMs: 60_000 },
    // Deferral is what makes the invoke bridge reachable; `on` removes the
    // token-threshold dependency, so the test is about the deny, not sizing.
    toolSearch: { enabled: 'on' as const },
  } as unknown as AppConfig;
}

function makeTool(name: string) {
  return {
    name,
    label: name,
    description: `Tool ${name}`,
    parameters: {},
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: null }),
  };
}

const RESULT_OK: ToolExecutionResult = { content: [{ type: 'text', text: 'ok' }] };

function capability(overrides: Record<string, unknown> = {}) {
  return {
    category: 'task' as const,
    readOnly: false,
    writesFiles: false,
    readsFiles: false,
    usesShell: false,
    usesNetwork: false,
    usesComputerUse: false,
    pathAccess: 'none' as const,
    approvalDefault: 'none' as const,
    ...overrides,
  };
}

/** A tool definition whose only job is to report what the gate did. */
function definition(
  name: string,
  execute: (args: unknown, ctx: ToolExecutionContext) => Promise<ToolExecutionResult>,
): ToolDefinition {
  return {
    name,
    label: name,
    description: `Tool ${name}`,
    category: 'task',
    parametersSchema: {},
    capability: capability(),
    execute,
  };
}

/** `file_read` echoes the bot's deny list, so a non-bot turn can be inspected. */
const fileReadDefinition = definition('file_read', async (_args, ctx) => ({
  content: [{ type: 'text', text: String(ctx.policyScope.deniedTools) }],
}));

/**
 * A deferrable base tool (`web_search` is not core, and not one the pipeline
 * force-keeps visible) — the name that stays in the tool_search catalog after
 * the deny filter has removed it from the model-facing list.
 */
const webSearchDefinition = definition('web_search', async () => RESULT_OK);

const workerRunDefinition = definition('worker_run', async () => RESULT_OK);
const workerHealthDefinition = definition('worker_health', async () => RESULT_OK);

function makePolicyCenter(): PolicyCenterImpl {
  return new PolicyCenterImpl({
    mode: 'balanced',
    toolVisibility: new ToolVisibilityPolicyImpl(),
    pathAccess: {
      check: vi.fn(() => ({ allowed: true, resolvedPath: '/tmp/x' })),
      getEffectiveRoots: vi.fn(() => ({ readRoots: [], writeRoots: [] })),
    },
    shellExecution: {
      evaluate: vi.fn(async () => ({
        allowed: true,
        requiresApproval: false,
        risk: 'low' as const,
      })),
    },
    approvalResolution: {
      checkReuse: vi.fn(async () => ({ canReuse: false })),
      recordDecision: vi.fn(async () => undefined),
    },
    agentInheritance: {
      deriveChildScope: vi.fn((parent: AgentPolicyScope) => parent),
    },
  });
}

function resolvedAgent(): ResolvedAgentConfig {
  return {
    id: 'coder',
    name: 'Coder',
    description: '',
    system_prompt: 'CODER PROMPT',
    model: { primary: 'deepseek-chat', fallback: [], transport: 'sse', max_retry: 0 },
    tools: { profile: 'standard', add: [], deny: [] },
    spawn: { enabled: false, max_parallel: 1, allowed_personas: [] },
    extensions: { disable: [] },
    channels: [],
    _source: {
      systemPromptFrom: 'agent',
      modelPrimaryFrom: 'agent',
      toolsProfileFrom: 'agent',
      fallbackFrom: 'agent',
    },
  };
}

function bot(id: string, denyTools: string[]): ResolvedBot {
  return {
    id,
    name: id,
    agentId: 'coder',
    personaAppend: '',
    memoryScope: `bot:${id}`,
    policyJson: JSON.stringify({ deny_tools: denyTools }),
  };
}

const BOT_A = bot('alpha', ['worker_run', 'web_search']);
const BOT_B = bot('beta', ['shell']);

describe('bot policy deny_tools', () => {
  const policyCenter = makePolicyCenter();
  const manager = {
    get: (id: string) => (id === 'coder' ? resolvedAgent() : undefined),
    getDefault: () => resolvedAgent(),
    // The base surface both bots inherit. `shell` is here so one bot can deny
    // it and the other (and the non-bot chat) can keep it.
    resolveTools: () => [makeTool('file_read'), makeTool('shell'), makeTool('web_search')],
  };
  const toolPlatformRegistry = {
    getDefinition: (name: string) =>
      name === 'file_read'
        ? fileReadDefinition
        : name === 'web_search'
          ? webSearchDefinition
          : undefined,
  };

  const services = () =>
    ({
      toolPlatformRegistry,
      bots: {
        router: {
          resolve: (_channel?: string, chatId?: string) =>
            chatId === 'oc_alpha' ? BOT_A : chatId === 'oc_beta' ? BOT_B : undefined,
        },
        // Mirrors the production turn plumbing: the plane's tools are wrapped
        // with the turn's policy scope before the pipeline appends them.
        workerToolsFor: (_botId: string, turn: { policyScope: AgentPolicyScope }) => {
          const adapter = new AgentToolAdapterImpl({
            policyCenter,
            getContextOverrides: () => ({ policyScope: turn.policyScope }),
          });
          return [
            adapter.toAgentTool(workerRunDefinition),
            adapter.toAgentTool(workerHealthDefinition),
          ];
        },
      },
    }) as unknown as AppServices;

  const factory = createAgentFactory(
    { config: makeConfig(), toolRegistry: toolRegistryLike(), agentManager: manager as any },
    { policyCenter, getServices: services },
  );

  function toolRegistryLike(): any {
    return {
      register: vi.fn(),
      get: vi.fn(),
      list: vi.fn(() => []),
      listAsAgentTools: vi.fn(() => []),
      has: vi.fn(),
      unregister: vi.fn(),
      names: vi.fn(() => []),
    };
  }

  it('keeps a denied tool out of the assembled list of that bot', () => {
    const agent = factory.create({ channel: 'feishu', chatId: 'oc_alpha' });
    const names = agent.state.tools.map((tool: any) => tool.name);

    expect(names).not.toContain('worker_run');
    expect(names).not.toContain('web_search');
    // The same bot still has everything else it declared.
    expect(names).toContain('worker_health');
    expect(names).toContain('shell');
  });

  it('rejects a denied tool invoked through the tool_search bridge', async () => {
    const agent = factory.create({ channel: 'feishu', chatId: 'oc_alpha' });
    const bridge = agent.state.tools.find((tool: any) => tool.name === 'tool_search');
    expect(bridge).toBeDefined();

    // The invoke bridge reaches the tool through the deferred catalog, which
    // the deny filter does not touch — this is exactly the path a
    // visibility-only implementation would leave open.
    const result = await bridge!.execute('call-1', {
      query: 'web_search',
      invoke: true,
      arguments: {},
    });
    const text = (result.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join(' ');

    expect(text).toContain('web_search');
    expect(text).toContain('denied for this chat');
  });

  it('still runs a non-denied tool of the same bot', async () => {
    const agent = factory.create({ channel: 'feishu', chatId: 'oc_alpha' });
    const health = agent.state.tools.find((tool: any) => tool.name === 'worker_health');

    const result = await health!.execute('call-2', {});
    expect((result.content as Array<{ text?: string }>)[0].text).toBe('ok');
  });

  it('leaves a non-bot turn and another bot untouched in the same process', async () => {
    // Bot A first, so the list it wrote onto its scope is in the same process.
    factory.create({ channel: 'feishu', chatId: 'oc_alpha' });

    const beta = factory.create({ channel: 'feishu', chatId: 'oc_beta' });
    const betaNames = beta.state.tools.map((tool: any) => tool.name);
    // Beta's own deny list applies...
    expect(betaNames).not.toContain('shell');
    // ...and alpha's does not: beta never denied dispatch, so its worker tool
    // (force-visible, i.e. never in the deferred catalog) is still advertised.
    expect(betaNames).toContain('worker_run');
    expect(betaNames).toContain('web_search');

    const plain = factory.create({ channel: 'feishu', chatId: 'oc_plain' });
    const plainNames = plain.state.tools.map((tool: any) => tool.name);
    expect(plainNames).toContain('shell');
    expect(plainNames).not.toContain('worker_run');

    const fileRead = plain.state.tools.find((tool: any) => tool.name === 'file_read');
    const result = await fileRead!.execute('call-3', {});
    // No key at all — not an empty list that a later reader could mistake for
    // "this bot denies nothing".
    expect((result.content as Array<{ text?: string }>)[0].text).toBe('undefined');
  });
});
