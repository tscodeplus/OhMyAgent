/**
 * `JobCard` — one dispatched job, at the size of a card (§16.4).
 *
 * This is the component the plan is strict about, so the rules live here rather
 * than in each caller:
 *
 *  - **The full output never appears.** The card carries one progress line and, on
 *    expand, at most {@link JOB_CARD_MAX_LINES} lines fetched from the same paging
 *    endpoint the detail pane uses — then it links to `JobDetail`. A `npm test` log
 *    must not be able to grow a board card.
 *  - **Stop needs no confirmation.** A 0-approval layer cannot answer a kill with a
 *    modal (§15): the control is a long press (`useLongPress`, 500 ms), which on a
 *    desktop is a right click. A short click does nothing at all, which is why the
 *    label says what the gesture is.
 *  - **Visual language from `ToolCallCard`** — same border, radius, hover fill and
 *    chevron; the status icon reuses the tones the chat already uses for a running
 *    / succeeded / failed tool call.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  ShieldAlert,
  Square,
  Unplug,
  XCircle,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { cn } from '../../lib/utils';
import { formatToolDuration } from '../../utils/toolLabel';
import { useLongPress } from '../../utils/useLongPress';
import { fetchBotJobOutput } from '../../utils/api';
import { progressLineFromEvent, useBotJobEvent } from '../../state/bot-progress';
import {
  JOB_CARD_MAX_LINES,
  isLiveStatus,
  jobElapsedMs,
  jobStatusKey,
  jobStatusTone,
  tailLines,
} from './botsModel';
import type { BotJobSummary } from '../../types/bots';

/** Status icon and its tone — the same set `ToolCallCard` uses, plus the bot-only states. */
function StatusIcon({ status }: { status: BotJobSummary['status'] }) {
  const className = jobStatusTone(status);
  switch (status) {
    case 'running':
      return <Loader2 size={14} className={cn('shrink-0 animate-spin', className)} />;
    case 'queued':
      return <Clock size={14} className={cn('shrink-0', className)} />;
    case 'success':
      return <CheckCircle2 size={14} className={cn('shrink-0', className)} />;
    case 'error':
      return <XCircle size={14} className={cn('shrink-0', className)} />;
    case 'timeout':
      return <Clock size={14} className={cn('shrink-0', className)} />;
    case 'rejected':
      // A refusal is a rule, not a crash (§5.4) — a shield reads differently from
      // the X an actual failure gets.
      return <ShieldAlert size={14} className={cn('shrink-0', className)} />;
    case 'orphaned':
      return <Unplug size={14} className={cn('shrink-0', className)} />;
    case 'cancelled':
    default:
      return <Ban size={14} className={cn('shrink-0', className)} />;
  }
}

/** Local wall-clock time of the dispatch — "12:34" on the card (the elapsed is beside it). */
function clockTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export interface JobCardProps {
  job: BotJobSummary;
  /** Rendered by the parent from a 1 s tick, so the elapsed keeps counting. */
  now: number;
  /** Long-press handler for the stop control; absent when the job cannot be stopped. */
  onStop?: (job: BotJobSummary) => void;
  /** Narrows the chrome for the compact "recent completions" rows. */
  compact?: boolean;
}

