// ---------------------------------------------------------------------------
// Tool runtime budget — how long a tool is allowed to be silent
//
// The turn watchdog in `agent-service.ts` is an *inactivity* timer. Its base
// window (`agent.turn_timeout_sec`, 300s) is sized for "the model stopped
// talking", not for "a tool is doing real work": a shell command, an MCP call
// or a child-agent run can legitimately be silent for longer than that, and the
// watchdog would then kill a healthy turn.
//
// Tools therefore declare how long they may run. While such a tool executes,
// the watchdog uses `max(base window, declared budget + settle grace)` instead
// of the base window. Tools that declare nothing fall back to
// DEFAULT_TOOL_RUNTIME_MS — still bounded, just not at the model-silence size.
//
// Tools that keep reporting progress (`ctx.onProgress`, i.e. spawn_agent /
// plan_and_spawn) don't need a declaration: every tick already counts as
// activity. A declaration is for work that is silent by nature.
// ---------------------------------------------------------------------------

/** Silence window assumed while an undeclared tool runs. */
export const DEFAULT_TOOL_RUNTIME_MS = 600_000; // 10 minutes

/**
 * Declared budget for one tool invocation:
 * - `number` — fixed ceiling in ms (<= 0 is treated as "not declared")
 * - `(args) => number | undefined` — ceiling derived from the call's arguments
 */
export type ToolRuntimeBudget = number | ((args: unknown) => number | undefined);

/** Minimal shape read off an assembled tool (pi-mono AgentTool + our field). */
export interface RuntimeBudgetedTool {
  name: string;
  runtimeBudgetMs?: ToolRuntimeBudget;
}

function readDeclaredBudget(tool: RuntimeBudgetedTool, args: unknown): number | undefined {
  const declared = tool.runtimeBudgetMs;
  if (declared === undefined) return undefined;
  const budgetMs = typeof declared === 'function' ? declared(args) : declared;
  if (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0) {
    return undefined;
  }
  return budgetMs;
}

/**
 * Silence window for one running tool.
 *
 * @param tools      The turn's assembled tool list (`agent.state.tools`).
 * @param toolName   Tool the event names — unknown names use the fallback.
 * @param args       The invocation's arguments (for argument-derived budgets).
 * @param baseWindowMs The watchdog's normal model-silence window.
 * @param graceMs    Extra time granted after the budget, so the tool's own
 *                   timeout/abort path wins the race and reports a real error.
 */
export function toolSilenceWindowMs(
  tools: readonly RuntimeBudgetedTool[] | undefined,
  toolName: string | undefined,
  args: unknown,
  baseWindowMs: number,
  graceMs: number,
): number {
  const tool = toolName ? tools?.find((t) => t.name === toolName) : undefined;
  const budgetMs = tool ? readDeclaredBudget(tool, args) : undefined;
  return Math.max(baseWindowMs, (budgetMs ?? DEFAULT_TOOL_RUNTIME_MS) + graceMs);
}
