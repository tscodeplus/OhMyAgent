// ---------------------------------------------------------------------------
// Shared plumbing for the worker_* tools (MyDocs/BOT_FEATURE_PLAN.md §5.3)
//
// The tools are **factories**, not module singletons: a bot's worker tools are
// created with that bot's plane and bot id at bot-init and registered through
// `registry.registerDefinition()` (§17.2 allows exactly that; the tool registry
// itself must not import `src/bots`). No global plane, no `AppServices` field.
// ---------------------------------------------------------------------------

import type { WorkerPlane } from '../../../bots/worker-plane.js';
import type { WorkerHealthProbe } from '../../../bots/health.js';
import type { RequesterIdentityStore } from '../../../bots/requester-identity.js';

export interface WorkerToolDeps {
  /** The one plane instance created when `bots.enabled`. */
  plane: WorkerPlane;
  /** The one health probe instance; scoped to this bot by `botId` on every call. */
  health: WorkerHealthProbe;
  /**
   * session → platform sender, so `requested_by` is the person who asked (§9.4)
   * instead of the session key. Read-only for the tools: only the agent factory
   * writes to it, and only for a bot turn.
   */
  requester: RequesterIdentityStore;
  /** The bot whose session holds this tool — scopes every job lookup. */
  botId: string;
  /**
   * How long a plain dispatch waits for a job that is about to be done (§16.3).
   * Defaults to {@link DEFAULT_DISPATCH_GRACE_MS}; tests shorten it so a hanging
   * job does not make the suite take half a minute.
   */
  graceMs?: number;
}

/** Thirty seconds: the common harness job takes 20–60 s, a poll loop costs more. */
export const DEFAULT_DISPATCH_GRACE_MS = 30_000;

/**
 * `worker_health` reads no job row, so it is handed only the probe and the bot
 * id — a tool that cannot name a plane cannot touch a job by accident.
 */
export type WorkerHealthToolDeps = Pick<WorkerToolDeps, 'health' | 'botId'>;

/** `wait: true` is only allowed at or below this ceiling (§5.3). */
export const WORKER_SYNC_TIMEOUT_CEILING_MS = 60_000;

/**
 * Is this synchronous call past the ceiling (or missing the timeout it needs)?
 *
 * Shared by `worker_run` and `worker_exec`: the ceiling is the same rule for
 * both, and the two definitions drifting apart was exactly how `worker_exec`
 * ended up without the check.
 */
export function waitExceedsSyncCeiling(
  wait: boolean | undefined,
  timeoutMs: number | undefined,
): boolean {
  return wait === true && (timeoutMs === undefined || timeoutMs > WORKER_SYNC_TIMEOUT_CEILING_MS);
}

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
