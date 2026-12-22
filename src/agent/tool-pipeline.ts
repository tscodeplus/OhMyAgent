/**
 * Tool Pipeline
 *
 * Extracted from agent-factory.ts (Phase 8). Assembles the final tool list for
 * an Agent turn through a 6-stage pipeline:
 *
 *   1. Base tool resolution (registry or agent config)
 *   2. Cronjob tool injection
 *   3. Profile-based filtering + computer_use toggle
 *   4. Runtime policy adapter wrapping (AgentToolAdapterImpl)
 *   5. Channel extra tools appending
 *   6. Computer use tool wrapping
 *   7. Spawn agent tool wrapping
 *   8. Tool search assembly (deferred loading)
 *
 * Runs LAST in the Agent create() flow — after model resolution and skill
 * compilation — so all upstream decisions (profile, shell mode, policy scope)
 * are available.
 */

import type { Agent } from '@earendil-works/pi-agent-core';
import type { AppConfig, ToolRegistry, ApprovalGate, ToolProfileId } from '../app/types.js';
import type { ResolvedAgentConfig } from './config-types.js';
import type { AgentManager } from './agent-manager.js';
import { PROFILE_TOOLS } from './agent-manager.js';
import { STRICT_FORCED_CORE_TOOLS } from '../policy/tool-visibility.js';
import { isMcpToolVisible, toMcpVisibilityScope } from '../policy/mcp-visibility.js';
import { baseChannel } from '../channel/channel-accounts.js';
import type { McpVisibilityConfig } from '../policy/mcp-visibility.js';
import { matchesAnyToolPattern } from '../policy/tool-pattern.js';
import { isToolVisibleForIntent, type IntentDomain } from './intent.js';
import type { ToolExecutionContext } from '../tools/platform/tool-context.js';
import type { ComputerUseHost } from '../computer-use/computer-host.js';
import type { FeishuApprovalClient } from './agent-factory.js';
import type { PolicyCenter } from '../policy/policy-center.js';
import type { AgentPolicyScope } from '../policy/types.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import type { Logger } from 'pino';
import type { AppServices } from '../app/types.js';
import { AgentToolAdapterImpl } from '../tools/platform/agent-tool-adapter.js';
import { createCronjobTool } from '../cron/cronjob-tool.js';
import { createComputerUseTool } from '../tools/builtins/computer-use-tool.js';
import { createSpawnAgentToolDefinition } from '../tools/builtins/agents/spawn-definition.js';
import { generateId } from '../shared/ids.js';
import { loadConfig as loadToolSearchConfig, assembleTools } from '../tools/tool-search/index.js';

// ─── Profile helper ───

export function shellModeForProfile(_profile: ToolProfileId): 'full' | 'read-only' {
  // P3' redesign: profiles no longer derive a read-only shell mode. The
  // restricted profile simply has no shell tool at all; standard/full keep
  // the default exec mode. scope.readOnly remains available for callers that
  // disable shell explicitly.
  return 'full';
}

// ─── Types ───

/** Callback for creating child agents (spawn_agent tool). */
export type CreateChildAgent = (
  config: ResolvedAgentConfig,
  task: string,
  childOptions: {
    sessionId?: string;
    policyScope?: AgentPolicyScope;
    agentId?: string;
  },
) => Agent;

export interface ToolPipelineOptions {
  // ── Base tools ──
  explicitTools?: any[];
  toolRegistry: ToolRegistry;
  agentConfig?: ResolvedAgentConfig;
  agentManager?: AgentManager;

  // ── Config snapshot ──
  config: AppConfig;

  // ── Session context ──
  chatId?: string;
  channel?: string;
  sessionId?: string;
  runtimeAgentId?: string;
  /** WebUI project id (from the session row) for project-scope memory writes. */
  projectId?: string;

  // ── Resolved profile & policy (computed in agent-factory.ts) ──
  effectiveProfile: ToolProfileId;
  effectiveShellMode: 'full' | 'read-only';
  runtimePolicyScope: AgentPolicyScope;
  computerUseAllowed?: boolean;

