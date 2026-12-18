/**
 * The worker plane — the phone-side dispatcher (§4, §6, §7).
 *
 * One instance per process, created only when `bots.enabled` is true. Its job is
 * narrow and it is the only place in this layer that does any of it:
 *
 *   1. **admission** — turn a `worker_run` request into either a plan or a
 *      refusal, then a `worker_jobs` row. The row is written *before* SSH so a
 *      kill between the two leaves something the boot sweep can find (§7.5);
 *   2. **serialisation** — one job per `(worker, cwd)` at a time, so two agents
 *      never share a git index (§10);
 *   3. **execution** — spawn the transport, parse lines through the harness
 *      adapter into events, throttle progress at ≥3 s (§16.4);
 *   4. **retention** — head 8 KB + tail 8 KB in the row, the rest spilled to
 *      `data/worker-output/<jobId>.log` (§10, §16.5).
 *
 * Order of the guards is deliberate and is the security-relevant part: the
 * static checks (bot → worker → harness → cwd) run **before** the budget checks
 * (concurrency, hourly), because a misconfigured `cwd` must not silently spend
 * the bot's dispatch quota, and a refusal must never reach the network.
 *
 * Nothing here awaits a job: `run()` returns as soon as the process is spawned
 * (or the job is queued), which is the hard requirement in §5.3 — a synchronous
 * 20-minute call would blow through the tool timeout and wedge the chat.
 */

import type { Logger } from 'pino';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AppConfig, BotConfig, WorkerConfig } from '../app/types.js';
import type { RemoteOs } from './workspace-guard.js';
import {
  type WorkerJobRepository,
  type WorkerJobRow,
  type WorkerJobStatus,
} from '../memory/repositories/worker-job-repository.js';
import { getHarnessAdapter } from './adapter-registry.js';
import {
  formatRejectionHead,
  parseRejectionHead,
  type HarnessAdapter,
  type StageSegment,
  type WorkerEvent,
  type WorkerRejection,
  type WorkerRejectionReason,
} from './types.js';
import { KeyedLock, LockAbortedError } from './lock.js';
import {
  DEFAULT_PAGE_BYTES,
  OutputSpill,
  pageText,
  readSpillPage,
  type OutputPage,
} from './output-spill.js';
import {
  buildJobProbeCommand,
  buildRemoteCommand,
  SshTransport,
  toSshTarget,
  type WorkerTransport,
} from './ssh-transport.js';
import { checkWorkspaceRoots } from './workspace-guard.js';
import { parseJobProbeOutput, type WorkerJobProbe } from './job-probe.js';

export type { WorkerJobProbe } from './job-probe.js';

