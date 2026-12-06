/**
 * `orchestrator.enabled` is the global spawn kill switch.
 *
 * It was saved, displayed in the 编排 settings block and read by nothing. The
 * only gates that existed were per-agent (`spawn.enabled`) and `smart_agent_team`
 * — and team mode merely supplies the DEFAULT for agents that declare no `spawn`
 * block, so an agent with `spawn: { enabled: true }` kept spawning with the global
 * switch off. Both spawn tools build child agents, so they must be gated
 * together, and the tool-search catalog has to agree (a tool the model can find
 * but never call is a wasted search).
 */

import { describe, it, expect } from 'vitest';
import { AgentManager } from '../../src/agent/agent-manager.js';
import { assembleAgentTools } from '../../src/agent/tool-pipeline.js';
import { DEFAULT_POLICY_SCOPE } from '../../src/policy/types.js';
import type { AppConfig, ToolRegistry } from '../../src/app/types.js';

function makeTool(name: string) {
  return {
    name,
    label: name,
    description: `Tool ${name}`,
    parameters: {},
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: null }),
  };
}

function makeRegistry(tools: ReturnType<typeof makeTool>[]): ToolRegistry {
  return {
    register: () => {},
    get: (name: string) => tools.find((t) => t.name === name),
    list: () => tools,
    listAsAgentTools: () => tools,
    has: (name: string) => tools.some((t) => t.name === name),
    unregister: () => {},
    names: () => tools.map((t) => t.name),
  } as unknown as ToolRegistry;
}

function makeConfig(orchestratorEnabled: boolean): AppConfig {
  return {
    piAi: { provider: 'deepseek', model: 'deepseek-chat', apiKey: 'test-key' },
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
    memory: {
      autoRecall: false,
      autoRecallFrequency: 'first',
      autoCapture: false,
      recallTopK: 3,
      captureMaxChars: 500,
      summarizeInterval: 20,
      outputLanguage: 'Auto',
    },
    fallbackModels: [],
    rateLimit: { webhookMaxRequests: 100, webhookWindowMs: 60_000 },
    toolSearch: { enabled: 'off', thresholdPct: 80, searchDefaultLimit: 10, maxSearchLimit: 100 },
    smart_agent_team: { enabled: false, max_children: 4 },
    orchestrator: {
      enabled: orchestratorEnabled,
      maxChildAgents: 4,
      allowGrandchildren: false,
      inheritApprovals: true,
      inheritAppApprovals: true,
    },
  } as unknown as AppConfig;
}

const TOOLS = ['read', 'spawn_agent', 'plan_and_spawn'].map(makeTool);

/** Names on the surface for one config + per-agent spawn setting. */
function surface(config: AppConfig, agentSpawnEnabled: boolean): string[] {
  const registry = makeRegistry(TOOLS);
  // Stage 1 reads the per-agent resolved tool list from the manager; give it one
  // agent whose profile is 'full' so nothing is filtered before the spawn gate.
  const agentManager = new AgentManager(
    config,
    [{ id: 'a', name: 'A', tools: { profile: 'full' } }],
    registry,
  );
  const { tools } = assembleAgentTools({
    toolRegistry: registry,
    agentManager,
    config,
    effectiveProfile: 'full',
    effectiveShellMode: 'full',
    runtimePolicyScope: { ...DEFAULT_POLICY_SCOPE, toolsProfile: 'full' },
    agentConfig: {
      tools: { profile: 'full', add: [], deny: [] },
      spawn: { enabled: agentSpawnEnabled },
    } as never,
  });
  return tools.map((t: { name: string }) => t.name);
}

describe('global spawn gate (orchestrator.enabled)', () => {
  it('keeps both spawn tools when the switch is on and the agent allows spawn', () => {
    expect(surface(makeConfig(true), true)).toEqual(['read', 'spawn_agent', 'plan_and_spawn']);
  });

  it('removes both spawn tools when the agent allows spawn but the switch is off', () => {
    // The case that made the switch inert: a per-agent opt-in outranked it.
    expect(surface(makeConfig(false), true)).toEqual(['read']);
  });

  it('still honours the per-agent opt-out with the switch on', () => {
    expect(surface(makeConfig(true), false)).toEqual(['read']);
  });
});
