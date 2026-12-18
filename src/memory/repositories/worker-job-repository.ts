import type Database from 'better-sqlite3';
import { parseEpochMs } from '../../shared/timestamp.js';

/**
 * `worker_jobs.status` (§5.2, §7.5, §15.4).
 *
 * `orphaned` is the value a restart writes over every row still `queued` or
 * `running`: the phone cannot know whether the Windows-side process is alive, and
 * §7.5 asks the user to check rather than pretending the job failed.
 *
 * `rejected` is a **refusal**, not a failure: the §15.4 hard-deny and circuit
 * breaker path records the dispatch with its reason and never starts a
 * subprocess. It is a separate value because collapsing it into `error` would
 * make the audit trail claim codex crashed when in fact the `cwd` was outside
 * `workspace_roots` — and because a rejected row must be excluded from the
 * `max_jobs_per_hour` budget (a refused dispatch may not spend quota).
 */
export type WorkerJobStatus =
  'queued' | 'running' | 'success' | 'error' | 'timeout' | 'cancelled' | 'orphaned' | 'rejected';

/**
 * `worker_jobs.wake_state` (migration-v44) — whether the dispatching conversation
 * heard how the job ended.
 *
 * `null` is a live row: nothing has settled, so there is nothing to report yet.
 */
export type WorkerJobWakeState = 'pending' | 'woken' | 'skipped' | 'failed' | 'legacy';

/** A row of `worker_jobs` (migration-v41, MyDocs/BOT_FEATURE_PLAN.md §5.2). */
export interface WorkerJobRow {
  id: string;
  bot_id: string;
  worker_id: string;
  harness: string;
  prompt: string;
  cwd: string;
  status: WorkerJobStatus;
  exit_code: number | null;
  /** First ~8KB of output — what the model and the result card read. */
  output_head: string | null;
  /** Last ~8KB of output. */
  output_tail: string | null;
  /** Path of the spilled log once output passed `policy.max_output_bytes`. */
  output_full: string | null;
  /** Harness-side conversation id, for `--resume` / `--session-id`. */
  session_ref: string | null;
  /**
   * The agent session that dispatched the job (`webui:<project>`, `feishu:<chat>`),
   * so a completion can wake the conversation that is waiting for it. NOT
   * `session_ref`, which is the harness's own resume id. Null for a job dispatched
   * before v43 or from a context with no session.
   */
  session_id: string | null;
  requested_by: string;
  channel: string;
  chat_id: string;
  /** Original message id — the QQ passive-reply window depends on it (§8). */
  trigger_msg: string | null;
  needs_approval: boolean;
  /** Epoch ms. */
  started_at: number;
  /** Epoch ms; NULL while the job has not finished. */
  ended_at: number | null;
  /**
   * How far the completion notice got (v44). `pending` is the only value that
   * makes the gateway act on its own: it is what a restart left behind, and what
   * `recoverWakes()` consumes.
   */
  wake_state: WorkerJobWakeState | null;
  /** Free-form reason for the state — `steered`, `busy`, `no-session`, `stale`… */
  wake_note: string | null;
  /** One-line human title for the card (v45); NULL on rows from before it. */
  title: string | null;
  /** The job at the head of this chain (v45): itself for a fresh dispatch. */
  root_job_id: string | null;
  /** 1 for a fresh dispatch, `parent.round_no + 1` for a rerun/continue (v45). */
  round_no: number;
  /** JSON `StageSegment[]` (v45) — the stages the harness reported, in order. */
  stage_log: string | null;
  /**
   * Wall-clock budget resolved at dispatch (v46). NULL on rows from before the
   * column existed and on refusals, which never run: the UI then shows elapsed
   * time without a bar rather than inventing a limit.
   */
  timeout_ms: number | null;
}

export interface InsertWorkerJobInput {
  id: string;
  botId: string;
  workerId: string;
  harness: string;
  prompt: string;
  cwd: string;
  channel: string;
  chatId: string;
  requestedBy: string;
  /** Defaults to `queued`; a caller that already holds the concurrency slot passes `running`. */
  status?: WorkerJobStatus;
  triggerMsg?: string | null;
  needsApproval?: boolean;
  startedAt?: number;
  /** The dispatching agent session; see `WorkerJobRow.session_id`. */
  sessionId?: string | null;
  /** Human title; the plane fills it from the prompt when the caller omits it. */
  title?: string | null;
  /** Head of the chain; the plane writes the job's own id for a fresh dispatch. */
  rootJobId?: string | null;
  /** Defaults to 1. */
  roundNo?: number;
  /** JSON `StageSegment[]`; normally written later, on a stage change. */
  stageLog?: string | null;
  /** Resolved wall-clock budget (v46); the plane stores it once at dispatch. */
  timeoutMs?: number | null;
}