  // ── P1: skill strict tool surface ──
  /** True when any active skill declares tools-surface strict */
  skillToolsStrict?: boolean;
  /** Union of active skills' allowedTools (used as the strict surface) */
  skillAllowedTools?: string[];
  /** Union of active skills' deniedTools (deny-first also in strict mode) */
  skillDeniedTools?: string[];

  // ── MCP ──
  /** `mcp.allow_servers` / `mcp.deny_servers`. Absent = pre-MCP behaviour. */
  mcpVisibility?: McpVisibilityConfig;
  /**
   * Tool names that must be declared up front regardless of deferral
   * (`exposure: 'direct'` MCP tools, §7). Merged into tool_search's
   * `forceVisible` set, which otherwise only holds channel extra tools.
   */
  alwaysVisibleTools?: string[];

  // ── P4: intent narrowing ──
  /** Detected per-turn intent domain; undefined = no narrowing */
  intentDomain?: IntentDomain;

  // ── Model metadata (for computer_use context + tool search) ──
  modelProvider?: string;
  modelId?: string;
  modelInput?: string[];
  /** Resolved context window size in tokens (0 if unknown). Used by tool search. */
  contextLength?: number;

  // ── Tool preselection ──
  /**
   * Judge-assisted shortlist for the current message (rank order). Already
   * recalled over a candidate superset by the callers that can await a judge;
   * Stage 8 intersects it with the deferred catalog it actually builds.
   */
  preselectedToolNames?: string[];

  // ── Channel extra tools ──
  extraTools?: any[];

  // ── Computer use ──
  computerUseHost?: ComputerUseHost;
  computerUseImageSender?: (image: { data: string; mimeType: string }) => Promise<string>;
  feishuClient?: FeishuApprovalClient;

  // ── Policy ──
  policyCenter?: PolicyCenter;
  approvalGate?: ApprovalGate;
  getServices?: () => AppServices | undefined;

  // ── Orchestrator ──
  orchestratorFactory?: () => Orchestrator | undefined;
  createChildAgent?: CreateChildAgent;

  // ── Cronjob ──
  cronServiceFactory?: () => any;
  agentName?: string;
  agentId?: string;
  computerUseAllowedFn?: () => boolean;

  // ── Logger ──
  logger?: Logger;
}

export interface ToolPipelineResult {
  tools: any[];
  toolSearchAssembly?: ReturnType<typeof assembleTools>;
}

// ─── Pipeline ───

/**
 * Assemble the final tool list for an Agent turn.
 *
 * Each stage mutates the `tools` array in order. Stages are extracted from
 * the monolithic `create()` method in agent-factory.ts.
 */
