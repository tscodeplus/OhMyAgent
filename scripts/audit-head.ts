/**
 * One-off head-size audit (review 2026-12-07 follow-up): measures what a
 * provider prefix-caches — the assembled system prompt (per PromptManager
 * layer) and the tool declaration block — with the REAL config, the REAL V4
 * tool definitions and the REAL prompt layers. Lazy dependencies are stubbed:
 * only definition CONSTRUCTION runs, never execution.
 *   npx tsx scripts/audit-head.ts
 */
import path from 'node:path';
import { loadConfig } from '../src/app/config.js';
import { PromptManager } from '../src/prompt/prompt-manager.js';
import { createToolRegistry, ToolRegistryImpl } from '../src/tools/index.js';
import { ToolPlatformRegistryImpl } from '../src/tools/platform/registry.js';
import { AgentToolAdapterImpl } from '../src/tools/platform/agent-tool-adapter.js';
import { createDefaultMemoryFilter } from '../src/tools/builtins/memory-store-tool.js';
import { registerV4ToolDefinitions } from '../src/app/composers/tool-services.js';
import { SkillRegistry } from '../src/skills/skill-registry.js';
import { estimateTokensForText } from '../src/shared/token-estimate.js';
import type { AgentTool } from '../src/pi-mono/agent/types.js';

const est = (t: string): number => Math.ceil(estimateTokensForText(t));

async function main(): Promise<void> {
  const config = loadConfig();

  // ── Real V4 tool pipeline, lazy deps stubbed ──
  const legacyRegistry = createToolRegistry();
  const policyCenter = {
    isToolAllowed: () => true,
    listToolPolicies: () => [],
    describeToolPolicy: () => undefined,
  } as never;
  const servicesRef = { current: undefined };
  const agentToolAdapter = new AgentToolAdapterImpl({
    policyCenter,
    getServices: () => servicesRef.current as never,
  });
  const platformRegistry = new ToolPlatformRegistryImpl(legacyRegistry as never, agentToolAdapter);
  const registry = legacyRegistry as unknown as ToolRegistryImpl;
  void registry;
  registerV4ToolDefinitions({
    config,
    logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
    tools: {
      registry: legacyRegistry,
      toolPlatformRegistry: platformRegistry,
      memoryFilter: createDefaultMemoryFilter(),
    } as never,
    memory: {} as never,
    policyCenter,
    agentManager: undefined as never,
    agentFactory: undefined as never,
    orchestrator: undefined as never,
  } as never);

  const tools: AgentTool[] = platformRegistry.listAgentTools();
  const declarations = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  const declarationsJson = JSON.stringify(declarations);

  // ── Real prompt layers, real tools catalog + real skills catalog ──
  let availableSkills:
    Array<{ id: string; name: string; description: string; path: string }> | undefined;
  try {
    const skillRegistry = new SkillRegistry();
    await skillRegistry.load(path.resolve('skills'));
    availableSkills = skillRegistry.getSkills().map((s) => ({
      id: s.manifest.id,
      name: s.manifest.name,
      description: s.manifest.description,
      path: `skills/${s.manifest.id}/SKILL.md`,
    }));
  } catch {
    availableSkills = undefined;
  }
  const availableTools = tools.map((t) => {
    const firstLine = (t.description ?? '').split('\n')[0] ?? '';
    const snippet = `${t.label ?? t.name}: ${firstLine.slice(0, 120)}`;
    return { name: String(t.name), snippet: snippet.slice(0, 120) };
  });

  const promptManager = new PromptManager({ uiLanguage: config.uiLanguage ?? 'zh-CN' });
  const assembly = promptManager.assemble({
    uiLanguage: config.uiLanguage ?? 'zh-CN',
    channel: 'feishu',
    isTeamMode: false,
    includeCatalogs: config.tools.systemPromptCatalogs !== false,
    responseLanguage: 'Simplified Chinese',
    availableSkills: availableSkills && availableSkills.length > 0 ? availableSkills : undefined,
    availableTools: availableTools.length > 0 ? availableTools : undefined,
  } as never);
  const systemPrompt: string = assembly.systemPrompt;

  console.log('=== HEAD TOTAL (what the provider prefix-caches) ===');
  console.log(
    `system prompt ${String(systemPrompt.length).padStart(7)} chars ${String(est(systemPrompt)).padStart(6)} est-tokens`,
  );
  console.log(
    `declarations  ${String(declarationsJson.length).padStart(7)} chars ${String(est(declarationsJson)).padStart(6)} est-tokens`,
  );
  console.log(
    `HEAD TOTAL    ${String(systemPrompt.length + declarationsJson.length).padStart(7)} chars ${String(est(systemPrompt) + est(declarationsJson)).padStart(6)} est-tokens`,
  );
  console.log(
    `tools: ${tools.length} total, ${tools.filter((t) => (t as { deferred?: boolean }).deferred).length} deferred`,
  );

  console.log('\n=== PROMPT LAYERS (assemble() layers, largest first) ===');
  for (const l of [...assembly.layers].sort((a, b) => est(b.content) - est(a.content))) {
    console.log(
      `${l.name.padEnd(34)} volatile=${String(l.volatile).padEnd(5)} ${String(l.content.length).padStart(7)} chars ${String(est(l.content)).padStart(6)} est-tokens`,
    );
  }

  console.log('\n=== TOOL DECLARATIONS (largest first, top 15) ===');
  const perTool = tools
    .map((t) => {
      const json = JSON.stringify({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      });
      return { name: String(t.name), tokens: est(json) };
    })
    .sort((a, b) => b.tokens - a.tokens);
  for (const t of perTool.slice(0, 15)) {
    console.log(`${t.name.padEnd(30)} ${String(t.tokens).padStart(6)} est-tokens`);
  }
  console.log(
    `declarations sum: ${perTool.reduce((s, t) => s + t.tokens, 0)} est-tokens over ${tools.length} tools`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
