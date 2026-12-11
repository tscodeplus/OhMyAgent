/**
 * Waking the conversation a job was dispatched from (MyDocs/BOT_FEATURE_PLAN.md
 * §16.3, completion push).
 *
 * The problem this exists for is measured, not hypothetical: to follow one
 * five-minute scan a bot called `worker_status` **60 times**, which is 60 full
 * model rounds on a 50-round tool budget — the first turn hit the budget warning
 * at 35 rounds and answered half a question, and the same bot gave up on a healthy
 * job because a status poll could not tell "working" from "hung".
 *
 * So a job reports back instead of being watched. When the plane settles a job,
 * the conversation that dispatched it is woken with a message the model can act
 * on: the verdict, the summarised tail, and an instruction to answer the user with
 * it — no polling, no second dispatch.
 *
 * Three rules keep a push safe where a poll is harmless:
 *
 *  - **one wake per job, per process.** The plane emits `finished` once, and the
 *    in-memory set is a second guard: a duplicated sink call must not produce two
 *    answers to one question.
 *  - **never into a busy session.** A turn is already streaming a reply, and a
 *    second one would split its card; `AgentService.execute` throws
 *    `SessionBusyError` for exactly this. Dropping the wake is honest — the chat's
 *    result card already said the job finished.
 *  - **a failed wake is logged, never rethrown.** A push is a side effect of a job
 *    (§17.2): a channel that cannot be spoken to, or a model that errors, must not
 *    make the job look failed.
 */

import type { Logger } from 'pino';
import type {
  WorkerJobRow,
  WorkerJobStatus,
} from '../memory/repositories/worker-job-repository.js';

/** Facts a wake needs; all but the tail are row columns. */
export interface JobWakeRequest {
  jobId: string;
  sessionId: string;
  channel: string;
  chatId: string;
  harness: string;
  cwd: string;
  status: WorkerJobStatus;
  exitCode: number | null;
  elapsedMs: number;
  /** The harness adapter's summary of the tail — what the model reads first. */
  summary: string;
}

export interface JobWakeDeps {
  /**
   * Run one silent turn in `sessionId` and give back its reply text.
   *
   * Silent because the delivery is the waker's: a turn whose dispatcher pushes to
   * the chat would need the channel's own card client, and the answer is worth
   * exactly one message, not a card plus a summary.
   */
  runTurn: (request: JobWakeRequest, text: string) => Promise<string>;
  /** Put the reply in front of the human: chat message, or a transcript refresh. */
  deliver: (request: JobWakeRequest, text: string) => Promise<void>;
  /** True while the session is mid-turn (the wake would collide with it). */
  isBusy: (sessionId: string) => boolean;
  /** The dispatching bot's `policy.wake_on_completion`; absent means on. */
  shouldWake?: (row: WorkerJobRow) => boolean;
  logger: Logger;
  /** Test seam for the clock; defaults to `Date.now`. */
  now?: () => number;
}

/** The model-facing wake message. English, like every other injected notice. */
export function formatJobWakeText(request: JobWakeRequest): string {
  const seconds = Math.max(0, Math.round(request.elapsedMs / 1000));
  const verdict =
    request.exitCode === null ? request.status : `${request.status}, exit ${request.exitCode}`;
  const summary = request.summary.trim();
  return [
    `[system] Background job ${request.jobId} has finished: ${verdict} after ${seconds}s ` +
      `(${request.harness}, cwd ${request.cwd}).`,
    summary ? `Output tail:\n${summary}` : 'It produced no output.',
    'The user is waiting on exactly this result — answer them now with what matters from it.',
    'Do not dispatch the same work again, and do not poll worker_status for this job: it is ' +
      'over. worker_output pages the full log if the tail is not enough.',
  ].join('\n\n');
}

/**
 * Build the wake function.
 *
 * Returns a function that takes a settled `jobId`, reads the row, and (once) wakes
 * its session. Every refusal is a logged no-op with a reason, because a wake that
 * silently does nothing is indistinguishable from a feature that is off.
 */
export function createJobWaker(
  deps: JobWakeDeps,
  readJob: (jobId: string) => WorkerJobRow | undefined,
): (jobId: string) => Promise<void> {
  const { runTurn, deliver, isBusy, shouldWake, logger } = deps;
  const now = deps.now ?? (() => Date.now());
  /** Job ids this process has already woken (or decided not to). */
  const handled = new Set<string>();

  return async (jobId: string): Promise<void> => {
    if (handled.has(jobId)) return;
    handled.add(jobId);

    const row = readJob(jobId);
    if (!row) {
      logger.debug({ jobId }, '[bots] wake skipped: job row is gone');
      return;
    }
    if (!row.session_id) {
      // Dispatched before v43, or from a context with no session: the chat still
      // got the result card, it just cannot be answered automatically.
      logger.debug({ jobId }, '[bots] wake skipped: the job carries no session');
      return;
    }
    if (shouldWake && !shouldWake(row)) {
      logger.debug({ jobId }, '[bots] wake skipped: wake_on_completion is off for this bot');
      return;
    }
    if (isBusy(row.session_id)) {
      logger.debug(
        { jobId, sessionId: row.session_id },
        '[bots] wake skipped: the session is mid-turn (the result card already spoke)',
      );
      return;
    }

    const request: JobWakeRequest = {
      jobId,
      sessionId: row.session_id,
      channel: row.channel,
      chatId: row.chat_id,
      harness: row.harness,
      cwd: row.cwd,
      status: row.status,
      exitCode: row.exit_code,
      elapsedMs: Math.max(0, (row.ended_at ?? now()) - row.started_at),
      summary: row.output_tail ?? row.output_head ?? '',
    };

    let text: string;
    try {
      text = (await runTurn(request, formatJobWakeText(request))).trim();
    } catch (err) {
      logger.warn(
        { err, jobId, sessionId: request.sessionId },
        '[bots] wake turn failed — the result card is the only report',
      );
      return;
    }
    // A model that answered with nothing has nothing to add: the card said it.
    if (!text) {
      logger.debug({ jobId }, '[bots] wake turn produced no reply');
      return;
    }
    try {
      await deliver(request, text);
    } catch (err) {
      // The turn is already persisted; a delivery failure costs the push, not the
      // answer (the transcript still has it).
      logger.warn({ err, jobId, channel: request.channel }, '[bots] wake delivery failed');
    }
  };
}
