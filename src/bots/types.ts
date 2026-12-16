/**
 * The bot execution layer's shared vocabulary (MyDocs/BOT_FEATURE_PLAN.md §7).
 *
 * Two things live here and nothing else:
 *
 *  - the **event** an adapter emits for one stdout line, which is the only shape
 *    the plane downstream of the transport understands, and
 *  - the **rejection** vocabulary a refused dispatch records (§15.4 "硬拒
 *    denylist"), which is machine-readable on purpose: the WebUI keys a red
 *    rule-violation card on the code, never on prose.
 *
 * Everything protocol-specific (a harness's flags, its stream shapes) belongs to
 * the adapter files; everything job-lifecycle-specific belongs to
 * `worker-plane.ts`.
 */

import type { WorkerHarnessId } from '../app/types.js';

// ---------------------------------------------------------------------------
// Task timeline
// ---------------------------------------------------------------------------

/**
 * One stage a job went through, as the harness reported it (`stage_log` JSON,
 * `bots.job.updated.stageHistory`).
 *
 * `startedAt`/`endedAt` are epoch ms; `endedAt` is absent while the stage is the
 * current one. A stage is a *changed* progress line, not every line: the plane
 * closes one segment and opens the next only when the text differs.
 */
export interface StageSegment {
  stage: string;
  startedAt: number;
  endedAt?: number;
}

// ---------------------------------------------------------------------------
// Harness events
// ---------------------------------------------------------------------------

/**
 * What one line of a harness's stream can mean to us.
 *
 * `progress` and `output` are deliberately separate: `progress` is a stage
 * change worth pushing to the chat ("running tests 4/7"), `output` is content
 * (a message the agent produced), `final` closes the run, and `session` carries
 * the id a follow-up job needs to continue the conversation (§7.3).
 */
export type WorkerEventType = 'progress' | 'output' | 'final' | 'session';

export interface WorkerEvent {
  type: WorkerEventType;
  /** Human-readable text for `progress` / `output` / `final`; absent on `session`. */
  text?: string;
  /** Harness conversation id, set on `session` events (`--resume` / `--session-id`). */
  sessionRef?: string;
}

/**
 * One harness's phone-side translator (§7.4).
 *
 * `parseLine` **must** return `null` for anything it does not recognise instead
 * of throwing: version skew between the four CLIs and this repo is normal, and a
 * single unknown JSON line may not kill a 20-minute job. The raw line still
 * reaches the spill file, so nothing is lost by ignoring it here.
 */
export interface HarnessAdapter {
  readonly id: WorkerHarnessId;
  /**
   * The harness's own CLI argv (§7.3, verified against each `--help`).
   *
   * The runner owns argv translation — the phone only sends
   * `--harness/--cwd/--prompt-file/--json` (§7.2) — so this is the phone-side
   * mirror of what the far side executes: it is logged per job for the audit
   * trail (§15.4) and it is what a direct transport (§14.1) will send.
   *
   * `execShell` is `workers[].exec_shell`: only the `exec` adapter has anything
   * to do with it (it is a runner flag, not a CLI flag), and it is passed in so
   * the audit line matches the command the runner really received.
   */
  buildArgv(opts: { cwd: string; resume?: string; execShell?: 'powershell' | 'bash' }): string[];
  /**
   * Can this harness continue an earlier conversation?
   *
   * `/bot continue` and `worker_run`'s `session_ref` both hand the id to the CLI
   * as a resume flag, so a harness without one would silently start a fresh
   * session instead of continuing. All four adapters in this build can (§7.3's
   * 续聊 column); the flag is read by the caller that has to answer "cannot"
   * rather than dispatch and pretend.
   */
  readonly supportsResume: boolean;
  parseLine(line: string): WorkerEvent | null;
  /** Last `session` event seen, for `worker_jobs.session_ref`. */
  extractSessionId(events: readonly WorkerEvent[]): string | undefined;
  /** 3–5 lines for the result card — never the full output (§16.4). */
  summarize(tail: string): string;
}