/**
 * Fields an update may carry. `undefined` means "leave alone"; `null` writes SQL
 * NULL, which is how a caller clears `ended_at` on a retry. Every field has a
 * column, so the SET clause is built from a fixed table rather than a key name.
 */
export interface WorkerJobPatch {
  status?: WorkerJobStatus;
  exitCode?: number | null;
  outputHead?: string | null;
  outputTail?: string | null;
  outputFull?: string | null;
  sessionRef?: string | null;
  needsApproval?: boolean;
  startedAt?: number;
  endedAt?: number | null;
  wakeState?: WorkerJobWakeState | null;
  wakeNote?: string | null;
  title?: string | null;
  rootJobId?: string | null;
  roundNo?: number;
  stageLog?: string | null;
  timeoutMs?: number | null;
}

const PATCH_COLUMNS: ReadonlyArray<readonly [keyof WorkerJobPatch, string]> = [
  ['status', 'status'],
  ['exitCode', 'exit_code'],
  ['outputHead', 'output_head'],
  ['outputTail', 'output_tail'],
  ['outputFull', 'output_full'],
  ['sessionRef', 'session_ref'],
  ['needsApproval', 'needs_approval'],
  ['startedAt', 'started_at'],
  ['endedAt', 'ended_at'],
  ['wakeState', 'wake_state'],
  ['wakeNote', 'wake_note'],
  ['title', 'title'],
  ['rootJobId', 'root_job_id'],
  ['roundNo', 'round_no'],
  ['stageLog', 'stage_log'],
  ['timeoutMs', 'timeout_ms'],
];

function toWorkerJobRow(raw: Record<string, unknown>): WorkerJobRow {
  return {
    id: raw.id as string,
    bot_id: raw.bot_id as string,
    worker_id: raw.worker_id as string,
    harness: raw.harness as string,
    prompt: raw.prompt as string,
    cwd: raw.cwd as string,
    status: raw.status as WorkerJobStatus,
    exit_code: raw.exit_code == null ? null : Number(raw.exit_code),
    output_head: (raw.output_head as string | null) ?? null,
    output_tail: (raw.output_tail as string | null) ?? null,
    output_full: (raw.output_full as string | null) ?? null,
    session_ref: (raw.session_ref as string | null) ?? null,
    session_id: (raw.session_id as string | null) ?? null,
    requested_by: raw.requested_by as string,
    channel: raw.channel as string,
    chat_id: raw.chat_id as string,
    trigger_msg: (raw.trigger_msg as string | null) ?? null,
    needs_approval: Number(raw.needs_approval ?? 0) !== 0,
    started_at: parseEpochMs(raw.started_at),
    ended_at: raw.ended_at == null ? null : parseEpochMs(raw.ended_at),
    wake_state: (raw.wake_state as WorkerJobWakeState | null) ?? null,
    wake_note: (raw.wake_note as string | null) ?? null,
    title: (raw.title as string | null) ?? null,
    root_job_id: (raw.root_job_id as string | null) ?? null,
    round_no: Number(raw.round_no ?? 1),
    stage_log: (raw.stage_log as string | null) ?? null,
    timeout_ms: raw.timeout_ms == null ? null : Number(raw.timeout_ms),
  };
}

/**
 * The job ledger.
 *
 * This table is the only place a dispatched job lives (§4: the phone may be
 * killed at any moment), so every state transition a user can observe — queued,
 * running, finished, orphaned — is a row update here, never memory-only state.
 * The row is written *before* the SSH call so a crash between the two leaves a
 * `running` row the boot sweep can find.
 */
