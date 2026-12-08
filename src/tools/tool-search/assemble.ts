// ---------------------------------------------------------------------------
// Tool Search assembly — the main pipeline
// ---------------------------------------------------------------------------
//
// ``assembleTools`` is the single public entry point that classifies tools,
// estimates token costs, and (when the threshold is met) marks deferrable
// tools with ``deferred: true`` and adds a single tool_search bridge that
// handles both search and invoke.
//
// Deferred tools STAY in the returned ``tools`` array (flagged) so the agent
// loop can resolve them by name for direct invocation; they are hidden from
// the LLM prompt by ``compactToolsForPrompt`` (which skips ``deferred`` tools).
//
// Design: tool_search serves dual purpose:
//   1. Search: tool_search({ query: "rebuild persona" }) → returns matches
//   2. Invoke: tool_search({ query: "memory_rebuild_persona", invoke: true, arguments: {...} })
// This reduces the progressive-disclosure workflow to 1-2 steps instead of 3,
// which works reliably with DeepSeek models.

import type { AgentTool } from '../../pi-mono/agent/types.js';
import type { ToolSearchConfig } from './config.js';
import { classifyTools, BRIDGE_TOOL_NAMES } from './classifier.js';
import { estimateTokens, shouldActivate, shouldPreselect } from './threshold.js';
import { createBridgeTools, TOOL_SEARCH_NAME } from './bridge-tools.js';
import { formatPreselectSuggestion, MAX_PRESELECTED_TOOLS } from './preselect.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AssemblyResult {
  tools: AgentTool[];
  activated: boolean;
  deferredCount: number;
  deferredTokens: number;
  thresholdTokens: number;
  deferredCatalog: Map<string, AgentTool>;
  /** Deferred tools hinted in the tool_search description this assembly. */
  preselectedTools: string[];
}

// ---------------------------------------------------------------------------
// Preselection
// ---------------------------------------------------------------------------

/**
 * Keep only suggested names that are REALLY deferred in this assembly.
 *
 * The shortlist is recalled over a candidate superset (the registry), so a
 * name that lost the profile/skill/MCP filter on the way here must not reach
 * the hint — the model would spend a turn on a tool it cannot call.
 */
function intersectPreselected(
  names: readonly string[] | undefined,
  catalog: Map<string, AgentTool>,
): string[] {
  if (!names || names.length === 0) return [];
  const kept: string[] = [];
  for (const name of names) {
    if (kept.length >= MAX_PRESELECTED_TOOLS) break;
    if (kept.includes(name)) continue;
    if (catalog.has(name)) kept.push(name);
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

export function assembleTools(
  tools: AgentTool[],
  config: ToolSearchConfig,
  contextLength: number,
  forceVisible?: ReadonlySet<string>,
  /** Judge-assisted shortlist for the current message (rank order, pre-filter). */
  preselectedNames?: readonly string[],
  /**
   * Tools the intent narrowing removed from the direct surface (review
   * 2026-12-07, option A): they become forced-deferred — hidden from the
   * prompt, but IN the tool_search catalog and unlockable on demand, so a
   * keyword-misclassified turn can still discover and call them. Passed as
   * tool objects because they were removed from `tools` upstream (they must
   * enter the catalog even though classification never sees them).
   */
  forcedDeferredTools?: readonly AgentTool[],
): AssemblyResult {
  // Defensive: strip any bridge tools that may already be in the list
  const incoming = tools.filter((t) => !BRIDGE_TOOL_NAMES.has(t.name));

  const classified = classifyTools(incoming);
  const visible = classified.visible;
  const deferrable: AgentTool[] = [...classified.deferrable];
  // Tools named in forceVisible are never deferred (e.g. channel-injected
  // extraTools that must always stay directly callable AND prompt-visible).
  const forced = forceVisible ? deferrable.filter((t) => forceVisible.has(t.name)) : [];
  const deferrableKept = forceVisible
    ? deferrable.filter((t) => !forceVisible.has(t.name))
    : deferrable;

  const passthrough = (): AssemblyResult => ({
    // Deferral not active: keep the narrowed-out tools in the array (visible)
    // rather than dropping them — hiding a tool with no discovery mechanism
    // would make it unreachable.
    tools: [...incoming, ...(forcedDeferredTools ?? [])],
    activated: false,
    deferredCount: deferrableKept.length,
    deferredTokens: deferrableKept.length > 0 ? estimateTokens(deferrableKept) : 0,
    thresholdTokens:
      contextLength > 0 ? Math.floor(contextLength * (config.thresholdPct / 100)) : 0,
    deferredCatalog: new Map(),
    preselectedTools: [],
  });

  if (deferrableKept.length === 0) return passthrough();

  let deferredExtraTokens = 0;
  const deferredTokens =
    estimateTokens(deferrableKept) +
    (forcedDeferredTools?.length
      ? forcedDeferredTools.reduce((s, t) => s + estimateTokens([t]), 0)
      : 0);

  if (!shouldActivate(config, deferredTokens, contextLength)) {
    return passthrough();
  }

  // Build deferred catalog AND flag each deferred tool. The flagged copies stay
  // in the returned tools array so the agent loop can still resolve them by name
  // (direct invocation), while compactToolsForPrompt hides them from the LLM.
  // The catalog references the SAME flagged objects so bridge invoke + direct
  // call hit identical (policy-wrapped) tools.
  const deferredCatalog = new Map<string, AgentTool>();
  const deferredFlagged: AgentTool[] = [];
  for (const t of deferrableKept) {
    const flagged: AgentTool = { ...t, deferred: true };
    deferredCatalog.set(flagged.name, flagged);
    deferredFlagged.push(flagged);
  }
  // Intent-narrowed-out tools (review 2026-12-07 option A): flagged deferred
  // and added to the catalog so tool_search can discover/unlock them even
  // though they were removed from the direct surface.
  for (const t of forcedDeferredTools ?? []) {
    const flagged: AgentTool = { ...t, deferred: true };
    deferredCatalog.set(flagged.name, flagged);
    deferredFlagged.push(flagged);
  }

  // Judge-assisted preselection: a hint only. Nothing is unlocked, removed or
  // reordered — the catalog, the deferred flags and the model-facing array are
  // exactly what they are with the feature off.
  const preselectedTools = shouldPreselect(config, deferredTokens, contextLength)
    ? intersectPreselected(preselectedNames, deferredCatalog)
    : [];

  // Create tool_search bridge (search + invoke in one tool)
  const [searchBridge] = createBridgeTools({
    deferredCatalog,
    allTools: incoming,
    config,
    activated: true,
    suggestion: formatPreselectSuggestion(preselectedTools),
  });

  // Replace standalone tool_search with the bridge version; keep forced-visible
  // tools (e.g. extraTools) in the model-facing list unchanged.
  const visibleDeduped = [...visible, ...forced].filter((t) => t.name !== TOOL_SEARCH_NAME);

  return {
    tools: [...visibleDeduped, searchBridge, ...deferredFlagged],
    activated: true,
    deferredCount: deferrableKept.length,
    deferredTokens,
    thresholdTokens: Math.floor(contextLength * (config.thresholdPct / 100)),
    deferredCatalog,
    preselectedTools,
  };
}
