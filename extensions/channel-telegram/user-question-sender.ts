/**
 * TelegramUserQuestionSender — sends user questions via Telegram messages
 * with inline keyboard buttons.
 *
 * Implements the UserQuestionSender contract from src/agent/user-question-port.ts.
 *
 * Flow:
 *   1. Agent calls ask_user_question → sendQuestion() → Telegram message
 *      with option buttons as inline keyboard
 *   2. User clicks a button → callback_query handler resolves via UserQuestionStore
 *   3. closeQuestion() → edit message to show answer, remove keyboard
 */

import type { UserQuestionSender, UserQuestionOption } from '../../src/agent/user-question-port.js';
import { encodeCallbackAction } from './inline-keyboard.js';
import type { Bot } from 'grammy';
import { i18n } from '../../src/i18n/index.js';

export function createTelegramUserQuestionSender(bot: Bot): UserQuestionSender {
  return {
    async sendQuestion(
      chatId: string,
      requestId: string,
      question: string,
      options?: UserQuestionOption[],
    ): Promise<string | undefined> {
      const chatIdNum = Number(chatId);

      let text = `🤔 **${escapeHtml(question)}**`;

      if (options && options.length > 0) {
        text += `\n\n_${i18n.t('messages:question.replyHint')}_`;

        // Each option in its own row to avoid horizontal truncation
        const keyboard = {
          inline_keyboard: options.map((opt) => [
            {
              text: opt.label,
              callback_data: encodeCallbackAction({
                type: 'question_answer',
                requestId,
                answer: opt.value,
              }),
            },
          ]),
        };

        const msg = await bot.api.sendMessage(chatIdNum, text, {
          parse_mode: 'HTML',
          reply_markup: keyboard,
        });
        return String(msg.message_id);
      } else {
        // No options — just prompt for text reply
        text += `\n\n_${i18n.t('messages:question.replyPrompt')}_`;
        const msg = await bot.api.sendMessage(chatIdNum, text, {
          parse_mode: 'HTML',
        });
        return String(msg.message_id);
      }
    },

    async closeQuestion(
      _chatId: string,
      cardMessageId: string | undefined,
      answer: string,
    ): Promise<void> {
      if (!cardMessageId) return;
      const chatIdNum = Number(_chatId);
      const messageIdNum = Number(cardMessageId);
      if (isNaN(chatIdNum) || isNaN(messageIdNum)) return;

      try {
        await bot.api.editMessageText(
          chatIdNum,
          messageIdNum,
          i18n.t('messages:question.resolved', { answer: escapeHtml(answer) }),
          { parse_mode: 'HTML', reply_markup: undefined },
        );
      } catch {
        // Message might have been deleted or edited already
      }
    },
  };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
