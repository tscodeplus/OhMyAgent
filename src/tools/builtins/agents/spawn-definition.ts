// ---------------------------------------------------------------------------
// v4 ToolDefinition wrapper for the spawn_agent tool
// ---------------------------------------------------------------------------

import type { ToolDefinition } from '../../platform/tool-definition.js';
import type { ToolCapabilityDescriptor } from '../../platform/tool-capabilities.js';
import type { ToolExecutionContext } from '../../platform/tool-context.js';
import type { ToolExecutionResult } from '../../platform/tool-result.js';
import { textResult, errorResult } from '../../platform/tool-result.js';
import { createSpawnAgentTool, type SpawnAgentDeps } from '../spawn-agent-tool.js';
import { waitForIdleWithTimeout } from '../../../shared/with-timeout.js';
import {
  DEFAULT_CHILD_SETTLE_TIMEOUT_MS,
  DEFAULT_CHILD_TIMEOUT_MS,
  formatTimeoutLabel,
  resolveChildTimeoutMs,
} from '../../../shared/child-timeout.js';
import { startProgressHeartbeat } from '../../../shared/progress-heartbeat.js';
import { toolUpdateFromProgress } from '../../platform/tool-progress.js';

export const spawnAgentToolCapability: ToolCapabilityDescriptor = {
  category: 'agent',
  readOnly: false,
  readsFiles: false,
  writesFiles: false,
  usesShell: false,
  usesNetwork: false,
  usesComputerUse: false,
  pathAccess: 'none',
  approvalDefault: 'mutating',
};

export function createSpawnAgentToolDefinition(deps: SpawnAgentDeps): ToolDefinition {
  const legacyTool = createSpawnAgentTool(deps);

  return {
    name: legacyTool.name,
    label: legacyTool.label,
    description: legacyTool.description,
    category: 'agent',
    parametersSchema: legacyTool.parameters,
    capability: spawnAgentToolCapability,
    execute: async (args, ctx) => {
      // v4 Phase 5: Orchestrator path — triggered when orchestrator is injected
      if (deps.orchestrator) {
        return executeViaOrchestrator(
          deps as SpawnAgentDeps & { orchestrator: NonNullable<SpawnAgentDeps['orchestrator']> },
          args as any,
          ctx,
        );
      }

      // Legacy path: existing code unchanged (progress + abort are forwarded so
      // a long child run behaves the same on both paths).
      const result = await legacyTool.execute(
        '' as any,
        args as any,
        ctx.signal,
        toolUpdateFromProgress(ctx.onProgress),
      );
      return {
        content: (result.content ?? []) as any,
        isError: !result.content?.length,
        metadata: result.details as Record<string, unknown> | undefined,
      };
    },
  };
}

/**
 * v4 Phase 5: Execute a spawn_agent call via the Orchestrator.
 * Creates a proper child AgentRun with inherited policy scope and lifecycle tracking.
 */
