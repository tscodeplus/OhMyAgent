import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { Archive, ChevronDown, Inbox as InboxIcon, Trash2 } from 'lucide-react';
import { cn, formatRelativeTime } from '../../lib/utils';
import { apiRequest, deleteSessions, fetchInbox, setArchived } from '../../utils/api';
import { useOnRefreshKey } from '../../utils/useOnRefreshKey';
import { readList, rememberList } from '../../utils/list-cache';
import { describeSkippedDeletes } from '../../utils/deleteFeedback';
import { useLongPress } from '../../utils/useLongPress';
import { useRowSelection } from '../../utils/useRowSelection';
import Spinner from '../ui/Spinner';
import ConfirmDialog from '../ui/ConfirmDialog';
import RowCheckbox from '../ui/RowCheckbox';
import SessionContextMenu from '../app-shell/SessionContextMenu';
import SelectionActionBar from '../app-shell/SelectionActionBar';
import { useToast } from '../ui/Toast';
import { useBotsOverview } from '../../state/bots-store';
import { useProject } from '../../contexts/ProjectContext';
import { useClaimBot } from '../bots/useClaimBot';
import { useUnbindBot } from '../bots/useUnbindBot';
import { claimableChatForSession, type ClaimableChat } from '../bots/claimableChat';
import type {
  InboxChannel,
  InboxChannelCount,
  InboxPage,
  InboxSessionSummary,
} from '../../types/inbox';
import { channelLabel, groupInboxItems, inboxItemLabel, normalizeInboxChannel } from './inboxModel';

/** Rows per inbox page (the endpoint accepts 1..200). */
const PAGE_SIZE = 50;
/** Sidebar refresh cadence — keeps relative times honest and catches new chats. */
const POLL_MS = 30_000;
/** Inbox rows live on the `/inbox/:sessionId` route. */
const INBOX_PATH = '/inbox/';

/**
 * The newest loaded transcript of the same chat (transport handle) as `item`,
 * skipping ids in `skip`. Rows already leave this list optimistically after a
 * delete, so `skip` is what keeps a batch delete from picking a deleted row.
 */
function newestTranscriptOfChat(
  items: InboxSessionSummary[],
  item: InboxSessionSummary,
  skip?: Set<string>,
): string | undefined {
  const chat = item.external_chat_id;
  if (!chat) return undefined;
  return items.find(
    (row) => row.id !== item.id && !skip?.has(row.id) && row.external_chat_id === chat,
  )?.id;
}

interface InboxSidebarProps {
  /** Bumped by the shell when projects/sessions change. */
  refreshKey?: number;
  /** Ask the shell to re-fetch the archive after an archive action. */
  onChanged?: () => void;
}

/** First page of the inbox, shared by both mounted copies of this list. */
const INBOX_PAGE_KEY = 'inbox:first';

