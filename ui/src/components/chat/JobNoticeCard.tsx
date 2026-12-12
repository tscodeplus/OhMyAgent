/**
 * One background-job notice, as a card you can open.
 *
 * The notice used to be a single line with the model-facing wording as its
 * tooltip: everything the operator wants after "the job finished" (verdict, exit
 * code, the log) sat inside that English sentence or behind a separate page.
 *
 * Nothing new is stored for this. The transcript row already carries the job id,
 * and the gateway already serves the job's row and its paged output; the live
 * line is the same `bots.job.updated` event the bot board listens to. So the card
 * is a view over data that exists, not another copy of it in the message.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Info, Loader2 } from 'lucide-react';
import { fetchBotJob, fetchBotJobOutput } from '../../utils/api';
import { progressLineFromEvent, useBotJobEvent } from '../../state/bot-progress';
import { formatGuardDuration } from '../../utils/format-duration';
import type { BotJobDetail, BotOutputPage } from '../../types/bots';

/** Bytes per output page: a screenful, and the same order the pane asks for. */
const OUTPUT_PAGE_BYTES = 4000;

export interface JobNoticeCardProps {
  /** The job this notice is about (the segment's identity). */
  jobId: string;
  /** Wall clock carried by the notice, shown before the detail is loaded. */
  elapsedMs?: number;
  /**
   * Verdict carried by the notice. The job row is the better source once the
   * card is opened, but a reloaded page has only the row, and the header must
   * still say "done" without a request.
   */
  status?: string;
  /** Model-facing wording, kept as the fallback when the job row is gone. */
  fallbackText?: string;
}

export default function JobNoticeCard({
  jobId,
  elapsedMs,
  status: statusHint,
  fallbackText,
}: JobNoticeCardProps) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<BotJobDetail | null>(null);
  const [output, setOutput] = useState<(BotOutputPage & { enabled: boolean }) | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The newest pushed line for this job, if this tab has seen one. It is what
  // makes the header live while the job runs, with no extra request.
  const live = useBotJobEvent(jobId);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const job = await fetchBotJob(jobId);
      setDetail(job.job);
      const page = await fetchBotJobOutput(jobId, { offset: 0, limit: OUTPUT_PAGE_BYTES });
      setOutput(page);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [jobId]);

  // Fetch on first open only: a collapsed card costs nothing, and re-opening a
  // loaded one must not hit the gateway again.
  useEffect(() => {
    if (!open || detail || loading || error) return;
    void load();
  }, [open, detail, loading, error, load]);

  const loadMore = async (): Promise<void> => {
    if (!output || output.eof || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await fetchBotJobOutput(jobId, {
        offset: output.nextOffset,
        limit: OUTPUT_PAGE_BYTES,
      });
      setOutput({ ...next, text: output.text + next.text });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  };

  // Only while it is running: a `final` frame's last line is the tail of the
  // log (`-- typescript@5.9.2`, a PowerShell error fragment), which says nothing
  // the verdict and the duration do not already say.
  const liveLine = live?.phase === 'progress' ? progressLineFromEvent(live.text) : null;
  const duration =
    typeof elapsedMs === 'number'
      ? formatGuardDuration(elapsedMs)
      : detail && detail.endedAt
        ? formatGuardDuration(detail.endedAt - detail.startedAt)
        : undefined;
  const status = detail
    ? t(`bots.jobStatus.${detail.status}`, { defaultValue: detail.status })
    : live?.phase === 'progress'
      ? t('bots.jobStatus.running')
      : statusHint
        ? t(`bots.jobStatus.${statusHint}`, { defaultValue: statusHint })
        : undefined;

  return (
    <div className="rounded-lg border border-neutral-200 bg-neutral-50 px-2.5 py-0.5 text-xs text-neutral-600 sm:py-1 dark:border-neutral-700 dark:bg-neutral-800/60 dark:text-neutral-300">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 text-left leading-4 sm:py-0.5"
      >
        <Info size={13} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-mono">{jobId}</span>
          {status ? <span className="opacity-80"> · {status}</span> : null}
          {duration ? <span className="opacity-80"> · {duration}</span> : null}
          {!open && liveLine ? <span className="opacity-70"> · {liveLine}</span> : null}
        </span>
        {open ? (
          <ChevronDown size={13} className="shrink-0" />
        ) : (
          <ChevronRight size={13} className="shrink-0" />
        )}
      </button>

      {open ? (
        <div className="mt-2 space-y-2 border-t border-neutral-200 pt-2 dark:border-neutral-700">
          {loading ? (
            <div className="flex items-center gap-2 opacity-70">
              <Loader2 size={12} className="animate-spin" />
              {t('jobNotice.loading')}
            </div>
          ) : null}

          {error ? (
            <div>
              <div>{t('jobNotice.unavailable')}</div>
              <div className="mt-1 font-mono text-[11px] opacity-70">{error}</div>
              {fallbackText ? (
                <div className="mt-1 whitespace-pre-wrap text-[11px] opacity-70">
                  {fallbackText}
                </div>
              ) : null}
            </div>
          ) : null}

          {detail ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt className="opacity-60">{t('jobNotice.status')}</dt>
              <dd>{t(`bots.jobStatus.${detail.status}`, { defaultValue: detail.status })}</dd>
              <dt className="opacity-60">{t('jobNotice.exitCode')}</dt>
              <dd>{detail.exitCode ?? '—'}</dd>
              <dt className="opacity-60">{t('jobNotice.worker')}</dt>
              <dd className="font-mono">
                {detail.workerId} · {detail.harness}
              </dd>
              <dt className="opacity-60">{t('jobNotice.cwd')}</dt>
              <dd className="break-all font-mono">{detail.cwd}</dd>
              <dt className="opacity-60">{t('jobNotice.started')}</dt>
              <dd>{new Date(detail.startedAt).toLocaleString()}</dd>
              <dt className="opacity-60">{t('jobNotice.ended')}</dt>
              <dd>{detail.endedAt ? new Date(detail.endedAt).toLocaleString() : '—'}</dd>
              {detail.prompt ? (
                <>
                  <dt className="opacity-60">{t('jobNotice.task')}</dt>
                  <dd className="max-h-32 overflow-auto whitespace-pre-wrap break-words">
                    {detail.prompt}
                  </dd>
                </>
              ) : null}
              {detail.command ? (
                <>
                  <dt className="opacity-60">{t('jobNotice.command')}</dt>
                  <dd className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px]">
                    {detail.command}
                  </dd>
                </>
              ) : null}
            </dl>
          ) : null}

          {output ? (
            <div>
              <div className="mb-1 flex items-center justify-between opacity-60">
                <span>{t('jobNotice.output')}</span>
                <span>{t('jobNotice.bytes', { n: output.totalBytes })}</span>
              </div>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-white p-2 font-mono text-[11px] text-neutral-700 dark:bg-neutral-900 dark:text-neutral-300">
                {output.text || t('bots.job.noOutput')}
              </pre>
              {!output.eof ? (
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  disabled={loadingMore}
                  className="mt-1 text-[11px] underline disabled:opacity-50"
                >
                  {loadingMore ? t('jobNotice.loading') : t('jobNotice.loadMore')}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
