/**
 * `JobDetail` — one job's whole story (§16.5).
 *
 * Layout is two columns on a wide screen (timeline | output) and one on a phone.
 * What is deliberately *not* here:
 *
 *  - **No invented phase history.** `worker_jobs` stores the start, the end and
 *    the tail; the adapter's `progress` events are pushed to chats and never
 *    persisted. The timeline therefore shows only what the database and the live
 *    socket know: the server's `stageHistory` (when the row has one), start, the
 *    newest progress line while it runs, and the end. Deriving segment
 *    boundaries from the tail would be a nicer-looking lie.
 *  - **No full output in the DOM.** The pane pages it (see `JobOutputPane`).
 *
 * The four actions are the plan's four: continue the harness session, rerun,
 * copy the command, export the log. Each is disabled where it cannot work, with
 * the reason in the title — a button that looks live and does nothing is the one
 * outcome §16.8 rules out.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Loader2,
  Play,
  RotateCw,
  XCircle,
} from 'lucide-react';
import { fetchBotJob, fetchBotJobOutput, continueBotJob, rerunBotJob } from '../../utils/api';
import { copyTextToClipboard } from '../../utils/clipboard';
import { formatToolDuration } from '../../utils/toolLabel';
import { formatRelativeTime } from '../../lib/utils';
import { useToast } from '../ui/Toast';
import Spinner from '../ui/Spinner';
import JobOutputPane from './JobOutputPane';
import { StageTimeline } from './TaskCard';
import {
  isLiveStatus,
  jobElapsedMs,
  jobStatusBadgeClass,
  jobStatusKey,
  tailLines,
} from './botsModel';
import type { BotJobDetail, BotJobSummary } from '../../types/bots';

/** How much of a log "export" may pull before it stops and says so. */
const EXPORT_MAX_BYTES = 4 * 1024 * 1024;
/** Rows of the row's own tail shown in the timeline column. */
const TIMELINE_TAIL_LINES = 5;

function clockTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

/**
 * The task's rounds, oldest first: the chain a rerun or a continue built.
 *
 * One chip per round, each its own detail page, the one on screen marked. The
 * card in the conversation shows the same family; this is where the rounds can
 * be compared side by side (the first round took 15 s, the rerun 2 min…).
 */
export function RoundsTimeline({
  rounds,
  currentId,
  now,
}: {
  rounds: BotJobSummary[];
  currentId: string;
  now: number;
}) {
  const { t } = useTranslation('common');
  if (rounds.length < 2) return null;
  const ordered = [...rounds].sort((a, b) => a.round - b.round);
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1 pl-9 text-[11px]">
      <span className="text-neutral-400 dark:text-neutral-500">{t('bots.task.rounds')}</span>
      {ordered.map((round, index) => (
        <span key={round.id} className="flex items-center gap-1">
          {index > 0 ? (
            <span className="text-neutral-300 dark:text-neutral-600" aria-hidden="true">
              →
            </span>
          ) : null}
          <Link
            to={`/bots/jobs/${encodeURIComponent(round.id)}`}
            aria-current={round.id === currentId ? 'page' : undefined}
            className={
              round.id === currentId
                ? 'rounded bg-neutral-200/70 px-1 py-0.5 font-medium text-neutral-800 dark:bg-neutral-700/60 dark:text-neutral-100'
                : 'rounded px-1 py-0.5 text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-700 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-200'
            }
          >
            {t('bots.task.round', { round: round.round })}
            {' · '}
            {t(jobStatusKey(round.status))}
            {' · '}
            {formatToolDuration(jobElapsedMs(round, now))}
          </Link>
        </span>
      ))}
    </div>
  );
}

