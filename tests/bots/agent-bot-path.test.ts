/**
 * The bot-aware agent assembly (MyDocs/BOT_FEATURE_PLAN.md §4, §5.1, §17.2).
 *
 * The factory is the one place in `src/agent/*` that knows about a bot, and it
 * knows about it inside a single guarded branch. Two things therefore have to be
 * proven here, in this order:
 *
 *  1. **the no-bot path did not move.** A chat with no binding must produce the
 *     same system prompt, the same tool list and the same transform options —
 *     byte for byte, and with no `memoryScope` key at all. That is what makes
 *     `bots:` absent a non-event for the single-agent path.
 *  2. **a bot chat is that bot.** Its `agent:` entry supplies persona, model and
 *     tool profile; `persona_append` is the prompt tail; `memory_scope` narrows
 *     recall; and the four `worker_*` tools ride on top of the profile, because a
 *     bot on `restricted` must still be able to dispatch.
 */

import { describe, it, expect, vi } from 'vitest';
import { Agent } from '@earendil-works/pi-agent-core';
import { createAgentFactory } from '../../src/agent/agent-factory';
import type { ResolvedAgentConfig } from '../../src/agent/config-types';
import type { AppConfig, AppServices } from '../../src/app/types';
import type { ResolvedBot } from '../../src/channel/bot-router';
import { ToolVisibilityPolicyImpl } from '../../src/policy/tool-visibility';
import { RequesterIdentityStore } from '../../src/bots/requester-identity';
import * as ctxTransform from '../../src/agent/context-transform.js';

// Same seam as tests/agent/agent-factory.test.ts: everything real except the
// transform, which is wrapped so the options the factory wires into it can be
// read without reaching into the Agent's internals.
vi.mock('../../src/agent/context-transform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/context-transform.js')>();
  const captured: any[] = [];
  return {
    ...actual,
    __capturedTransformOptions: captured,
    createTransformContext: (opts: any) => {
      captured.push(opts);
      return actual.createTransformContext(opts);
    },
  };
});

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

function lastTransformOptions(): any {
  return (ctxTransform as any).__capturedTransformOptions.at(-1);
}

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
    toolSearch: { enabled: 'off' as const },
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

function toolRegistry(tools: any[] = []): any {
  return {
    register: vi.fn(),
    get: vi.fn(),
    list: vi.fn(() => tools),
    listAsAgentTools: vi.fn(() => tools),
    has: vi.fn(),
    unregister: vi.fn(),
    names: vi.fn(() => tools.map((tool) => tool.name)),
  };
}

function resolvedAgent(overrides: Partial<ResolvedAgentConfig> = {}): ResolvedAgentConfig {
  return {
    id: 'default',
    name: 'Default',
    description: '',
    system_prompt: 'DEFAULT AGENT PROMPT',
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
    ...overrides,
  };
}

/** AgentManager stand-in: one default agent plus an optional `coder` bot agent. */
function agentManager(botAgent?: ResolvedAgentConfig): any {
  const agents = new Map<string, ResolvedAgentConfig>();
  if (botAgent) agents.set(botAgent.id, botAgent);
  return {
    get: (id: string) => agents.get(id),
    getDefault: () => resolvedAgent(),
    resolveTools: () => [makeTool('file_read')],
  };
}

const BOT: ResolvedBot = {
  id: 'dev',
  name: '小D',
  agentId: 'coder',
  personaAppend: 'You coordinate; dispatch heavy work with worker_run.',
  memoryScope: 'bot:dev',
  policyJson: '{}',
};

/** One `workers:` entry — the facts the capability block has to surface. */
const WORKER = {
  id: 'win-main',
  host: '192.168.1.203',
  port: 8022,
  user: 'ThinkPad',
  key_path: '~/.ssh/id_ed25519_worker',
  host_key_checking: 'accept-new' as const,
  os: 'windows' as const,
  runner: 'E:/Tools/oma-runner/runner.js',
  shell: 'node',
  exec_shell: 'powershell' as const,
  harnesses: ['codex', 'claude'] as const,
  workspace_roots: ['E:/Code'],
};