/** Progress throttle from §16.4 — never push more than one line per 3 s. */
export const DEFAULT_PROGRESS_INTERVAL_MS = 3_000;
/** SIGTERM → SIGKILL grace (§7.5). */
export const DEFAULT_KILL_GRACE_MS = 5_000;
/** How long one boot-recovery probe may take before the link is called broken. */
const PROBE_TIMEOUT_MS = 20_000;
/** `max_jobs_per_hour` window. */
const HOUR_MS = 3_600_000;
/** Longest stage timeline kept per job (row and live event). */
const MAX_STAGE_SEGMENTS = 20;
/** Longest derived job title, ellipsis included. */
const MAX_JOB_TITLE_CHARS = 60;
/** How often a running job repeats its state while the harness is silent. */
const HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * Output that says the harness cannot authenticate, so the job can never finish.
 *
 * Deliberately limited to lines a *harness or provider* writes about its own
 * credentials: a bare `401` or `unauthorized` would fire on any job that reads a
 * server log, which is a normal thing to dispatch. Each pattern is that
 * diagnostic in one of the three harnesses this plane drives:
 *
 *  - claude's `api_retry` stream event (`{"error_status":401,
 *    "error":"authentication_failed"}`);
 *  - codex's OAuth refresh (`codex_login::auth::manager: Failed to refresh
 *    token … 403 Forbidden`);
 *  - a provider rejecting the key itself (`invalid_api_key` /
 *    `Incorrect API key provided`).
 */
const AUTH_FAILURE_PATTERNS: readonly RegExp[] = [
  /"error_status"\s*:\s*401/,
  /authentication_failed/,
  /Failed to refresh token/,
  /codex_login::auth/,
  /invalid_api_key/,
  /Incorrect API key provided/i,
];

export interface WorkerPlaneOptions {
  config: AppConfig;
  logger: Logger;
  workerJobRepository: WorkerJobRepository;
  /** Test seam; defaults to {@link SshTransport}. */
  transport?: WorkerTransport;
  /**
   * Where a dispatched job's chat updates go (§8, §16.4). Absent — the layer is
   * off, or no channel registered a sender — means the job reports nowhere and
   * the plane behaves exactly as it did before this seam existed.
   */
  jobUpdates?: WorkerJobUpdateSinkFactory;
  /** Spill directory; defaults to `<dirname(database.path)>/worker-output`. */
  spillDir?: string;
  now?: () => number;
  progressIntervalMs?: number;
  killGraceMs?: number;
}

export interface WorkerRunInput {
  /** The bot dispatching — its `policy` is the budget, its `workers` the allowlist. */
  botId: string;
  /**
   * The agent session this dispatch came from (`webui:<project>`, `feishu:<chat>`).
   * Stored on the row so the job's completion can wake that session and the model
   * does not have to poll for it.
   */
  sessionId?: string | null;
  harness: string;
  /** One-line human title for the card; derived from the prompt when omitted. */
  title?: string;
  /**
   * The job this one continues (a rerun or a `/bot continue`). The new row takes
   * that job's root and the next round number, so a board can group the chain.
   */
  parentJobId?: string;
  /** Sent on stdin only; never part of a command line (§7.1). */
  prompt: string;
  cwd: string;
  channel: string;
  chatId: string;
  /** feishu open_id / qq uid / 'owner' — the audit column (§9.4). */
  requestedBy: string;
  /** Defaults to `bot.workers[0]`. */
  workerId?: string;
  /** QQ passive-reply window (§8). */
  triggerMsg?: string | null;
  /** Continue a harness conversation (`--resume` / `--session-id`). */
  sessionRef?: string;
  /**
   * Run this job through the worker's elevation bridge (§7.6).
   *
   * Only `exec` jobs can carry it: an agent CLI cannot acquire a token it does not
   * have, so an elevated codex prompt would only fail on a UAC prompt nobody is
   * watching. Admission refuses the combination instead of dispatching it.
   */
  elevated?: boolean;
  /** Capped by `policy.max_wall_clock_ms`. */
  timeoutMs?: number;
  /** Await completion and return the summary — only for short runs (§5.3). */
  wait?: boolean;
  /** Throttled to `progressIntervalMs`; each call is one chat update. */
  onProgress?: (update: WorkerProgress) => void;
  /**
   * The job exists (the row is written, the process about to start).
   *
   * Called before {@link wait} can block, so a UI can open the task's card at
   * the dispatch instead of at its result. Must not throw into the dispatch.
   */
  onStarted?: (task: { jobId: string; title?: string }) => void;
}

export interface WorkerProgress {
  jobId: string;
  phase: 'running' | 'finished';
  /** One trimmed line — the card's "正在跑测试 (4/7)" row (§16.4). */
  line: string;
  elapsedMs: number;
  /** Set on `finished`: the status written to the row — the result card's verdict. */
  status?: WorkerJobStatus;
  /** Set on `finished`: the harness's exit code, `null` when it never exited. */
  exitCode?: number | null;
  /** The current stage (the newest `stageHistory` entry), when one has opened. */
  stage?: string;
  /** The stage timeline so far, oldest first (max 20). */
  stageHistory?: StageSegment[];
  /** Ms since the harness last wrote anything. */
  silenceMs?: number;
  /** Characters of output produced so far. */
  outputChars?: number;
  /**
   * Wall-clock budget the job runs under (v46), resolved once at dispatch. The
   * card draws elapsed/budget from this and never from the log; absent when the
   * row predates the column.
   */
  budgetMs?: number;
  /**
   * What this update is. `output` (the default) is a harness line; `state` is a
   * lifecycle tick - dispatched, queued, just started, still alive - that carries
   * no new output.
   *
   * The split exists because a job is invisible between its dispatch and its
   * first line: a queued job emits nothing at all, so the chat had no card to
   * show until the harness spoke (or the job ended). A text-only channel skips
   * `state` updates (they would spend its message budget without saying anything
   * a line of text does not), while a channel that renders the task view shows
   * them - which is what makes the task appear at dispatch instead of at the end.
   */
  kind?: 'output' | 'state';
}

/**
 * Everything a chat update needs to know about the job it reports on (§8).
 *
 * `startedAt` is the moment the dispatch was accepted, which is the closest
 * instant this process can name to the message that opened QQ's passive window:
 * using the *real* start (later still, once a queued job runs) would claim a
 * window that has already closed, and a passive send the platform rejects is
 * worse than the summary an active send costs.
 */
export interface WorkerJobUpdateContext {
  jobId: string;
  botId: string;
  /**
   * The agent session that dispatched the job; null when the caller had none.
   * A sink that reports completions back into the conversation needs this — the
   * chat id says where to speak, the session says what to resume.
   */
  sessionId: string | null;
  workerId: string;
  harness: string;
  channel: string;
  chatId: string;
  /** `worker_jobs.trigger_msg` — the message that opened the passive window. */
  triggerMsg: string | null;
  /** Epoch ms the dispatch was accepted. */
  startedAt: number;
  /** Human title of the job, as the row stored it. */
  title: string;
  /** Head of this job's chain (its own id for a fresh dispatch). */
  rootJobId: string;
  /** 1 for a fresh dispatch, the parent's round + 1 for a rerun/continue. */
  round: number;
}

/**
 * One job's chat sink. Called once per update; returning a promise is allowed so
 * an async channel push can be awaited by whoever handles it — the plane only
 * ever attaches an error handler, because a chat message may not backpressure a
 * job or fail it (§17.2).
 */
export type WorkerJobUpdateSink = (update: WorkerProgress) => void | Promise<void>;

/** Called once per dispatched job; `undefined` means this job reports nowhere. */
export type WorkerJobUpdateSinkFactory = (
  context: WorkerJobUpdateContext,
) => WorkerJobUpdateSink | undefined;

export interface WorkerRunResult {
  jobId: string;
  workerId: string;
  harness: string;
  status: WorkerJobStatus;
  /**
   * Human title of the job, as the worker_jobs row stored it. The tool result
   * carries it into the transcript so the task card names the task at the
   * dispatch point, before any detail is fetched.
   */
  title?: string;
  /** Set when `status === 'rejected'`: the machine-readable refusal (§15.4). */
  rejection?: WorkerRejection;
  /** Present on the synchronous (`wait: true`) path. */
  exitCode?: number | null;
  /** `summarize`d tail — the result card's conclusion (§16.4). */
  summary?: string;
  sessionRef?: string;
  /** PID of the local `ssh` when the job is already running. */
  pid?: number;
}

export interface WorkerJobView {
  jobId: string;
  status: WorkerJobStatus;
  workerId: string;
  harness: string;
  cwd: string;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  sessionRef: string | null;
  /** Last few lines, ready for a card — never the full output. */
  lastLines: string;
  rejection?: WorkerRejection;
  /** True while this process still holds a handle (cancel can reach it). */
  live: boolean;
  /**
   * Characters the harness has written so far, and how long ago it last wrote.
   * Present only while the job is live: the row learns its head/tail when the
   * job settles, so a status poll during the run used to answer `status: running`
   * and nothing else. A bot polling a healthy five-minute scan saw an empty
   * "last lines" block, called the job hung, and cancelled it.
   */
  outputChars?: number;
  silenceMs?: number;
  /**
   * Whether this bot's `policy.wake_on_completion` is on, so a status read can say
   * "you do not have to poll" — and stay quiet when the operator turned it off.
   */
  wakeOnCompletion?: boolean;
}

export interface WorkerOutputPage extends OutputPage {
  jobId: string;
  /** Served from the running job's spill file: more pages may follow as it writes. */
  live?: boolean;
}

export interface WorkerCancelResult {
  cancelled: boolean;
  /** Local `ssh` pid we signalled; on Windows a follow-up `taskkill` uses it. */
  killedPid?: number;
  status?: WorkerJobStatus;
  /** The kill was sent but the transport did not confirm the process died in time. */
  killUnconfirmed?: boolean;
}

export interface ReadOutputOptions {
  offset?: number;
  limit?: number;
}

/** A dispatch that passed every guard. */
interface JobPlan {
  bot: BotConfig;
  worker: WorkerConfig;
  workerId: string;
  adapter: HarnessAdapter;
  /** Normalised `cwd` (separators unified, `..` folded). */
  cwd: string;
  /** Submitted through the worker's administrator bridge (§7.6). */
  elevated: boolean;
}

type PlanResult = { ok: true; plan: JobPlan } | { ok: false; rejection: WorkerRejection };

interface LiveJob {
  readonly abort: AbortController;
  readonly finished: Promise<void>;
  markFinished: () => void;
  pid?: number;
  terminate?: (graceMs: number) => void;
  /** Newest output of the running job; set once its transport is up. */
  progress?: () => { tail: string; chars: number; lastOutputAt: number };
  /** Spill file of the running job: the only full log that exists before it settles. */
  spillPath?: string;
  /** When the harness last wrote a line (0 before the first one). */
  lastOutputAt?: number;
  /**
   * Why the plane ended the job: the operator cancelled it, the wall clock ran
   * out, or the harness was stuck / could not authenticate. `stall` and `auth`
   * carry their own verdict — both are the plane's decision, not the harness's
   * exit code, which is why they are recorded rather than inferred from it.
   */
  terminatedBy?: 'cancel' | 'timeout' | 'stall' | 'auth' | 'final';
  /** Stage timeline (ring, newest kept); persisted to `stage_log` on each change. */
  stages: StageSegment[];
  /** Epoch ms the current stage opened. */
  stageStartedAt: number;
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * Await at most `ms`, reporting whether the promise settled in time.
 *
 * The timer is unref'd and cleared on settle: a synchronous dispatch must be
 * able to give up on a job (a queued one, or one stuck on an SSH link) without
 * holding the process open or leaving a timer behind.
 */
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise.then(() => true), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A sleep that ends early when the job is aborted (cancel still answers at once). */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    // An abort between the check above and the listener would otherwise sleep
    // the full slice before noticing.
    if (signal.aborted) done();
  });
}

/** Did this write lose the cross-process race for a directory's running slot? */
function isRunningSlotConflict(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  const message = (err as { message?: string }).message ?? '';
  // SQLite names the columns, not the index: the primary key conflict says
  // `worker_jobs.id`, the running-directory guard says worker_id + cwd.
  return (
    code === 'SQLITE_CONSTRAINT_UNIQUE' &&
    message.includes('worker_jobs.worker_id') &&
    message.includes('worker_jobs.cwd')
  );
}

function createJobId(): string {
  return `job_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * A card title from a prompt: the first non-empty line, without list/markdown
 * markers, whitespace collapsed, capped at {@link MAX_JOB_TITLE_CHARS}.
 *
 * Used when the caller gave no `title` (an exec script, an older caller): a card
 * that says `job_xxx` tells the operator nothing, while the prompt's first line
 * is exactly what the job is about. Exported for its own test.
 */
export function deriveJobTitle(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '';
  const stripped = firstLine
    // list markers and headings first, so `- **fix**` keeps its words
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^>\s?/, '')
    // inline emphasis / code markers, then whitespace
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length <= MAX_JOB_TITLE_CHARS) return stripped;
  return `${stripped.slice(0, MAX_JOB_TITLE_CHARS - 1).trimEnd()}…`;
}

/**
 * The `(worker, cwd)` key of the directory lock.
 *
 * Windows paths are case-insensitive, so `E:\Code\shop` and `e:\code\shop`
 * are the same directory and must be the same key - otherwise a dispatch that
 * spells the drive differently runs beside a job editing the same files, which
 * is exactly what the lock exists to prevent. The rest of the path handling
 * already compares case-insensitively; this is where it became a key.
 */
function lockKeyFor(workerId: string, cwd: string, os: RemoteOs): string {
  return `${workerId}\u0000${os === 'windows' ? cwd.toLowerCase() : cwd}`;
}

function resolveTimeoutMs(requested: number | undefined, cap: number): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) return cap;
  return Math.min(Math.trunc(requested), cap);
}

