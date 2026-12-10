/**
 * The chat beside the board (§16.3).
 *
 * A bot does not have a chat of its own in the WebUI — it answers *inside* the
 * channels it is bound to, and `webui` bindings answer in 对话 (the existing chat
 * page, routed per project). So this panel shows what actually exists: the newest
 * transcript of the bot's primary IM binding, rendered by the same `MessageList`
 * the inbox uses (`readOnly`, no composer), with a link to the full inbox view.
 *
 * Two outcomes are deliberately not faked:
 *
 *  - **A bot bound only to `webui`** says so and points at 对话. A composer here
 *    would have to invent a session, and messages typed into it would not be the
 *    chat the bot is bound to.
 *  - **A bot bound to an IM chat with no transcript yet** says that too, instead of
 *    showing an empty scroll area that looks broken.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { MessageSquare, ShieldCheck } from 'lucide-react';
import { fetchBotChat, fetchInboxSession } from '../../utils/api';
import { toInboxCursor } from '../inbox/inboxModel';
import MessageList from '../chat/MessageList';
import type { MessagePageFetcher } from '../chat/MessageList';
import Spinner from '../ui/Spinner';
import type { BotChatRef } from '../../types/bots';
import type { Message } from '../../types/session';

export interface BotChatPanelProps {
  botId: string;
  /** Bumped by the board when jobs change, so a fresh transcript is picked up. */
  refreshKey?: number;
}

export default function BotChatPanel({ botId, refreshKey = 0 }: BotChatPanelProps) {
  const { t } = useTranslation('common');
  /** `undefined` = still reading, `null` = the bot has no IM transcript. */
  const [chat, setChat] = useState<BotChatRef | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchBotChat(botId)
      .then((payload) => {
        if (cancelled) return;
        setChat(payload.chat);
        setFailed(false);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [botId, refreshKey]);

  const sessionId = chat?.sessionId;
  const loadPage = useCallback<MessagePageFetcher>(
    async ({ limit, before, beforeId }) => {
      if (!sessionId) return { messages: [] as Message[], hasMore: false };
      const data = await fetchInboxSession(sessionId, {
        limit,
        before: before === undefined ? undefined : toInboxCursor(before),
        beforeId,
      });
      return { messages: data.messages ?? [], hasMore: data.hasMore ?? false };
    },
    [sessionId],
  );

  // The failure branch comes first: an error leaves `chat` undefined, so a spinner
  // check before it would render forever and `bots.chat.failed` would never show.
  if (failed) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <MessageSquare
          className="h-7 w-7 text-neutral-300 dark:text-neutral-600"
          strokeWidth={1.5}
        />
        <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('bots.chat.failed')}</p>
        <Link
          to="/inbox"
          className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
        >
          {t('bots.chat.openInbox')}
        </Link>
      </div>
    );
  }

  if (chat === undefined) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="sm" />
      </div>
    );
  }

  // Only a bot bound to an IM chat has a transcript to show: a `webui` binding
  // answers in 对话, which is a different page with its own session.
  if (!chat) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <MessageSquare
          className="h-7 w-7 text-neutral-300 dark:text-neutral-600"
          strokeWidth={1.5}
        />
        <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('bots.chat.webuiOnly')}</p>
        <Link
          to="/inbox"
          className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
        >
          {t('bots.chat.openInbox')}
        </Link>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-neutral-700 dark:text-neutral-200">
          {chat.title || chat.chatId || chat.sessionId}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-neutral-200 px-1.5 py-0.5 text-[10px] text-neutral-500 dark:border-neutral-700 dark:text-neutral-400">
          <ShieldCheck className="h-3 w-3" strokeWidth={1.75} />
          {t('bots.chat.readOnly')}
        </span>
        <Link
          to={`/inbox/${encodeURIComponent(chat.sessionId)}`}
          className="shrink-0 text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
        >
          {t('bots.chat.open')}
        </Link>
      </div>
      <div className="min-h-0 flex-1">
        <MessageList
          key={chat.sessionId}
          sessionId={chat.sessionId}
          loadPage={loadPage}
          readOnly
          emptyStateText={t('bots.chat.empty')}
        />
      </div>
    </div>
  );
}
