// ---------------------------------------------------------------------------
// Progress plumbing between the v4 tool platform and pi-mono's tool contract
//
// pi-mono hands a tool an `onUpdate(partialResult)` callback; the v4
// ToolDefinition contract carries a plain `ctx.onProgress(text)` sink. These
// adapters convert between the two so a tool implementation never has to care
// which path invoked it.
// ---------------------------------------------------------------------------

import type { AgentToolUpdateCallback } from '../../pi-mono/agent/types.js';

/**
 * Wrap the loop's update callback as a plain text progress sink.
 *
 * Returns undefined when there is no update channel, so callers can pass the
 * result straight into `startProgressHeartbeat` (a no-op sink).
 */
export function progressFromToolUpdate(
  onUpdate?: AgentToolUpdateCallback,
): ((text: string) => void) | undefined {
  if (!onUpdate) return undefined;
  return (text: string) => {
    try {
      onUpdate({ content: [{ type: 'text', text }], details: undefined });
    } catch {
      // A progress sink must never break the tool it reports on.
    }
  };
}

/**
 * Wrap a plain text progress sink in pi-mono's update callback shape, for tools
 * that forward progress to another AgentTool's `execute`.
 */
export function toolUpdateFromProgress(
  onProgress?: (text: string) => void,
): AgentToolUpdateCallback | undefined {
  if (!onProgress) return undefined;
  return (partialResult) => {
    const text = (partialResult?.content ?? [])
      .filter((c): c is { type: 'text'; text: string } => (c as { type?: string }).type === 'text')
      .map((c) => c.text)
      .join('\n');
    if (text) onProgress(text);
  };
}

/**
 * Structured progress for a task a tool just dispatched.
 *
 * Travels as a content-less update whose `details.workerTask` is the same
 * shape the tool result carries at the end - so the dispatcher that sees it can
 * anchor the task card immediately, and a dispatcher that only renders text
 * has nothing to render.
 */
export function taskAnchorFromToolUpdate(
  onUpdate?: AgentToolUpdateCallback,
): ((task: { jobId: string; title?: string }) => void) | undefined {
  if (!onUpdate) return undefined;
  return (task: { jobId: string; title?: string }) => {
    try {
      onUpdate({ content: [], details: { workerTask: task } });
    } catch {
      // A progress sink must never break the tool it reports on.
    }
  };
}