/**
 * `summarize` of the row's harness, or the raw tail when the row names a harness
 * this build no longer supports. Going through the adapter keeps a smarter
 * conclusion a one-file change for a harness that wants one.
 */
function summarize(harness: string, text: string): string {
  const adapter = getHarnessAdapter(harness);
  return adapter ? adapter.summarize(text) : text.slice(-600);
}

/** Prose companion to a rejection's JSON code — for the model and the card. */
function describeRejection(rejection: WorkerRejection): string {
  const detail = rejection.detail ?? {};
  switch (rejection.reason) {
    case 'unknown_bot':
      return `bot '${String(detail.bot ?? '')}' is not in bots.items`;
    case 'worker_not_configured':
      return `bot '${String(detail.bot ?? '')}' lists no workers in bots.items[].workers`;
    case 'unknown_worker':
      return `worker '${String(detail.worker ?? '')}' is not in workers:`;
    case 'worker_not_allowed':
      return `bot '${String(detail.bot ?? '')}' may not dispatch to worker '${String(
        detail.worker ?? '',
      )}' (allowed: ${String(detail.allowed ?? 'none')})`;
    case 'harness_not_supported':
      return `harness '${String(detail.harness ?? '')}' is not supported on worker '${String(
        detail.worker ?? '',
      )}'`;
    case 'cwd_outside_workspace_roots':
      return `cwd '${String(detail.cwd ?? '')}' is outside workspace_roots (${
        String(detail.roots ?? '') || 'none configured'
      })`;
    case 'concurrency_limit':
      return `worker dispatch refused: ${String(
        detail.limit ?? '',
      )} jobs already running for this bot (max_concurrency)`;
    case 'elevation_not_allowed':
      return `elevation refused: ${String(detail.hint ?? 'policy.allow_elevated')} (${String(
        detail.bot ?? detail.harness ?? '',
      )})`;
    case 'elevation_not_configured':
      return `worker '${String(detail.worker ?? '')}' has no elevation bridge configured (${String(
        detail.hint ?? 'workers[].elevated_root',
      )})`;
    case 'hourly_limit':
      return `worker dispatch refused: ${String(
        detail.limit ?? '',
      )} jobs in the last hour (max_jobs_per_hour)`;
    default:
      return `worker dispatch refused: ${rejection.reason}`;
  }
}

export class WorkerPlane {
  private config: AppConfig;
  private readonly logger: Logger;
  private readonly jobs: WorkerJobRepository;
  private readonly transport: WorkerTransport;
  private readonly jobUpdates: WorkerJobUpdateSinkFactory | undefined;
  private readonly spillDir: string;
  private readonly now: () => number;
  private readonly progressIntervalMs: number;
  private readonly killGraceMs: number;
  private readonly locks = new KeyedLock();
  /**
   * Who holds each (worker, cwd) slot, for the queue log. In-process only, like
   * the lock itself: a restarted gateway has nothing to report about the jobs
   * the previous process held.
   */
  private readonly lockHolders = new Map<string, { jobId: string; at: number }>();
  private readonly live = new Map<string, LiveJob>();
  /**
   * Jobs whose result was handed back by their own `worker_run` call (§16.3).
   *
   * The dispatch waits up to 30 s for a short job, so the model already has the
   * answer; waking the conversation again would say the same thing twice. Keyed by
   * job id and only ever read in this process, which is where both events happen.
   */
  private readonly answered = new Set<string>();

  constructor(options: WorkerPlaneOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.jobs = options.workerJobRepository;
    this.transport = options.transport ?? new SshTransport({ logger: options.logger });
    this.jobUpdates = options.jobUpdates;
    this.spillDir =
      options.spillDir ?? path.join(path.dirname(options.config.database.path), 'worker-output');
    this.now = options.now ?? (() => Date.now());
    this.progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  }

  /**
   * Dispatch one job. Returns as soon as the row exists and the process is
   * spawned (or the job is queued behind another one on the same cwd).
   */
  async run(input: WorkerRunInput): Promise<WorkerRunResult> {
    const planResult = this.planJob(input);
    const jobId = createJobId();

    if (!planResult.ok) {
      this.recordRejection(jobId, input, planResult.rejection);
      return {
        jobId,
        workerId: input.workerId ?? '',
        harness: input.harness,
        status: 'rejected',
        rejection: planResult.rejection,
        // A refusal still has a row (recordRejection wrote it), so the card
        // anchored at the dispatch point can name the task too.
        title: this.jobs.findById(jobId)?.title ?? undefined,
      };
    }

    const plan = planResult.plan;
    // The budget is resolved ONCE, here, and both the row and the transport use
    // this value: a second `resolveTimeoutMs` call in `runTransport` could only
    // drift from what the card was told the limit is.
    const timeoutMs = resolveTimeoutMs(input.timeoutMs, plan.bot.policy.max_wall_clock_ms);
    const lockKey = lockKeyFor(plan.workerId, plan.cwd, plan.worker.os);
    const slot = this.locks.tryAcquire(lockKey);
    if (slot) this.lockHolders.set(lockKey, { jobId, at: this.now() });
    const startedAt = this.now();
    const deferred = createDeferred();
    const state: LiveJob = {
      abort: new AbortController(),
      finished: deferred.promise,
      markFinished: deferred.resolve,
      stages: [],
      stageStartedAt: startedAt,
    };

    // Everything from the identity lookup to the hand-over runs under one
    // catch: `executeJob`'s finally is the only thing that releases the slot,
    // and it does not exist yet here. A throw in between (a database error, the
    // insert itself, the sink factory) would otherwise leak the directory lock
    // and every later dispatch on this cwd would queue behind a job that
    // cannot finish.
    let execution: Promise<void>;
    let title: string;
    let inserted: WorkerJobRow | undefined;
    let initialStatus: WorkerJobStatus = 'queued';
    try {
      const identity = this.taskIdentity(input, jobId);
      title = identity.title;
      const { rootJobId, roundNo } = identity;

      const insertRow = (status: WorkerJobStatus): void => {
        this.jobs.insert({
          id: jobId,
          botId: input.botId,
          workerId: plan.workerId,
          harness: plan.adapter.id,
          prompt: input.prompt,
          cwd: plan.cwd,
          channel: input.channel,
          chatId: input.chatId,
          requestedBy: input.requestedBy,
          status,
          triggerMsg: input.triggerMsg ?? null,
          startedAt,
          sessionId: input.sessionId ?? null,
          title,
          rootJobId,
          roundNo,
          timeoutMs,
        });
      };

      // A free in-process lock is not a free directory: another gateway process
      // may hold the running slot (migration v48's partial unique index is the
      // arbiter). Fall back to `queued`; `executeJob` waits for the slot before
      // it starts the harness, exactly as it waits for a local holder.
      initialStatus = slot ? 'running' : 'queued';
      try {
        insertRow(initialStatus);
      } catch (err) {
        if (initialStatus !== 'running' || !isRunningSlotConflict(err)) throw err;
        initialStatus = 'queued';
        insertRow(initialStatus);
      }

      if (initialStatus === 'queued') {
        // A queued job waits on an in-process lock, so "who holds it" is the only
        // question that separates a slow job from a stuck one. Without this line
        // the wait is invisible until it is cancelled at the next restart.
        const holder = this.lockHolders.get(lockKey);
        this.logger.info(
          {
            jobId,
            worker: plan.workerId,
            cwd: plan.cwd,
            holder: holder
              ? { jobId: holder.jobId, heldMs: Math.max(0, this.now() - holder.at) }
              : null,
          },
          '[bots] worker job queued behind another job on the same directory',
        );
      }

      this.live.set(jobId, state);

      // One sink per job, built from the dispatch itself: the chat it came from,
      // the message that opened the passive window, and the moment the window
      // opened. A refusal above never reaches here — a rejected dispatch is
      // reported to the model, not pushed to the chat (§15.4).
      // Read back from the inserted row: the sink reports the job as the ledger
      // recorded it (round and root computed above, title possibly derived).
      inserted = this.jobs.findById(jobId);
      const sink = this.jobUpdates?.({
        jobId,
        botId: input.botId,
        sessionId: input.sessionId ?? null,
        workerId: plan.workerId,
        harness: plan.adapter.id,
        channel: input.channel,
        chatId: input.chatId,
        triggerMsg: input.triggerMsg ?? null,
        startedAt,
        title: inserted?.title ?? title,
        rootJobId: inserted?.root_job_id ?? rootJobId,
        round: inserted?.round_no ?? roundNo,
      });

      // The task exists from here, not from its first output line. Tell the
      // caller now: `wait` below may hold this promise until the job is over.
      try {
        input.onStarted?.({
          jobId,
          ...((inserted?.title ?? title) ? { title: inserted?.title ?? title } : {}),
        });
      } catch {
        /* a caller's card must never fail the dispatch */
      }

      // The task exists from here, not from its first output line: a queued job can
      // wait minutes and a harness can stay silent, and until now nothing reached
      // the chat in that window. Text-only channels skip this tick; the WebUI shows
      // it, so the task is on screen from the dispatch.
      this.publishState(sink, jobId, initialStatus, state);

      execution = this.executeJob({
        jobId,
        plan,
        input,
        state,
        slot,
        startedAt,
        timeoutMs,
        sink,
      });
    } catch (err) {
      // Only the slot this dispatch holds - a queued job was never given one,
      // and deleting the holder entry would then erase the real holder's.
      if (this.lockHolders.get(lockKey)?.jobId === jobId) this.lockHolders.delete(lockKey);
      slot?.();
      this.live.delete(jobId);
      throw err;
    }

    if (input.wait) {
      // The `wait` ceiling is the caller's whole promise, not just the job: a
      // queued job waits on the directory lock for up to `max_wall_clock_ms`
      // before it even starts, so awaiting `execution` here could block a tool
      // call for 30 minutes. Give up at the resolved budget and report the job
      // as still running - the wake delivers the result when it settles.
      // give the plane's own timeout path (kill + final write) a moment to
      // settle, so a job killed at the budget reports `timeout`, not `running`.
      const waitBudgetMs = timeoutMs + this.killGraceMs * 2;
      const settled = await settleWithin(execution, waitBudgetMs);
      const row = this.jobs.findById(jobId);
      return {
        jobId,
        workerId: plan.workerId,
        harness: plan.adapter.id,
        status: row?.status ?? (settled ? 'error' : 'running'),
        title: row?.title ?? title,
        exitCode: row?.exit_code ?? null,
        summary: settled
          ? plan.adapter.summarize(row?.output_tail ?? row?.output_head ?? '')
          : `[plane] still running after ${waitBudgetMs}ms; the result is delivered when it settles`,
        sessionRef: row?.session_ref ?? undefined,
      };
    }

    // Background execution: the rejection is already in the row (executeJob
    // never throws), so this handler is a last-resort log, not control flow.
    execution.catch((err: unknown) => {
      this.logger.error({ err, jobId }, '[bots] worker job crashed outside its own error path');
    });

    return {
      jobId,
      workerId: plan.workerId,
      harness: plan.adapter.id,
      status: initialStatus,
      title: inserted?.title ?? title,
      pid: state.pid,
    };
  }

