/**
 * DAG Executor for plan_and_spawn tool (P4).
 *
 * Validates the subtask dependency graph, groups by topological level,
 * executes each level in parallel (respecting maxConcurrency), and
 * collects results.
 *
 * Strategies:
 *  - `parallel`: all independent subtasks run concurrently
 *  - `sequential`: subtasks run one at a time in order
 *  - `pipeline`: reserved for future iteration (not yet implemented)
 */

import type { Agent } from '../pi-mono/agent/agent.js';
import type { ResolvedAgentConfig } from '../agent/config-types.js';
import type { AgentManager } from '../agent/agent-manager.js';
import type { Orchestrator } from './orchestrator.js';
import type { Logger } from 'pino';
import { waitForIdleWithTimeout } from '../shared/with-timeout.js';
import {
  DEFAULT_CHILD_SETTLE_TIMEOUT_MS,
  DEFAULT_CHILD_TIMEOUT_MS,
  formatTimeoutLabel,
  resolveChildTimeoutMs,
} from '../shared/child-timeout.js';
import { startProgressHeartbeat } from '../shared/progress-heartbeat.js';
import { i18n } from '../i18n/index.js';
import type {
  SubTaskDef,
  PlanAndSpawnInput,
  SubTaskResult,
  PlanAndSpawnResult,
} from './dag-types.js';

export interface DAGExecutorDeps {
  agentManager: AgentManager;
  /** Callback to create an Agent instance from config + task. */
  createAgent: (
    config: ResolvedAgentConfig,
    task: string,
    options?: { sessionId?: string; agentId?: string; policyScope?: any },
  ) => Agent;
  orchestrator: Orchestrator;
  logger: Logger;
  maxConcurrency: number;
  timeoutMs?: number;
  // P1 M5: grace period (ms) to wait for an aborted subtask to unwind before
  // abandoning the wait — a subtask stuck in a hung tool must not hang the
  // whole plan execution.
  settleTimeoutMs?: number;
}

/** Per-call execution hooks (progress reporting, abort). */
export interface DAGExecuteHooks {
  /** Progress sink — ticks while subtasks run, keeps the turn watchdog alive. */
  onProgress?: (text: string) => void;
  /** Aborts every running subtask (`/stop`). */
  signal?: AbortSignal;
}

export class DAGExecutor {
  constructor(private deps: DAGExecutorDeps) {}

  /**
   * Execute a plan. Throws on invalid dependency graph.
   */
  async execute(input: PlanAndSpawnInput, hooks?: DAGExecuteHooks): Promise<PlanAndSpawnResult> {
    const strategy = input.strategy;
    if (strategy === 'pipeline') {
      throw new Error('Pipeline strategy is not yet implemented. Use parallel or sequential.');
    }

    // 1. Validate DAG
    this.validateGraph(input.subtasks);

    // 2. Group by topological level
    const levels = this.topologicalSort(input.subtasks);

    // 3. Execute according to strategy — one heartbeat covers the whole plan
    //    (every subtask wait is included), so a long-running child can never
    //    look like a hung turn to the parent's inactivity watchdog.
    const heartbeat = startProgressHeartbeat(
      hooks?.onProgress,
      (elapsedMs) => `子任务运行中… 已用时 ${Math.round(elapsedMs / 1000)}s`,
    );
    let results: SubTaskResult[];
    try {
      if (strategy === 'sequential') {
        results = await this.executeSequential(input.subtasks, input, hooks);
      } else {
        results = await this.executeParallel(levels, input, hooks);
      }
    } finally {
      heartbeat.stop();
    }

    // 4. Combine summaries
    return {
      task: input.task,
      strategy: input.strategy,
      totalSubtasks: input.subtasks.length,
      completed: results.filter((r) => r.status === 'completed').length,
      failed: results.filter((r) => r.status === 'failed').length,
      blocked: results.filter((r) => r.status === 'blocked').length,
      results,
      combinedSummary: buildSummary(input.task, results),
    };
  }

  // ── Validation ──────────────────────────────────────────────────────────────

  private validateGraph(subtasks: SubTaskDef[]): void {
    const titles = new Set(subtasks.map((s) => s.title));

    // Check for duplicate titles
    if (titles.size !== subtasks.length) {
      throw new Error('Duplicate subtask titles detected. Each subtask must have a unique title.');
    }

    // Check that all dependsOn references exist
    for (const st of subtasks) {
      if (st.dependsOn) {
        for (const dep of st.dependsOn) {
          if (!titles.has(dep)) {
            throw new Error(
              `Subtask "${st.title}" depends on unknown subtask "${dep}". ` +
                `Available subtasks: ${[...titles].join(', ')}`,
            );
          }
        }
      }
    }

    // Cycle detection via DFS
    this.assertNoCycles(subtasks, titles);
  }

