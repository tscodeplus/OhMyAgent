/**
 * `TaskCard` — the one card a background task wears on every surface.
 *
 * The chat notice, the board and (through {@link StageTimeline}) the detail page
 * all render the same task, so the layout lives here instead of being re-invented
 * per caller:
 *
 *  - **header** — the task title (the job id when a row has no title), the
 *    localized status word and the elapsed time;
 *  - **meta** — harness, worker, a shortened cwd and the job id chip;
 *  - **body** — the current stage, the round badge, a silence hint and the
 *    collapsible stage timeline;
 *  - **footer** — the caller's action slot (`JobCard` puts its stop control there);
 *  - **children** — whatever the caller only wants once `expanded` (an output
 *    tail, a detail link), so the card can stay a summary until asked.
 *
 * It is presentational on purpose: no fetching, no socket, no job store. The
 * caller owns the data and passes the pieces it already has.
 */

import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Clock, Info, Loader2 } from 'lucide-react';
import { cn } from '../../lib/utils';
import { formatGuardDuration } from '../../utils/format-duration';
import { isLiveStatus, jobStatusBadgeClass, jobStatusKey, shortenCwd } from './botsModel';
import type { BotJobStatus, StageSegment } from '../../types/bots';

/** Fraction of the budget after which the bar switches to a warning tone. */
const BUDGET_WARNING_RATIO = 0.8;
/**
 * Quiet time before the card says so. The live frame carries the silence on
 * every tick; below this it is just "the last event was a moment ago" and the
 * hint would flicker between every line of output.
 */
const SILENCE_HINT_MIN_MS = 10_000;
/**
 * Quiet time that stops reading as a pause.
 *
 * A minute with no output from any harness is unusual, and a job that has
 * printed nothing at all by then is the one shape that may really be stuck
 * (a login prompt, a dead token). It stays a hint - the doc's own codex case
 * sat silent for 305 s and was fine - so it never auto-kills and never
 * brightens the stop button.
 */
const SILENCE_WARN_MS = 60_000;

export interface TaskCardProps {
  /** The task's title; the job id is the fallback. */
  title?: string | null;
  jobId: string;
  /** Machine status, localized here. */
  status?: BotJobStatus | null;
  harness?: string | null;
  workerId?: string | null;
  cwd?: string | null;
  /** Elapsed wall clock, already computed by the caller. */
  elapsedMs?: number | null;
  /**
   * Wall-clock budget the job runs under (`timeout_ms`, resolved at dispatch).
   * With it the card draws an honest elapsed/budget bar; without it it shows
   * elapsed time only and never guesses a percentage.
   */
  budgetMs?: number | null;
  /** The stage the job is in right now. */
  stage?: string | null;
  /** Stage timeline, oldest first. */
  stageHistory?: StageSegment[];
  /** Milliseconds since the last output; renders the "quiet" hint when set. */
  silenceMs?: number | null;
  /** 1-based round within the task family. */
  round?: number | null;
  /** Characters of output so far (the card never shows the output itself). */
  outputChars?: number | null;
  exitCode?: number | null;
  /** Right side of the footer: stop, detail, … */
  actions?: ReactNode;
  /** Makes the header a toggle (adds the chevron and `aria-expanded`). */
  onToggle?: () => void;
  expanded?: boolean;
  /** Body shown only while `expanded` (the caller decides what is worth a click). */
  children?: ReactNode;
  /** Narrows the chrome for the compact "recent completions" rows. */
  compact?: boolean;
  className?: string;
}

/**
 * The stage timeline, shared by `TaskCard`'s expander and `JobDetail`.
 *
 * A running segment has no `endedAt`; showing "running" rather than a duration
 * keeps it from looking like a stage that lasted zero milliseconds.
 */