export default function JobDetail() {
  const { botId = '', jobId = '' } = useParams();
  const { t } = useTranslation('common');
  const navigate = useNavigate();
  const { showToast } = useToast();

  const [job, setJob] = useState<BotJobDetail | null>(null);
  /** The task's rounds, newest first (the family the API returns with the job). */
  const [family, setFamily] = useState<BotJobSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [busy, setBusy] = useState<'rerun' | 'continue' | 'export' | null>(null);
  const [copied, setCopied] = useState(false);
  /** Ticks the elapsed time of a running job without refetching. */
  const [now, setNow] = useState(() => Date.now());

  const live = job ? isLiveStatus(job.status) : false;

  const load = useCallback(async () => {
    try {
      const payload = await fetchBotJob(jobId);
      if (!payload.enabled || !payload.job) {
        setNotFound(true);
        setJob(null);
        return;
      }
      setJob(payload.job);
      setFamily(payload.family ?? []);
      setNotFound(false);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404) setNotFound(true);
    } finally {
      setLoading(false);
    }
  }, [jobId]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  // A running job's elapsed has to keep moving even when nothing is pushed: the
  // detail page can be open for 20 minutes with one line of output.
  useEffect(() => {
    if (!live) return;
    const interval = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(interval);
  }, [live]);

  // Poll while the job is live. The socket's `bots.job.updated` is not wired here
  // on purpose: the detail page also wants status/exit-code changes the formatted
  // text does not carry, and one 5 s read covers both.
  useEffect(() => {
    if (!live) return;
    const interval = setInterval(() => {
      // Explicitly ignored: `load` handles its own failure (404 → not-found state),
      // and a rejected poll must not surface as an unhandled rejection.
      void load();
    }, 5_000);
    return () => clearInterval(interval);
  }, [live, load]);

  const copyCommand = useCallback(async () => {
    if (!job?.command) return;
    if (!(await copyTextToClipboard(job.command))) {
      showToast(t('bots.job.copyFailed'), 'error');
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }, [job?.command, showToast, t]);

  const onRerun = useCallback(async () => {
    if (!job || busy) return;
    setBusy('rerun');
    try {
      const result = await rerunBotJob(job.id);
      if (result.ok && result.jobId) {
        showToast(t('bots.job.rerunStarted'), 'success');
        void navigate(
          `/bots/${encodeURIComponent(job.botId)}/jobs/${encodeURIComponent(result.jobId)}`,
        );
        return;
      }
      showToast(t('bots.job.rerunRefused'), 'error');
    } catch {
      showToast(t('bots.job.actionFailed'), 'error');
    } finally {
      setBusy(null);
    }
  }, [job, busy, navigate, showToast, t]);

  const onContinue = useCallback(async () => {
    if (!job || busy) return;
    setBusy('continue');
    try {
      const result = await continueBotJob(job.id);
      if (result.ok && result.jobId) {
        showToast(t('bots.job.continueStarted'), 'success');
        void navigate(
          `/bots/${encodeURIComponent(job.botId)}/jobs/${encodeURIComponent(result.jobId)}`,
        );
        return;
      }
      showToast(t('bots.job.continueRefused'), 'error');
    } catch (err) {
      const body = (err as { body?: { code?: string } }).body;
      showToast(
        body?.code === 'no_session' ? t('bots.job.continueNoSession') : t('bots.job.actionFailed'),
        'error',
      );
    } finally {
      setBusy(null);
    }
  }, [job, busy, navigate, showToast, t]);

  /**
   * Export the log as a file.
   *
   * Pulled through the paging endpoint (a plain link cannot authenticate: the token
   * lives in `localStorage`, not a cookie), one page at a time, and capped — an
   * export is a convenience, not a reason to hold a 200 MB log in a browser tab.
   */
  const onExport = useCallback(async () => {
    if (!job || busy) return;
    setBusy('export');
    try {
      const chunks: string[] = [];
      let offset = 0;
      let bytes = 0;
      let truncated = false;
      for (;;) {
        const page = await fetchBotJobOutput(job.id, { offset, limit: 64 * 1024 });
        chunks.push(page.text);
        bytes += page.nextOffset - page.offset;
        if (page.eof) break;
        offset = page.nextOffset;
        if (bytes >= EXPORT_MAX_BYTES) {
          truncated = true;
          break;
        }
      }
      const blob = new Blob([chunks.join('')], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${job.id}.log`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      showToast(
        truncated ? t('bots.job.exportTruncated') : t('bots.job.exported'),
        truncated ? 'warning' : 'success',
      );
    } catch {
      showToast(t('bots.job.actionFailed'), 'error');
    } finally {
      setBusy(null);
    }
  }, [job, busy, showToast, t]);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }

  if (notFound || !job) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('bots.job.notFound')}</p>
        <Link
          to={botId ? `/bots/${encodeURIComponent(botId)}` : '/bots'}
          className="text-sm font-medium text-blue-600 hover:underline dark:text-blue-400"
        >
          {t('bots.job.backToBoard')}
        </Link>
      </div>
    );
  }

  const elapsed = formatToolDuration(jobElapsedMs(job, now));
  const timelineTail = tailLines(job.outputTail ?? job.outputHead, TIMELINE_TAIL_LINES);
  const canContinue = Boolean(job.sessionRef);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* ── Header ── */}
      <div className="shrink-0 border-b border-neutral-200 px-4 py-3 dark:border-neutral-800">
        <div className="flex items-center gap-2">
          <Link
            to={`/bots/${encodeURIComponent(job.botId)}`}
            aria-label={t('bots.job.backToBoard')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
          >
            <ArrowLeft size={15} />
          </Link>
          <h1 className="min-w-0 truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {job.title?.trim() || job.id}
          </h1>
          {job.title ? (
            <span className="shrink-0 font-mono text-[11px] text-neutral-400 dark:text-neutral-500">
              {job.id}
            </span>
          ) : null}
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${jobStatusBadgeClass(job.status)}`}
          >
            {t(jobStatusKey(job.status))}
          </span>
          {job.round > 0 ? (
            <span className="shrink-0 rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] font-medium text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
              {t('bots.task.round', { round: job.round })}
            </span>
          ) : null}
        </div>

        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-9 text-xs text-neutral-500 dark:text-neutral-400">
          <span className="font-medium text-neutral-700 dark:text-neutral-300">{job.harness}</span>
          <span className="font-mono">{job.cwd}</span>
          <span className="tabular-nums">{elapsed}</span>
          <span>
            {job.workerId} · {job.requestedBy}
          </span>
          {job.exitCode !== null && (
            <span className="tabular-nums">{t('bots.job.exitCode', { code: job.exitCode })}</span>
          )}
        </div>

        <RoundsTimeline rounds={family} currentId={job.id} now={now} />

        {job.command && (
          <div className="mt-2 flex items-start gap-2 rounded-md bg-neutral-100 px-2.5 py-1.5 dark:bg-neutral-800/60">
            <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-neutral-700 dark:text-neutral-300">
              {job.command}
            </code>
            <button
              type="button"
              onClick={() => void copyCommand()}
              title={t('bots.job.copyCommand')}
              aria-label={t('bots.job.copyCommand')}
              className="shrink-0 rounded p-0.5 text-neutral-400 transition-colors hover:bg-neutral-200 hover:text-neutral-700 dark:hover:bg-neutral-700 dark:hover:text-neutral-200"
            >
              {copied ? <CheckCircle2 size={13} /> : <Copy size={13} />}
            </button>
          </div>
        )}

        {/* ── Actions ── */}
        <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-9">
          <button
            type="button"
            onClick={() => void onContinue()}
            disabled={!canContinue || busy !== null}
            title={canContinue ? t('bots.job.continue') : t('bots.job.continueNoSession')}
            className="inline-flex items-center gap-1 rounded-md border border-neutral-300 px-2 py-1 text-xs text-neutral-700 transition-colors hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            {busy === 'continue' ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Play size={12} />
            )}
            {t('bots.job.continue')}
          </button>
          <button
            type="button"
            onClick={() => void onRerun()}
            disabled={busy !== null}
            title={t('bots.job.rerun')}
            className="inline-flex items-center gap-1 rounded-md border border-neutral-300 px-2 py-1 text-xs text-neutral-700 transition-colors hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            {busy === 'rerun' ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <RotateCw size={12} />
            )}
            {t('bots.job.rerun')}
          </button>
          <button
            type="button"
            onClick={() => void copyCommand()}
            disabled={!job.command}
            title={t('bots.job.copyCommand')}
            className="inline-flex items-center gap-1 rounded-md border border-neutral-300 px-2 py-1 text-xs text-neutral-700 transition-colors hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            <Copy size={12} />
            {t('bots.job.copyCommand')}
          </button>
          <button
            type="button"
            onClick={() => void onExport()}
            disabled={busy !== null}
            title={t('bots.job.export')}
            className="inline-flex items-center gap-1 rounded-md border border-neutral-300 px-2 py-1 text-xs text-neutral-700 transition-colors hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            {busy === 'export' ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Download size={12} />
            )}
            {t('bots.job.export')}
          </button>
          {job.sessionRef && (
            <span className="ml-1 max-w-[16rem] truncate font-mono text-[11px] text-neutral-400 dark:text-neutral-500">
              {t('bots.job.session')}: {job.sessionRef}
            </span>
          )}
        </div>
      </div>

      {/* ── Body: timeline | output ── */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="w-full shrink-0 overflow-y-auto border-b border-neutral-200 px-4 py-3 lg:w-80 lg:border-b-0 lg:border-r dark:border-neutral-800">
          <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-neutral-400 dark:text-neutral-500">
            {t('bots.job.timeline')}
          </h2>
          {(job.stageHistory?.length ?? 0) > 0 ? (
            <div className="mb-3">
              <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-neutral-400 dark:text-neutral-500">
                {t('bots.task.stageHistory')}
              </p>
              <StageTimeline segments={job.stageHistory ?? []} />
            </div>
          ) : null}
          <ol className="space-y-3">
            <li className="flex items-start gap-2">
              <CheckCircle2
                size={13}
                className="mt-0.5 shrink-0 text-blue-600 dark:text-blue-400"
              />
              <div className="min-w-0">
                <p className="text-xs text-neutral-700 dark:text-neutral-200">
                  {t('bots.job.started')}
                </p>
                <p className="tabular-nums text-[11px] text-neutral-400 dark:text-neutral-500">
                  {clockTime(job.startedAt)}
                </p>
              </div>
            </li>

            {job.rejection && (
              <li className="flex items-start gap-2">
                <XCircle size={13} className="mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {t('bots.job.rejected', { reason: job.rejection.reason })}
                  </p>
                  {job.rejection.detail && (
                    <p className="break-all font-mono text-[11px] text-neutral-400 dark:text-neutral-500">
                      {Object.entries(job.rejection.detail)
                        .map(([key, value]) => `${key}=${String(value)}`)
                        .join(' · ')}
                    </p>
                  )}
                </div>
              </li>
            )}

            {timelineTail.length > 0 && (
              <li className="flex items-start gap-2">
                <Clock
                  size={13}
                  className="mt-0.5 shrink-0 text-neutral-400 dark:text-neutral-500"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-neutral-700 dark:text-neutral-200">
                    {t('bots.job.lastLines')}
                  </p>
                  <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
                    {timelineTail.join('\n')}
                  </pre>
                </div>
              </li>
            )}

            {job.endedAt !== null ? (
              <li className="flex items-start gap-2">
                <CheckCircle2
                  size={13}
                  className="mt-0.5 shrink-0 text-neutral-400 dark:text-neutral-500"
                />
                <div className="min-w-0">
                  <p className="text-xs text-neutral-700 dark:text-neutral-200">
                    {t('bots.job.finished', {
                      status: t(jobStatusKey(job.status)),
                      elapsed,
                    })}
                  </p>
                  <p className="tabular-nums text-[11px] text-neutral-400 dark:text-neutral-500">
                    {clockTime(job.endedAt)} · {formatRelativeTime(job.endedAt)}
                  </p>
                </div>
              </li>
            ) : (
              <li className="flex items-start gap-2">
                <Loader2
                  size={13}
                  className="mt-0.5 shrink-0 animate-spin text-blue-600 dark:text-blue-400"
                />
                <div className="min-w-0">
                  <p className="text-xs text-neutral-700 dark:text-neutral-200">
                    {t('bots.job.stillRunning', { elapsed })}
                  </p>
                  <p className="text-[11px] text-neutral-400 dark:text-neutral-500">
                    {t('bots.job.progressHint')}
                  </p>
                </div>
              </li>
            )}
          </ol>
        </div>

        <div className="min-h-0 min-w-0 flex-1">
          <JobOutputPane jobId={job.id} live={live} />
        </div>
      </div>
    </div>
  );
}
