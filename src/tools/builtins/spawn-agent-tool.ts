import { Type } from 'typebox';
import { generateId } from '../../shared/ids.js';
import { waitForIdleWithTimeout } from '../../shared/with-timeout.js';
import {
  DEFAULT_CHILD_SETTLE_TIMEOUT_MS,
  DEFAULT_CHILD_TIMEOUT_MS,
  formatTimeoutLabel,
  resolveChildTimeoutMs,
} from '../../shared/child-timeout.js';
import { startProgressHeartbeat } from '../../shared/progress-heartbeat.js';
import { progressFromToolUpdate } from '../platform/tool-progress.js';
import type { AgentManager } from '../../agent/agent-manager.js';
import type { ResolvedAgentConfig } from '../../agent/config-types.js';
import type { Agent } from '../../pi-mono/agent/agent.js';
import type { AgentTool, AgentToolUpdateCallback } from '../../pi-mono/agent/types.js';
import type { Logger } from 'pino';
import type { AgentPolicyScope } from '../../policy/types.js';

export interface SpawnAgentDeps {
  agentManager: AgentManager;
  logger: Logger;
  // Factory to create an Agent instance from a ResolvedAgentConfig
  createAgent: (
    config: ResolvedAgentConfig,
    task: string,
    options?: { sessionId?: string; agentId?: string; policyScope?: AgentPolicyScope },
  ) => Agent;
  // Optional context provider — set up at bootstrap to inject the parent agent's session/agent id
  getParentContext?: () => { sessionId: string; agentId: string } | undefined;
  // v4 Phase 5: Orchestrator for child agent lifecycle management
  orchestrator?: import('../../orchestrator/orchestrator.js').Orchestrator;
  // P0: Maximum concurrent sub-agents (default 4). Injected from resolved config.
  maxParallel?: number;
  // P1 M5: Wall-clock cap for a single child agent, in ms. Injected from
  // config (smart_agent_team.child_timeout_sec). A per-call `timeoutSec`
  // parameter overrides it (0 = no cap).
  childTimeoutMs?: number;
  // P1 M5: Grace period (ms) to wait for an aborted child to unwind before
  // abandoning the wait — a child stuck in a hung tool must not hang the
  // parent agent's turn. Injected from smart_agent_team.child_settle_timeout_ms.
  childSettleTimeoutMs?: number;
}

// Track active sub-agents per parent session for parallel limit enforcement
const activeSubAgents = new Map<string, Set<string>>();
// P0: MAX_PARALLEL is now injected via SpawnAgentDeps.maxParallel.
// This default only applies when no explicit value is provided.
const DEFAULT_MAX_PARALLEL = 4;

