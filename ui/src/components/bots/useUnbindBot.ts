/**
 * Releasing a chat from a bot, from the row menu that bound it.
 *
 * The mirror of `useClaimBot`: same refresh of the shared bot overview, because
 * `/bots` lists each bot's entry points and is stale the moment a binding goes
 * away. Kept next to its counterpart so the two cannot drift into "bind
 * refreshes, unbind does not".
 */

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { unbindBotChat } from '../../utils/api';
import { readBotsOverview } from '../../state/bots-store';
import { useToast } from '../ui/Toast';
import type { ClaimableChat } from './claimableChat';

/** Unbind `chat` from bot `botId`; answers whether it worked. */
export function useUnbindBot(): (botId: string, chat: ClaimableChat) => Promise<boolean> {
  const { t } = useTranslation('common');
  const { showToast } = useToast();

  return useCallback(
    async (botId: string, chat: ClaimableChat) => {
      try {
        await unbindBotChat(botId, chat.channel, chat.chatId);
        showToast(t('bots.bind.unbound'), 'success');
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