/**
 * The config a bot turn reads its worker facts from. `workers` is the bot's own
 * list (empty = a bot that only answers), while `config.workers` is where the
 * ids resolve to a host, an OS and a harness set.
 */
function configWithWorkers(
  workers: string[] = ['win-main'],
  workerOverrides: Record<string, unknown> = {},
): AppConfig {
  const config = makeConfig();
  const withBots = config as unknown as {
    workers: unknown[];
    bots: { enabled: boolean; items: unknown[] };
  };
  withBots.workers = [{ ...WORKER, ...workerOverrides }];
  withBots.bots = {
    enabled: true,
    items: [
      {
        id: 'dev',
        name: '小D',
        agent: 'coder',
        persona_append: '',
        channels: [],
        memory_scope: 'bot:dev',
        workers,
        policy: {
          deny_tools: [],
          max_concurrency: 2,
          max_jobs_per_hour: 10,
          max_wall_clock_ms: 1_800_000,
          allow_elevated: false,
          max_output_bytes: 8_388_608,
        },
      },
    ],
  };
  return config;
}

/**
 * The rule lines every worker-capable bot turn must carry.
 *
 * The last four are sizing rules measured against a real dispatch: one prompt
 * asking for a thirteen-step sweep ran 714s and was cancelled, while the same
 * harness answered three narrow prompts in 29s, 78s and 127s.
 */
const WORKER_RULES = [
  'Use `worker_run` for harness tasks.',
  'Use `worker_health` before dispatching when a worker’s health above is not `ok` (or is absent), or when the last failure is recent: a stale token or an unreachable host is cheaper to find out this way than with a failed job.',
  'After an authentication failure on a harness, do not retry the same harness on that worker: switch harness once, or report that the worker needs a login.',
  'Do NOT ssh to a worker from `shell` — that bypasses audit, budget and `/bot kill`, and the private key must not be used directly.',
  'One job, one thing: keep a dispatch to what a harness finishes in about two minutes. A sweep that would take ten steps is several jobs, not one bigger prompt.',
  'Do not pass `timeout_ms` — the bot policy already sets the wall-clock ceiling, and a shorter one you pick yourself kills the job mid-run.',
  'Do not pass `wait`: a dispatch returns a job id immediately.',
  // Replaces "poll worker_status": the plane wakes the conversation instead
  // (§16.3), and the poll loop it used to recommend cost 60 rounds in one turn.
  'The job reports back: when it finishes, this conversation is woken with its status and output tail, and your reply goes to the user. End the turn after dispatching; do not poll `worker_status` in a loop.',
  'Poll only when you actually need to act mid-run: one `worker_status` to see whether it is alive (`output:` / `silence:` say so), and `worker_cancel` when it truly is stuck rather than silent.',
  'Report the job’s real `status` and exit code. A job that ended `timeout` or `cancelled` did not fail at its instruction — say what it reached, then continue it with `session_ref` or split it, never as “the tool is broken”.',
];

function servicesWithBots(
  router: { resolve: (channel?: string, chatId?: string) => ResolvedBot | undefined },
  workerTools: any[],
  manager: any,
): () => AppServices {
  return () =>
    ({
      bots: {
        router,
        workerToolsFor: (botId: string) => (botId === BOT.id ? workerTools : []),
      },
    }) as unknown as AppServices;
}

