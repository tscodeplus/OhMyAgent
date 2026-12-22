/**
 * Channel-agnostic cron result delivery.
 *
 * Each channel registers a CronDeliveryClient on startup. JobRunner
 * dispatches results through the registry based on job.channel.
 */

import type { FooterConfig } from '../app/types.js';
import type { JobUpdateTaskView } from '../channel/bot-delivery.js';

/**
 * One bot job update pushed to the chat that dispatched the job
 * (MyDocs/BOT_FEATURE_PLAN.md §8).
 *
 * Deliberately not `deliver`'s shape: a job update carries no cron chrome (no
 * model label, no timestamp footer) and it has to express the one address form a
 * channel may need — the passive reply id. `mode: 'passive'` means "answer inside
 * the window that message opened" and is only ever sent to a channel whose API has
 * that concept (QQ); every other channel receives `active` and sends it as an
 * ordinary message.
 */
export interface JobUpdateDeliveryParams {
  /** Channel-side chat id, exactly as `worker_jobs.chat_id` stores it. */
  chatId: string;
  text: string;
  jobId: string;
  /** `progress` is one throttled line; `final` is the result summary. */
  phase: 'progress' | 'final';
  mode: 'passive' | 'active';
  /** The passive reply id (`worker_jobs.trigger_msg`); absent on an active send. */
  triggerMsgId?: string;
  /** Structured task view; a channel that only pushes text ignores it. */
  task?: JobUpdateTaskView;
}

export interface CronDeliveryClient {
  deliver(params: {
    chatId: string;
    text: string;
    /** Model label in "provider/model-id" format. */
    modelLabel: string;
    /** Agent name (separate from modelLabel for footer config control). */
    agentName?: string;
    /** Footer display config. */
    footer: FooterConfig;
  }): Promise<void>;
  /**
   * Optional plain-text notice path for short system one-liners (judge free-Jev
   * daily privacy notice) — no model label / timestamp footer chrome. When a
   * client omits it, callers fall back to `deliver`.
   */
  deliverNotice?(params: { chatId: string; text: string }): Promise<void>;
  /**
   * Optional job-update path. A channel that needs the passive reply id (QQ)
   * implements it; the others already answer plain text through `deliverNotice`
   * and the bot runtime falls back to that.
   */
  deliverJobUpdate?(params: JobUpdateDeliveryParams): Promise<void>;
  /**
   * Whether this client renders the structured task view rather than only its
   * text. A text-only channel leaves it out: lifecycle ticks (`kind: state`)
   * would spend its message budget without showing anything a line of text
   * does not already say.
   */
  taskView?: boolean;
  /**
   * Optional "the conversation grew an answer, refresh it" hook (§16.3).
   *
   * A completion wake runs a real turn, so its answer is already persisted in the
   * session — a client that renders the transcript (the WebUI) needs to be told to
   * reread it rather than to print a message of its own. Channels that only push
   * text leave this out and receive the reply through `deliverNotice` instead.
   */
  deliverAgentAnswer?(params: { chatId: string; sessionId: string }): Promise<void>;
}

export class CronDeliveryRegistry {
  private clients = new Map<string, CronDeliveryClient>();

  register(channelId: string, client: CronDeliveryClient): void {
    this.clients.set(channelId, client);
  }

  get(channelId: string): CronDeliveryClient | undefined {
    const exact = this.clients.get(channelId);
    if (exact) return exact;
    // A base channel key (`qq`) falls back to the first registered account for
    // that channel (`qq:<id>`) so callers that only know the channel type (e.g.
    // the free-Jev notice) still deliver through an account.
    if (!channelId.includes(':')) {
      for (const [key, client] of this.clients) {
        if (key.startsWith(`${channelId}:`)) return client;
      }
    }
    return undefined;
  }

  listChannels(): string[] {
    return [...this.clients.keys()];
  }
}
