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
 *  - **a busy session is steered, not skipped.** The first three real runs all
 *    landed here: the model dispatches, then keeps polling, so the job ends while
 *    that same turn is still streaming — and the wake was dropped as "mid-turn".
 *    A notice handed to the running turn lands at its next round boundary, so the
 *    answer arrives in the turn that asked instead of never. It is queued on the
 *    agent's steering queue, *not* through `steer()`: a completion is not the user
 *    answering a pending approval, and must not reject one.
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
  /** Human title of the task, so the wake notice can name it instead of its id. */
  title: string;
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
  /**
   * `worker_jobs.wake_note` at the time of the wake.
   *
   * Set by the boot recovery to say *how* the row got here — `never_started` is the
   * one note that changes the message: nothing ran, so re-dispatching is safe
   * rather than risky, and telling the user "outcome unknown" would send them to
   * check a worker that never received anything.
   */
  note?: string | null;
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
  /** True while the session is mid-turn (a second turn would split its card). */
  isBusy: (sessionId: string) => boolean;
  /**
   * Hand the notice to a running turn; false when there is no turn to hand it to.
   * Without this a completion that lands mid-turn is dropped on the floor.
   */
  notifyRunning?: (request: JobWakeRequest, text: string) => boolean;
  /** The dispatching bot's `policy.wake_on_completion`; absent means on. */
  shouldWake?: (row: WorkerJobRow) => boolean;
  /** True when the dispatch call already returned this job's result. */
  alreadyAnswered?: (jobId: string) => boolean;
  /**
   * Persist how the wake ended (v44). Optional so the waker stays usable without a
   * repository, but the production path always passes it: without a durable
   * outcome a restart cannot tell "already answered" from "never told".
   */
  recordWake?: (jobId: string, state: 'woken' | 'skipped' | 'failed', note?: string) => void;
  logger: Logger;
  /** Test seam for the clock; defaults to `Date.now`. */
  now?: () => number;
}

/** The model-facing wake message. English, like every other injected notice. */
export function formatJobWakeText(request: JobWakeRequest): string {
  const seconds = Math.max(0, Math.round(request.elapsedMs / 1000));
  // An orphaned job never settled here: the gateway died while it was running, so
  // nobody knows whether the far side finished. Saying "orphaned" alone reads like
  // a verdict the model could report as fact.
  if (request.status === 'orphaned' && request.note === 'never_started') {
    return [
      `[system] Background job ${request.jobId} never started: the gateway restarted while it was ` +
        `still queued (${request.harness}, cwd ${request.cwd}).`,
      'Nothing ran on the worker, so dispatching it again is safe — tell the user that, and ' +
        'offer to re-dispatch rather than reporting a failure.',
    ].join('\n\n');
  }
  if (request.status === 'orphaned') {
    return [
      `[system] Background job ${request.jobId} was interrupted after ${seconds}s ` +
        `(${request.harness}, cwd ${request.cwd}): the gateway restarted while it was running, ` +
        'so whether it finished on the worker side is unknown.',
      'Tell the user the outcome is unknown rather than that it failed — they may need to ' +
        'check the worker or dispatch it again.',
      'worker_output pages whatever log was captured before the restart.',
    ].join('\n\n');
  }
  if (request.status === 'cancelled') {
    // The user pressed stop. Without saying so, the verdict reads as a failure
    // the model should repair - and it re-dispatches the work the user just
    // cancelled.
    return [
      `[system] Background job ${request.jobId} was cancelled after ${seconds}s ` +
        `(${request.harness}, cwd ${request.cwd}).`,
      'The user stopped it on purpose: do not dispatch the same work again unless they ask. ' +
        'Tell them it was stopped; worker_output still has whatever it printed.',
    ].join('\n\n');
  }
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
  const { runTurn, deliver, isBusy, notifyRunning, shouldWake, alreadyAnswered, logger } = deps;
  const now = deps.now ?? (() => Date.now());
  /** Job ids this process has already woken (or decided not to). */
  const handled = new Set<string>();

  return async (jobId: string): Promise<void> => {
    if (handled.has(jobId)) return;
    handled.add(jobId);

    /** Write the outcome down; a failure to write it must not fail the wake. */
    const record = (state: 'woken' | 'skipped' | 'failed', note?: string): void => {
      try {
        deps.recordWake?.(jobId, state, note);
      } catch (err) {
        logger.warn({ err, jobId }, '[bots] could not record the wake outcome');
      }
    };

    const row = readJob(jobId);
    if (!row) {
      logger.debug({ jobId }, '[bots] wake skipped: job row is gone');
      return;
    }
    if (!row.session_id) {
      // Dispatched before v43, or from a context with no session: the chat still
      // got the result card, it just cannot be answered automatically.
      logger.debug({ jobId }, '[bots] wake skipped: the job carries no session');
      record('skipped', 'no-session');
      return;
    }
    if (alreadyAnswered?.(jobId)) {
      // The dispatch waited out this job and handed the tail back inside the turn
      // that asked: one answer, already given.
      logger.debug({ jobId }, '[bots] wake skipped: the dispatch already returned the result');
      record('skipped', 'answered');
      return;
    }
    if (shouldWake && !shouldWake(row)) {
      logger.debug({ jobId }, '[bots] wake skipped: wake_on_completion is off for this bot');
      record('skipped', 'off');
      return;
    }
    const request: JobWakeRequest = {
      jobId,
      title: row.title ?? row.id,
      sessionId: row.session_id,
      channel: row.channel,
      chatId: row.chat_id,
      harness: row.harness,
      cwd: row.cwd,
      status: row.status,
      exitCode: row.exit_code,
      elapsedMs: Math.max(0, (row.ended_at ?? now()) - row.started_at),
      summary: row.output_tail ?? row.output_head ?? '',
      note: row.wake_note,
    };
    const notice = formatJobWakeText(request);

    if (isBusy(row.session_id)) {
      // The turn that dispatched is still running (it is polling): the notice goes
      // into that turn, which then answers inside its own card. Delivering twice —
      // a steer plus a pushed reply — would answer the same question in two places.
      if (notifyRunning?.(request, notice)) {
        logger.info(
          { jobId, sessionId: row.session_id },
          '[bots] wake steered into the running turn',
        );
        record('woken', 'steered');
        return;
      }
      // Busy and unsteerable: the turn ended between the check and the steer (or
      // the runtime has no live turn). Fall through instead of dropping the
      // notice — `runTurn` is what an idle session needs, and if the turn really is
      // still there it throws `SessionBusyError`, which is recorded as `failed`
      // instead of vanishing.
      logger.debug(
        { jobId, sessionId: row.session_id },
        '[bots] wake could not steer the mid-turn session — running a wake turn instead',
      );
    }

    let text: string;
    try {
      text = (await runTurn(request, notice)).trim();
    } catch (err) {
      logger.warn(
        { err, jobId, sessionId: request.sessionId },
        '[bots] wake turn failed — the result card is the only report',
      );
      record('failed', 'turn');
      return;
    }
    // A model that answered with nothing has nothing to add: the card said it.
    if (!text) {
      logger.debug({ jobId }, '[bots] wake turn produced no reply');
      record('woken', 'empty');
      return;
    }
    try {
      await deliver(request, text);
    } catch (err) {
      // The turn is already persisted; a delivery failure costs the push, not the
      // answer (the transcript still has it).
      logger.warn({ err, jobId, channel: request.channel }, '[bots] wake delivery failed');
      record('woken', 'undelivered');
      return;
    }
    record('woken', 'answered');
  };
}