export function StageTimeline({
  segments,
  className,
}: {
  segments: StageSegment[];
  className?: string;
}) {
  const { t } = useTranslation('common');
  return (
    <ol className={cn('space-y-1', className)}>
      {segments.map((segment, index) => {
        const running = segment.endedAt === undefined;
        return (
          <li
            key={`${segment.stage}-${segment.startedAt}-${index}`}
            className="flex items-center gap-2 text-[11px]"
          >
            <span
              className={cn(
                'h-1.5 w-1.5 shrink-0 rounded-full',
                running ? 'bg-blue-500' : 'bg-neutral-300 dark:bg-neutral-600',
              )}
            />
            <span className="min-w-0 flex-1 truncate font-mono text-neutral-600 dark:text-neutral-300">
              {segment.stage}
            </span>
            <span className="shrink-0 tabular-nums text-neutral-400 dark:text-neutral-500">
              {running
                ? t('bots.task.stageRunning')
                : formatGuardDuration((segment.endedAt ?? segment.startedAt) - segment.startedAt)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export default function TaskCard({
  title,
  jobId,
  status,
  harness,
  workerId,
  cwd,
  elapsedMs,
  budgetMs,
  stage,
  stageHistory = [],
  silenceMs,
  round,
  outputChars,
  exitCode,
  actions,
  onToggle,
  expanded = false,
  children,
  compact = false,
  className,
}: TaskCardProps) {
  const { t } = useTranslation('common');
  const [historyOpen, setHistoryOpen] = useState(false);

  const titleText = title?.trim() || jobId;
  const statusWord = status ? t(jobStatusKey(status)) : null;
  const elapsedValue = typeof elapsedMs === 'number' && elapsedMs >= 0 ? elapsedMs : null;
  const budgetValue = typeof budgetMs === 'number' && budgetMs > 0 ? budgetMs : null;
  const elapsedText = elapsedValue !== null ? formatGuardDuration(elapsedValue) : null;
  // The bar is time against time, never a percentage parsed out of the log.
  const budgetRatio =
    elapsedValue !== null && budgetValue !== null ? Math.min(1, elapsedValue / budgetValue) : null;
  const overBudgetMs =
    elapsedValue !== null && budgetValue !== null ? Math.max(0, elapsedValue - budgetValue) : 0;
  const nearBudget = budgetRatio !== null && budgetRatio >= BUDGET_WARNING_RATIO;
  const roundLabel =
    typeof round === 'number' && round > 0 ? t('bots.task.round', { round }) : null;
  // Only a live job can be "quiet": on a settled card the same number means
  // "nothing happened at the very end", which reads as a stalled task that is
  // actually finished.
  const silenceValue =
    !(status && !isLiveStatus(status)) &&
    typeof silenceMs === 'number' &&
    silenceMs >= SILENCE_HINT_MIN_MS
      ? silenceMs
      : null;
  const silenceWarn = silenceValue !== null && silenceValue >= SILENCE_WARN_MS;
  // Nothing printed at all yet, and a minute of silence: the one case that can
  // really be a stall rather than a harness thinking.
  const silenceMaybeStuck = silenceWarn && !(typeof outputChars === 'number' && outputChars > 0);
  const silenceLabel =
    silenceValue !== null
      ? `${silenceMaybeStuck ? `${t('bots.task.maybeStuck')} · ` : ''}${t('bots.task.silence', { duration: formatGuardDuration(silenceValue) })}`
      : null;
  const meta = (
    <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-neutral-500 dark:text-neutral-400">
      {harness ? (
        <span className="font-medium text-neutral-700 dark:text-neutral-300">{harness}</span>
      ) : null}
      {workerId ? <span className="truncate">{workerId}</span> : null}
      {!compact && cwd ? (
        <span className="min-w-0 truncate font-mono">{shortenCwd(cwd)}</span>
      ) : null}
      <span className="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[10px] text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400">
        {jobId}
      </span>
      {typeof outputChars === 'number' && outputChars > 0 ? (
        <span className="tabular-nums">{t('bots.task.outputChars', { n: outputChars })}</span>
      ) : null}
      {typeof exitCode === 'number' ? (
        <span className="tabular-nums">{t('bots.job.exitCode', { code: exitCode })}</span>
      ) : null}
    </div>
  );

  const headerInner = (
    <>
      {onToggle ? (
        <span className="mt-0.5 shrink-0">
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-start gap-2">
          {/* No `truncate`: the title is the card's subject, and on a phone the
              ellipsis was eating most of it. It wraps instead (the server caps
              it at 60 chars, so this cannot grow without bound). */}
          <span className="min-w-0 break-words text-sm font-medium text-neutral-800 dark:text-neutral-100">
            {titleText}
          </span>
          {statusWord ? (
            <span
              className={cn(
                'mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',
                status ? jobStatusBadgeClass(status) : '',
              )}
            >
              {statusWord}
            </span>
          ) : null}
        </div>
        {meta}
      </div>
      {elapsedText ? (
        <span className="shrink-0 tabular-nums text-xs text-neutral-400 dark:text-neutral-500">
          {elapsedText}
        </span>
      ) : null}
    </>
  );

  const hasBody =
    Boolean(stage) ||
    Boolean(roundLabel) ||
    Boolean(silenceLabel) ||
    stageHistory.length > 0 ||
    (budgetRatio !== null && elapsedValue !== null && budgetValue !== null);

  return (
    <div
      className={cn(
        'overflow-hidden rounded-lg border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900',
        className,
      )}
    >
      {onToggle ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className="flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-neutral-100 dark:hover:bg-neutral-800/60"
        >
          {headerInner}
        </button>
      ) : (
        <div className="flex items-start gap-2 px-3 py-2">{headerInner}</div>
      )}

      {hasBody ? (
        <div className="space-y-1 px-3 pb-2">
          {budgetRatio !== null && elapsedValue !== null && budgetValue !== null ? (
            <div className="space-y-0.5">
              <div
                role="progressbar"
                aria-label={t('bots.task.budget', {
                  used: formatGuardDuration(elapsedValue),
                  budget: formatGuardDuration(budgetValue),
                })}
                aria-valuemin={0}
                aria-valuemax={budgetValue}
                aria-valuenow={Math.min(elapsedValue, budgetValue)}
                className="h-1.5 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800"
              >
                <div
                  className={cn(
                    'h-full rounded-full transition-[width]',
                    nearBudget ? 'bg-amber-500' : 'bg-blue-500',
                  )}
                  style={{ width: `${Math.round(budgetRatio * 100)}%` }}
                />
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-400 dark:text-neutral-500">
                <span className="min-w-0 truncate tabular-nums">
                  {t('bots.task.budget', {
                    used: formatGuardDuration(elapsedValue),
                    budget: formatGuardDuration(budgetValue),
                  })}
                </span>
                <span
                  className={cn(
                    'shrink-0 tabular-nums',
                    nearBudget && 'font-medium text-amber-600 dark:text-amber-400',
                  )}
                >
                  {overBudgetMs > 0
                    ? t('bots.task.overBudget', {
                        duration: formatGuardDuration(overBudgetMs),
                      })
                    : t('bots.task.remaining', {
                        duration: formatGuardDuration(budgetValue - elapsedValue),
                      })}
                </span>
              </div>
            </div>
          ) : null}
          {stage ? (
            <div className="flex min-w-0 items-center gap-1.5 font-mono text-xs text-neutral-500 dark:text-neutral-400">
              <Info size={12} className="shrink-0" />
              <span className="min-w-0 truncate">{stage}</span>
            </div>
          ) : null}
          {silenceLabel ? (
            <div
              title={t('bots.task.silenceHint')}
              className={cn(
                'flex items-center gap-1 text-[11px]',
                silenceWarn
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-neutral-400 dark:text-neutral-500',
              )}
            >
              <Clock size={11} className="shrink-0" />
              <span>{silenceLabel}</span>
            </div>
          ) : null}
          {roundLabel || stageHistory.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              {roundLabel ? (
                <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] font-medium text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
                  {roundLabel}
                </span>
              ) : null}
              {stageHistory.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setHistoryOpen((open) => !open)}
                  aria-expanded={historyOpen}
                  className="flex items-center gap-1 text-[11px] text-neutral-500 transition-colors hover:text-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-200"
                >
                  {historyOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  {t('bots.task.stageHistory')}
                  <span className="text-neutral-400 dark:text-neutral-500">
                    ({stageHistory.length})
                  </span>
                  {status && isLiveStatus(status) ? (
                    // The timeline is still growing: same spinner as the job's
                    // own live rows, so "阶段 (3)" reads as current, not final.
                    <Loader2
                      size={10}
                      className="shrink-0 animate-spin text-blue-500 dark:text-blue-400"
                    />
                  ) : null}
                </button>
              ) : null}
            </div>
          ) : null}
          {historyOpen && stageHistory.length > 0 ? (
            <StageTimeline segments={stageHistory} className="pl-1" />
          ) : null}
        </div>
      ) : null}

      {expanded && children ? (
        <div className="border-t border-neutral-200 bg-neutral-100 px-4 py-2 dark:border-neutral-800 dark:bg-neutral-800/50">
          {children}
        </div>
      ) : null}

      {actions ? (
        <div className="flex items-center justify-end gap-1 border-t border-neutral-200 px-2 py-1 dark:border-neutral-800">
          {actions}
        </div>
      ) : null}
    </div>
  );
}
