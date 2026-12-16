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
 *
 * The chrome is `TaskCard`'s: the header stays a summary (title, status,
 * elapsed, live stage) and only expanding fetches the row and the first output
 * page.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Play, RotateCw } from 'lucide-react';
import { continueBotJob, fetchBotJob, fetchBotJobOutput, rerunBotJob } from '../../utils/api';
import {
  stageHistoryFromEvent,
  stageLineFromEvent,
  useBotJobEvent,
} from '../../state/bot-progress';
import { formatGuardDuration } from '../../utils/format-duration';
import { asJobStatus } from '../bots/botsModel';
import { useToast } from '../ui/Toast';
import TaskCard from '../bots/TaskCard';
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
  /**
   * Task title carried by the anchor that rendered this card, shown before the
   * job row is fetched (the dispatch result already knows it).
   */
  title?: string;
}

export default function JobNoticeCard({
  jobId,
  elapsedMs,
  status: statusHint,
  fallbackText,
  title,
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
  const { showToast } = useToast();
  const [busy, setBusy] = useState<'continue' | 'rerun' | null>(null);

  const loadJob = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const job = await fetchBotJob(jobId);
      setDetail(job.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [jobId]);

  const loadOutput = useCallback(async () => {
    try {
      const page = await fetchBotJobOutput(jobId, { offset: 0, limit: OUTPUT_PAGE_BYTES });
      setOutput(page);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [jobId]);

  // The row, once on mount: after a reload it is the only source of the verdict
  // and the wall clock, and a collapsed card that says nothing but its title is
  // not a summary. One small request per anchored task, not per update.
  useEffect(() => {
    if (detail || loading || error) return;
    void loadJob();
  }, [detail, loading, error, loadJob]);

  // The output page is the heavy half: only when the card is opened, and never
  // twice for the same card.
  useEffect(() => {
    if (!open || output || !detail) return;
    void loadOutput();
  }, [open, output, detail, loadOutput]);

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
  const liveLine = live?.phase === 'progress' ? stageLineFromEvent(live) : null;
  const duration =
    typeof elapsedMs === 'number'
      ? elapsedMs
      : detail && detail.endedAt
        ? detail.endedAt - detail.startedAt
        : live?.elapsedMs;
  const status =
    detail?.status ??
    asJobStatus(live?.status) ??
    asJobStatus(statusHint) ??
    (live?.phase === 'progress' ? 'running' : undefined);
  const stageHistory =
    live?.phase === 'progress' && (live.stageHistory?.length ?? 0) > 0
      ? stageHistoryFromEvent(live)
      : (detail?.stageHistory ?? []);
  const stage = liveLine ?? stageHistory.at(-1)?.stage ?? null;

  // The actions the row supports: a settled job can be continued (only with a
  // harness session) or rerun. A live one is left to the board's stop control -
  // killing from a chat card is one misclick away.
  const settled = status !== undefined && status !== 'queued' && status !== 'running';

  const onContinue = useCallback(async () => {
    if (busy) return;
    setBusy('continue');
    try {
      const result = await continueBotJob(jobId);
      if (result.ok && result.jobId) showToast(t('bots.job.continueStarted'), 'success');
      else showToast(t('bots.job.continueRefused'), 'error');
    } catch (err) {
      const body = (err as { body?: { code?: string } }).body;
      showToast(
        body?.code === 'no_session' ? t('bots.job.continueNoSession') : t('bots.job.actionFailed'),
        'error',
      );
    } finally {
      setBusy(null);
    }
  }, [busy, jobId, showToast, t]);

  const onRerun = useCallback(async () => {
    if (busy) return;
    setBusy('rerun');
    try {
      const result = await rerunBotJob(jobId);
      if (result.ok && result.jobId) showToast(t('bots.job.rerunStarted'), 'success');
      else showToast(t('bots.job.rerunRefused'), 'error');
    } catch {
      showToast(t('bots.job.actionFailed'), 'error');
    } finally {
      setBusy(null);
    }
  }, [busy, jobId, showToast, t]);

  return (
    <TaskCard
      title={detail?.title ?? live?.title ?? title}
      jobId={jobId}
      status={status ?? null}
      harness={detail?.harness}
      workerId={detail?.workerId}
      cwd={detail?.cwd}
      elapsedMs={duration}
      stage={stage}
      stageHistory={stageHistory}
      silenceMs={live?.silenceMs}
      round={detail?.round ?? live?.round}
      outputChars={live?.outputChars}
      exitCode={detail?.exitCode ?? live?.exitCode}
      onToggle={() => setOpen((value) => !value)}
      expanded={open}
      actions={
        settled && detail ? (
          <>
            {detail.sessionRef ? (
              <button
                type="button"
                onClick={() => void onContinue()}
                disabled={busy !== null}
                className="flex items-center gap-1 rounded px-2 py-0.5 text-xs text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-700 disabled:opacity-40 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
              >
                <Play size={12} />
                {t('bots.job.continue')}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => void onRerun()}
              disabled={busy !== null}
              className="flex items-center gap-1 rounded px-2 py-0.5 text-xs text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-700 disabled:opacity-40 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
            >
              <RotateCw size={12} />
              {t('bots.job.rerun')}
            </button>
          </>
        ) : undefined
      }
    >
      {loading ? (
        <div className="flex items-center gap-2 text-xs opacity-70">
          <Loader2 size={12} className="animate-spin" />
          {t('jobNotice.loading')}
        </div>
      ) : null}

      {error ? (
        <div className="text-xs">
          <div>{t('jobNotice.unavailable')}</div>
          <div className="mt-1 font-mono text-[11px] opacity-70">{error}</div>
          {fallbackText ? (
            <div className="mt-1 whitespace-pre-wrap text-[11px] opacity-70">{fallbackText}</div>
          ) : null}
        </div>
      ) : null}

      {detail ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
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
          <div className="mb-1 flex items-center justify-between text-xs opacity-60">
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
    </TaskCard>
  );
}
