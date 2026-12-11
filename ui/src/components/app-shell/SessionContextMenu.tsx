import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BotLayerIcon } from '../../lib/bot-icon';
import {
  ArchiveRestore,
  CheckSquare,
  ChevronLeft,
  Pencil,
  Archive,
  Trash2,
  Unlink,
} from 'lucide-react';

/**
 * Right-click / long-press menu for a conversation row.
 *
 * Shared by the project session list, the IM inbox and the archive, so the three
 * lists cannot disagree about what a row menu contains or where it may be
 * placed: the menu is fixed-positioned and clamped to the viewport, otherwise
 * opening it near the bottom edge (or a long press near the right edge on a
 * phone) puts the buttons off screen.
 *
 * Every item but `onDelete` is optional: the archive has no rename, the project
 * list has no restore, and both only grow the menu when the caller passes the
 * handler. The clamp reads the rendered item count, so adding an item here
 * cannot push the menu off the bottom of the screen.
 */
export interface SessionContextMenuProps {
  x: number;
  y: number;
  onRename?: () => void;
  onDelete?: () => void;
  /** Move the conversation out of its list and into 归档. */
  onArchive?: () => void;
  /** Put an archived conversation back into its list. */
  onRestore?: () => void;
  /** Enter selection mode for a batch archive / restore. */
  onSelectMultiple?: () => void;
  /**
   * Bind this row's chat to a bot (§16.6 ①).
   *
   * One item, not one per bot: a menu that spelled every bot out per row grew a
   * label the width of the popup ("将「测试空间」空间设为 小D 的入口" was clipped in
   * half) and pushed 删除 off the bottom of a phone screen. The bot list is a
   * second page of the same menu instead — the item count, and with it the
   * viewport clamp, is then the same whether a deployment runs one bot or ten.
   *
   * `bound` carries the bindings this row already has, so the menu can offer
   * 取消绑定 and 绑定新 Bot instead of pretending an already-bound space is new.
   */
  bindMenu?: BindMenu;
}

/** One bot the operator may bind a row's chat to. */
export interface BindMenuBot {
  id: string;
  name: string;
}

/** A binding the row already has. */
export interface BindMenuBound {
  botId: string;
  name: string;
}
export interface BindMenu {
  /** Bots the operator may bind to; empty means none are configured. */
  bots: BindMenuBot[];
  /** Bindings this row's chat already has — usually zero or one. */
  bound: BindMenuBound[];
  onBind: (botId: string) => void;
  /** Omitted when the caller cannot unbind (a config-only binding is re-applied on boot). */
  onUnbind?: (botId: string) => void;
}

const MENU_WIDTH = 176;
const ITEM_HEIGHT = 32;
const MENU_PADDING = 8;

export default function SessionContextMenu({
  x,
  y,
  onRename,
  onDelete,
  onArchive,
  onRestore,
  onSelectMultiple,
  bindMenu,
}: SessionContextMenuProps) {
  const { t } = useTranslation('common');
  // The bot list is a second page rather than a submenu: a flyout would have to
  // be placed against the viewport as well, and on a phone there is no room for
  // one to the side of a menu that is already clamped to the edge.
  const [showBots, setShowBots] = useState(false);
  const bound = bindMenu?.bound ?? [];
  const bindRows = bindMenu
    ? showBots
      ? 1 + Math.max(1, bindMenu.bots.length)
      : 1 + bound.length
    : 0;
  const itemCount =
    [onRename, onRestore ?? onArchive, onDelete, onSelectMultiple].filter(Boolean).length +
    bindRows;
  const height = itemCount * ITEM_HEIGHT + MENU_PADDING;
  const left = Math.max(4, Math.min(x, window.innerWidth - MENU_WIDTH - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - height - 4));

  const itemClass =
    'flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-neutral-800 hover:bg-neutral-100 dark:text-neutral-100 dark:hover:bg-neutral-800';
  const iconClass = 'h-3.5 w-3.5 shrink-0 text-neutral-500 dark:text-neutral-400';

  return (
    <div
      role="menu"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      className="fixed z-50 w-44 rounded-lg border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-800 dark:bg-neutral-900"
      style={{ left, top }}
    >
      {onRename && (
        <button type="button" role="menuitem" onClick={onRename} className={itemClass}>
          <Pencil className={iconClass} strokeWidth={1.75} />
          <span>{t('sidebar.rename')}</span>
        </button>
      )}
      {onRestore && (
        <button type="button" role="menuitem" onClick={onRestore} className={itemClass}>
          <ArchiveRestore className={iconClass} strokeWidth={1.75} />
          <span>{t('archive.restore')}</span>
        </button>
      )}
      {bindMenu && !showBots && (
        <>
          {bound.length > 0 && (
            <div className="flex h-8 w-full items-center px-2 text-[11px] text-neutral-500 dark:text-neutral-400">
              <span className="truncate">
                {t('bots.bind.boundCaption', {
                  names: bound.map((b) => b.name).join(t('bots.bind.boundSeparator')),
                })}
              </span>
            </div>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => setShowBots(true)}
            className={itemClass}
          >
            <BotLayerIcon className={iconClass} strokeWidth={1.75} />
            <span>{bound.length > 0 ? t('bots.bind.rebind') : t('bots.bind.menu')}</span>
          </button>
          {bound.map((b) => (
            <button
              key={b.botId}
              type="button"
              role="menuitem"
              onClick={() => bindMenu.onUnbind?.(b.botId)}
              disabled={!bindMenu.onUnbind}
              className={`${itemClass} disabled:opacity-40`}
            >
              <Unlink className={iconClass} strokeWidth={1.75} />
              <span className="truncate">{t('bots.bind.unbind', { name: b.name })}</span>
            </button>
          ))}
        </>
      )}
      {bindMenu && showBots && (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={() => setShowBots(false)}
            className={itemClass}
          >
            <ChevronLeft className={iconClass} strokeWidth={1.75} />
            <span>{t('bots.bind.pickBot')}</span>
          </button>
          {bindMenu.bots.length === 0 &&
            (() => {
              const emptyClass =
                'flex h-8 w-full items-center px-2 text-[12px] text-neutral-500 dark:text-neutral-400';
              return <div className={emptyClass}>{t('bots.bind.none')}</div>;
            })()}
          {bindMenu.bots.map((bot) => (
            <button
              key={bot.id}
              type="button"
              role="menuitem"
              onClick={() => bindMenu.onBind(bot.id)}
              className={itemClass}
            >
              <BotLayerIcon className={iconClass} strokeWidth={1.75} />
              <span className="truncate">{bot.name}</span>
            </button>
          ))}
        </>
      )}
      {onArchive && (
        <button type="button" role="menuitem" onClick={onArchive} className={itemClass}>
          <Archive className={iconClass} strokeWidth={1.75} />
          <span>{t('sidebar.archive')}</span>
        </button>
      )}
      {onDelete && (
        <button
          type="button"
          role="menuitem"
          onClick={onDelete}
          className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
        >
          <Trash2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span>{t('sidebar.delete')}</span>
        </button>
      )}
      {/* 多选 sits last on purpose: it is a mode switch, not an action on this
          row, and keeping the destructive 删除 away from it is worth the extra
          thumb travel on a phone. */}
      {onSelectMultiple && (
        <button type="button" role="menuitem" onClick={onSelectMultiple} className={itemClass}>
          <CheckSquare className={iconClass} strokeWidth={1.75} />
          <span>{t('selection.mode')}</span>
        </button>
      )}
    </div>
  );
}