export function assembleAgentTools(opts: ToolPipelineOptions): ToolPipelineResult {
  // ── Stage 1: Base tool resolution ──
  let tools = opts.explicitTools ?? opts.toolRegistry.listAsAgentTools();

  if (opts.agentConfig && !opts.explicitTools) {
    // The policy scope is deliberately not passed here: Stage 3 applies the
    // computer_use gate, and resolveTools must keep its pre-existing surface.
    tools = opts.agentManager!.resolveTools(opts.agentConfig, undefined, opts.mcpVisibility);
  }

  // ── Stage 2: Cronjob tool ──
  tools = tools.filter((t: any) => t.name !== 'cronjob');
  const cronService = opts.cronServiceFactory?.();
  if (cronService && opts.chatId) {
    try {
      const cronTool = createCronjobTool({
        cronService,
        chatId: opts.chatId,
        channel: opts.channel ?? 'unknown',
        agentName: opts.agentName ?? opts.agentConfig?.name,
        agentId: opts.agentId,
        computerUseAllowed:
          opts.computerUseAllowedFn ?? (() => tools.some((t: any) => t.name === 'computer_use')),
      });
      tools = [...tools, cronTool];
    } catch {
      opts.logger?.debug('Cronjob tool creation failed — continuing without it');
    }
  }

  // ── Stage 3: Profile-based filtering ──
  // P1: skill strict mode REPLACES the profile baseline — the surface narrows
  // to (allowedTools − deniedTools) ∪ STRICT_FORCED_CORE_TOOLS.
  // `mcp.allow_servers` / `mcp.deny_servers` are evaluated in BOTH branches:
  // a skill's `allowed-tools: ['mcp__<server>__*']` may grant a tool the profile
  // hides, but it may never re-open a server the operator denied.
  const mcpScope = opts.mcpVisibility
    ? toMcpVisibilityScope(opts.effectiveProfile, opts.mcpVisibility)
    : undefined;
  const mcpAllows = (name: string): boolean =>
    mcpScope === undefined || isMcpToolVisible(name, mcpScope) !== false;

  if (opts.skillToolsStrict) {
    // Patterns, not a Set: a trailing `*` is a prefix match (§12.2). Deny-first
    // still wins, and non-wildcard patterns match exactly as they did before.
    const allowedPatterns = opts.skillAllowedTools ?? [];
    const deniedPatterns = opts.skillDeniedTools ?? [];
    tools = tools.filter(
      (t: any) =>
        STRICT_FORCED_CORE_TOOLS.has(t.name) ||
        (matchesAnyToolPattern(allowedPatterns, t.name) &&
          !matchesAnyToolPattern(deniedPatterns, t.name) &&
          mcpAllows(t.name)),
    );
  } else {
    const profileAllowedTools = PROFILE_TOOLS[opts.effectiveProfile] ?? PROFILE_TOOLS.standard;
    if (opts.effectiveProfile === 'full' || profileAllowedTools[0] === '*') {
      // 'full' is an empty allowlist (= everything visible) — skip the profile
      // allow-list, same as AgentManager.filterByProfile. But `full` may never
      // re-open a server the operator denied via `mcp.deny_servers`: keep the
      // everything-visible semantics while subtracting MCP denials with the
      // same deny-only predicate every other consumer uses (§12.3). Applied
      // also to explicitTools — the strict branch's mcpAllows() does the same.
      if (mcpScope !== undefined) {
        tools = tools.filter((t: any) => isMcpToolVisible(t.name, mcpScope) !== false);
      }
    } else if (!opts.explicitTools) {
      tools = tools.filter(
        (t: any) =>
          profileAllowedTools.includes(t.name) ||
          t.name === 'computer_use' ||
          (mcpScope !== undefined && isMcpToolVisible(t.name, mcpScope) === true),
      );
    }
  }

  if (opts.computerUseAllowed === false) {
    tools = tools.filter((t: any) => t.name !== 'computer_use');
  }

  // ── Stage 3.5: Remove spawn tools when spawn is disabled on this agent ──
  // Placed AFTER profile filtering so even advanced-profile agents must have
  // spawn.enabled explicitly set to true (P0: spawn.enabled gate).
  // Both spawn_agent and plan_and_spawn create child agents — gate them together.
  //
  // `orchestrator.enabled: false` is the global kill switch, and the only hard one:
  // team mode merely supplies the DEFAULT for agents that declare no `spawn` block,
  // so an agent with `spawn: { enabled: true }` still spawned with it off. The
  // settings toggle was inert before this.
  const spawnGloballyDisabled = opts.config.orchestrator?.enabled === false;
  const spawnEnabled = !spawnGloballyDisabled && (opts.agentConfig?.spawn?.enabled ?? false);
  if (!spawnEnabled) {
    tools = tools.filter((t: any) => t.name !== 'spawn_agent' && t.name !== 'plan_and_spawn');
  }

  // ── Stage 4: Runtime policy adapter wrapping ──
  const runtimeToolPlatformRegistry = opts.getServices?.()?.toolPlatformRegistry;
  const bridgeRegistry = opts.getServices?.()?.desktopBridgeRegistry;
  if (runtimeToolPlatformRegistry && opts.policyCenter) {
    const runtimeAdapter = new AgentToolAdapterImpl({
      policyCenter: opts.policyCenter,
      getServices: opts.getServices,
      getContextOverrides: () => {
        const overrides: Partial<ToolExecutionContext> = {
          sessionId: opts.sessionId,
          agentId: opts.runtimeAgentId,
          channel: opts.channel,
          chatId: opts.chatId,
          projectId: opts.projectId,
          policyScope: opts.runtimePolicyScope,
          // Invariant: when approvalGate is configured, agent-factory installs
          // a beforeToolCall hook that agent-loop runs UNCONDITIONALLY before
          // every tool.execute() — non-blocking returns imply the policy gate
          // allowed the call (directly or after user approval). Tools may
          // therefore skip their redundant internal approval checks.
          approvalAlreadyHandled: Boolean(opts.approvalGate),
        };

        // Inject desktop bridge if one is registered for this session
        if (bridgeRegistry && opts.sessionId && bridgeRegistry.hasBridge(opts.sessionId)) {
          overrides.desktopBridge = {
            callTool: (tool: string, args: unknown, timeoutMs: number, signal?: AbortSignal) =>
              bridgeRegistry.callTool(opts.sessionId!, tool, args, timeoutMs, signal),
          };
        }

        return overrides;
      },
    });
    tools = tools.map((tool: any) => {
      const def = runtimeToolPlatformRegistry.getDefinition(tool.name);
      return def ? runtimeAdapter.toAgentTool(def) : tool;
    });
  }

  // ── Stage 5: Channel extra tools ──
  // Must run AFTER all filtering so these tools are never removed.
  if (opts.extraTools && opts.extraTools.length > 0) {
    tools = [...tools, ...opts.extraTools];
  }

  // ── Stage 6: Computer use tool wrapping ──
  if (opts.computerUseHost && tools.some((t: any) => t.name === 'computer_use')) {
    const modelInput = Array.isArray(opts.modelInput) ? opts.modelInput : ['text'];

    const sendComputerUseImage =
      opts.computerUseImageSender ??
      (baseChannel(opts.channel) === 'feishu' &&
      opts.chatId &&
      opts.feishuClient?.uploadImage &&
      opts.feishuClient?.sendMessage
        ? async (image: { data: string; mimeType: string }) => {
            const buffer = Buffer.from(image.data, 'base64');
            const { imageKey } = await opts.feishuClient!.uploadImage!(buffer, 'message');
            await opts.feishuClient!.sendMessage!({
              receive_id: opts.chatId!,
              receive_id_type: 'chat_id',
              msg_type: 'image',
              content: JSON.stringify({ image_key: imageKey }),
              uuid: generateId(),
            });
            return `Sent to Feishu as image ${imageKey}`;
          }
        : undefined);

    tools = tools.map((tool: any) =>
      tool.name === 'computer_use'
        ? createComputerUseTool(
            opts.computerUseHost!,
            () => ({
              sessionPath: opts.sessionId,
              agentId: opts.runtimeAgentId,
              accessMode: opts.effectiveShellMode === 'read-only' ? 'read-only' : 'operate',
              model: {
                provider: opts.modelProvider ?? '',
                id: opts.modelId ?? '',
                input: modelInput as ('text' | 'image' | 'audio')[],
              },
              // Agent-level device pin: tool calls without a `device` use it.
              deviceId: opts.agentConfig?.computer_use_device,
            }),
            {
              sendImage: sendComputerUseImage,
              policyCenter: opts.policyCenter,
              policyScope: {
                ...opts.runtimePolicyScope,
                computerUseEnabled:
                  opts.runtimePolicyScope.computerUseEnabled && opts.computerUseAllowed !== false,
              },
              // Same invariant as Stage 4: the beforeToolCall hook (installed iff
              // approvalGate is set) gates every computer_use execution.
              approvalAlreadyHandled: Boolean(opts.approvalGate),
              logger: opts.logger,
            },
          )
        : tool,
    );
  }

  // ── Stage 7: Spawn agent tool wrapping ──
  const orchestrator = opts.orchestratorFactory?.();
  if (
    spawnEnabled &&
    orchestrator &&
    opts.agentManager &&
    opts.logger &&
    tools.some((t: any) => t.name === 'spawn_agent')
  ) {
    // P0: maxParallel unified — reads from resolved agent config first,
    // falls back to global smart_agent_team.max_children.
    const maxParallel =
      opts.agentConfig?.spawn?.max_parallel ?? opts.config.smart_agent_team?.max_children ?? 4;
    const spawnDef = createSpawnAgentToolDefinition({
      agentManager: opts.agentManager,
      logger: opts.logger,
      orchestrator,
      maxParallel,
      // P1 M5: child timeout + abort settle grace from config
      childTimeoutMs: (opts.config.smart_agent_team?.child_timeout_sec ?? 1800) * 1000,
      childSettleTimeoutMs: opts.config.smart_agent_team?.child_settle_timeout_ms ?? 15_000,
      createAgent: (config, task, childOptions) => {
        if (!opts.createChildAgent) {
          throw new Error('createChildAgent callback is required for spawn_agent');
        }
        return opts.createChildAgent(config, task, {
          sessionId: childOptions?.sessionId,
          policyScope: childOptions?.policyScope,
          agentId: childOptions?.agentId,
        });
      },
    });
    const spawnAdapter = new AgentToolAdapterImpl({
      policyCenter: opts.policyCenter,
      getServices: opts.getServices,
      getContextOverrides: () => ({
        sessionId: opts.sessionId,
        agentId: opts.runtimeAgentId,
        policyScope: opts.runtimePolicyScope,
        // Same invariant as Stage 4 (see comment there).
        approvalAlreadyHandled: Boolean(opts.approvalGate),
      }),
    });
    tools = tools.map((tool: any) =>
      tool.name === 'spawn_agent' ? spawnAdapter.toAgentTool(spawnDef) : tool,
    );
  }

  // ── Stage 8: Tool search assembly ──
  // Runs LAST so the deferred catalog references the final policy-wrapped tools.
  let toolSearchAssembly: ReturnType<typeof assembleTools> | undefined;
  try {
    const tsConfig = loadToolSearchConfig(opts.config);

    if (tsConfig.enabled !== 'off') {
      const contextLength = opts.contextLength ?? 0;
      // ── P4 intent narrowing (review 2026-12-07, option A) ──
      // Applied HERE, on the final wrapped array: when the message maps to an
      // intent domain, the direct surface keeps only domain-relevant tools.
      // Narrowed-out tools are NOT deleted — they are handed to the
      // tool_search assembly as forced-deferred, so the model-facing surface
      // narrows while tool_search still discovers and unlocks them (a
      // keyword-misclassified turn recovers instead of dead-ending with
      // index-vs-search 0-matches). Skipped when skill strict mode owns the
      // surface or explicitTools were provided (explicit surface decisions).
      let intentNarrowedOut: any[] | undefined;
      if (
        opts.intentDomain &&
        !opts.skillToolsStrict &&
        !opts.explicitTools &&
        (opts.config.tools.intentNarrowing ?? 'auto') !== 'off'
      ) {
        const before = tools.length;
        const kept: typeof tools = [];
        const narrowed: typeof tools = [];
        for (const t of tools) {
          if (isToolVisibleForIntent(String(t.name), opts.intentDomain)) kept.push(t);
          else narrowed.push(t);
        }
        tools = kept;
        if (narrowed.length > 0) intentNarrowedOut = narrowed;
        opts.logger?.debug(
          { domain: opts.intentDomain, before, after: tools.length, narrowed: narrowed.length },
          'intent narrowing applied',
        );
      }
      // `exposure: 'direct'` MCP tools must be declared up front; absent/empty
      // entries leave `forceVisible` undefined, exactly as before.
      const forceVisibleNames = [
        ...(opts.extraTools ?? []).map((t: any) => String(t.name)),
        ...(opts.alwaysVisibleTools ?? []),
      ];
      const forceVisible = forceVisibleNames.length > 0 ? new Set(forceVisibleNames) : undefined;
      toolSearchAssembly = assembleTools(
        tools,
        tsConfig,
        contextLength,
        forceVisible,
        opts.preselectedToolNames,
        intentNarrowedOut,
      );

      opts.logger?.debug(
        {
          activated: toolSearchAssembly.activated,
          deferredCount: toolSearchAssembly.deferredCount,
          deferredTokens: toolSearchAssembly.deferredTokens,
          preselected: toolSearchAssembly.preselectedTools,
        },
        'tool_search assembly',
      );

      if (toolSearchAssembly.activated) {
        opts.logger?.info(
          {
            deferred: toolSearchAssembly.deferredCount,
            deferredTokens: toolSearchAssembly.deferredTokens,
            threshold: toolSearchAssembly.thresholdTokens,
          },
          'tool_search activated',
        );
      }

      tools = toolSearchAssembly.tools;
    }
  } catch (err) {
    opts.logger?.warn({ err }, 'tool_search assembly failed, continuing without tool search');
  }

  return { tools, toolSearchAssembly };
}