  /**
   * Swap the config the plane reads, for hot reload (MyDocs §17.4).
   *
   * Deliberately not a rebuild: live jobs keep the plan (worker, cwd, policy
   * ceiling) they were admitted with, because a config edit must not silently
   * retime or redirect work that is already running. Only the next admission
   * sees the new `bots:` / `workers:` values.
   */
  updateConfig(config: AppConfig): void {
    this.config = config;
  }

  /**
   * Ask the worker what became of a job this process did not dispatch (§7.5).
   *
   * The phone dying does not stop the far side: the ssh channel drops, the remote
   * `oma-runner` keeps running, and its own state files are the only surviving
   * record of what happened. A restart reads them back so a finished job is
   * reported with its real exit code and tail, and a still-running one is
   * re-attached to instead of being declared lost.
   *
   * Returns `undefined` when this job cannot be probed at all: no worker/state
   * directory, an unknown worker, or a probe that failed to produce a JSON line.
   * The caller then keeps today's honest "unknown" path rather than inventing one.
   */
  async probeJob(jobId: string): Promise<WorkerJobProbe | undefined> {
    const row = this.jobs.findById(jobId);
    if (!row) return undefined;
    const worker = this.config.workers?.find((item) => item.id === row.worker_id);
    if (!worker?.state_dir && !worker?.elevated_root) return undefined;

    const command = buildJobProbeCommand({
      shell: worker.shell,
      runner: worker.runner,
      os: worker.os,
      jobId,
      ...(worker.state_dir ? { stateDir: worker.state_dir } : {}),
      // Elevated jobs are owned by the bridge's task, which outlives the ssh
      // session — the only Windows case where a job literally survives the phone.
      ...(worker.elevated_root ? { elevatedRoot: worker.elevated_root } : {}),
    });

    const lines: string[] = [];
    let stderr = '';
    const run = this.transport.run({
      target: toSshTarget(worker),
      command,
      prompt: '',
      onStdoutLine: (line) => lines.push(line),
      onStderrLine: (line) => {
        stderr = `${stderr}${line}\n`;
      },
    });
    // A probe is a read of one small directory; anything slower is a broken link,
    // and waiting on it would hold the boot recovery hostage.
    const guard = setTimeout(() => run.terminate(this.killGraceMs), PROBE_TIMEOUT_MS);
    guard.unref?.();
    const result = await run.done.finally(() => clearTimeout(guard));

    const parsed = parseJobProbeOutput(lines);
    if (!parsed) {
      this.logger.debug(
        { jobId, worker: worker.id, exitCode: result.exitCode, stderr: stderr.slice(0, 400) },
        '[bots] worker job probe produced no state',
      );
      return undefined;
    }
    return { ...parsed, workerId: worker.id };
  }

  /**
   * Where a job with no explicit `cwd` should run.
   *
   * `worker_exec` needs one (the workspace guard checks it) but the model should
   * not have to know a path to run `Get-Service`. The bot's first allowed worker's
   * first `workspace_root` is the same directory a dispatch defaults to, so the
   * answer is never a directory the bot could not otherwise touch.
   */
  defaultCwd(botId: string, workerId?: string): string | undefined {
    const bot = this.config.bots?.items.find((item) => item.id === botId);
    const target = workerId ?? bot?.workers[0];
    if (!target || (bot && !bot.workers.includes(target))) return undefined;
    const worker = this.config.workers?.find((item) => item.id === target);
    return worker?.workspace_roots[0];
  }

  /** One job, scoped to the bot that may see it. */
  getStatus(botId: string, jobId: string): WorkerJobView | undefined {
    const row = this.jobs.findById(jobId);
    if (!row || row.bot_id !== botId) return undefined;
    const rejection = parseRejectionHead(row.output_head);
    const live = this.live.get(jobId);
    const progress = live?.progress?.();
    const policy = this.config.bots?.items?.find((bot) => bot.id === row.bot_id)?.policy;
    // A live job's row has no tail yet, so the harness's running output is the
    // only thing that can prove it is working — and a poll that returns the same
    // "running" as five minutes ago is what drives a model to cancel a good job.
    const lastLines = summarize(
      row.harness,
      progress && progress.tail.length > 0
        ? progress.tail
        : (row.output_tail ?? row.output_head ?? ''),
    );
    return {
      jobId,
      status: row.status,
      workerId: row.worker_id,
      harness: row.harness,
      cwd: row.cwd,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      exitCode: row.exit_code,
      sessionRef: row.session_ref,
      lastLines,
      ...(rejection ? { rejection } : {}),
      live: live !== undefined,
      ...(policy ? { wakeOnCompletion: policy.wake_on_completion !== false } : {}),
      ...(progress
        ? {
            outputChars: progress.chars,
            silenceMs: Math.max(0, this.now() - progress.lastOutputAt),
          }
        : {}),
    };
  }

  /** Record that a dispatch returned this job's result itself (§16.3). */
  markAnswered(jobId: string): void {
    this.answered.add(jobId);
  }

  /** Forget the claim — the job outlived the dispatch's grace period. */
  clearAnswered(jobId: string): void {
    this.answered.delete(jobId);
  }

  /** True when the dispatching call already delivered this job's result. */
  wasAnswered(jobId: string): boolean {
    return this.answered.has(jobId);
  }

