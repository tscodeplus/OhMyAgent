/**
 * The running turn's work, as the top section of the composer.
 *
 * The strip used to render as the last row of the transcript. That is where it
 * belongs for *one* step and where it broke for fifty: an expanded turn grew the
 * scroll area by hundreds of pixels, pushed the reason the user opened the page
 * (the input box) below the fold, and left the transcript scrolling around a
 * block that is not history. As the composer's top section it is always on
 * screen while the turn runs, its body capped and scrollable (see
 * `ActivityTrace`), and gone the moment the turn ends, when the settled summary
 * line in the transcript takes over. The plain "thinking…" row lives here too —
 * with the strip out of the flow, a row left behind in the transcript would be
 * the only live state still scrolling away.
 *
 * Background tasks are not listed here: each one owns a task card in the
 * transcript that follows the job live, so a second row above the composer
 * only repeated it.
 *
 * This component is geometry-free on purpose: `ChatInput` renders it directly
 * above the textarea, inside the composer column, and squares the textarea's top
 * corners while it is mounted. That placement is what keeps the merge honest —
 * the chip row lives above this card, so nothing can ever end up between the two
 * halves of the box, and the card needs no "separated" variant.
 */
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import ActivityTrace from './ActivityTrace';
import type { ChatActivity } from '../../state/chat-stream-store';
import { cn } from '../../lib/utils';

export default function ActivityDock({
  activity,
  isThinking,
  defaultExpanded = true,
}: {
  /** Live activity of the running turn. Null/undefined = nothing running. */
  activity?: ChatActivity | null;
  /** Turn started, no answer token yet, no activity payload (cold start). */
  isThinking?: boolean;
  /** Start the strip expanded (`expand_work_trace`); the user can fold it. */
  defaultExpanded?: boolean;
}) {
  const { t } = useTranslation('common');

  if (activity) return <ActivityTrace activity={activity} defaultExpanded={defaultExpanded} />;
  if (!isThinking) return null;

  return (
    <div
      className={cn(
        'flex items-center gap-2 rounded-t-xl border-x border-t border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-200',
      )}
    >
      <Loader2 size={13} className="shrink-0 animate-spin text-blue-500 dark:text-blue-400" />
      <span className="min-w-0 truncate text-neutral-500 dark:text-neutral-400">
        {t('chat.thinking')}
      </span>
      <span className="flex shrink-0 items-center text-neutral-400 dark:text-neutral-500">
        <span className="thinking-dot">.</span>
        <span className="thinking-dot">.</span>
        <span className="thinking-dot">.</span>
      </span>
    </div>
  );
}
