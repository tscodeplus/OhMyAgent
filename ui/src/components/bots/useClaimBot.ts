/**
 * Claiming a chat for a bot, from any list that shows one (§16.6 ①).
 *
 * The row menus only decide *which* chat and *which* bot; the request, the
 * failure message and the refresh of the shared bot overview live here so the
 * three of them cannot drift. `/bots` lists each bot's entry points, so it is
 * stale the moment a binding is added — that is why the overview is re-read
 * instead of left to its cache TTL.
 */

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { bindBotChat } from '../../utils/api';
import { readBotsOverview } from '../../state/bots-store';
import { useToast } from '../ui/Toast';
import type { ClaimableChat } from './claimableChat';

/** Bind `chat` to bot `botId`; answers whether it worked. */
export function useClaimBot(): (botId: string, chat: ClaimableChat) => Promise<boolean> {
  const { t } = useTranslation('common');
  const { showToast } = useToast();

  return useCallback(
    async (botId: string, chat: ClaimableChat) => {
      try {
        await bindBotChat(botId, chat.channel, chat.chatId);
        showToast(t('settings.bots.bound', { chat: chat.chatId }), 'success');
        // Forced: the cached overview predates this binding, and its listeners
        // are what repaint the bot cards that list entry points. A failed read
        // must not report the bind itself as failed.
        readBotsOverview(true).catch(() => {
          /* the next reader retries */
        });
        return true;
      } catch {
        showToast(t('bots.job.actionFailed'), 'error');
        return false;
      }
    },
    [showToast, t],
  );
}
