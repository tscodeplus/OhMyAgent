/**
 * `JobCard` — one dispatched job, at the size of a card (§16.4).
 *
 * The layout is `TaskCard`'s; this file owns the data and the rules:
 *
 *  - **The full output never appears.** The card carries one stage line and, on
 *    expand, at most {@link JOB_CARD_MAX_LINES} lines fetched from the same paging
 *    endpoint the detail pane uses — then it links to `JobDetail`. A `npm test`
 *    log must not be able to grow a board card.
 *  - **Stop needs no confirmation.** A 0-approval layer cannot answer a kill with
 *    a modal (§15): the control is a long press (`useLongPress`, 500 ms), which on
 *    a desktop is a right click. A short click does nothing at all, which is why
 *    the label says what the gesture is.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Square } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useLongPress } from '../../utils/useLongPress';
import { fetchBotJobOutput } from '../../utils/api';
import {
  stageHistoryFromEvent,
  stageLineFromEvent,
  useBotJobEvent,
} from '../../state/bot-progress';
import { JOB_CARD_MAX_LINES, isLiveStatus, jobElapsedMs, tailLines } from './botsModel';
import TaskCard from './TaskCard';
import type { BotJobSummary } from '../../types/bots';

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
  // The row is the source of truth once it has a stage; until then the socket
  // line is the only live progress a running job has (§16.7).
  const stage = job.progressLine ?? stageLineFromEvent(event);
  const stageHistory =
    (job.stageHistory?.length ?? 0) > 0 ? job.stageHistory : stageHistoryFromEvent(event);

  const live = isLiveStatus(job.status);
  const elapsed = jobElapsedMs(job, now);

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
    <TaskCard
      title={job.title}
      jobId={job.id}
      status={job.status}
      harness={job.harness}
      workerId={job.workerId}
      cwd={job.cwd}
      elapsedMs={elapsed}
      stage={stage}
      stageHistory={stageHistory}
      round={job.round}
      outputChars={event?.outputChars}
      exitCode={job.exitCode}
      compact={compact}
      onToggle={toggle}
      expanded={expanded}
      actions={
        live && onStop ? (
          // No nested button: the stop control lives in the footer, away from the
          // header's toggle, and the long-press props sit on this element alone.
          <button
            type="button"
            {...stopRef}
            aria-label={t('bots.job.stopHint')}
            title={t('bots.job.stopHint')}
            className="flex touch-manipulation items-center gap-1 rounded px-2 py-0.5 text-xs text-neutral-500 transition-colors hover:bg-red-50 hover:text-red-600 dark:text-neutral-400 dark:hover:bg-red-950/40 dark:hover:text-red-400"
          >
            <Square size={12} />
            <span className="hidden sm:inline">{t('bots.job.stop')}</span>
          </button>
        ) : undefined
      }
    >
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
        <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('bots.job.noOutput')}</p>
      )}
      {/* The card is never the whole story: everything past these lines lives on
          the detail page (§16.4). */}
      <Link
        to={`/bots/${encodeURIComponent(job.botId)}/jobs/${encodeURIComponent(job.id)}`}
        className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
      >
        {t('bots.job.detail')} →
      </Link>
    </TaskCard>
  );
}
