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
            session_id)
         VALUES
           (@id, @bot_id, @worker_id, @harness, @prompt, @cwd, @status, NULL,
            NULL, NULL, NULL, NULL, @requested_by,
            @channel, @chat_id, @trigger_msg, @needs_approval, @started_at, NULL,
            @session_id)`,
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
      });
  }

  findById(id: string): WorkerJobRow | undefined {
    const row = this.db.prepare('SELECT * FROM worker_jobs WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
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

  /** One chat's jobs, newest first — the result card and `/bot job` (§16.4). */
  listByChat(channel: string, chatId: string, limit = 20): WorkerJobRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM worker_jobs
         WHERE channel = ? AND chat_id = ?
         ORDER BY started_at DESC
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
   * cursor, where a rename moves a row).
   */
  listByBot(botId: string, limit = 20, before?: number): WorkerJobRow[] {
    const rows =
      before === undefined
        ? (this.db
            .prepare(
              `SELECT * FROM worker_jobs
               WHERE bot_id = ?
               ORDER BY started_at DESC
               LIMIT ?`,
            )
            .all(botId, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT * FROM worker_jobs
               WHERE bot_id = ? AND started_at < ?
               ORDER BY started_at DESC
               LIMIT ?`,
            )
            .all(botId, before, limit) as Array<Record<string, unknown>>);
    return rows.map(toWorkerJobRow);
  }

  /** Every job still `queued` or `running`, oldest first — the concurrency gate's view. */
  listLive(): WorkerJobRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM worker_jobs
         WHERE status IN ('queued','running')
         ORDER BY started_at ASC`,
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
}