describe('agent assembly without a bot', () => {
  it('produces the same prompt and transform options as a factory with no bot layer', () => {
    const config = makeConfig();
    const manager = agentManager();
    // Same everything, one difference: the guarded factory can see a bot runtime,
    // the other cannot. Whatever changes between them is the bot branch's doing.
    const plain = createAgentFactory({
      config,
      toolRegistry: toolRegistry([makeTool('shell')]),
      agentManager: manager,
    });
    const guarded = createAgentFactory(
      { config, toolRegistry: toolRegistry([makeTool('shell')]), agentManager: manager },
      {
        // A runtime object exists but no chat is bound: the miss must be inert.
        getServices: () =>
          ({
            bots: { router: { resolve: () => undefined }, workerToolsFor: () => [] },
          }) as unknown as AppServices,
      },
    );

    const plainAgent = plain.create({ channel: 'feishu', chatId: 'oc_plain' });
    const plainPrompt = plainAgent.state.systemPrompt;
    const plainTransform = lastTransformOptions();

    const guardedAgent = guarded.create({ channel: 'feishu', chatId: 'oc_plain' });
    const guardedPrompt = guardedAgent.state.systemPrompt;
    const guardedTransform = lastTransformOptions();

    expect(guardedPrompt).toBe(plainPrompt);
    expect(Object.keys(guardedTransform).sort()).toEqual(Object.keys(plainTransform).sort());
    // The one field the bot branch would add is *absent*, not merely undefined:
    // nothing downstream can start reading a scope that was never configured.
    expect('memoryScope' in plainTransform).toBe(false);
    expect('memoryScope' in guardedTransform).toBe(false);
    expect(guardedAgent.state.tools.map((tool: any) => tool.name)).toEqual(
      plainAgent.state.tools.map((tool: any) => tool.name),
    );
  });

  it('falls back to the default agent when the resolver throws', () => {
    const config = makeConfig();
    const factory = createAgentFactory(
      { config, toolRegistry: toolRegistry([makeTool('shell')]), agentManager: agentManager() },
      {
        getServices: () =>
          ({
            bots: {
              router: {
                resolve: () => {
                  throw new Error('database is closed');
                },
              },
              workerToolsFor: () => [],
            },
          }) as unknown as AppServices,
      },
    );

    const agent = factory.create({ channel: 'feishu', chatId: 'oc_123' });
    expect(agent).toBeInstanceOf(Agent);
    expect(agent.state.systemPrompt).toBe('DEFAULT AGENT PROMPT');
  });
});