export default function InboxSidebar({ refreshKey, onChanged }: InboxSidebarProps) {
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const location = useLocation();
  // Seed the first render from the remembered page: a drawer open re-mounts this
  // list, and a spinner there reads as "the sidebar is reloading" for rows it
  // already had.
  const [rememberedOnMount] = useState(() => readList<InboxPage>(INBOX_PAGE_KEY)?.data);
  const [items, setItems] = useState<InboxSessionSummary[]>(rememberedOnMount?.items ?? []);
  const [channels, setChannels] = useState<InboxChannelCount[]>(rememberedOnMount?.channels ?? []);
  const [hasMore, setHasMore] = useState(rememberedOnMount?.hasMore ?? false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  // The section defaults to collapsed: IM transcripts are a destination, not a
  // list you scan on the way to a project chat, so it stays out of the way until
  // asked for. An explicit toggle (stored as 'true'/'false') wins over the
  // default. Channel groups inside it still default to expanded, and we persist
  // the collapsed set instead, so channels that appear later open by themselves.
  const [sectionOpen, setSectionOpen] = useState(() => {
    try {
      return localStorage.getItem('oma-sidebar-inbox-open') === 'true';
    } catch {
      return false;
    }
  });
  const [collapsedChannels, setCollapsedChannels] = useState<Set<InboxChannel>>(() => new Set());
  const { showToast } = useToast();
  const [contextMenu, setContextMenu] = useState<{
    item: InboxSessionSummary;
    x: number;
    y: number;
  } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<InboxSessionSummary | null>(null);
  /** Batch delete pending confirmation — null when the dialog is closed. */
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const selection = useRowSelection();

  const toggleSection = useCallback(() => {
    setSectionOpen((open) => {
      const next = !open;
      try {
        localStorage.setItem('oma-sidebar-inbox-open', String(next));
      } catch {
        /* noop */
      }
      return next;
    });
  }, []);

  const toggleChannel = useCallback((channel: InboxChannel) => {
    setCollapsedChannels((prev) => {
      const next = new Set(prev);
      if (next.has(channel)) next.delete(channel);
      else next.add(channel);
      return next;
    });
  }, []);

  const fetchFirstPage = useCallback(async (showSpinner = false) => {
    try {
      if (showSpinner) setLoading(true);
      const page = await fetchInbox({ limit: PAGE_SIZE });
      rememberList(INBOX_PAGE_KEY, page);
      setItems(page.items ?? []);
      setChannels(page.channels ?? []);
      setHasMore(page.hasMore ?? false);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const remembered = readList<InboxPage>(INBOX_PAGE_KEY);
    if (remembered) {
      // Already on screen; only a stale copy is worth re-reading, and silently.
      if (remembered.ageMs > 15_000) void fetchFirstPage(false);
      return;
    }
    void fetchFirstPage(true);
  }, [fetchFirstPage]);

  useOnRefreshKey(refreshKey, () => {
    void fetchFirstPage(false);
  });

  useEffect(() => {
    const timer = setInterval(() => {
      void fetchFirstPage(false);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [fetchFirstPage]);

  const loadMore = useCallback(async () => {
    const last = items[items.length - 1];
    if (last === undefined || loadingMore) return;
    setLoadingMore(true);
    try {
      // The cursor is the pair `(updated_at, id)` — a timestamp alone loses the
      // rows that share the cursor row's millisecond once a page boundary falls
      // inside that group.
      const page = await fetchInbox({
        limit: PAGE_SIZE,
        before: last.updated_at,
        beforeId: last.id,
      });
      setItems((prev) => {
        // Cursor paging over a live table can repeat a row — dedupe by id.
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...(page.items ?? []).filter((item) => !seen.has(item.id))];
      });
      setHasMore(page.hasMore ?? false);
    } catch {
      /* keep the rows we already have */
    } finally {
      setLoadingMore(false);
    }
  }, [items, loadingMore]);

  const activeId = location.pathname.startsWith(INBOX_PATH)
    ? decodeURIComponent(location.pathname.slice(INBOX_PATH.length))
    : null;

  // §16.6 ①: the inbox row is the short path to "this chat is 小D's entry point".
  // The same shared `/api/bots` read the shell makes — no extra request — and the
  // menu entry only exists while the layer has bots to claim it for.
  const { bots: claimableBots } = useBotsOverview();
  const claimBot = useClaimBot();
  const unbindBot = useUnbindBot();
  /** The default space — what a WebUI row that names no project is claimed as. */
  const { defaultProject } = useProject();

  const claimForBot = useCallback(
    async (botId: string, chat: ClaimableChat) => {
      setContextMenu(null);
      if (await claimBot(botId, chat)) {
        // The sidebar label depends on the binding, so pick it up immediately.
        void fetchFirstPage(false);
      }
    },
    [claimBot, fetchFirstPage],
  );

  const unclaimForBot = useCallback(
    async (botId: string, chat: ClaimableChat) => {
      setContextMenu(null);
      // Same label dependency as bind: the row stops naming an entry point.
      if (await unbindBot(botId, chat)) {
        void fetchFirstPage(false);
      }
    },
    [unbindBot, fetchFirstPage],
  );

  // The chat this row would be claimed as. A WebUI conversation is claimed by
  // its project — the inbox lists conversations that carry none, so that is the
  // default space — and an IM one by its transport handle. `null` means this row
  // has no chat to bind, and the menu then shows no entry at all; a channel this
  // build does not know is one of those, because a binding has to name a
  // transport the bot router can resolve.
  const contextClaim =
    contextMenu && normalizeInboxChannel(contextMenu.item.channel) !== 'unknown'
      ? claimableChatForSession(contextMenu.item, defaultProject?.id)
      : null;

  // Close the row menu on any click elsewhere (and after scrolling the sidebar,
  // which would otherwise leave the menu pinned over a different row).
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [contextMenu]);

  const commitRename = useCallback(
    async (item: InboxSessionSummary) => {
      const title = renameDraft.trim();
      setRenamingId(null);
      if (!title || title === (item.title ?? '')) return;
      setBusyId(item.id);
      try {
        const res = await apiRequest<{ ok: boolean; title: string }>(
          '/api/inbox/' + encodeURIComponent(item.id) + '/title',
          { method: 'PUT', body: JSON.stringify({ title }) },
        );
        // The row already shows the new title, so "已重命名" would only repeat it.
        setItems((prev) =>
          prev.map((row) => (row.id === item.id ? { ...row, title: res.title } : row)),
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : t('inbox.renameError'), 'error');
      } finally {
        setBusyId(null);
      }
    },
    [renameDraft, showToast, t],
  );

  const doDelete = useCallback(
    async (item: InboxSessionSummary) => {
      setConfirmDelete(null);
      setBusyId(item.id);
      try {
        await apiRequest<{ ok: boolean; replacement_id: string | null }>(
          '/api/inbox/' + encodeURIComponent(item.id),
          { method: 'DELETE' },
        );
        setItems((prev) => prev.filter((row) => row.id !== item.id));
        if (activeId === item.id) {
          // The server opens the deleted slot's next transcript, but that row is an
          // empty placeholder and is not listed — navigating there would land the
          // pane on a conversation the sidebar does not show. Stay on the same chat
          // (its newest remaining transcript) when there is one, else take the
          // newest remaining row so the pane is never blank.
          const next =
            newestTranscriptOfChat(items, item) ??
            items.find((row) => row.id !== item.id)?.id ??
            undefined;
          navigate(next ? INBOX_PATH + encodeURIComponent(next) : '/');
        }
        void fetchFirstPage(false);
      } catch (err) {
        // 409 (a turn is running) carries an operator-readable reason.
        showToast(err instanceof Error ? err.message : t('inbox.deleteError'), 'error');
      } finally {
        setBusyId(null);
      }
    },
    [activeId, fetchFirstPage, items, navigate, showToast, t],
  );

  const openContextMenu = useCallback((item: InboxSessionSummary, x: number, y: number) => {
    setContextMenu({ item, x, y });
  }, []);

  /**
   * Archive one conversation or a batch. The row leaves the inbox and shows up
   * under 归档; its transcript is untouched, and a new incoming message brings
   * it back (see AgentService's turn-start clearArchive).
   */
  const archive = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      setArchiving(true);
      try {
        await setArchived(ids, true);
        const moved = new Set(ids);
        setItems((prev) => prev.filter((row) => !moved.has(row.id)));
        selection.exit();
        onChanged?.();
        void fetchFirstPage(false);
      } catch (err) {
        showToast(err instanceof Error ? err.message : t('archive.archiveError'), 'error');
      } finally {
        setArchiving(false);
      }
    },
    [fetchFirstPage, onChanged, selection, showToast, t],
  );

  /**
   * Delete a selected batch. Unlike a single delete this does not try to keep the
   * pane on the same chat slot: a batch can remove several transcripts of one
   * slot at once, so the fallback is "the server's replacement for the session I
   * was looking at, else the newest remaining row".
   */
  const deleteBatch = useCallback(
    async (ids: string[]) => {
      setConfirmBatchDelete(false);
      if (ids.length === 0) return;
      setDeleting(true);
      try {
        const res = await deleteSessions(ids);
        const removed = new Set(ids.filter((id) => !res.skipped.some((s) => s.id === id)));
        setItems((prev) => prev.filter((row) => !removed.has(row.id)));
        const partial = describeSkippedDeletes(t, res.skipped);
        if (partial) showToast(partial, 'warning', 4000);
        selection.exit();
        onChanged?.();
        if (activeId && removed.has(activeId)) {
          // Same rule as a single delete: the replacement transcript the server
          // opened is a hidden placeholder, so fall back to a visible row — the
          // same chat first, then whatever is newest.
          const current = items.find((row) => row.id === activeId);
          const next =
            (current ? newestTranscriptOfChat(items, current, removed) : undefined) ??
            items.find((row) => !removed.has(row.id))?.id ??
            undefined;
          navigate(next ? INBOX_PATH + encodeURIComponent(next) : '/');
        }
        void fetchFirstPage(false);
      } catch (err) {
        showToast(err instanceof Error ? err.message : t('selection.deleteError'), 'error');
      } finally {
        setDeleting(false);
      }
    },
    [activeId, fetchFirstPage, items, navigate, onChanged, selection, showToast, t],
  );

  const groups = useMemo(() => groupInboxItems(items), [items]);
  const loadedIds = useMemo(() => items.map((item) => item.id), [items]);

  // raw channel key -> bot display name, straight from the API's per-channel
  // counts (keys keep the account suffix so each bot gets its own group label).
  const botNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of channels) {
      if (entry.bot_name) map.set(entry.channel, entry.bot_name);
    }
    return map;
  }, [channels]);

  // Total comes from the server-side counts so a paged list still shows the
  // real number of IM conversations.
  const total = useMemo(() => {
    if (channels.length > 0) return channels.reduce((sum, c) => sum + c.count, 0);
    return items.length;
  }, [channels, items]);

  return (
    <section className="mt-2 border-t border-neutral-200/70 pt-1 dark:border-neutral-800/70">
      {contextMenu && (
        <SessionContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onRename={() => {
            setRenamingId(contextMenu.item.id);
            setRenameDraft(contextMenu.item.title ?? '');
            setContextMenu(null);
          }}
          bindMenu={
            contextClaim
              ? {
                  bots: claimableBots.map((bot) => ({ id: bot.id, name: bot.name })),
                  // An inbox row is one chat, so these are the bindings naming
                  // exactly that handle — not the bot's other entry points.
                  bound: claimableBots.flatMap((bot) =>
                    bot.bindings
                      .filter(
                        (b) =>
                          b.channel === contextClaim.channel && b.chatId === contextClaim.chatId,
                      )
                      .map(() => ({ botId: bot.id, name: bot.name })),
                  ),
                  onBind: (botId: string) => void claimForBot(botId, contextClaim),
                  onUnbind: (botId: string) => void unclaimForBot(botId, contextClaim),
                }
              : undefined
          }
          onArchive={() => {
            const id = contextMenu.item.id;
            setContextMenu(null);
            void archive([id]);
          }}
          onSelectMultiple={() => {
            selection.enter(contextMenu.item.id);
            setContextMenu(null);
          }}
          onDelete={() => {
            setConfirmDelete(contextMenu.item);
            setContextMenu(null);
          }}
        />
      )}
      <ConfirmDialog
        open={confirmDelete !== null}
        title={t('sidebar.delete')}
        message={t('inbox.confirmDelete', {
          name: confirmDelete ? inboxItemLabel(confirmDelete, t('inbox.emptySession')) : '',
        })}
        confirmLabel={t('sidebar.delete')}
        onConfirm={() => {
          if (confirmDelete) void doDelete(confirmDelete);
        }}
        onCancel={() => setConfirmDelete(null)}
      />
      <ConfirmDialog
        open={confirmBatchDelete}
        title={t('selection.delete')}
        message={t('selection.confirmDelete', { count: selection.count })}
        confirmLabel={t('selection.delete')}
        onConfirm={() => void deleteBatch([...selection.selected])}
        onCancel={() => setConfirmBatchDelete(false)}
      />
      <div className="flex items-center gap-1.5 px-2">
        <InboxIcon
          className="h-3.5 w-3.5 shrink-0 text-neutral-500/90 dark:text-neutral-400/80"
          strokeWidth={1.75}
        />
        <button
          type="button"
          onClick={toggleSection}
          aria-expanded={sectionOpen}
          className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md text-left text-[13px] font-medium uppercase tracking-[0.04em] text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
        >
          <span className="truncate">{t('inbox.title')}</span>
          {total > 0 && (
            <span className="shrink-0 rounded-full bg-neutral-200/70 px-1.5 text-[10px] font-medium tabular-nums text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
              {total}
            </span>
          )}
          <ChevronDown
            className={cn(
              'ml-auto h-3.5 w-3.5 shrink-0 transition-transform duration-200',
              sectionOpen ? '' : '-rotate-90',
            )}
            strokeWidth={1.75}
          />
        </button>
      </div>

      {sectionOpen && (
        <div className="pb-1">
          {selection.selecting && (
            <SelectionActionBar
              count={selection.count}
              loadedIds={loadedIds}
              selectedIds={selection.selected}
              onSetMany={selection.setMany}
              onExit={selection.exit}
              busy={archiving || deleting}
              actions={[
                {
                  label: t('sidebar.archive'),
                  icon: Archive,
                  onClick: () => void archive([...selection.selected]),
                },
                {
                  label: t('selection.delete'),
                  icon: Trash2,
                  danger: true,
                  onClick: () => setConfirmBatchDelete(true),
                },
              ]}
            />
          )}
          {loading && items.length === 0 ? (
            <div className="flex justify-center px-2 py-2">
              <Spinner size="sm" />
            </div>
          ) : items.length === 0 ? (
            <div className="px-3 py-1 text-[11px] text-neutral-500 dark:text-neutral-400">
              {failed ? t('inbox.loadError') : t('inbox.empty')}
            </div>
          ) : (
            <div className="space-y-0.5">
              {groups.map((group) => {
                const collapsed = collapsedChannels.has(group.channel);
                const botName = botNames.get(group.channel);
                const label = channelLabel(t, group.channel, botName);
                const groupIds = group.items.map((item) => item.id);
                const allSelected = selection.allSelected(groupIds);
                const someSelected = selection.someSelected(groupIds);
                return (
                  <div key={group.channel}>
                    <button
                      type="button"
                      onClick={() =>
                        selection.selecting
                          ? selection.setMany(groupIds, !allSelected)
                          : toggleChannel(group.channel)
                      }
                      aria-expanded={!collapsed}
                      title={
                        normalizeInboxChannel(group.channel) === 'unknown'
                          ? t('inbox.channels.unknownHint')
                          : label
                      }
                      className="flex h-6 w-full items-center gap-1 rounded-md px-2 text-[11px] font-medium text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                    >
                      {selection.selecting ? (
                        <RowCheckbox
                          checked={allSelected}
                          indeterminate={!allSelected && someSelected}
                          onChange={() => selection.setMany(groupIds, !allSelected)}
                        />
                      ) : (
                        <ChevronDown
                          className={cn(
                            'h-3 w-3 shrink-0 transition-transform duration-200',
                            collapsed ? '-rotate-90' : '',
                          )}
                          strokeWidth={1.75}
                        />
                      )}
                      <span className="truncate">{label}</span>
                      <span className="ml-auto shrink-0 tabular-nums">{group.items.length}</span>
                    </button>

                    {!collapsed &&
                      group.items.map((item) => (
                        <InboxRow
                          key={item.id}
                          item={item}
                          label={inboxItemLabel(item, t('inbox.emptySession'))}
                          active={item.id === activeId}
                          busy={busyId === item.id}
                          renaming={renamingId === item.id}
                          renameDraft={renamingId === item.id ? renameDraft : ''}
                          selecting={selection.selecting}
                          selected={selection.selected.has(item.id)}
                          onToggleSelected={() => selection.toggle(item.id)}
                          onRenameDraftChange={setRenameDraft}
                          onRenameCommit={() => void commitRename(item)}
                          onRenameCancel={() => setRenamingId(null)}
                          onOpenMenu={(x, y) => openContextMenu(item, x, y)}
                          onSelect={() =>
                            selection.selecting
                              ? selection.toggle(item.id)
                              : navigate(INBOX_PATH + encodeURIComponent(item.id))
                          }
                        />
                      ))}
                  </div>
                );
              })}
              {hasMore && (
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  disabled={loadingMore}
                  className="flex h-6 w-full items-center justify-center rounded-md px-2 text-[11px] text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 disabled:opacity-50 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                >
                  {loadingMore ? t('common.loading') : t('inbox.loadMore')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * One inbox conversation.
 *
 * Right-click on desktop, long press on a phone: the same gesture the project
 * session list uses, so the two lists behave alike. The click that ends a long
 * press is swallowed by useLongPress, otherwise opening the menu would also
 * navigate into the conversation underneath it.
 */
function InboxRow({
  item,
  label,
  active,
  busy,
  renaming,
  renameDraft,
  selecting,
  selected,
  onToggleSelected,
  onRenameDraftChange,
  onRenameCommit,
  onRenameCancel,
  onOpenMenu,
  onSelect,
}: {
  item: InboxSessionSummary;
  label: string;
  active: boolean;
  busy: boolean;
  renaming: boolean;
  renameDraft: string;
  selecting: boolean;
  selected: boolean;
  onToggleSelected: () => void;
  onRenameDraftChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  onOpenMenu: (x: number, y: number) => void;
  onSelect: () => void;
}) {
  const { t } = useTranslation('common');
  const longPressProps = useLongPress((event) => {
    const point =
      'touches' in event
        ? (event.touches[0] ?? (event as unknown as TouchEvent).changedTouches?.[0])
        : (event as React.MouseEvent);
    onOpenMenu(point?.clientX ?? 100, point?.clientY ?? 100);
  });

  if (renaming) {
    return (
      <div className="flex items-center py-1 pl-6 pr-2">
        <input
          autoFocus
          value={renameDraft}
          onChange={(e) => onRenameDraftChange(e.target.value)}
          onBlur={onRenameCommit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              onRenameCommit();
            }
            if (e.key === 'Escape') onRenameCancel();
          }}
          placeholder={t('inbox.renamePlaceholder')}
          className="w-full rounded-sm border border-neutral-300 bg-white px-1.5 py-0.5 text-[12.5px] text-neutral-900 outline-none focus:border-neutral-500 dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100"
        />
      </div>
    );
  }

  return (
    <button
      {...longPressProps}
      type="button"
      onClick={onSelect}
      title={label}
      className={cn(
        'sidebar-row flex w-full flex-col gap-0.5 rounded-lg py-1 pl-6 pr-2 text-left transition-colors',
        busy && 'opacity-60',
        active || selected
          ? 'bg-neutral-200/70 dark:bg-neutral-800'
          : 'hover:bg-neutral-100 dark:hover:bg-neutral-800',
      )}
    >
      <span className="flex w-full items-center gap-1.5">
        {selecting && <RowCheckbox checked={selected} onChange={onToggleSelected} />}
        <span className="min-w-0 flex-1 truncate text-[13px] text-neutral-700 dark:text-neutral-300">
          {label}
        </span>
        <span className="shrink-0 text-[10.5px] text-neutral-400 dark:text-neutral-500">
          {formatRelativeTime(item.updated_at)}
        </span>
      </span>
      <span className="truncate text-[11px] text-neutral-500 dark:text-neutral-400">
        {t('inbox.messageCount', { count: item.message_count })}
      </span>
    </button>
  );
}