  /**
   * Wait a bounded time for a job to settle; true when it did.
   *
   * Exists for the grace period a dispatch gets (§16.3): a 23–61 s harness job is
   * the common case, and a model that has to poll for it burns a tool round per
   * look — one run polled five times and then re-dispatched the same work in the
   * 26 s it took the first job to finish. Waiting a little inside the call is
   * cheaper than any of that.
   */
  async waitForSettle(botId: string, jobId: string, ms: number): Promise<boolean> {
    const row = this.jobs.findById(jobId);
    if (!row || row.bot_id !== botId) return false;
    if (row.ended_at !== null) return true;
    const state = this.live.get(jobId);
    if (!state) {
      // No live handle but no end time either: the job is queued or the row was
      // written by another process. Report what the row says rather than wait on
      // a promise that does not exist here.
      return this.jobs.findById(jobId)?.ended_at != null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
    });
    try {
      return await Promise.race([state.finished.then(() => true), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * One page of a job's output (§16.5).
   *
   * A job whose output stayed inside the row's head+tail has no spill file, so
   * the same paging is applied to the composed head+tail text — the caller never
   * has to know which storage answered.
   */
  async readOutput(
    botId: string,
    jobId: string,
    options: ReadOutputOptions = {},
  ): Promise<WorkerOutputPage | undefined> {
    const row = this.jobs.findById(jobId);
    if (!row || row.bot_id !== botId) return undefined;
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const limit = Math.max(1, Math.trunc(options.limit ?? DEFAULT_PAGE_BYTES));

    // A running job has no head/tail on its row yet - those are written when it
    // settles. Its spill file is already on disk once output passed the head
    // window; before that the live tail in memory is all there is. Either way,
    // answer from the run instead of returning an empty page for a job that is
    // plainly writing output.
    const live = this.live.get(jobId);
    if (live) {
      if (live.spillPath) {
        try {
          const page = await readSpillPage(live.spillPath, offset, limit);
          return { jobId, ...page, live: true };
        } catch (err) {
          // The file opens only past the head window; a short job has none yet.
          this.logger.debug({ err, jobId }, '[bots] live spill not readable yet');
        }
      }
      const progress = live.progress?.();
      if (progress && progress.tail.length > 0) {
        return { jobId, ...pageText(progress.tail, offset, limit), live: true };
      }
    }

    if (row.output_full) {
      try {
        const page = await readSpillPage(row.output_full, offset, limit);
        return { jobId, ...page };
      } catch (err) {
        // A deleted spill file must not break the job detail page: fall through
        // to the head+tail the row still holds.
        this.logger.warn({ err, jobId }, '[bots] spill file unreadable, serving row output');
      }
    }
    const composed = [row.output_head ?? '', row.output_tail ?? '']
      .filter((part) => part.length > 0)
      .join('\n\n');
    return { jobId, ...pageText(composed, offset, limit) };
  }

  /**
   * Stop a job: SIGTERM, then SIGKILL after the grace period (§7.5).
   *
   * A `queued` job is cancelled through its abort signal instead — it never
   * started, so there is no process to signal and no pid to report.
   */
  async cancel(botId: string, jobId: string): Promise<WorkerCancelResult> {
    const row = this.jobs.findById(jobId);
    if (!row || row.bot_id !== botId) return { cancelled: false };

    // A settled row has nothing to kill: report its state instead of pretending
    // we cancelled something (and do not overwrite a `success` with `cancelled`).
    if (row.status !== 'queued' && row.status !== 'running') {
      return { cancelled: false, status: row.status };
    }

    const state = this.live.get(jobId);
    if (!state) {
      // No local handle: the row was left by an earlier process (the boot sweep
      // marks those `orphaned`). Honour the user's intent anyway.
      this.jobs.update(jobId, { status: 'cancelled', endedAt: this.now() });
      return { cancelled: true, status: 'cancelled' };
    }

    state.terminatedBy = 'cancel';
    state.abort.abort();
    state.terminate?.(this.killGraceMs);
    // A transport stuck on a dead SSH link may never emit `close`, and
    // `state.finished` only resolves in `executeJob`'s finally. Bound the wait:
    // the kill was sent, and a user-facing stop must always answer.
    const confirmed = await settleWithin(state.finished, this.killGraceMs * 2);
    if (!confirmed) {
      // The row is deliberately left `running`: the process may still be alive
      // (a stuck SSH link is exactly the case where `close` never comes), and
      // writing `cancelled` would release the cross-process directory slot
      // (migration v48) to another dispatch on the same worktree. Boot recovery
      // settles it once the state is readable again.
      this.logger.warn(
        { jobId, pid: state.pid },
        '[bots] cancel could not confirm the process died within the grace deadline',
      );
    }
    const after = this.jobs.findById(jobId);
    return {
      cancelled: true,
      ...(state.pid !== undefined ? { killedPid: state.pid } : {}),
      status: after?.status,
      ...(confirmed ? {} : { killUnconfirmed: true }),
    };
  }

  /** Terminate every job this process started (hot reload / shutdown). */
  async shutdown(): Promise<void> {
    const states = [...this.live.values()];
    for (const state of states) {
      state.terminatedBy = 'cancel';
      state.abort.abort();
      state.terminate?.(this.killGraceMs);
    }
    // Shutdown must not hang on the same unresponsive transport cancel guards
    // against: give the processes their grace period, then let the process exit.
    const settled = await settleWithin(
      Promise.all(states.map((state) => state.finished)),
      this.killGraceMs * 2,
    );
    if (!settled) {
      this.logger.warn(
        { jobs: states.length },
        '[bots] shutdown deadline reached with jobs still settling; continuing',
      );
    }
  }

  // ── Admission ──

  /**
   * Guards, in the order the supervisor fixed: static checks first (they cost
   * nothing and must fail closed), then the §15.4 circuit breakers.
   */
  private planJob(input: WorkerRunInput): PlanResult {
    const reject = (
      reason: WorkerRejectionReason,
      detail: Record<string, string | number> = {},
    ): PlanResult => ({ ok: false, rejection: { reason, detail } });

    const bot = this.config.bots?.items.find((item) => item.id === input.botId);
    if (!bot) return reject('unknown_bot', { bot: input.botId });
    if (bot.workers.length === 0) return reject('worker_not_configured', { bot: bot.id });

    const workerId = input.workerId ?? bot.workers[0];
    if (!bot.workers.includes(workerId)) {
      return reject('worker_not_allowed', {
        bot: bot.id,
        worker: workerId,
        allowed: bot.workers.join(','),
      });
    }

    const worker = this.config.workers?.find((item) => item.id === workerId);
    if (!worker) return reject('unknown_worker', { worker: workerId });

    const adapter = getHarnessAdapter(input.harness);
    if (!adapter) return reject('harness_not_supported', { harness: input.harness });

    // §7.6: elevation is a privilege grant, so it is refused before any work is
    // planned. Four conditions, each one an operator decision:
    //   1. the job is an exec (an agent CLI cannot hand a token to a bridge),
    //   2. this bot may elevate (policy.allow_elevated, default false),
    //   3. this worker has a bridge (workers[].elevated_root),
    //   4. the worker's exec_shell is PowerShell: the bridge runs the script with
    //      `-EncodedCommand`, so a bash script would be handed to PowerShell.
    if (input.elevated) {
      if (adapter.id !== 'exec') {
        return reject('elevation_not_allowed', {
          harness: adapter.id,
          hint: 'elevation requires harness=exec',
        });
      }
      if (!bot.policy.allow_elevated) {
        return reject('elevation_not_allowed', { bot: bot.id, hint: 'policy.allow_elevated' });
      }
      if (!worker.elevated_root) {
        return reject('elevation_not_configured', { worker: worker.id, hint: 'elevated_root' });
      }
      if (worker.exec_shell !== 'powershell') {
        return reject('elevation_not_allowed', {
          worker: worker.id,
          hint: 'the elevation bridge only runs PowerShell (workers[].exec_shell)',
        });
      }
    }
    if (!worker.harnesses.includes(adapter.id)) {
      return reject('harness_not_supported', {
        harness: adapter.id,
        worker: worker.id,
        supported: worker.harnesses.join(','),
      });
    }

    const workspace = checkWorkspaceRoots(input.cwd, worker.workspace_roots, worker.os);
    if (!workspace.allowed) {
      return reject('cwd_outside_workspace_roots', {
        cwd: workspace.resolvedCwd,
        roots: worker.workspace_roots.join(','),
      });
    }

    // Circuit breakers last: a refusal above must not consume budget, and a
    // refusal here must not have touched the network.
    const live = this.jobs.listLive().filter((row) => row.bot_id === bot.id).length;
    if (live >= bot.policy.max_concurrency) {
      return reject('concurrency_limit', { limit: bot.policy.max_concurrency, live });
    }
    const lastHour = this.jobs.countStartedSince(bot.id, this.now() - HOUR_MS);
    if (lastHour >= bot.policy.max_jobs_per_hour) {
      return reject('hourly_limit', { limit: bot.policy.max_jobs_per_hour, lastHour });
    }

    return {
      ok: true,
      plan: {
        bot,
        worker,
        workerId: worker.id,
        adapter,
        cwd: workspace.resolvedCwd,
        elevated: input.elevated === true,
      },
    };
  }

  /**
   * Task identity for a new row: the caller's title (or the prompt's first
   * line), the chain's root, and the round.
   *
   * Shared by an accepted dispatch and a refused one: a rejection is still a
   * job the board lists, and a card titled `job_xxx` is what this whole lane is
   * fixing. A rerun/continue inherits its parent's root and the next round; a
   * fresh dispatch is its own root at round 1.
   */
  private taskIdentity(
    input: WorkerRunInput,
    jobId: string,
  ): { title: string; rootJobId: string; roundNo: number } {
    const parent = input.parentJobId ? this.jobs.findById(input.parentJobId) : undefined;
    if (!parent) {
      return {
        title: input.title?.trim() || deriveJobTitle(input.prompt),
        rootJobId: jobId,
        roundNo: 1,
      };
    }
    const rootJobId = parent.root_job_id ?? parent.id;
    // The family's next round, not the parent's + 1: rerunning round 1 twice
    // would otherwise produce two rows both labelled round 2, and the family
    // list (ordered by start time, labelled by round) would show a duplicate.
    const family = this.jobs.listByRoot(rootJobId, 100);
    const roundNo = Math.max(parent.round_no, ...family.map((row) => row.round_no)) + 1;
    return { title: input.title?.trim() || deriveJobTitle(input.prompt), rootJobId, roundNo };
  }

  /**
   * Write the refusal as a `rejected` row (§15.4): a row, not an exception, so
   * the audit trail shows what was asked and why it never ran. The first line of
   * `output_head` is the machine-readable code, the second the prose.
   */
  private recordRejection(jobId: string, input: WorkerRunInput, rejection: WorkerRejection): void {
    const at = this.now();
    const { title, rootJobId, roundNo } = this.taskIdentity(input, jobId);
    this.jobs.insert({
      id: jobId,
      botId: input.botId,
      workerId: input.workerId ?? '',
      harness: input.harness,
      prompt: input.prompt,
      cwd: input.cwd,
      channel: input.channel,
      chatId: input.chatId,
      requestedBy: input.requestedBy,
      status: 'rejected',
      triggerMsg: input.triggerMsg ?? null,
      startedAt: at,
      title,
      rootJobId,
      roundNo,
    });
    this.jobs.update(jobId, {
      endedAt: at,
      outputHead: `${formatRejectionHead(rejection)}\n${describeRejection(rejection)}`,
    });
    this.logger.info(
      { jobId, reason: rejection.reason, detail: rejection.detail, bot: input.botId },
      '[bots] worker dispatch rejected',
    );
  }

  // ── Execution ──

  private async executeJob(context: {
    jobId: string;
    plan: JobPlan;
    input: WorkerRunInput;
    state: LiveJob;
    slot: (() => void) | undefined;
    startedAt: number;
    /** Resolved wall-clock budget; the same value stored on the row. */
    timeoutMs: number;
    sink: WorkerJobUpdateSink | undefined;
  }): Promise<void> {
    const { jobId, plan, input, state, startedAt, timeoutMs, sink } = context;
    let slot = context.slot;
    try {
      if (!slot) {
        // Queued: another job holds this (worker, cwd). A holder that is no
        // longer live leaked its key (a dispatch that threw between taking the
        // lock and handing it over): reclaiming it here keeps one bad dispatch
        // from freezing the directory. The wait itself is bounded by the
        // job's own wall clock so a stuck holder cannot queue forever.
        const waitKey = lockKeyFor(plan.workerId, plan.cwd, plan.worker.os);
        const holder = this.lockHolders.get(waitKey);
        if (holder && !this.live.has(holder.jobId)) {
          this.logger.warn(
            { jobId, worker: plan.workerId, cwd: plan.cwd, holder },
            '[bots] reclaiming a leaked directory lock',
          );
          this.lockHolders.delete(waitKey);
          this.locks.reset(waitKey);
        }
        try {
          slot = await this.locks.acquire(waitKey, {
            timeoutMs: plan.bot.policy.max_wall_clock_ms,
            signal: state.abort.signal,
          });
        } catch (err) {
          const cancelled = err instanceof LockAbortedError || state.terminatedBy === 'cancel';
          const status: WorkerJobStatus = cancelled ? 'cancelled' : 'timeout';
          const note = cancelled
            ? '[plane] cancelled while queued\n'
            : `[plane] timed out waiting for another job on ${plan.cwd}\n`;
          this.jobs.update(jobId, {
            status,
            endedAt: this.now(),
            outputHead: note,
            outputTail: note,
          });
          // A job that never ran still settles, and the chat that dispatched it
          // is waiting on it — so it gets the same completion update.
          this.publish(sink, {
            jobId,
            phase: 'finished',
            line: note.trim(),
            elapsedMs: Math.max(0, this.now() - startedAt),
            status,
            exitCode: null,
          });
          this.logger.info({ jobId, status }, '[bots] worker job left the queue');
          return;
        }
      }

      this.lockHolders.set(lockKeyFor(plan.workerId, plan.cwd, plan.worker.os), {
        jobId,
        at: this.now(),
      });
      // The in-process lock is ours, but the directory may still be busy in
      // another gateway process sharing this database (migration v48). Claim the
      // running slot before starting anything; the row stays `queued` until then.
      if (
        !this.tryClaimRunningSlot(jobId) &&
        !(await this.waitForRunningSlot(jobId, plan, state, startedAt, timeoutMs, sink))
      ) {
        return;
      }
      // Queued → running is a visible change: the card stops saying 排队中 and
      // the elapsed starts from the real start, not from the dispatch.
      this.publishState(sink, jobId, 'running', state);
      await this.runTransport(jobId, plan, input, state, timeoutMs, sink);
    } catch (err) {
      this.logger.error({ err, jobId }, '[bots] worker job failed');
      this.jobs.update(jobId, { status: 'error', endedAt: this.now() });
      this.publish(sink, {
        jobId,
        phase: 'finished',
        line: err instanceof Error ? err.message : String(err),
        elapsedMs: Math.max(0, this.now() - startedAt),
        status: 'error',
        exitCode: null,
      });
    } finally {
      const lockKey = lockKeyFor(plan.workerId, plan.cwd, plan.worker.os);
      if (this.lockHolders.get(lockKey)?.jobId === jobId) this.lockHolders.delete(lockKey);
      slot?.();
      this.live.delete(jobId);
      state.markFinished();
    }
  }

  /**
   * One attempt at the cross-process running slot; false means another process
   * holds it. Synchronous on success on purpose: `executeJob` must reach the
   * transport (which records pid/terminate) before `run()` hands control back.
   */
  private tryClaimRunningSlot(jobId: string): boolean {
    try {
      this.jobs.update(jobId, { status: 'running', startedAt: this.now() });
      return true;
    } catch (err) {
      if (!isRunningSlotConflict(err)) throw err;
      return false;
    }
  }

  /**
   * Wait for the cross-process running slot for `(worker, cwd)`.
   *
   * The in-memory lock already serialised this process; the unique index from
   * migration v48 is what serialises two processes that share the database. A
   * conflict means the other process is running a job here, so wait for it -
   * bounded by the job's own wall clock and interruptible by cancel - instead
   * of starting a second agent in the same worktree.
   */
  private async waitForRunningSlot(
    jobId: string,
    plan: JobPlan,
    state: LiveJob,
    startedAt: number,
    timeoutMs: number,
    sink: WorkerJobUpdateSink | undefined,
  ): Promise<boolean> {
    const deadline = this.now() + timeoutMs;
    for (;;) {
      if (this.tryClaimRunningSlot(jobId)) return true;
      const cancelled = state.abort.signal.aborted || state.terminatedBy === 'cancel';
      if (cancelled || this.now() >= deadline) {
        const status: WorkerJobStatus = cancelled ? 'cancelled' : 'timeout';
        const note = cancelled
          ? '[plane] cancelled while waiting for another process to release the directory\n'
          : `[plane] timed out waiting for another process's job on ${plan.cwd}\n`;
        this.jobs.update(jobId, {
          status,
          endedAt: this.now(),
          outputHead: note,
          outputTail: note,
        });
        this.publish(sink, {
          jobId,
          phase: 'finished',
          line: note.trim(),
          elapsedMs: Math.max(0, this.now() - startedAt),
          status,
          exitCode: null,
        });
        this.logger.info({ jobId, status }, '[bots] worker job left the cross-process queue');
        return false;
      }
      await sleepAbortable(Math.min(2_000, deadline - this.now()), state.abort.signal);
    }
  }

  private async runTransport(
    jobId: string,
    plan: JobPlan,
    input: WorkerRunInput,
    state: LiveJob,
    timeoutMs: number,
    sink: WorkerJobUpdateSink | undefined,
  ): Promise<void> {
    const policy = plan.bot.policy;
    const spill = new OutputSpill({
      jobId,
      dir: this.spillDir,
      maxBytes: policy.max_output_bytes,
    });
    state.spillPath = spill.currentPath;
    // From here on a status poll can see what the harness is doing (§16.3):
    // `state.progress` reads the spill's live tail, `state.lastOutputAt` answers
    // "has it said anything lately?". Both die with the live entry.
    state.lastOutputAt = this.now();
    state.progress = () => ({
      tail: spill.tail,
      chars: spill.chars,
      lastOutputAt: state.lastOutputAt ?? startedAt,
    });
    const events: WorkerEvent[] = [];
    const startedAt = this.now();
    let lastEmitAt = 0;
    let lastLine = '';
    // A silent harness still owes the chat a sign of life: the elapsed clock
    // ticks in the browser, but "quiet for 40 s" and "still alive" have to come
    // from here. Skipped when an output line went out in the last interval.
    const heartbeat = setInterval(() => {
      if (this.now() - lastEmitAt < HEARTBEAT_INTERVAL_MS) return;
      const current = state.stages[state.stages.length - 1];
      this.publish(sink, {
        jobId,
        phase: 'running',
        kind: 'state',
        line: lastLine || `${plan.adapter.id}: running`,
        elapsedMs: Math.max(0, this.now() - startedAt),
        ...(current
          ? {
              stage: current.stage,
              stageHistory: state.stages.map((segment) => ({ ...segment })),
            }
          : {}),
        silenceMs: Math.max(0, this.now() - (state.lastOutputAt ?? startedAt)),
        outputChars: spill.chars,
        budgetMs: timeoutMs,
      });
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();
    // Set once the harness has written anything at all: from then on it is
    // working, and only the wall clock may end it.
    let sawOutput = false;
    // Why the plane killed the job, when it did — `state.terminatedBy` is also
    // written by cancel/timeout, and the verdict below has to tell them apart.
    let aborted: 'stall' | 'auth' | undefined;
    /**
     * Grace given to a harness that has reported completion to actually exit.
     *
     * A codex run on Windows printed its whole answer and then kept the ssh channel
     * open for minutes: the CLI had finished, but a grandchild it spawned still held
     * the inherited stdout pipe, so `close` never fired and the job read as
     * "running, silent" until the model cancelled it (job_113ea4d096a5: 305 s, the
     * answer already delivered). The adapter's `final` event is the harness saying
     * "I am done" — this turns that into an exit instead of waiting for a pipe.
     */
    let finalTimer: ReturnType<typeof setTimeout> | undefined;

    /**
     * Stage ring: one segment per *changed* progress line, not per tick.
     *
     * The throttle emits at most one line per 3 s, but most of those lines repeat
     * the same stage (a long test run keeps saying "running tests"). A row update
     * per tick would be pure write amplification; a row update per *change* is
     * the timeline the WebUI draws. The ring keeps the newest 20, so a chatty
     * harness cannot grow the JSON column without bound.
     */
    const recordStage = (line: string): void => {
      const stage = line.trim();
      if (!stage) return;
      const current = state.stages[state.stages.length - 1];
      if (current?.stage === stage) return;
      const at = this.now();
      if (current) current.endedAt = at;
      state.stageStartedAt = at;
      state.stages.push({ stage, startedAt: at });
      if (state.stages.length > MAX_STAGE_SEGMENTS) state.stages.shift();
      this.jobs.update(jobId, { stageLog: JSON.stringify(state.stages) });
    };

    /** Close the open segment at settle time and persist the closed timeline once. */
    const closeStages = (): void => {
      const current = state.stages[state.stages.length - 1];
      if (!current || current.endedAt !== undefined) return;
      current.endedAt = this.now();
      this.jobs.update(jobId, { stageLog: JSON.stringify(state.stages) });
    };

    const emit = (
      phase: WorkerProgress['phase'],
      line: string,
      settlement?: { status: WorkerJobStatus; exitCode: number | null },
    ): void => {
      if (phase === 'running') recordStage(line);
      const at = this.now();
      const currentStage = state.stages[state.stages.length - 1];
      const update: WorkerProgress = {
        jobId,
        phase,
        line,
        elapsedMs: Math.max(0, at - startedAt),
        ...(currentStage
          ? {
              stage: currentStage.stage,
              stageHistory: state.stages.map((segment) => ({ ...segment })),
            }
          : {}),
        silenceMs: Math.max(0, at - (state.lastOutputAt ?? startedAt)),
        outputChars: spill.chars,
        budgetMs: timeoutMs,
        ...settlement,
      };
      this.publish(input.onProgress, update);
      this.publish(sink, update);
    };

    /**
     * Kill the job, recording why.
     *
     * `run` is assigned below, so this reaches the transport through a holder:
     * the auth check on the very first line can arrive after `run` exists but the
     * closure must be defined before it. A call before assignment is a no-op, and
     * cannot happen — the lines only start flowing once the transport runs.
     */
    let terminateRun: ((graceMs: number) => void) | undefined;
    const abort = (reason: 'stall' | 'auth', note: string): void => {
      spill.append(note);
      // First reason wins: a harness that goes silent and also logs a 401 must
      // report one verdict, not whichever timer fired second.
      if (state.terminatedBy !== undefined) return;
      aborted = reason;
      state.terminatedBy = reason;
      terminateRun?.(this.killGraceMs);
    };

    /**
     * Feed one line through the auth check.
     *
     * Off by default only via `abort_on_auth_failure: false`: a 401 is retried by
     * the harness with backoff, so waiting for it is waiting for a job that is
     * already lost — a broken claude key spent 153 s in `api_retry` loops and a
     * broken codex token burned the full 7-minute wall clock.
     */
    const checkAuth = (line: string): void => {
      if (!policy.abort_on_auth_failure) return;
      if (!AUTH_FAILURE_PATTERNS.some((re) => re.test(line))) return;
      this.logger.warn(
        { jobId, worker: plan.workerId, harness: plan.adapter.id },
        '[bots] harness authentication failure',
      );
      abort(
        'auth',
        '[plane] harness cannot authenticate — aborted instead of waiting for its retries\n',
      );
    };

    const onStdoutLine = (line: string): void => {
      spill.append(`${line}\n`);
      sawOutput = true;
      state.lastOutputAt = this.now();
      checkAuth(line);
      const event = plan.adapter.parseLine(line);
      if (!event) return;
      events.push(event);
      if (event.type === 'final' && state.terminatedBy === undefined) {
        // Restarted on every `final` and left alone by ordinary progress: a harness
        // that keeps working after saying "task complete" resets nothing, but the
        // job only ends early when it goes quiet afterwards.
        if (finalTimer) clearTimeout(finalTimer);
        const graceMs = policy.final_grace_ms;
        if (graceMs > 0) {
          finalTimer = setTimeout(() => {
            if (state.terminatedBy !== undefined) return;
            state.terminatedBy = 'final';
            spill.append(
              `[plane] the harness reported completion and then stayed silent for ${graceMs}ms — ending the job\n`,
            );
            terminateRun?.(this.killGraceMs);
          }, graceMs);
          finalTimer.unref?.();
        }
      }
      if (event.text) lastLine = event.text.trim().replace(/\s+/g, ' ').slice(0, 160);
      const nowMs = this.now();
      if (nowMs - lastEmitAt >= this.progressIntervalMs) {
        lastEmitAt = nowMs;
        emit('running', lastLine || `${plan.adapter.id}: running`);
      }
    };
    const onStderrLine = (line: string): void => {
      // stderr is where a failing CLI puts its actual error; keeping it in the
      // same log (and the same tail) is what makes a failed job diagnosable.
      spill.append(`[stderr] ${line}\n`);
      sawOutput = true;
      checkAuth(line);
    };

    const command = buildRemoteCommand({
      shell: plan.worker.shell,
      runner: plan.worker.runner,
      harness: plan.adapter.id,
      cwd: plan.cwd,
      os: plan.worker.os,
      ...(plan.adapter.id === 'exec' ? { execShell: plan.worker.exec_shell } : {}),
      jobId,
      ...(input.sessionRef ? { resume: input.sessionRef } : {}),
      ...(plan.worker.state_dir ? { stateDir: plan.worker.state_dir } : {}),
      // The same allowlist this side checked textually: the runner resolves the
      // real path and refuses a junction that escaped it.
      workspaceRoots: plan.worker.workspace_roots,
      // `elevated` was admitted with a root present; passing it here is what
      // turns the runner into a client of the administrator bridge.
      ...(plan.elevated && plan.worker.elevated_root
        ? { elevatedRoot: plan.worker.elevated_root }
        : {}),
    });
    this.logger.debug(
      {
        jobId,
        worker: plan.workerId,
        harness: plan.adapter.id,
        cwd: plan.cwd,
        // The phone-side mirror of the far side's argv (§7.4) — audit only; the
        // runner owns the translation (§7.2).
        harnessArgv: plan.adapter.buildArgv({
          cwd: plan.cwd,
          ...(input.sessionRef ? { resume: input.sessionRef } : {}),
          ...(plan.adapter.id === 'exec' ? { execShell: plan.worker.exec_shell } : {}),
        }),
      },
      '[bots] worker job starting',
    );

    const run = this.transport.run({
      target: toSshTarget(plan.worker),
      command,
      prompt: input.prompt,
      onStdoutLine,
      onStderrLine,
    });
    state.pid = run.pid;
    state.terminate = (graceMs: number) => run.terminate(graceMs);
    terminateRun = state.terminate;

    const timer = setTimeout(() => {
      if (state.terminatedBy === undefined) state.terminatedBy = 'timeout';
      spill.append(`[plane] wall clock limit ${timeoutMs}ms reached\n`);
      run.terminate(this.killGraceMs);
    }, timeoutMs);
    timer.unref?.();

    // Silence watchdog: `max_wall_clock_ms` bounds a job that is working, this
    // bounds one that is stuck. A harness blocked on a login prompt, a dead OAuth
    // token or a CLI waiting on stdin writes nothing at all — codex sat silent for
    // seven minutes on a 403 token refresh before the wall clock ended it. The
    // timer is cleared by the first line, so a job that is merely slow is
    // unaffected: slow jobs keep writing.
    const firstOutputMs = policy.first_output_timeout_ms;
    const silentTimer =
      firstOutputMs > 0
        ? setTimeout(() => {
            if (sawOutput) return;
            abort(
              'stall',
              `[plane] no output in ${firstOutputMs}ms — the harness is stuck (login prompt, expired credentials, or waiting on stdin); aborted\n`,
            );
          }, firstOutputMs)
        : undefined;
    silentTimer?.unref?.();

    let result;
    try {
      result = await run.done;
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      if (silentTimer) clearTimeout(silentTimer);
      if (finalTimer) clearTimeout(finalTimer);
    }

    if (result.error) spill.append(`[transport] ${result.error}\n`);
    if (spill.chars === 0 && result.stderr.length > 0) spill.append(result.stderr);

    const status: WorkerJobStatus =
      aborted === 'auth'
        ? 'error'
        : aborted === 'stall'
          ? 'timeout'
          : state.terminatedBy === 'timeout'
            ? 'timeout'
            : state.terminatedBy === 'cancel'
              ? 'cancelled'
              : // The harness said it was done and we ended the process: the answer is
                // in the log and the exit code is ours (a kill), not its verdict.
                state.terminatedBy === 'final'
                ? 'success'
                : result.exitCode === 0
                  ? 'success'
                  : 'error';

    await spill.flush();
    if (spill.error) {
      this.logger.warn({ jobId, err: spill.error }, '[bots] output spill failed');
    }

    this.jobs.update(jobId, {
      status,
      // Our kill, not the harness's verdict: report "no exit code" rather than a
      // SIGTERM's 143/1 dressed up as the job's own.
      exitCode: state.terminatedBy === 'final' ? null : result.exitCode,
      outputHead: spill.head,
      outputTail: spill.tail,
      outputFull: spill.spillPath ?? null,
      sessionRef: plan.adapter.extractSessionId(events) ?? input.sessionRef ?? null,
      endedAt: this.now(),
    });

    // The completion notice is owed from this moment on (v44). The waker below
    // overwrites this with what actually happened; a process that dies before it
    // runs leaves `pending` behind, and the next boot delivers the notice instead
    // of sweeping the row to `orphaned` and telling nobody.
    if (input.sessionId) {
      try {
        this.jobs.markWake(jobId, 'pending');
      } catch (err) {
        this.logger.warn({ err, jobId }, '[bots] could not record the pending wake');
      }
    }

    this.logger.info(
      {
        jobId,
        worker: plan.workerId,
        harness: plan.adapter.id,
        status,
        exitCode: result.exitCode,
        terminatedBy: state.terminatedBy,
        chars: spill.chars,
        spilled: spill.spillPath !== undefined,
      },
      '[bots] worker job finished',
    );

    // The completion update carries the whole verdict — status, exit code and the
    // summarised tail — because the chat's result card renders exactly those
    // rows and cannot read the row itself (§16.4). The stage ring is closed and
    // persisted first, so the final event carries a timeline with an end time.
    //
    // The ring samples the output (one line per ≥3 s), so a chatty harness can
    // end on a line the ring never saw: one closing segment puts the end of the
    // timeline at the end of the job instead of at its last sample.
    const lastStage = state.stages[state.stages.length - 1];
    if (lastLine && lastStage?.stage !== lastLine) recordStage(lastLine);
    closeStages();
    emit('finished', plan.adapter.summarize(spill.tail || spill.head) || status, {
      status,
      exitCode: result.exitCode,
    });
  }

  /**
   * Hand one update to one sink.
   *
   * Both failure modes are absorbed here: a sink that throws synchronously and a
   * sink whose promise rejects. A chat push is a side effect of the job, never a
   * dependency of it (§17.2) — and awaiting it would let a slow channel
   * backpressure the harness stream, so a returned promise is only given an
   * error handler, not awaited.
   */
  /**
   * One lifecycle tick: the job exists and is queued/running, with no harness
   * line behind it.
   *
   * Text-only channels skip it in the delivery layer; a channel that renders
   * the task view shows it, which is what puts the task on screen at dispatch
   * and keeps it honest while a harness is silent.
   */
  private publishState(
    sink: WorkerJobUpdateSink | undefined,
    jobId: string,
    status: WorkerJobStatus,
    state: LiveJob,
  ): void {
    const row = this.jobs.findById(jobId);
    const at = this.now();
    this.publish(sink, {
      jobId,
      phase: 'running',
      kind: 'state',
      line: row?.title ?? jobId,
      elapsedMs: Math.max(0, at - (row?.started_at ?? at)),
      status,
      stageHistory: state.stages.map((segment) => ({ ...segment })),
      silenceMs: Math.max(0, at - (state.lastOutputAt ?? at)),
      outputChars: state.progress?.().chars ?? 0,
      ...(row?.timeout_ms != null ? { budgetMs: row.timeout_ms } : {}),
    });
  }

  private publish(
    sink: WorkerJobUpdateSink | ((update: WorkerProgress) => void) | undefined,
    update: WorkerProgress,
  ): void {
    if (!sink) return;
    try {
      const result = sink(update);
      if (result instanceof Promise) {
        result.catch((err: unknown) => {
          this.logger.debug({ err, jobId: update.jobId }, '[bots] job update sink rejected');
        });
      }
    } catch (err) {
      this.logger.debug({ err, jobId: update.jobId }, '[bots] job update sink threw');
    }
  }
}