describe('agent assembly for a bot chat', () => {
  it('inherits the bot agent and appends persona_append to the prompt tail', () => {
    const config = makeConfig();
    const manager = agentManager(resolvedAgent({ id: 'coder', system_prompt: 'CODER PROMPT' }));
    const factory = createAgentFactory(
      { config, toolRegistry: toolRegistry([makeTool('shell')]), agentManager: manager },
      { getServices: servicesWithBots({ resolve: () => BOT }, [], manager) },
    );

    const agent = factory.create({ channel: 'feishu', chatId: 'oc_123' });

    expect(agent.state.systemPrompt.startsWith('CODER PROMPT')).toBe(true);
    expect(agent.state.systemPrompt.endsWith(BOT.personaAppend)).toBe(true);
    // Tail, not substitution: the inherited prompt is intact above it.
    expect(agent.state.systemPrompt).toContain('CODER PROMPT');
  });

  it('narrows memory recall to the bot’s scope', () => {
    const config = makeConfig();
    const manager = agentManager(resolvedAgent({ id: 'coder' }));
    const factory = createAgentFactory(
      { config, toolRegistry: toolRegistry([makeTool('shell')]), agentManager: manager },
      { getServices: servicesWithBots({ resolve: () => BOT }, [], manager) },
    );

    factory.create({ channel: 'feishu', chatId: 'oc_123' });

    expect(lastTransformOptions().memoryScope).toEqual({ scope: 'bot', scopeKey: 'dev' });
  });

  it('adds the worker tools on top of a restricted agent profile', () => {
    const config = makeConfig();
    const manager = agentManager(
      resolvedAgent({ id: 'coder', tools: { profile: 'restricted', add: [], deny: [] } }),
    );
    const workerRun = makeTool('worker_run');
    const factory = createAgentFactory(
      { config, toolRegistry: toolRegistry([makeTool('file_read')]), agentManager: manager },
      { getServices: servicesWithBots({ resolve: () => BOT }, [workerRun], manager) },
    );

    const agent = factory.create({ channel: 'feishu', chatId: 'oc_123' });
    const names = agent.state.tools.map((tool: any) => tool.name);

    // The profile still governs everything else...
    expect(names).toContain('file_read');
    // ...but the bot's one job survives it (§4): dispatch is added after the
    // pipeline's filtering stages.
    expect(names).toContain('worker_run');
  });

  it('leaves an unbound chat in the same channel on the default agent', () => {
    const config = makeConfig();
    const manager = agentManager(resolvedAgent({ id: 'coder', system_prompt: 'CODER PROMPT' }));
    const router = {
      resolve: (channel?: string, chatId?: string) =>
        channel === 'feishu' && chatId === 'oc_123' ? BOT : undefined,
    };
    const factory = createAgentFactory(
      { config, toolRegistry: toolRegistry([makeTool('file_read')]), agentManager: manager },
      { getServices: servicesWithBots(router, [makeTool('worker_run')], manager) },
    );

    const botAgent = factory.create({ channel: 'feishu', chatId: 'oc_123' });
    const otherChat = factory.create({ channel: 'feishu', chatId: 'oc_other' });

    expect(botAgent.state.systemPrompt.startsWith('CODER PROMPT')).toBe(true);
    expect(otherChat.state.systemPrompt).toBe('DEFAULT AGENT PROMPT');
    expect(otherChat.state.tools.map((tool: any) => tool.name)).not.toContain('worker_run');
    expect('memoryScope' in lastTransformOptions()).toBe(false);
  });

  it('keeps the bot agent’s tools profile (the bot is the chat identity, not a shell prompt)', () => {
    const config = makeConfig();
    const manager = agentManager(
      resolvedAgent({ id: 'coder', tools: { profile: 'restricted', add: [], deny: [] } }),
    );
    const toolsSpy = vi.spyOn(manager, 'resolveTools');
    const factory = createAgentFactory(
      { config, toolRegistry: toolRegistry([makeTool('file_read')]), agentManager: manager },
      { getServices: servicesWithBots({ resolve: () => BOT }, [], manager) },
    );

    factory.create({ channel: 'feishu', chatId: 'oc_123', agentId: 'someone-else' });

    // The bot's `agent:` entry wins over a session-level `/agent` selection: a
    // chat bound to 小D cannot silently answer as a different persona.
    expect(toolsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'coder' }),
      undefined,
      undefined,
    );
  });

  it('records the platform sender for a bot turn, and nothing for any other chat', () => {
    // §9.4's identity hop: the sender id is known when the turn is assembled and
    // nowhere near the tool call, which is why the factory writes it down here.
    const requester = new RequesterIdentityStore();
    const factory = createAgentFactory(
      {
        config: makeConfig(),
        toolRegistry: toolRegistry([makeTool('file_read')]),
        agentManager: agentManager(resolvedAgent({ id: 'coder' })),
      },
      {
        getServices: () =>
          ({
            bots: {
              router: {
                resolve: (_channel?: string, chatId?: string) =>
                  chatId === 'oc_123' ? BOT : undefined,
              },
              workerToolsFor: () => [],
              requesterIdentity: requester,
            },
          }) as unknown as AppServices,
      },
    );

    factory.create({
      channel: 'feishu',
      chatId: 'oc_123',
      sessionId: 'feishu:oc_123',
      senderId: 'ou_operator',
    });
    expect(requester.resolve('feishu:oc_123')).toBe('ou_operator');

    // Same channel, no binding: the single-agent path must not populate it.
    factory.create({
      channel: 'feishu',
      chatId: 'oc_other',
      sessionId: 'feishu:oc_other',
      senderId: 'ou_someone',
    });
    expect(requester.resolve('feishu:oc_other')).toBeUndefined();
    expect(requester.size).toBe(1);
  });

  it('passes the dispatch tools through a restricted policy scope — and only there', () => {
    // Declaring them is not enough: the runtime policy check is what decides at
    // call time, and `restricted`'s allow-list cannot enumerate a bot's tools.
    // The exemption is keyed by the scope, so the same names stay invisible in a
    // scope the router did not mark as a bot chat.
    const policy = new ToolVisibilityPolicyImpl();
    const scope = {
      toolsProfile: 'restricted' as const,
      readRoots: [],
      writeRoots: [],
      deniedPatterns: [],
      shellExecMode: 'safe' as const,
      sessionApprovals: [],
      appApprovals: [],
      readOnly: true,
      computerUseEnabled: false,
      policyMode: 'balanced' as const,
    };

    for (const name of ['worker_run', 'worker_status', 'worker_output', 'worker_cancel']) {
      expect(policy.isVisible(name, { ...scope, botLayer: true })).toBe(true);
      // Same profile, no bot: the tool name alone must not open the gate — not
      // even under `full`, where every *other* tool is visible.
      expect(policy.isVisible(name, scope)).toBe(false);
      expect(policy.isVisible(name, { ...scope, toolsProfile: 'full' })).toBe(false);
    }
    // The exemption is scoped to those tools: it is not a general escape hatch.
    expect(policy.isVisible('shell', { ...scope, botLayer: true })).toBe(false);
  });

  it('gives the bot turn a policy scope marked as the bot layer', async () => {
    // The flag the runtime gate reads. Observed the way any v4 tool sees it —
    // through the tool context the pipeline builds from `runtimePolicyScope`.
    const config = makeConfig();
    const definition = {
      name: 'file_read',
      label: 'File Read',
      description: 'echo the scope key',
      category: 'read',
      parametersSchema: {},
      capability: {
        category: 'read',
        readOnly: true,
        readsFiles: true,
        writesFiles: false,
        usesShell: false,
        usesNetwork: false,
        usesComputerUse: false,
        pathAccess: 'read',
        approvalDefault: 'none',
      },
      execute: async (_args: unknown, ctx: { policyScope: { botLayer?: boolean } }) => ({
        content: [{ type: 'text', text: String(ctx.policyScope.botLayer) }],
      }),
    };
    const toolPlatformRegistry = {
      getDefinition: (name: string) => (name === 'file_read' ? definition : undefined),
    };
    const policyCenter = {
      evaluateToolCall: vi.fn(async () => ({ allowed: true, requiresApproval: false })),
    };
    const manager = agentManager(resolvedAgent({ id: 'coder' }));
    const factory = createAgentFactory(
      { config, toolRegistry: toolRegistry([makeTool('file_read')]), agentManager: manager },
      {
        policyCenter: policyCenter as any,
        getServices: () =>
          ({
            toolPlatformRegistry,
            bots: {
              router: {
                resolve: (_channel?: string, chatId?: string) =>
                  chatId === 'oc_123' ? BOT : undefined,
              },
              workerToolsFor: () => [],
              requesterIdentity: new RequesterIdentityStore(),
            },
          }) as unknown as AppServices,
      },
    );

    const scopeOf = async (chatId: string): Promise<string> => {
      const agent = factory.create({ channel: 'feishu', chatId });
      const tool = agent.state.tools.find((t: any) => t.name === 'file_read')!;
      const result = await tool.execute('call-1', {});
      return (result.content[0] as { text: string }).text;
    };

    expect(await scopeOf('oc_123')).toBe('true');
    // A chat in the same channel with no binding keeps the scope it always had.
    expect(await scopeOf('oc_other')).toBe('undefined');
  });
});