export class WorkerJobRepository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  insert(input: InsertWorkerJobInput): void {
    this.db
      .prepare(
        `INSERT INTO worker_jobs
           (id, bot_id, worker_id, harness, prompt, cwd, status, exit_code,
            output_head, output_tail, output_full, session_ref, requested_by,
            channel, chat_id, trigger_msg, needs_approval, started_at, ended_at,
            session_id, title, root_job_id, round_no, stage_log, timeout_ms)
         VALUES
           (@id, @bot_id, @worker_id, @harness, @prompt, @cwd, @status, NULL,
            NULL, NULL, NULL, NULL, @requested_by,
            @channel, @chat_id, @trigger_msg, @needs_approval, @started_at, NULL,
            @session_id, @title, @root_job_id, @round_no, @stage_log, @timeout_ms)`,
      )
      .run({
        id: input.id,
        bot_id: input.botId,
        worker_id: input.workerId,
        harness: input.harness,
        prompt: input.prompt,
        cwd: input.cwd,
        status: input.status ?? 'queued',
        requested_by: input.requestedBy,
        channel: input.channel,
        chat_id: input.chatId,
        trigger_msg: input.triggerMsg ?? null,
        needs_approval: input.needsApproval ? 1 : 0,
        started_at: input.startedAt ?? Date.now(),
        session_id: input.sessionId ?? null,
        title: input.title ?? null,
        root_job_id: input.rootJobId ?? null,
        round_no: input.roundNo ?? 1,
        stage_log: input.stageLog ?? null,
        timeout_ms: input.timeoutMs ?? null,
      });
  }

  findById(id: string): WorkerJobRow | undefined {
    const row = this.db.prepare('SELECT * FROM worker_jobs WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    return row ? toWorkerJobRow(row) : undefined;
  }

  /**
   * The newest job on `workerId` that ended badly, for the prompt's health line.
   *
   * `cancelled` is excluded: stopping a job is the user's decision, not a
   * worker fault, and telling the model otherwise would teach it to distrust a
   * worker nobody blamed. Rejections are excluded too - they say what the
   * *policy* refused, not whether the host works.
   */
  latestFailure(workerId: string): WorkerJobRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM worker_jobs
          WHERE worker_id = ? AND status IN ('error', 'timeout', 'orphaned')
            AND ended_at IS NOT NULL
          ORDER BY ended_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get(workerId) as Record<string, unknown> | undefined;
    return row ? toWorkerJobRow(row) : undefined;
  }

  /** Apply the given fields only; an empty patch is a no-op, not an error. */
  update(id: string, patch: WorkerJobPatch): void {
    const assignments: string[] = [];
    const params: Record<string, unknown> = { id };
    for (const [key, column] of PATCH_COLUMNS) {
      const value = patch[key];
      if (value === undefined) continue;
      assignments.push(`${column} = @${column}`);
      params[column] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    }
    if (assignments.length === 0) return;
    this.db.prepare(`UPDATE worker_jobs SET ${assignments.join(', ')} WHERE id = @id`).run(params);
  }

  /**
   * One chat's jobs, newest first — the result card and `/bot job` (§16.4).
   *
   * `rowid` is the tiebreaker: two jobs admitted in the same millisecond have
   * equal `started_at`, and without it SQLite may return the older one first.
   */
  listByChat(channel: string, chatId: string, limit = 20): WorkerJobRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM worker_jobs
         WHERE channel = ? AND chat_id = ?
         ORDER BY started_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(channel, chatId, limit) as Array<Record<string, unknown>>;
    return rows.map(toWorkerJobRow);
  }

  /**
   * One bot's jobs, newest first — the WebUI board's "recent" zone (§16.3) and
   * the per-bot job list.
   *
   * `before` is an exclusive `started_at` cursor, which is all a reverse-
   * chronological list needs: rows are never re-sorted, so a timestamp alone
   * cannot lose one at a page boundary (unlike the inbox's `(updated_at, id)`
   * cursor, where a rename moves a row). Equal timestamps fall back to
   * `rowid` so the order is insertion order, not whatever the sorter emits.
   */
  listByBot(botId: string, limit = 20, before?: number): WorkerJobRow[] {
    const rows =
      before === undefined
        ? (this.db
            .prepare(
              `SELECT * FROM worker_jobs
               WHERE bot_id = ?
               ORDER BY started_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(botId, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT * FROM worker_jobs
               WHERE bot_id = ? AND started_at < ?
               ORDER BY started_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(botId, before, limit) as Array<Record<string, unknown>>);
    return rows.map(toWorkerJobRow);
  }

  /**
   * Every round of one task, newest first — the board groups a root job's chain.
   *
   * The same exclusive `started_at` cursor as {@link listByBot}: rounds are only
   * ever appended, so a timestamp is enough at a page boundary.
   */
  listByRoot(rootJobId: string, limit = 20, before?: number): WorkerJobRow[] {
    // `id = ?` as well as `root_job_id = ?`: a row written before v45 (or by a
    // caller that did not set a root) has a NULL root, and the head of the chain
    // must still be part of its own family.
    const rows =
      before === undefined
        ? (this.db
            .prepare(
              `SELECT * FROM worker_jobs
               WHERE root_job_id = ? OR id = ?
               ORDER BY started_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(rootJobId, rootJobId, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT * FROM worker_jobs
               WHERE (root_job_id = ? OR id = ?) AND started_at < ?
               ORDER BY started_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(rootJobId, rootJobId, before, limit) as Array<Record<string, unknown>>);
    return rows.map(toWorkerJobRow);
  }

  /** Every job still `queued` or `running`, oldest first — the concurrency gate's view. */
  listLive(): WorkerJobRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM worker_jobs
         WHERE status IN ('queued','running')
         ORDER BY started_at ASC, rowid ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(toWorkerJobRow);
  }

  /**
   * Jobs this bot started since `sinceMs`, ignoring refused dispatches.
   *
   * The `max_jobs_per_hour` circuit breaker (§15.4) counts what actually ran: a
   * misconfigured `cwd` that rejects every dispatch must not also rate-limit the
   * bot into silence, so `rejected` rows are excluded here rather than filtered
   * by the caller.
   */
  countStartedSince(botId: string, sinceMs: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total FROM worker_jobs
         WHERE bot_id = ? AND started_at >= ? AND status <> 'rejected'`,
      )
      .get(botId, sinceMs) as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }

  /**
   * Boot sweep (§7.5): a job this process did not start cannot be running, so
   * every live row becomes `orphaned` with the moment we noticed. Returns how
   * many rows were marked. Idempotent — a second call finds nothing live.
   */
  orphanLive(endedAt = Date.now()): number {
    const result = this.db
      .prepare(
        `UPDATE worker_jobs
         SET status = 'orphaned', ended_at = ?
         WHERE status IN ('queued','running')`,
      )
      .run(endedAt);
    return result.changes;
  }

  /**
   * Record how far a job's completion notice got (v44).
   *
   * Called from two sides: the plane stamps `pending` the moment a job settles
   * (before the sink fires), and the waker overwrites it with the outcome. A crash
   * in between therefore leaves `pending`, which is exactly what the boot recovery
   * looks for — the one durable trace of "this conversation was never told".
   */
  markWake(id: string, state: WorkerJobWakeState, note: string | null = null): void {
    this.db
      .prepare('UPDATE worker_jobs SET wake_state = ?, wake_note = ? WHERE id = ?')
      .run(state, note, id);
  }

  /**
   * Rows whose conversation was never told how the job ended — the boot recovery's
   * work list.
   *
   * `ended_at >= since` bounds it: a job from last week must not wake a
   * conversation because the gateway restarted. `session_id IS NOT NULL` drops the
   * pre-v43 rows that have nowhere to report to (the waker would skip them anyway).
   */
  listPendingWakes(since: number): WorkerJobRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM worker_jobs
           WHERE wake_state = 'pending'
             AND session_id IS NOT NULL
             AND ended_at IS NOT NULL
             AND ended_at >= ?
           ORDER BY ended_at ASC, rowid ASC`,
        )
        .all(since) as Record<string, unknown>[]
    ).map(toWorkerJobRow);
  }

  /**
   * Retire pending notices that are too old to deliver.
   *
   * A gateway that was off for a week would otherwise boot into a burst of wake
   * turns for conversations nobody is waiting on any more. Returned as a count
   * because the only thing the caller does with it is log.
   */
  retireStaleWakes(before: number, note = 'stale'): number {
    const result = this.db
      .prepare(
        `UPDATE worker_jobs SET wake_state = 'skipped', wake_note = ?
         WHERE wake_state = 'pending' AND ended_at IS NOT NULL AND ended_at < ?`,
      )
      .run(note, before);
    return result.changes;
  }
}
