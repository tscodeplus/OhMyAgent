/**
 * Telegram's cron / job delivery client.
 *
 * Telegram has no passive reply window: every send is an ordinary active
 * message, so the job-update mode is always `active` here.
 *
 * It can, however, edit a message in place. A job therefore owns one message:
 * the first update sends it, and every later update is an `editMessageText` on
 * the same `message_id`. Telegram refuses edits of messages that are too old or
 * gone, so a failed edit falls back to a fresh message, which becomes the new
 * edit target. The mapping is dropped when the job's final update is delivered.
 */
import type { Api } from 'grammy';
import type { Logger } from 'pino';
import type {
  CronDeliveryClient,
  JobUpdateDeliveryParams,
} from '../../src/cron/delivery-registry.js';

export interface TelegramDeliveryClientDeps {
  api: Api;
  logger: Logger;
}

/** The message a job's updates are edited into. */
interface JobMessage {
  chatId: number;
  messageId: number;
  /** Last text written there; Telegram rejects an edit to the same text. */
  text: string;
}

export function createTelegramDeliveryClient({
  api,
  logger,
}: TelegramDeliveryClientDeps): CronDeliveryClient {
  /** jobId → the message its updates edit. */
  const jobMessages = new Map<string, JobMessage>();

  const parseChatId = (chatId: string, what: string): number | undefined => {
    const chatIdNum = Number(chatId);
    if (isNaN(chatIdNum)) {
      logger.warn({ chatId }, `Cannot deliver ${what} - invalid Telegram chat ID`);
      return undefined;
    }
    return chatIdNum;
  };

  return {
    async deliver({ chatId, text, modelLabel, agentName, footer: footerConfig }) {
      const chatIdNum = parseChatId(chatId, 'cron result');
      if (chatIdNum === undefined) return;
      const parts: string[] = [];
      if (footerConfig.showAgentName && agentName) parts.push(agentName);
      if (footerConfig.showModel && modelLabel) parts.push(modelLabel);
      parts.push(new Date().toLocaleString('zh-CN'));
      const footer = `\n\n${parts.join(' · ')}`;
      try {
        await api.sendMessage(chatIdNum, text + footer, {
          link_preview_options: { is_disabled: true },
        });
      } catch (err) {
        logger.warn({ err, chatId }, 'Telegram cron delivery failed');
        throw err;
      }
    },

    // Plain-text one-liner without the result/footer chrome (system notice).
    async deliverNotice({ chatId, text }) {
      const chatIdNum = parseChatId(chatId, 'notice');
      if (chatIdNum === undefined) return;
      try {
        await api.sendMessage(chatIdNum, text, {
          link_preview_options: { is_disabled: true },
        });
      } catch (err) {
        logger.warn({ err, chatId }, 'Telegram notice delivery failed');
        throw err;
      }
    },

    /**
     * Job progress / completion: edit the job's message, or send the first one.
     *
     * `mode`, `triggerMsgId` and `task` are not used: Telegram needs no reply
     * window and renders text only. A final update forgets the message, so a
     * late duplicate starts a new one instead of editing a result that is done.
     */
    async deliverJobUpdate({ chatId, text, jobId, phase }: JobUpdateDeliveryParams) {
      const chatIdNum = parseChatId(chatId, 'job update');
      if (chatIdNum === undefined) return;

      const previous = jobMessages.get(jobId);
      if (previous && previous.chatId === chatIdNum) {
        // Telegram errors on an edit that changes nothing; it is not a reason
        // to send the update a second time.
        if (previous.text === text) {
          if (phase === 'final') jobMessages.delete(jobId);
          return;
        }
        try {
          await api.editMessageText(chatIdNum, previous.messageId, text, {
            link_preview_options: { is_disabled: true },
          });
          if (phase === 'final') jobMessages.delete(jobId);
          else previous.text = text;
          return;
        } catch (err) {
          // Too old to edit or deleted: a new message still carries the
          // update, and it becomes the target for the next one.
          logger.warn(
            { err, chatId, jobId, messageId: previous.messageId },
            'Telegram job update edit failed — sending a new message',
          );
        }
      }

      try {
        const sent = await api.sendMessage(chatIdNum, text, {
          link_preview_options: { is_disabled: true },
        });
        if (phase === 'final') jobMessages.delete(jobId);
        else jobMessages.set(jobId, { chatId: chatIdNum, messageId: sent.message_id, text });
      } catch (err) {
        logger.warn({ err, chatId, jobId }, 'Telegram job update delivery failed');
        throw err;
      }
    },
  };
}