  /**
   * Detect cycles via DFS with color marking.
   * WHITE (0) = unvisited, GRAY (1) = in current path, BLACK (2) = fully explored.
   */
  private assertNoCycles(subtasks: SubTaskDef[], titles: Set<string>): void {
    const color = new Map<string, 0 | 1 | 2>();
    const taskMap = new Map(subtasks.map((s) => [s.title, s]));

    function dfs(title: string): void {
      color.set(title, 1); // GRAY — in current path

      const task = taskMap.get(title);
      if (task?.dependsOn) {
        for (const dep of task.dependsOn) {
          const c = color.get(dep) ?? 0;
          if (c === 1) {
            throw new Error(`Cycle detected in subtask dependencies: "${title}" → "${dep}"`);
          }
          if (c === 0) {
            dfs(dep);
          }
        }
      }

      color.set(title, 2); // BLACK — fully explored
    }

    for (const title of titles) {
      if ((color.get(title) ?? 0) === 0) {
        dfs(title);
      }
    }
  }

  // ── Topological Sort ────────────────────────────────────────────────────────

  /**
   * Group subtasks by topological level.
   * Level 0 = no dependencies. Level N = depends only on levels < N.
   */
  private topologicalSort(subtasks: SubTaskDef[]): SubTaskDef[][] {
    const levels: SubTaskDef[][] = [];
    const remaining = new Set(subtasks.map((s) => s.title));
    const taskMap = new Map(subtasks.map((s) => [s.title, s]));

    while (remaining.size > 0) {
      const level: SubTaskDef[] = [];
      for (const title of remaining) {
        const task = taskMap.get(title)!;
        const deps = task.dependsOn ?? [];
        if (deps.every((d) => !remaining.has(d))) {
          level.push(task);
        }
      }
      if (level.length === 0) {
        // Should not happen — cycle detection already passed
        throw new Error('Internal error: unexpected cycle in topological sort');
      }
      for (const t of level) remaining.delete(t.title);
      levels.push(level);
    }
    return levels;
  }

  // ── Sequential Execution ────────────────────────────────────────────────────

  private async executeSequential(
    subtasks: SubTaskDef[],
    input: PlanAndSpawnInput,
    hooks?: DAGExecuteHooks,
  ): Promise<SubTaskResult[]> {
    const results: SubTaskResult[] = [];
    for (const st of subtasks) {
      const result = await this.spawnAndWait(st, input, hooks);
      results.push(result);
      if (result.status === 'failed') {
        // Mark remaining as blocked
        for (const remaining of subtasks.slice(results.length)) {
          results.push({
            title: remaining.title,
            status: 'blocked',
            error: 'Upstream task failed',
          });
        }
        break;
      }
    }
    return results;
  }

  // ── Parallel Execution (level by level, chunked by maxConcurrency) ──────────

  private async executeParallel(
    levels: SubTaskDef[][],
    input: PlanAndSpawnInput,
    hooks?: DAGExecuteHooks,
  ): Promise<SubTaskResult[]> {
    const results: SubTaskResult[] = [];
    const limit = input.maxConcurrency ?? this.deps.maxConcurrency;

    for (const level of levels) {
      // Chunk the level so we never exceed maxConcurrency concurrent agents
      const chunks = chunkArray(level, limit);
      const levelResults: SubTaskResult[] = [];

      for (const chunk of chunks) {
        const chunkResults = await Promise.all(
          chunk.map((st) => this.spawnAndWait(st, input, hooks)),
        );
        levelResults.push(...chunkResults);
      }

      results.push(...levelResults);

      // If any task in this level failed, block downstream tasks
      if (levelResults.some((r) => r.status === 'failed')) {
        for (const remaining of levels.slice(levels.indexOf(level) + 1).flat()) {
          results.push({
            title: remaining.title,
            status: 'blocked',
            error: 'Dependency failed in upstream level',
          });
        }
        break;
      }
    }

    return results;
  }

  // ── Spawn single subtask ────────────────────────────────────────────────────