// ---------------------------------------------------------------------------
// Refused dispatches
// ---------------------------------------------------------------------------

/**
 * Why a dispatch was refused before anything ran.
 *
 * These are the §15.4 hard denies plus the §15.4 circuit breakers: a refused
 * dispatch is a first-class outcome (`worker_jobs.status = 'rejected'`), not an
 * execution failure — collapsing it into `error` would make the audit trail lie
 * about a job that never started and would hide a `cwd` typo behind "codex
 * crashed".
 */
export type WorkerRejectionReason =
  /** `bots.items` names no such bot. */
  | 'unknown_bot'
  /** The bot lists no workers, so there is nowhere to dispatch. */
  | 'worker_not_configured'
  /** The requested worker id is not in `workers:`. */
  | 'unknown_worker'
  /** The worker exists but the bot's `workers:` list does not include it (§9.3). */
  | 'worker_not_allowed'
  /** No adapter for that harness id, or the worker does not declare it. */
  | 'harness_not_supported'
  /** `cwd` is not under one of the worker's `workspace_roots` (§9.5). */
  | 'cwd_outside_workspace_roots'
  /** `policy.max_concurrency` live jobs already (§15.4). */
  | 'concurrency_limit'
  /** `policy.max_jobs_per_hour` already spent (§15.4). */
  | 'hourly_limit'
  /** The bot may not run commands as the worker's administrator (`policy.allow_elevated`). */
  | 'elevation_not_allowed'
  /** The worker has no elevation bridge configured (`workers[].elevated_root`). */
  | 'elevation_not_configured';

export interface WorkerRejection {
  reason: WorkerRejectionReason;
  /** Extra context for the card (`cwd`, the limit, the harness…) — machine-readable. */
  detail?: Record<string, string | number>;
}

const REJECTION_REASONS: ReadonlySet<string> = new Set<WorkerRejectionReason>([
  'unknown_bot',
  'worker_not_configured',
  'unknown_worker',
  'worker_not_allowed',
  'harness_not_supported',
  'cwd_outside_workspace_roots',
  'concurrency_limit',
  'hourly_limit',
  'elevation_not_allowed',
  'elevation_not_configured',
]);

/** JSON key of the header line a rejected row carries in `output_head`. */
const REJECTION_KEY = 'worker_rejection';

/**
 * First line of `output_head` on a rejected row:
 * `{"worker_rejection":"cwd_outside_workspace_roots","detail":{"cwd":"C:/Windows"}}`
 *
 * A single JSON line rather than a column, because `worker_jobs` has no policy
 * column and adding one would change §5.2's data model for a field only
 * refusals need. Readers go through {@link parseRejectionHead}, so neither the
 * UI nor a later lane has to match on prose.
 */
export function formatRejectionHead(rejection: WorkerRejection): string {
  return JSON.stringify({
    [REJECTION_KEY]: rejection.reason,
    ...(rejection.detail ? { detail: rejection.detail } : {}),
  });
}

/**
 * Read the rejection code back off a row's `output_head`.
 *
 * Returns `undefined` when the row is not a rejection or the line does not
 * parse — a row written by an older/newer process must degrade to its prose, not
 * throw in a list rendering.
 */
export function parseRejectionHead(outputHead: string | null): WorkerRejection | undefined {
  if (!outputHead) return undefined;
  const firstLine = outputHead.split('\n', 1)[0]?.trim();
  if (!firstLine || !firstLine.startsWith('{')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(firstLine);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const reason = record[REJECTION_KEY];
  if (typeof reason !== 'string' || !REJECTION_REASONS.has(reason)) return undefined;
  const rawDetail = record.detail;
  const detail: Record<string, string | number> = {};
  if (typeof rawDetail === 'object' && rawDetail !== null) {
    for (const [key, value] of Object.entries(rawDetail as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number') detail[key] = value;
    }
  }
  return {
    reason: reason as WorkerRejectionReason,
    ...(Object.keys(detail).length > 0 ? { detail } : {}),
  };
}
