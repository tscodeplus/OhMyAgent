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
 * Above that turn activity sits the L0 task strip: one line per worker job that
 * is still running (title · status · locally ticking elapsed · current stage).
 * Its source is the `bots.job.updated` store the board already uses
 * (`bot-progress`) — the socket is the only clock, so this adds no second
 * polling scheme; a job the tab has not heard from simply has no row yet, and
 * the next 3 s frame brings it. Rows are capped at five with a `+N` line, the
 * same capacity as the IM task panel.
 *
 * This component is geometry-free on purpose: `ChatInput` renders it directly
 * above the textarea, inside the composer column, and squares the textarea's top
 * corners while it is mounted. That placement is what keeps the merge honest —
 * the chip row lives above this card, so nothing can ever end up between the two
 * halves of the box, and the card needs no "separated" variant.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, Clock, ListTodo, Loader2 } from 'lucide-react';
import ActivityTrace from './ActivityTrace';
import type { ChatActivity } from '../../state/chat-stream-store';
import { isRunningJobEvent, useBotJobEvents } from '../../state/bot-progress';
import { asJobStatus, jobStatusBadgeClass, jobStatusKey } from '../bots/botsModel';
import { formatToolDuration } from '../../utils/toolLabel';
import { cn } from '../../lib/utils';
import type { BotJobEvent } from '../../types/bots';

/** Task rows before the strip folds the rest into `+N` (§6.2). */
export const MAX_DOCK_TASKS = 5;

/** One L0 row: what the job is, where it is, and how long it has been there. */
function TaskRow({ event, now }: { event: BotJobEvent; now: number }) {
  const { t } = useTranslation('common');
  const status = asJobStatus(event.status);
  // The frame carries the wall clock at send time; the rest is this tab's own
  // timer, so the row keeps counting between two 3 s frames.
  const elapsed = Math.max(0, event.elapsedMs ?? 0) + Math.max(0, now - event.timestamp);
  const title = event.title?.trim() || event.jobId;

  return (
    <Link
      to={`/bots/jobs/${encodeURIComponent(event.jobId)}`}
      className="no-min-tap flex min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-xs text-neutral-600 transition-colors hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800/60"
    >
      {status === 'queued' ? (
        <Clock size={11} className="shrink-0 text-neutral-400 dark:text-neutral-500" />
      ) : (
        <Loader2 size={11} className="shrink-0 animate-spin text-blue-500 dark:text-blue-400" />
      )}
      <span className="min-w-0 truncate font-medium text-neutral-700 dark:text-neutral-200">
        {title}
      </span>
      {status ? (
        <span
          className={cn('shrink-0 rounded px-1 py-0.5 text-[10px]', jobStatusBadgeClass(status))}
        >
          {t(jobStatusKey(status))}
        </span>
      ) : null}
      {event.stage ? (
        <span className="hidden min-w-0 truncate font-mono text-[11px] text-neutral-400 sm:inline dark:text-neutral-500">
          {event.stage}
        </span>
      ) : null}
      <span className="ml-auto shrink-0 tabular-nums text-neutral-400 dark:text-neutral-500">
        {formatToolDuration(elapsed)}
      </span>
    </Link>
  );
}

/** The L0 strip itself: collapsible header, at most five rows, then `+N`. */
function RunningTasks({
  events,
  now,
  open,
  onToggle,
}: {
  events: BotJobEvent[];
  now: number;
  open: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation('common');
  const rows = events.slice(0, MAX_DOCK_TASKS);
  const hidden = events.length - rows.length;

  return (
    <div className="rounded-t-xl border-x border-t border-neutral-300 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-xs text-neutral-600 transition-colors hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800/60"
      >
        <ListTodo size={12} className="shrink-0 text-blue-500 dark:text-blue-400" />
        <span className="shrink-0 font-medium">{t('bots.activity.runningTasks')}</span>
        <span className="shrink-0 rounded bg-neutral-100 px-1 py-0.5 text-[10px] tabular-nums text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400">
          {events.length}
        </span>
        <span className="ml-auto shrink-0">
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      </button>
      {open ? (
        <div className="space-y-0.5 px-2 pb-1.5">
          {rows.map((event) => (
            <TaskRow key={event.jobId} event={event} now={now} />
          ))}
          {hidden > 0 ? (
            <div className="px-1 text-[11px] text-neutral-400 dark:text-neutral-500">
              {t('bots.activity.moreTasks', { n: hidden })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default function ActivityDock({
  activity,
  isThinking,
  chatId,
  defaultExpanded = true,
}: {
  /** Live activity of the running turn. Null/undefined = nothing running. */
  activity?: ChatActivity | null;
  /** Turn started, no answer token yet, no activity payload (cold start). */
  isThinking?: boolean;
  /**
   * The chat this composer belongs to (`webui:<projectId>`), so the task strip
   * only shows jobs dispatched here. Absent: every running task is shown.
   */
  chatId?: string;
  /** Start the strip expanded (`expand_work_trace`); the user can fold it. */
  defaultExpanded?: boolean;
}) {
  const { t } = useTranslation('common');
  const events = useBotJobEvents();
  const running = events.filter(
    (event) =>
      isRunningJobEvent(event) &&
      // A job from another conversation, project or channel must not appear in
      // this composer. A frame from an older gateway has no chatId: show it
      // rather than hide a live task we cannot attribute.
      (!chatId || !event.chatId || event.chatId === chatId),
  );
  const [tasksOpen, setTasksOpen] = useState(true);
  const [now, setNow] = useState(() => Date.now());

  // Only the task rows need a clock: the trace below ticks its own.
  useEffect(() => {
    if (running.length === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [running.length]);

  const hasTasks = running.length > 0;
  const hasTurn = Boolean(activity) || Boolean(isThinking);

  const thinkingRow = isThinking ? (
    <div
      className={cn(
        'flex items-center gap-2 border-x border-t border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-200',
        // Directly under the task strip: one box, no double border or corner.
        hasTasks ? 'rounded-t-none border-t-0' : 'rounded-t-xl',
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
  ) : null;

  if (!hasTasks) {
    if (activity) return <ActivityTrace activity={activity} defaultExpanded={defaultExpanded} />;
    if (!isThinking) return null;
    return thinkingRow;
  }

  return (
    <>
      <RunningTasks
        events={running}
        now={now}
        open={tasksOpen}
        onToggle={() => setTasksOpen((open) => !open)}
      />
      {activity ? (
        <ActivityTrace activity={activity} defaultExpanded={defaultExpanded} flushTop />
      ) : hasTurn ? (
        thinkingRow
      ) : null}
    </>
  );
}