  private async spawnAndWait(
    st: SubTaskDef,
    input: PlanAndSpawnInput,
    hooks?: DAGExecuteHooks,
  ): Promise<SubTaskResult> {
    const startTime = Date.now();

    // Per-subtask cap beats the plan-wide cap, which beats the configured
    // default (smart_agent_team.child_timeout_sec). 0 = no cap.
    const timeoutMs = resolveChildTimeoutMs(
      st.timeoutSec ?? input.timeoutSec,
      this.deps.timeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS,
    );

    // Resolve parent context from orchestrator's runtime state
    // We use a placeholder parent — the orchestrator figures out the actual parent
    const parentAgentId = 'orchestrator';

    // Resolve agent config for the requested persona
    const persona = st.persona || 'default';
    const agentConfig = this.deps.agentManager.get(persona);
    if (!agentConfig) {
      return {
        title: st.title,
        status: 'failed',
        error: `Agent persona "${persona}" not found`,
        durationMs: Date.now() - startTime,
      };
    }

    // Use a synthetic session ID — spawnChildAgent creates its own tracking
    const sessionId = `plan-spawn-${Date.now()}-${st.title.replace(/[^a-zA-Z0-9]/g, '-')}`;

    // A subtask inherits the plan's abort signal so /stop reaches every child.
    if (hooks?.signal?.aborted) {
      return {
        title: st.title,
        status: 'blocked',
        error: 'Plan aborted before this subtask started',
        durationMs: 0,
      };
    }

    try {
      // Spawn via orchestrator
      const childRun = await this.deps.orchestrator.spawnChildAgent({
        parentAgentId,
        sessionId,
        prompt: st.description,
        requestedScope: {},
      });

      // Create the sub-agent
      const subAgent = this.deps.createAgent(agentConfig, st.description, {
        sessionId,
        agentId: childRun.agentId,
        policyScope: childRun.scope,
      });

      // Register runtime for abort support
      this.deps.orchestrator.registerRuntime({
        agentId: childRun.agentId,
        sessionId,
        abort: () => subAgent.abort(),
        waitForIdle: () => subAgent.waitForIdle(),
      });

      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const onParentAbort = () => subAgent.abort();
      hooks?.signal?.addEventListener('abort', onParentAbort, { once: true });
      // The signal may have aborted between the pre-check above and this
      // registration (spawnChildAgent awaits), in which case the listener
      // would never fire — abort the child now.
      if (hooks?.signal?.aborted) onParentAbort();

      try {
        const runPromise = (async (): Promise<'completed'> => {
          await subAgent.prompt(st.description);
          await subAgent.waitForIdle();
          return 'completed';
        })();

        // timeoutMs === 0 = no cap: the plan-level heartbeat keeps the parent
        // turn alive while the subtask runs.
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
          // P1 M5: bounded settle — a subtask stuck in a hung tool never
          // unwinds; abandon the wait after the grace period instead of
          // hanging the whole plan execution forever.
          const settled = await waitForIdleWithTimeout(
            () => subAgent.waitForIdle(),
            this.deps.settleTimeoutMs ?? DEFAULT_CHILD_SETTLE_TIMEOUT_MS,
          );
          if (!settled) {
            this.deps.logger.warn(
              { agentId: childRun.agentId, title: st.title },
              'DAGExecutor: subtask did not settle within grace period after abort — abandoning wait (subtask may be stuck in a hung tool)',
            );
          }
          await this.deps.orchestrator.finishAgent(childRun.agentId, 'failed', 'timeout');
          return {
            title: st.title,
            status: 'failed',
            error: `Timed out after ${formatTimeoutLabel(timeoutMs)} (aborted)`,
            agentId: childRun.agentId,
            durationMs: Date.now() - startTime,
          };
        }

        // Extract summary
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

        await this.deps.orchestrator.finishAgent(childRun.agentId, 'completed', summary);

        this.deps.logger.info(
          {
            subtask: st.title,
            agentId: childRun.agentId,
            durationMs: Date.now() - startTime,
          },
          'DAGExecutor: subtask completed',
        );

        return {
          title: st.title,
          status: 'completed',
          summary,
          agentId: childRun.agentId,
          durationMs: Date.now() - startTime,
        };
      } catch (err: any) {
        await this.deps.orchestrator.finishAgent(childRun.agentId, 'failed', err.message);
        return {
          title: st.title,
          status: 'failed',
          error: err.message,
          agentId: childRun.agentId,
          durationMs: Date.now() - startTime,
        };
      } finally {
        hooks?.signal?.removeEventListener('abort', onParentAbort);
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        this.deps.orchestrator.unregisterRuntime(childRun.agentId);
      }
    } catch (err: any) {
      return {
        title: st.title,
        status: 'failed',
        error: `Failed to spawn: ${err.message}`,
        durationMs: Date.now() - startTime,
      };
    }
  }
}

// ── Summary Builder ────────────────────────────────────────────────────────

/**
 * Split an array into chunks of at most `size` elements.
 * Used to enforce maxConcurrency without exceeding the concurrent agent limit.
 */
function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

function buildSummary(task: string, results: SubTaskResult[]): string {
  const lines: string[] = [i18n.t('messages:plan.dagSummary.title', { task }), ''];

  for (const r of results) {
    const icon =
      r.status === 'completed'
        ? '✅'
        : r.status === 'failed'
          ? '❌'
          : r.status === 'blocked'
            ? '🚫'
            : '⏳';
    lines.push(`${icon} **${r.title}** (${r.status})`);
    if (r.summary) {
      lines.push(`   ${r.summary}`);
    }
    if (r.error) {
      lines.push(`   ${i18n.t('messages:plan.dagSummary.error', { message: r.error })}`);
    }
    if (r.durationMs) {
      lines.push(
        `   ${i18n.t('messages:plan.dagSummary.duration', { seconds: (r.durationMs / 1000).toFixed(1) })}`,
      );
    }
    lines.push('');
  }

  const completed = results.filter((r) => r.status === 'completed').length;
  const total = results.length;
  lines.push(`---`);
  lines.push(i18n.t('messages:plan.dagSummary.progress', { done: completed, total }));

  return lines.join('\n');
}