export default function JobCard({ job, now, onStop, compact = false }: JobCardProps) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState(false);
  const [tail, setTail] = useState<string[] | null>(null);
  const [tailError, setTailError] = useState(false);
  const [loadingTail, setLoadingTail] = useState(false);

  const event = useBotJobEvent(job.id);
  // The row's tail is the source of truth once it has one; until then the socket
  // line is the only live progress a running job has (§16.7).
  const progressLine = job.progressLine ?? progressLineFromEvent(event?.text);

  const live = isLiveStatus(job.status);
  const elapsed = formatToolDuration(jobElapsedMs(job, now));

  const stopRef = useLongPress(
    useCallback(() => {
      onStop?.(job);
    }, [onStop, job]),
    500,
  );

  /**
   * Load the last lines on demand.
   *
   * Offset is derived from `outputBytes` rather than "read the whole thing and cut":
   * that keeps a multi-megabyte log to one 4 KB page per expand.
   */
  const loadTail = useCallback(async () => {
    setLoadingTail(true);
    setTailError(false);
    try {
      const offset = Math.max(0, job.outputBytes - 4096);
      const page = await fetchBotJobOutput(job.id, { offset, limit: 4096 });
      setTail(tailLines(page.text, JOB_CARD_MAX_LINES));
    } catch {
      setTailError(true);
    } finally {
      setLoadingTail(false);
    }
  }, [job.id, job.outputBytes]);

  const toggle = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  // Fetch on expand, and again when a job that was running here settles: the tail
  // the first fetch saw is not the conclusion, and the card is the surface a user
  // is looking at when a job ends.
  useEffect(() => {
    if (!expanded) return;
    void loadTail();
  }, [expanded, job.status, loadTail]);

  return (
    <div className="overflow-hidden rounded-lg border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex items-stretch">
        <button
          type="button"
          onClick={toggle}
          className="flex min-w-0 flex-1 flex-col gap-1 px-3 py-2 text-left transition-colors hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          <div className="flex min-w-0 items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
            <span className="shrink-0">
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
            <StatusIcon status={job.status} />
            <span className="shrink-0 font-medium">{job.harness}</span>
            {!compact && (
              <span className="min-w-0 truncate font-mono text-xs text-neutral-500 dark:text-neutral-400">
                {job.cwd}
              </span>
            )}
            <span className="ml-auto shrink-0 tabular-nums text-xs text-neutral-400 dark:text-neutral-500">
              {clockTime(job.startedAt)}
            </span>
            <span className="shrink-0 tabular-nums text-xs text-neutral-500 dark:text-neutral-400">
              {elapsed}
            </span>
            <span
              className={cn(
                'shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',
                jobStatusTone(job.status),
              )}
            >
              {t(jobStatusKey(job.status))}
            </span>
          </div>
          {progressLine && (
            <div className="min-w-0 truncate pl-6 font-mono text-xs text-neutral-500 dark:text-neutral-400">
              {progressLine}
            </div>
          )}
        </button>
        {live && onStop && (
          // No nested button: the stop control is a sibling of the toggle, and the
          // long-press props sit on this element alone.
          <button
            type="button"
            {...stopRef}
            aria-label={t('bots.job.stopHint')}
            title={t('bots.job.stopHint')}
            className="flex shrink-0 touch-manipulation items-center gap-1 border-l border-neutral-200 px-3 text-xs text-neutral-500 transition-colors hover:bg-red-50 hover:text-red-600 dark:border-neutral-800 dark:text-neutral-400 dark:hover:bg-red-950/40 dark:hover:text-red-400"
          >
            <Square size={12} />
            <span className="hidden sm:inline">{t('bots.job.stop')}</span>
          </button>
        )}
      </div>

      {expanded && (
        <div className="border-t border-neutral-200 bg-neutral-100 px-4 py-2 dark:border-neutral-800 dark:bg-neutral-800/50">
          {job.rejection && (
            <p className="mb-2 text-xs text-red-600 dark:text-red-400">
              {t('bots.job.rejected', { reason: job.rejection.reason })}
            </p>
          )}
          {loadingTail && (
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {t('bots.job.loadingOutput')}
            </p>
          )}
          {tailError && (
            <p className="text-xs text-red-600 dark:text-red-400">{t('bots.job.outputError')}</p>
          )}
          {!loadingTail && !tailError && tail !== null && tail.length > 0 && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-neutral-800 dark:text-neutral-200">
              {tail.join('\n')}
            </pre>
          )}
          {!loadingTail && !tailError && tail !== null && tail.length === 0 && (
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {t('bots.job.noOutput')}
            </p>
          )}
          {/* The card is never the whole story: everything past these lines lives on
              the detail page (§16.4). */}
          <Link
            to={`/bots/${encodeURIComponent(job.botId)}/jobs/${encodeURIComponent(job.id)}`}
            className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
          >
            {t('bots.job.detail')} →
          </Link>
        </div>
      )}
    </div>
  );
}