async function executeViaOrchestrator(
  deps: SpawnAgentDeps & { orchestrator: NonNullable<SpawnAgentDeps['orchestrator']> },
  args: {
    persona?: string;
    task: string;
    toolsProfile?: string;
    readOnly?: boolean;
    timeoutSec?: number;
  },
  ctx: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const parentAgentId = ctx.agentId ?? deps.getParentContext?.()?.agentId ?? 'default';
  const sessionId = ctx.sessionId ?? deps.getParentContext?.()?.sessionId ?? 'default';

  // Resolve persona BEFORE creating AgentRun — avoids orphaned stopped records
  const persona = args.persona || parentAgentId;
  const currentConfig = deps.agentManager.get(persona);
  if (!currentConfig) {
    const available = deps.agentManager
      .list()
      .map((a) => a.id)
      .join(', ');
    return errorResult(`Agent "${persona}" not found. Available agents: ${available}`);
  }

  // Build child scope request from tool args
  const requestedScope = {
    requestedToolsProfile: args.toolsProfile as any,
    requestedReadOnly: args.readOnly ?? false,
  };

  // Call orchestrator to spawn the child agent
  const childRun = await deps.orchestrator.spawnChildAgent({
    parentAgentId,
    sessionId,
    prompt: args.task,
    requestedScope,
  });

  const subConfig = { ...currentConfig };
  // Apply child scope toolsProfile to the sub-agent config
  if (childRun.scope.toolsProfile && subConfig.tools) {
    subConfig.tools = { ...subConfig.tools, profile: childRun.scope.toolsProfile };
  }

  const subAgent = deps.createAgent(subConfig, args.task, {
    sessionId,
    agentId: childRun.agentId,
    policyScope: childRun.scope,
  });

  // Verify the AgentRun exists (thrown if not found)
  deps.orchestrator.getAgentRun(childRun.agentId);

  // F4: Register managed runtime for real abort support
  deps.orchestrator.registerRuntime({
    agentId: childRun.agentId,
    sessionId,
    abort: () => subAgent.abort(),
    waitForIdle: () => subAgent.waitForIdle(),
  });

  const timeoutMs = resolveChildTimeoutMs(
    args.timeoutSec,
    deps.childTimeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS,
  );
  const settleTimeoutMs = deps.childSettleTimeoutMs ?? DEFAULT_CHILD_SETTLE_TIMEOUT_MS;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  // Keep the parent turn's watchdog alive while the child works — a child run
  // produces no parent-visible events, and the watchdog kills the turn (and
  // with it this child) after `agent.turn_timeout_sec` of silence.
  const heartbeat = startProgressHeartbeat(
    ctx.onProgress,
    (elapsedMs) =>
      `子任务运行中… 已用时 ${Math.round(elapsedMs / 1000)}s` +
      ` / ${timeoutMs > 0 ? formatTimeoutLabel(timeoutMs) : '无超时'}`,
  );

  // /stop (or the parent watchdog) must reach the child instead of leaving it
  // running invisibly after the parent turn is gone.
  if (ctx.signal?.aborted) {
    heartbeat.stop();
    await deps.orchestrator.finishAgent(childRun.agentId, 'failed', 'aborted');
    deps.orchestrator.unregisterRuntime(childRun.agentId);
    return errorResult('Child agent cancelled: parent turn was aborted.');
  }
  const onParentAbort = () => subAgent.abort();
  ctx.signal?.addEventListener('abort', onParentAbort, { once: true });
  // The signal may have aborted while the child run was being registered —
  // a listener added after the fact would never fire.
  if (ctx.signal?.aborted) onParentAbort();

  try {
    const runPromise = (async (): Promise<'completed'> => {
      await subAgent.prompt(args.task);
      await subAgent.waitForIdle();
      return 'completed';
    })();

    // timeoutMs === 0 = no cap: wait for the child (heartbeats keep the turn).
    const timeoutPromise =
      timeoutMs > 0
        ? new Promise<'timeout'>((resolve) => {
            timeoutTimer = setTimeout(() => resolve('timeout'), timeoutMs);
          })
        : undefined;
    const raceResult: 'completed' | 'timeout' = await (timeoutPromise
      ? Promise.race([runPromise, timeoutPromise])
      : runPromise);
    if (raceResult === 'timeout') {
      subAgent.abort();
      // P1 M5: bounded settle — a child stuck in a hung tool never
      // unwinds; abandon the wait after the grace period instead of
      // hanging the parent agent's turn forever.
      const settled = await waitForIdleWithTimeout(() => subAgent.waitForIdle(), settleTimeoutMs);
      if (!settled) {
        deps.logger.warn(
          { agentId: childRun.agentId, sessionId, settleTimeoutMs },
          'Child agent did not settle within grace period after abort — abandoning wait (child may be stuck in a hung tool)',
        );
      }
      await deps.orchestrator.finishAgent(childRun.agentId, 'failed', 'timeout');
      return errorResult(
        `Child agent timed out after ${formatTimeoutLabel(timeoutMs)} (aborted). ` +
          'Pass a larger `timeoutSec` for slow work, or raise ' +
          'smart_agent_team.child_timeout_sec for the default.',
      );
    }

    // Extract summary from sub-agent state
    const messages = (subAgent.state as any)?.messages ?? [];
    const lastAssistant = [...messages].reverse().find((m: any) => m.role === 'assistant');
    const rawContent = lastAssistant?.content;
    let summary: string;
    if (typeof rawContent === 'string') {
      summary = rawContent.slice(0, 500);
    } else if (Array.isArray(rawContent)) {
      summary = rawContent
        .filter((c: any) => c.type === 'text')
        .map((c: any) => c.text)
        .join('\n')
        .slice(0, 500);
    } else {
      summary = '(no output)';
    }

    await deps.orchestrator.finishAgent(childRun.agentId, 'completed', summary);

    return textResult(`[Child agent ${childRun.agentId} completed]\n\n${summary}`);
  } catch (err: any) {
    await deps.orchestrator.finishAgent(childRun.agentId, 'failed', err.message);
    return errorResult(`Child agent failed: ${err.message}`);
  } finally {
    heartbeat.stop();
    ctx.signal?.removeEventListener('abort', onParentAbort);
    // Cancel the timeout timer (if still armed) so a fast/failed child doesn't
    // keep the event loop alive for the full timeout.
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    // F4: Ensure runtime is unregistered even if error handling was skipped
    deps.orchestrator.unregisterRuntime(childRun.agentId);
  }
}
