// ---------------------------------------------------------------------------
// v4 Tool Platform — ToolDefinition canonical type
// ---------------------------------------------------------------------------

import type { ToolCapabilityDescriptor } from './tool-capabilities.js';
import type { ToolExecutionContext } from './tool-context.js';
import type { ToolExecutionResult } from './tool-result.js';
import type { ToolRuntimeBudget } from './tool-runtime-budget.js';

// ---------------------------------------------------------------------------
// ToolCategory
// ---------------------------------------------------------------------------

export type ToolCategory =
  | 'shell'
  | 'file'
  | 'web'
  | 'multimodal'
  | 'memory'
  | 'task'
  | 'agent'
  | 'config'
  | 'session'
  | 'cron'
  | 'computer_use'
  | 'mcp';

// ---------------------------------------------------------------------------
// ToolDefinition
// ---------------------------------------------------------------------------

export interface ToolDefinition<TArgs = unknown> {
  name: string;
  label: string;
  description: string;
  category: ToolCategory;
  parametersSchema: unknown;
  capability: ToolCapabilityDescriptor;
  /**
   * Whether this tool may be deferred (loaded on-demand via Tool Search).
   * - `true` — explicitly deferrable (MCP/plugin tools)
   * - `false` — explicitly non-deferrable (force core)
   * - `undefined` — auto-classified by name against CORE_TOOL_NAMES
   */
  deferrable?: boolean;
  /**
   * How long this tool may run before it counts as hung, in ms (or derived from
   * the call's arguments). While the tool executes, the turn watchdog uses
   * `max(agent.turn_timeout_sec, budget + grace)` as its inactivity window
   * instead of the model-silence default — a legitimately slow shell/MCP call
   * must not be killed as if the model had stalled.
   *
   * Omit for tools that keep ticking `ctx.onProgress` (their activity already
   * resets the watchdog) and for tools the DEFAULT_TOOL_RUNTIME_MS fallback
   * covers. See tool-runtime-budget.ts.
   */
  runtimeBudgetMs?: ToolRuntimeBudget;
  execute(args: TArgs, ctx: ToolExecutionContext): Promise<ToolExecutionResult>;
}

/** Tool metadata for registry introspection (no execute/schema). */
export interface ToolMeta {
  name: string;
  label: string;
  category: ToolCategory;
  capability: ToolCapabilityDescriptor;
}

/** Extract metadata from a ToolDefinition. */
export function toToolMeta(def: ToolDefinition): ToolMeta {
  return { name: def.name, label: def.label, category: def.category, capability: def.capability };
}
