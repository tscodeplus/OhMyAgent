import type Database from 'better-sqlite3';

/**
 * Results a channel could not push, kept until that chat's next inbound message
 * (MyDocs/BOT_TASK_DISPLAY_REDESIGN.md §18).
 *
 * The table is keyed by `job_id`, so one job can have at most one queued result:
 * a result retried after a failed send replaces its row instead of repeating in
 * the chat. Only a final result is ever stored here; a progress line or a
 * milestone is stale by the time it could be sent and is dropped instead.
 *
 * Timestamps are INTEGER epoch-ms, like the rest of this layer.
 */

/** One row of `bot_result_queue` (migration v47). */
export interface BotResultQueueRow {
  job_id: string;
  channel: string;
  chat_id: string;
  /** The agent session that dispatched the job, when it had one. */
  session_id: string | null;
  /** Already formatted result text; the late note is added when it is sent. */
  text: string;
  /** Epoch ms. */
  created_at: number;
  /** Failed delivery attempts so far. */
  attempts: number;
  last_error: string | null;
}

export interface EnqueueBotResultInput {
  jobId: string;
  channel: string;
  chatId: string;
  text: string;
  sessionId?: string | null;
  /** Test seam; defaults to `Date.now()`. */
  createdAt?: number;
}

export class BotResultQueueRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * Store (or refresh) the result for a job.
   *
   * The upsert is the "one job, one result" rule: a completion that is retried
   * after a wake or a second failed send keeps a single row, with the newest
   * text and a reset attempt counter.
   */
  enqueue(input: EnqueueBotResultInput): void {
    this.db
      .prepare(
        `INSERT INTO bot_result_queue
           (job_id, channel, chat_id, session_id, text, created_at, attempts, last_error)
         VALUES (?, ?, ?, ?, ?, ?, 0, NULL)
         ON CONFLICT(job_id) DO UPDATE SET
           channel = excluded.channel,
           chat_id = excluded.chat_id,
           session_id = excluded.session_id,
           text = excluded.text,
           created_at = excluded.created_at,
           attempts = 0,
           last_error = NULL`,
      )
      .run(
        input.jobId,
        input.channel,
        input.chatId,
        input.sessionId ?? null,
        input.text,
        input.createdAt ?? Date.now(),
      );
  }

  /** Oldest first, so a chat receives its results in the order the jobs ended. */
  listForChat(channel: string, chatId: string): BotResultQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM bot_result_queue
          WHERE channel = ? AND chat_id = ?
          ORDER BY created_at ASC, job_id ASC`,
      )
      .all(channel, chatId) as BotResultQueueRow[];
  }

  findByJob(jobId: string): BotResultQueueRow | undefined {
    return this.db.prepare('SELECT * FROM bot_result_queue WHERE job_id = ?').get(jobId) as
      BotResultQueueRow | undefined;
  }

  /** Delete after a successful send. Returns false when the row was already gone. */
  markDelivered(jobId: string): boolean {
    return this.db.prepare('DELETE FROM bot_result_queue WHERE job_id = ?').run(jobId).changes > 0;
  }

  /** A failed send keeps the row and records why, for the next attempt. */
  recordFailure(jobId: string, error: string): void {
    this.db
      .prepare(
        `UPDATE bot_result_queue
            SET attempts = attempts + 1, last_error = ?
          WHERE job_id = ?`,
      )
      .run(error, jobId);
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM bot_result_queue').get() as { n: number }).n;
  }
}
