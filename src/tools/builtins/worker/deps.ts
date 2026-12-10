// ---------------------------------------------------------------------------
// Shared plumbing for the four worker_* tools (MyDocs/BOT_FEATURE_PLAN.md §5.3)
//
// The tools are **factories**, not module singletons: a bot's worker tools are
// created with that bot's plane and bot id at bot-init and registered through
// `registry.registerDefinition()` (§17.2 allows exactly that; the tool registry
// itself must not import `src/bots`). No global plane, no `AppServices` field.
// ---------------------------------------------------------------------------

import type { WorkerPlane } from '../../../bots/worker-plane.js';

export interface WorkerToolDeps {
  /** The one plane instance created when `bots.enabled`. */
  plane: WorkerPlane;
  /** The bot whose session holds this tool — scopes every job lookup. */
  botId: string;
}

/** `wait: true` is only allowed at or below this ceiling (§5.3). */
export const WORKER_SYNC_TIMEOUT_CEILING_MS = 60_000;

/**
 * Human-readable refusal reason. Rejections are already machine-readable in the
 * row (`output_head`'s first line, `parseRejectionHead`); this is the sentence
 * the model reads, so it names what to change rather than only what failed.
 */
export function describeRunResult(result: Awaited<ReturnType<WorkerPlane['run']>>): string {
  if (result.rejection) {
    const detail = result.rejection.detail ?? {};
    const context = Object.entries(detail)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(' ');
    return `Refused (${result.rejection.reason})${context ? ` — ${context}` : ''}.`;
  }
  if (result.status === 'success') {
    return `job ${result.jobId} succeeded on ${result.workerId} (${result.harness}), exit 0.`;
  }
  if (result.status === 'queued') {
    return `job ${result.jobId} queued on ${result.workerId} (${result.harness}) — another job holds that directory.`;
  }
  if (result.status === 'running') {
    return `job ${result.jobId} running on ${result.workerId} (${result.harness}).`;
  }
  return `job ${result.jobId} finished with status ${result.status} on ${result.workerId} (${result.harness}).`;
}