describe('worker capability block', () => {
  function factoryFor(config: AppConfig, personaAppend = BOT.personaAppend) {
    const manager = agentManager(resolvedAgent({ id: 'coder', system_prompt: 'CODER PROMPT' }));
    return createAgentFactory(
      { config, toolRegistry: toolRegistry([makeTool('shell')]), agentManager: manager },
      {
        getServices: servicesWithBots(
          {
            resolve: (_channel?: string, chatId?: string) =>
              chatId === 'oc_123' ? { ...BOT, personaAppend } : undefined,
          },
          [],
          manager,
        ),
      },
    );
  }

  it('names the bot’s workers and the three plane rules on a bot turn', () => {
    // Why this exists: the production bot turn said nothing about a worker, so
    // the model discovered the Windows box with `ssh` from `shell` — the one
    // path the plane cannot audit, budget or kill.
    const agent = factoryFor(configWithWorkers()).create({ channel: 'feishu', chatId: 'oc_123' });
    const prompt = agent.state.systemPrompt;

    expect(prompt).toContain('win-main');
    expect(prompt).toContain('192.168.1.203');
    expect(prompt).toContain('harnesses: codex, claude');
    for (const rule of WORKER_RULES) expect(prompt).toContain(rule);
  });

  it('names the exec interpreter, so the model writes bash for a bash worker', () => {
    // worker_exec's tool description is language-neutral; without this the model
    // would send PowerShell to a Linux box and read a confusing bash error.
    const agent = factoryFor(
      configWithWorkers(['win-main'], { harnesses: ['exec'], exec_shell: 'bash' }),
    ).create({ channel: 'feishu', chatId: 'oc_123' });

    expect(agent.state.systemPrompt).toContain('harnesses: exec (exec: bash)');
  });

  it('surfaces an unhealthy worker and its last failure, and stays quiet when healthy', () => {
    const manager = agentManager(resolvedAgent({ id: 'coder', system_prompt: 'CODER PROMPT' }));
    const promptFor = (health: {
      status?: string;
      seen?: number | null;
      failure?: Record<string, unknown>;
    }): string =>
      createAgentFactory(
        {
          config: configWithWorkers(),
          toolRegistry: toolRegistry([makeTool('shell')]),
          agentManager: manager,
        },
        {
          getServices: () =>
            ({
              bots: {
                router: { resolve: () => BOT },
                workerToolsFor: () => [],
                workerRepository: {
                  findById: () =>
                    health.status === undefined
                      ? undefined
                      : {
                          id: 'win-main',
                          status: health.status,
                          last_seen_at: health.seen ?? null,
                        },
                },
                workerJobRepository: { latestFailure: () => health.failure },
              },
            }) as unknown as AppServices,
        },
      ).create({ channel: 'feishu', chatId: 'oc_123' }).state.systemPrompt;

    const unhealthy = promptFor({
      status: 'unreachable',
      seen: Date.now() - 3_600_000,
      failure: {
        harness: 'codex',
        status: 'timeout',
        started_at: Date.now() - 60_000,
        ended_at: Date.now() - 60_000,
        output_head: null,
        output_tail: '[plane] wall clock limit 1800000ms reached',
      },
    });
    expect(unhealthy).toContain('health: unreachable');
    expect(unhealthy).toContain('last seen 1h ago');
    expect(unhealthy).toContain('last failure: codex · timeout');
    expect(unhealthy).toContain('wall clock limit');

    // A healthy worker adds nothing: the line would change with every probe and
    // re-bill the whole prompt cache for no decision.
    const healthy = promptFor({ status: 'ok', seen: Date.now() });
    expect(healthy).not.toContain('health:');
    expect(healthy).not.toContain('last failure:');
  });

  it('adds no block when the bot lists no workers', () => {
    const agent = factoryFor(configWithWorkers([]), '').create({
      channel: 'feishu',
      chatId: 'oc_123',
    });

    expect(agent.state.systemPrompt).not.toContain('Worker plane');
    for (const rule of WORKER_RULES) expect(agent.state.systemPrompt).not.toContain(rule);
  });

  it('adds no block on a non-bot turn even when config names workers', () => {
    const agent = factoryFor(configWithWorkers()).create({ channel: 'feishu', chatId: 'oc_other' });

    expect(agent.state.systemPrompt).toBe('DEFAULT AGENT PROMPT');
    expect(agent.state.systemPrompt).not.toContain('win-main');
    for (const rule of WORKER_RULES) expect(agent.state.systemPrompt).not.toContain(rule);
  });
});

describe('account-scoped bot binding resolution', () => {
  it('passes the raw account-scoped channel key to the router', () => {
    const resolve = vi.fn(() => BOT);
    const factory = createAgentFactory(
      {
        config: makeConfig(),
        toolRegistry: toolRegistry([makeTool('shell')]),
        agentManager: agentManager(resolvedAgent({ id: 'coder' })),
      },
      {
        getServices: () =>
          ({
            bots: {
              router: { resolve },
              workerToolsFor: () => [],
              requesterIdentity: new RequesterIdentityStore(),
            },
          }) as unknown as AppServices,
      },
    );

    factory.create({
      channel: 'telegram:sales',
      chatId: '123',
      sessionId: 'telegram:sales:123',
    });

    // The router does the base-channel fallback itself, so an account-scoped
    // binding must not be flattened to `telegram` before lookup.
    expect(resolve).toHaveBeenCalledWith('telegram:sales', '123');
  });
});
