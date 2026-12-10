/**
 * Job-update delivery — the channel differences that are *not* a quota policy
 * (MyDocs/BOT_FEATURE_PLAN.md §8).
 *
 * A worker job reports progress and completion into the chat that dispatched it,
 * but the channels do not agree on how such a message is addressed. QQ's bot API
 * distinguishes a **passive reply** — it carries the `msg_id` of the message that
 * opened the window and costs no quota — from a **proactive message**, which
 * spends daily quota. So the trigger message id must travel with the update, and
 * only on the channels that have that concept: handing a `triggerMsgId` to
 * Feishu or the WebUI would be a second, invented meaning for an id they cannot
 * use.
 *
 * What is deliberately **not** here (§8's downgrade matrix): whether the window
 * is still open, the QQ 5-minute/5-message accounting, and the "summary in the
 * group when the window closed" fallback. Those decide *whether* to send; this
 * decides *what the delivery looks like*, and threading the id now is what makes
 * the later policy a lookup instead of a refactor.
 */

import type { Logger } from 'pino';

/**
 * Channels whose bot API answers inside a window opened by the triggering
 * message. Everything else is addressed by chat id alone.
 */
export const PASSIVE_REPLY_CHANNELS: readonly string[] = ['qq'];

/** One chat update produced by a job — progress line or completion text. */
export interface JobUpdateTarget {
  channel: string;
  chatId: string;
  text: string;
  /**
   * The message that started the job (`worker_jobs.trigger_msg`). Present only
   * for a {@link PASSIVE_REPLY_CHANNELS} channel, and only when the dispatch
   * recorded one.
   */
  triggerMsgId?: string;
}

/** Channel-side sender: one text into one chat, `triggerMsgId` honoured if given. */
export type JobUpdateSender = (target: JobUpdateTarget) => Promise<void>;

export interface JobUpdateInput {
  channel: string;
  chatId: string;
  text: string;
  /** `worker_jobs.trigger_msg`; `null`/absent when the dispatch had no message id. */
  triggerMsgId?: string | null;
}

/**
 * The payload for one channel: `triggerMsgId` survives only where it means
 * something. Exported because it is the whole channel difference, and a caller
 * (or the WebUI's job panel later) can render exactly what would be sent.
 */
export function buildJobUpdateTarget(input: JobUpdateInput): JobUpdateTarget {
  const target: JobUpdateTarget = {
    channel: input.channel,
    chatId: input.chatId,
    text: input.text,
  };
  if (input.triggerMsgId && PASSIVE_REPLY_CHANNELS.includes(input.channel)) {
    target.triggerMsgId = input.triggerMsgId;
  }
  return target;
}

export interface DeliverJobUpdateDeps {
  logger: Logger;
  /**
   * Channel-side sender. Absent while no channel has registered one — the helper
   * then reports `false` instead of pretending the chat was updated.
   *
   * TODO(MVP-1): wired by the job-progress lane. Until then this helper is
   * exercised by tests only; progress and completion push (§16.4) is what calls it.
   */
  send?: JobUpdateSender;
}

/**
 * Deliver one job update, or report that it was not delivered.
 *
 * Never throws: a job that finished on the worker must not fail the turn, the
 * tool result, or the row that records it just because a chat message could not
 * be sent (§17.2's error boundary).
 */
export async function deliverJobUpdate(
  deps: DeliverJobUpdateDeps,
  input: JobUpdateInput,
): Promise<boolean> {
  const target = buildJobUpdateTarget(input);
  if (!deps.send) {
    deps.logger.debug(
      { channel: target.channel, chatId: target.chatId },
      '[bots] no job-update sender registered — update dropped',
    );
    return false;
  }
  try {
    await deps.send(target);
    return true;
  } catch (err) {
    deps.logger.warn(
      { err, channel: target.channel, chatId: target.chatId },
      '[bots] job-update delivery failed',
    );
    return false;
  }
}
