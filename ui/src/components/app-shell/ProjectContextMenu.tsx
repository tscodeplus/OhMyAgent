import { useTranslation } from 'react-i18next';
import { Link2, Pencil, Settings2, Trash2 } from 'lucide-react';

/**
 * Right-click / long-press menu for a **space** row in the sidebar.
 *
 * Deliberately not `SessionContextMenu`: a space offers three things — rename it,
 * decide which Bot answers for it, delete it — and none of the chat-row items
 * (archive, restore, selection mode). The Bot block is the reason this has its own
 * component: it carries state that a flat item list cannot express, and it opens a
 * dialog instead of firing a request, because binding a space to a Bot is a
 * choice, not a click.
 *
 * Whether a space is bound is not repeated here: the space row in the sidebar
 * already names its Bot (`测试空间 | Bot: 开发助手`), so a badge in this menu said
 * the same thing twice and cost a row. The item itself carries the distinction —
 * 绑定 Bot before the first binding, 修改 Bot 绑定 after it.
 */
export interface ProjectContextMenuProps {
  x: number;
  y: number;
  /** Names of the Bots already answering for this space; empty when unbound.
   *  Used only to word the item, not rendered as state. */
  boundNames: string[];
  onRename: () => void;
  /** Opens the Bot dialog — one entry point for both "bind" and "change". */
  onOpenBotDialog: () => void;
  onDelete: () => void;
}

const MENU_WIDTH = 208;
const ITEM_HEIGHT = 32;
const SEPARATOR_HEIGHT = 9;
const MENU_PADDING = 8;

const itemClass =
  'flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-neutral-800 hover:bg-neutral-100 dark:text-neutral-100 dark:hover:bg-neutral-800';
const iconClass = 'h-3.5 w-3.5 shrink-0 text-neutral-500 dark:text-neutral-400';
/**
 * A rule, not a hairline: `neutral-800` on a `neutral-900` menu is invisible in
 * dark mode, which is exactly where a long menu needs its groups.
 */
const dividerClass = 'my-1 h-px bg-neutral-200 dark:bg-neutral-700';

export default function ProjectContextMenu({
  x,
  y,
  boundNames,
  onRename,
  onOpenBotDialog,
  onDelete,
}: ProjectContextMenuProps) {
  const { t } = useTranslation('common');
  const bound = boundNames.length > 0;

  // Height is derived from what will actually render, so the clamp below can
  // never leave a phone-sized viewport with 删除 off the bottom edge.
  const height = 3 * ITEM_HEIGHT + 2 * SEPARATOR_HEIGHT + 2 * MENU_PADDING;
  const left = Math.max(4, Math.min(x, window.innerWidth - MENU_WIDTH - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - height - 4));

  return (
    <div
      role="menu"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      className="fixed z-50 w-52 rounded-xl border border-neutral-200 bg-white p-1 shadow-xl shadow-neutral-900/5 dark:border-neutral-800 dark:bg-neutral-900 dark:shadow-black/40"
      style={{ left, top }}
    >
      <button type="button" role="menuitem" onClick={onRename} className={itemClass}>
        <Pencil className={iconClass} strokeWidth={1.75} />
        <span>{t('sidebar.rename')}</span>
      </button>

      <div className={dividerClass} />

      <button type="button" role="menuitem" onClick={onOpenBotDialog} className={itemClass}>
        {bound ? (
          <Settings2 className={iconClass} strokeWidth={1.75} />
        ) : (
          <Link2 className={iconClass} strokeWidth={1.75} />
        )}
        <span className="truncate">{bound ? t('bots.bind.rebind') : t('bots.bind.menu')}</span>
      </button>

      <div className={dividerClass} />

      <button
        type="button"
        role="menuitem"
        onClick={onDelete}
        className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
      >
        <Trash2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
        <span>{t('sidebar.delete')}</span>
      </button>
    </div>
  );
}