/** @deprecated Use `createSpawnAgentToolDefinition` from `./agents/spawn-definition.js` instead. */
export function createSpawnAgentTool(deps: SpawnAgentDeps): AgentTool<any> {
  const defaultTimeoutMs = deps.childTimeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS;

  return {
    name: 'spawn_agent',
    label: 'Spawn Agent',
    description:
      'Create a sub-agent for independent task execution. Use for research or complex multi-step operations.',
    parameters: Type.Object({
      task: Type.String({
        description: 'task description for the sub-agent. Be specific and self-contained.',
      }),
      persona: Type.Optional(
        Type.String({
          description:
            'agent ID to use as the sub-agent persona. Must match an existing agent configuration(e.g. "default", "coder", "designer"). If omitted, inherits current agent. Do NOT invent persona names — only use IDs from the agent list.',
        }),
      ),
      timeoutSec: Type.Optional(
        Type.Number({
          description: `Wall-clock cap for this child agent in seconds (default ${Math.round(defaultTimeoutMs / 1000)}, configured by smart_agent_team.child_timeout_sec). Raise it for slow work (web research, downloads, multi-step builds); 0 disables the cap. A child that hits the cap is aborted and its partial result is returned.`,
          minimum: 0,
        }),
      ),
    }),
    execute: async (
      _toolCallId: string,
      params: unknown,
      signal?: AbortSignal,
      onUpdate?: AgentToolUpdateCallback,
    ) => {
      const { task, persona, timeoutSec } = params as {
        task: string;
        persona?: string;
        timeoutSec?: number;
      };
      const onProgress = progressFromToolUpdate(onUpdate);
      const parentCtx = deps.getParentContext?.();
      const parentSessionId = parentCtx?.sessionId || 'default';
      const currentAgentId = parentCtx?.agentId || 'default';

      // Parallel limit enforcement
      const limit = deps.maxParallel ?? DEFAULT_MAX_PARALLEL;
      let sessionSubs = activeSubAgents.get(parentSessionId);
      if (!sessionSubs) {
        sessionSubs = new Set();
        activeSubAgents.set(parentSessionId, sessionSubs);
      }
      if (sessionSubs.size >= limit) {
        return {
          content: [
            {
              type: 'text',
              text: `已达到最大并行子任务数 (${limit})。请等待当前子任务完成后再试。`,
            },
          ],
          details: {},
        };
      }

      // Resolve persona
      const currentConfig = deps.agentManager.get(currentAgentId);
      const defaultConfig = deps.agentManager.get('default');
      const parentConfig = currentConfig || defaultConfig;
      const targetPersona = persona || currentAgentId || 'default';

      if (!parentConfig) {
        return {
          content: [{ type: 'text', text: '未找到父代理配置，无法创建子任务。' }],
          details: {},
        };
      }

      // Look up the target agent config for spawn
      const targetConfig = deps.agentManager.get(targetPersona) || parentConfig;
      const subConfig: ResolvedAgentConfig = targetConfig;

      const subAgentId = generateId();
      sessionSubs.add(subAgentId);

      // Resolve the wall-clock cap for THIS child: per-call `timeoutSec` wins
      // over the configured default (smart_agent_team.child_timeout_sec).
      const timeoutMs = resolveChildTimeoutMs(timeoutSec, defaultTimeoutMs);
      const settleTimeoutMs = deps.childSettleTimeoutMs ?? DEFAULT_CHILD_SETTLE_TIMEOUT_MS;

      // A child run emits no parent-visible events, so tick progress while we
      // wait: the turn watchdog counts each tick as activity and does not kill
      // the parent turn (and this child) at the watchdog window.
      const heartbeat = startProgressHeartbeat(
        onProgress,
        (elapsedMs) =>
          `子任务运行中… 已用时 ${Math.round(elapsedMs / 1000)}s` +
          ` / ${timeoutMs > 0 ? formatTimeoutLabel(timeoutMs) : '无超时'}`,
      );

      try {
        // Create sub-agent instance
        const subAgent = deps.createAgent(subConfig, task);

        // Abort (/stop or the parent's own watchdog) must reach the child —
        // without this the child keeps burning tokens after the parent turn is
        // gone and the session looks like it "interrupted by itself".
        const onParentAbort = () => subAgent.abort();
        if (signal?.aborted) {
          return {
            content: [{ type: 'text', text: '子任务已取消（父任务已中止）。' }],
            details: {},
          };
        }
        signal?.addEventListener('abort', onParentAbort, { once: true });
        // The signal may have aborted between the check above and this
        // registration — a listener added afterwards would never fire.
        if (signal?.aborted) onParentAbort();

        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          // Run sub-agent
          const runPromise = (async (): Promise<'completed'> => {
            await subAgent.prompt(task);
            await subAgent.waitForIdle();
            return 'completed';
          })();

          // timeoutMs === 0 means "no cap": wait for the child, keep ticking.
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
            const settled = await waitForIdleWithTimeout(
              () => subAgent.waitForIdle(),
              settleTimeoutMs,
            );
            if (!settled) {
              deps.logger.warn(
                { subAgentId, parentSessionId, settleTimeoutMs },
                '子任务中止后未在宽限期内收敛，已放弃等待（子代理可能卡在工具执行中）',
              );
            }

            // Extract partial results if any
            const state = subAgent.state as any;
            const messages = state?.messages || [];
            const partialSummary = extractSummary(messages, task, true);

            return {
              content: [
                {
                  type: 'text',
                  text:
                    `子任务超时 (${formatTimeoutLabel(timeoutMs)})，已中止。` +
                    `如需更长时间，下次调用可传 timeoutSec（秒），或在配置 smart_agent_team.child_timeout_sec 修改默认值。` +
                    `\n\n部分结果:\n${partialSummary.content}`,
                },
              ],
              details: partialSummary.details,
            };
          }

          // Extract summary from sub-agent messages
          const state = subAgent.state as any;
          const messages = state?.messages || [];
          const summary = extractSummary(messages, task);

          return {
            content: [{ type: 'text', text: summary.content }],
            details: summary.details,
          };
        } finally {
          // A fast (or failed) child must not keep the event loop alive until
          // the cap elapses.
          if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
          signal?.removeEventListener('abort', onParentAbort);
        }
      } catch (err) {
        deps.logger.error({ err, subAgentId, parentSessionId }, '子任务执行失败');
        const errorMsg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text', text: `子任务执行失败: ${errorMsg}` }],
          details: {},
        };
      } finally {
        heartbeat.stop();
        sessionSubs.delete(subAgentId);
        if (sessionSubs.size === 0) {
          activeSubAgents.delete(parentSessionId);
        }
      }
    },
  };
}

function extractSummary(
  messages: Array<{ role: string; content: any }>,
  task: string,
  _timedOut?: boolean,
): {
  content: string;
  details: {
    toolCalls: Array<{ name: string; count: number }>;
    messageCount: number;
    truncated: boolean;
  };
} {
  // Extract last assistant message for the main response
  const assistantMessages = messages.filter((m) => m.role === 'assistant');
  const lastAssistant = assistantMessages[assistantMessages.length - 1];

  let text = '';
  if (lastAssistant?.content) {
    if (typeof lastAssistant.content === 'string') {
      text = lastAssistant.content;
    } else if (Array.isArray(lastAssistant.content)) {
      text = lastAssistant.content
        .filter((c: any) => c.type === 'text')
        .map((c: any) => c.text)
        .join('\n');
    }
  }

  // Truncate to 2000 chars
  const truncated = text.length > 2000;
  if (truncated) {
    text = text.slice(0, 1997) + '...';
  }

  // Count tool calls across all messages
  const toolCallCounts = new Map<string, number>();
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'toolCall' && block.name) {
          toolCallCounts.set(block.name, (toolCallCounts.get(block.name) || 0) + 1);
        }
      }
    }
  }

  return {
    content: text || `子任务完成。任务: ${task.slice(0, 100)}`,
    details: {
      toolCalls: Array.from(toolCallCounts.entries()).map(([name, count]) => ({ name, count })),
      messageCount: messages.length,
      truncated,
    },
  };
}
