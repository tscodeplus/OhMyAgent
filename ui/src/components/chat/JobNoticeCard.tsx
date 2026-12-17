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
 * A task is a family now: a rerun or a continue is the next round of the same
 * task, and the row's dispatch is only the first round. The card therefore
 * follows the family - it opens on the newest round and lets the operator walk
 * back through the earlier ones - instead of freezing on the round that happened
 * to be dispatched in this turn.
 *
 * The chrome is `TaskCard`'s: the header stays a summary (title, status,
 * elapsed, live stage) and expanding fetches that round's row and first output
 * page.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Play, RotateCw, Square } from 'lucide-react';
import {
  cancelBotJob,
  continueBotJob,
  fetchBotJob,
  fetchBotJobOutput,
  rerunBotJob,
} from '../../utils/api';
import {
  stageHistoryFromEvent,
  stageLineFromEvent,
  useBotJobEvent,
} from '../../state/bot-progress';
import { formatGuardDuration } from '../../utils/format-duration';
import { asJobStatus, isLiveStatus } from '../bots/botsModel';
import { useToast } from '../ui/Toast';
import TaskCard from '../bots/TaskCard';
import type { BotJobDetail, BotJobSummary, BotOutputPage } from '../../types/bots';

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
  /** The round on screen; starts at the anchored job and follows the family. */
  const [shownId, setShownId] = useState(jobId);
  /** Set when the operator picked an older round: stop following the newest. */
  const [pinned, setPinned] = useState(false);
  const [family, setFamily] = useState<BotJobSummary[]>([]);
  const [detail, setDetail] = useState<BotJobDetail | null>(null);
  const [output, setOutput] = useState<(BotOutputPage & { enabled: boolean }) | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Bumped to re-read the row after an action changed it. */
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  // The newest pushed line for this round, if this tab has seen one. It is what
  // makes the header live while the job runs, with no extra request.
  const live = useBotJobEvent(shownId);
  const { showToast } = useToast();
  const [busy, setBusy] = useState<'stop' | 'continue' | 'rerun' | null>(null);

  // One read per shown round (and per reload): the row, the family it belongs
  // to, and - unless the operator pinned a round - a hop to the newest one.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setOutput(null);
    fetchBotJob(shownId)
      .then((payload) => {
        if (cancelled) return;
        setDetail(payload.job);
        setFamily(payload.family ?? []);
        const newest = payload.family?.[0];
        if (!pinned && newest && newest.id !== shownId) setShownId(newest.id);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [shownId, pinned, version]);

  // The output page is the heavy half: only when the card is opened, and never
  // twice for the same round.
  useEffect(() => {
    if (!open || output || !detail) return;
    let cancelled = false;
    fetchBotJobOutput(shownId, { offset: 0, limit: OUTPUT_PAGE_BYTES })
      .then((page) => {
        if (!cancelled) setOutput(page);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, output, detail, shownId]);

  const loadMore = async (): Promise<void> => {
    if (!output || output.eof || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await fetchBotJobOutput(shownId, {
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
  // The notice's own hints describe the anchored job, so they only apply while
  // that is the round on screen.
  const onAnchor = shownId === jobId;
  const duration =
    detail && detail.endedAt
      ? detail.endedAt - detail.startedAt
      : (live?.elapsedMs ?? (onAnchor ? elapsedMs : undefined));
  // The row is fetched once; the frames keep coming. So a SETTLED verdict from
  // the live frame wins over the snapshot (the card would otherwise keep a
  // stop button on a job that already ended), while a running frame never
  // overrules a settled row.
  const frameStatus = asJobStatus(live?.status);
  const settledLive = frameStatus && !isLiveStatus(frameStatus) ? frameStatus : undefined;
  const status =
    settledLive ??
    detail?.status ??
    frameStatus ??
    (onAnchor ? asJobStatus(statusHint) : undefined) ??
    (live?.phase === 'progress' ? 'running' : undefined);
  const stageHistory =
    live?.phase === 'progress' && (live.stageHistory?.length ?? 0) > 0
      ? stageHistoryFromEvent(live)
      : (detail?.stageHistory ?? []);
  const stage = liveLine ?? stageHistory.at(-1)?.stage ?? null;

  // The actions the row supports: a live job can be stopped, a settled one can
  // be continued (only with a harness session) or rerun.
  const liveStatus = status === 'queued' || status === 'running';
  const settled = status !== undefined && !liveStatus;

  const onStop = useCallback(async () => {
    if (busy) return;
    setBusy('stop');
    try {
      const result = await cancelBotJob(shownId);
      showToast(
        result.cancelled
          ? t('bots.job.stopped', { id: shownId })
          : t('bots.job.stopSettled', { id: shownId }),
        result.cancelled ? 'success' : 'error',
      );
    } catch {
      showToast(t('bots.job.actionFailed'), 'error');
    } finally {
      setBusy(null);
      reload();
    }
  }, [busy, reload, shownId, showToast, t]);

  const onContinue = useCallback(async () => {
    if (busy) return;
    setBusy('continue');
    try {
      const result = await continueBotJob(shownId);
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
      // A new round exists: follow it instead of staying on the old one.
      setPinned(false);
      reload();
    }
  }, [busy, reload, shownId, showToast, t]);

  const onRerun = useCallback(async () => {
    if (busy) return;
    setBusy('rerun');
    try {
      const result = await rerunBotJob(shownId);
      if (result.ok && result.jobId) showToast(t('bots.job.rerunStarted'), 'success');
      else showToast(t('bots.job.rerunRefused'), 'error');
    } catch {
      showToast(t('bots.job.actionFailed'), 'error');
    } finally {
      setBusy(null);
      setPinned(false);
      reload();
    }
  }, [busy, reload, shownId, showToast, t]);

  const pickRound = (id: string): void => {
    if (id === shownId) return;
    setPinned(true);
    setShownId(id);
  };

  return (
    <TaskCard
      title={detail?.title ?? live?.title ?? (onAnchor ? title : undefined)}
      jobId={shownId}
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
        liveStatus ? (
          <button
            type="button"
            onClick={() => void onStop()}
            disabled={busy !== null}
            aria-label={t('bots.job.stop')}
            title={t('bots.job.stop')}
            className="flex touch-manipulation items-center gap-1 rounded px-2 py-0.5 text-xs text-neutral-500 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-40 dark:text-neutral-400 dark:hover:bg-red-950/40 dark:hover:text-red-400"
          >
            <Square size={12} />
            {t('bots.job.stop')}
          </button>
        ) : settled && detail ? (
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

      {family.length > 1 ? (
        <div className="mb-2">
          <div className="mb-1 text-[11px] font-medium uppercase tracking-wide opacity-50">
            {t('bots.task.rounds')}
          </div>
          <ul className="space-y-0.5">
            {family.map((round) => {
              const selected = round.id === shownId;
              const roundElapsed =
                (round.endedAt ?? Date.now()) - round.startedAt > 0
                  ? (round.endedAt ?? Date.now()) - round.startedAt
                  : undefined;
              return (
                <li key={round.id}>
                  <button
                    type="button"
                    onClick={() => pickRound(round.id)}
                    aria-current={selected ? 'true' : undefined}
                    className={`flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-[11px] transition-colors ${
                      selected
                        ? 'bg-neutral-200/70 text-neutral-800 dark:bg-neutral-700/60 dark:text-neutral-100'
                        : 'text-neutral-500 hover:bg-neutral-200/40 dark:text-neutral-400 dark:hover:bg-neutral-700/30'
                    }`}
                  >
                    <span className="shrink-0 font-medium">
                      {t('bots.task.round', { round: round.round })}
                    </span>
                    <span className="shrink-0">
                      {t(`bots.jobStatus.${round.status}`, { defaultValue: round.status })}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono opacity-60">
                      {round.title ?? round.id}
                    </span>
                    {roundElapsed !== undefined ? (
                      <span className="shrink-0 tabular-nums opacity-60">
                        {formatGuardDuration(roundElapsed)}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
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
