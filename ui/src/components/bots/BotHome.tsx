/**
 * `BotHome` — one bot's board (§16.3).
 *
 * The layout is the plan's three zones plus the chat:
 *
 *   1. **needs you** — only rendered when a job is actually waiting on a human
 *      (§16.8: 90 % of the time this block must not exist, not sit there empty);
 *   2. **running** — the reason the page exists, pinned to the top;
 *   3. **recent completions** — collapsed by default, because "what is happening"
 *      beats "what happened";
 *   4. **chat** — beside the board from `lg` up, behind a button below it.
 *
 * Elapsed times are re-rendered from a 1 s tick rather than from the poll: a card
 * whose "12m" is frozen for half a minute reads as a broken board, and the tick
 * costs one state update per second on this page only.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router-dom';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  MessageSquare,
  TriangleAlert,
  X,
} from 'lucide-react';
import { cancelBotJob, fetchBotBoard, fetchBotJobs } from '../../utils/api';
import { useToast } from '../ui/Toast';
import Spinner from '../ui/Spinner';
import JobCard from './JobCard';
import BotChatPanel from './BotChatPanel';
import BotsEmptyState from './BotsEmptyState';
import { useBotsLiveRefresh } from './useBotsLiveRefresh';
import { isLiveStatus, jobStatusKey } from './botsModel';
import type { BotBoardPayload, BotBinding, BotJobSummary } from '../../types/bots';

export default function BotHome() {
  const { botId = '' } = useParams();
  const { t } = useTranslation('common');
  const { showToast } = useToast();

  const [board, setBoard] = useState<BotBoardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  /** Ticks the elapsed time of running cards. */
  const [now, setNow] = useState(() => Date.now());
  /** Bumped after an action so the chat panel re-reads which transcript to show. */
  const [refreshKey, setRefreshKey] = useState(0);
  /** Older completions pulled page by page from `GET /api/bots/:botId/jobs`. */
  const [olderRecent, setOlderRecent] = useState<BotJobSummary[]>([]);
  const [hasOlderRecent, setHasOlderRecent] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const load = useCallback(async () => {
    try {
      const payload = await fetchBotBoard(botId);
      setBoard(payload);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [botId]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  // Poll/refetch only while the layer is actually on: a disabled board has nothing
  // that can change, and a 5 s read for it would be pure noise.
  useBotsLiveRefresh(
    useCallback(() => {
      void load();
    }, [load]),
    board?.enabled !== false,
  );

  const liveJobs = useMemo(
    () => [...(board?.running ?? []), ...(board?.needsApproval ?? [])],
    [board?.running, board?.needsApproval],
  );
  const anyLive = liveJobs.some((job) => isLiveStatus(job.status));

  useEffect(() => {
    if (!anyLive) return;
    const interval = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(interval);
  }, [anyLive]);

  /**
   * One more page of the "recent" zone.
   *
   * The board endpoint sends a page of its own; history beyond it is the paged job
   * list, and `before` is the last row's `startedAt` (the cursor the endpoint takes).
   */
  const loadOlderRecent = useCallback(async () => {
    if (!board || loadingOlder) return;
    const newestShown = [...board.recent, ...olderRecent];
    const last = newestShown[newestShown.length - 1];
    setLoadingOlder(true);
    try {
      const page = await fetchBotJobs(botId, { limit: 20, before: last?.startedAt });
      const seen = new Set(newestShown.map((job) => job.id));
      // A live job belongs to the running zone; the list endpoint returns everything.
      const finished = page.jobs.filter((job) => !isLiveStatus(job.status) && !seen.has(job.id));
      setOlderRecent((prev) => [...prev, ...finished]);
      setHasOlderRecent(page.hasMore);
    } catch {
      showToast(t('bots.board.failed'), 'error');
    } finally {
      setLoadingOlder(false);
    }
  }, [board, olderRecent, loadingOlder, botId, showToast, t]);

  const onStop = useCallback(
    async (job: BotJobSummary) => {
      try {
        const result = await cancelBotJob(job.id);
        if (result.cancelled) showToast(t('bots.job.stopped', { id: job.id }), 'success');
        // A job that settled between the press and the request is not an error —
        // the board simply refreshes to the state it actually has.
        else showToast(t('bots.job.stopSettled', { id: job.id }), 'info');
      } catch {
        showToast(t('bots.job.actionFailed'), 'error');
      } finally {
        setRefreshKey((key) => key + 1);
        void load();
      }
    },
    [showToast, t, load],
  );

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }

  if (board && !board.enabled) return <BotsEmptyState />;

  if (failed || !board?.bot) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('bots.board.failed')}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="rounded-md border border-neutral-300 px-3 py-1 text-xs text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
        >
          {t('bots.board.retry')}
        </button>
      </div>
    );
  }

  const bot = board.bot;
  const chatBindings = bot.bindings.filter((binding: BotBinding) => binding.channel !== 'webui');
  const webuiBound = bot.bindings.some((binding: BotBinding) => binding.channel === 'webui');
  const chatColumn = <BotChatPanel botId={bot.id} refreshKey={refreshKey} />;
  const recentAll = [...board.recent, ...olderRecent];
  const newestDone = recentAll[0];

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* ── Bot header ── */}
      <div className="shrink-0 border-b border-neutral-200 px-4 py-3 dark:border-neutral-800">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {bot.name}
          </h1>
          <span className="font-mono text-xs text-neutral-400 dark:text-neutral-500">{bot.id}</span>
          <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
            {bot.agentId}
          </span>
          <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
            {t('bots.board.bindings', {
              count: bot.bindings.length,
              channels:
                chatBindings.map((binding: BotBinding) => binding.channel).join(', ') || '—',
            })}
          </span>
          <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
            {bot.workers.join(', ') || t('bots.board.noWorker')}
          </span>
          <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
            {t('bots.board.approvals', { count: bot.requireApprovalCount })}
          </span>
          <Link
            to="/bots"
            className="ml-auto inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
          >
            {t('bots.board.allBots')}
            <ExternalLink size={11} />
          </Link>
        </div>
      </div>

      {/* ── Board + chat ── */}
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 overflow-y-auto px-4 py-3">
          {/* Needs you — nothing when it is empty, by design (§16.8 4). */}
          {board.needsApproval.length > 0 && (
            <section className="mb-4">
              <h2 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400">
                <TriangleAlert size={12} />
                {t('bots.needsYou')}
                <span className="text-neutral-400 dark:text-neutral-500">
                  ({board.needsApproval.length})
                </span>
              </h2>
              <div className="space-y-2">
                {board.needsApproval.map((job) => (
                  <JobCard key={job.id} job={job} now={now} onStop={onStop} />
                ))}
              </div>
            </section>
          )}

          <section className="mb-4">
            <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-neutral-400 dark:text-neutral-500">
              {t('bots.running')}
              {board.running.length > 0 && (
                <span className="ml-1 text-neutral-400 dark:text-neutral-500">
                  ({board.running.length})
                </span>
              )}
            </h2>
            {board.running.length === 0 ? (
              <p className="rounded-lg border border-dashed border-neutral-200 px-3 py-4 text-center text-xs text-neutral-400 dark:border-neutral-800 dark:text-neutral-500">
                {t('bots.board.idle')}
              </p>
            ) : (
              <div className="space-y-2">
                {board.running.map((job) => (
                  <JobCard key={job.id} job={job} now={now} onStop={onStop} />
                ))}
              </div>
            )}
          </section>

          <section>
            <button
              type="button"
              onClick={() => setRecentOpen((open) => !open)}
              aria-expanded={recentOpen}
              className="mb-2 flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-neutral-400 transition-colors hover:text-neutral-600 dark:text-neutral-500 dark:hover:text-neutral-300"
            >
              {recentOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              {t('bots.done')}
              <span className="text-neutral-400 dark:text-neutral-500">({recentAll.length})</span>
            </button>
            {recentOpen && (
              <div className="space-y-2">
                {recentAll.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-neutral-200 px-3 py-4 text-center text-xs text-neutral-400 dark:border-neutral-800 dark:text-neutral-500">
                    {t('bots.board.noDone')}
                  </p>
                ) : (
                  <>
                    {recentAll.map((job) => (
                      <JobCard key={job.id} job={job} now={now} compact />
                    ))}
                    {hasOlderRecent && (
                      <button
                        type="button"
                        onClick={() => void loadOlderRecent()}
                        disabled={loadingOlder}
                        className="w-full rounded-md border border-neutral-200 py-1.5 text-[11px] text-neutral-500 transition-colors hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-800 dark:text-neutral-400 dark:hover:bg-neutral-800"
                      >
                        {loadingOlder ? t('bots.job.loadingOutput') : t('bots.board.more')}
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            {!recentOpen && newestDone && (
              // The newest completion is the one fact worth showing while the zone is
              // folded — that is the "最后一件的结果" a phone screen has room for.
              <p className="flex items-center gap-1.5 px-1 text-[11px] text-neutral-500 dark:text-neutral-400">
                <Clock size={11} />
                <span className="truncate">
                  {t('bots.board.lastDone', {
                    id: newestDone.id,
                    status: t(jobStatusKey(newestDone.status)),
                  })}
                </span>
                <Link
                  to={`/bots/${encodeURIComponent(bot.id)}/jobs/${encodeURIComponent(newestDone.id)}`}
                  className="shrink-0 font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  {t('bots.job.detail')}
                </Link>
              </p>
            )}
          </section>
        </div>

        {/* Wide screens: the chat sits beside the board (§16.3). */}
        <div className="hidden w-80 shrink-0 border-l border-neutral-200 lg:flex lg:flex-col dark:border-neutral-800">
          {chatColumn}
        </div>
      </div>

      {/* Narrow: the chat is one tap away, never a second column on a phone. */}
      {!chatOpen && (
        <button
          type="button"
          onClick={() => setChatOpen(true)}
          aria-label={t('bots.chat.open')}
          className="fixed bottom-5 right-5 z-20 inline-flex h-11 items-center gap-1.5 rounded-full bg-neutral-900 px-4 text-xs font-medium text-white shadow-lg transition-transform hover:scale-105 lg:hidden dark:bg-neutral-100 dark:text-neutral-900"
        >
          <MessageSquare size={14} />
          {t('bots.chat.title')}
        </button>
      )}
      {chatOpen && (
        <div className="fixed inset-0 z-30 flex flex-col bg-white lg:hidden dark:bg-neutral-950">
          <div className="flex shrink-0 items-center justify-between border-b border-neutral-200 px-3 py-2 pt-safe dark:border-neutral-800">
            <span className="text-xs font-medium text-neutral-700 dark:text-neutral-200">
              {t('bots.chat.title')}
              {webuiBound && chatBindings.length === 0 ? ` · ${t('bots.chat.webuiOnlyShort')}` : ''}
            </span>
            <button
              type="button"
              onClick={() => setChatOpen(false)}
              aria-label={t('common.close')}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
            >
              <X size={16} />
            </button>
          </div>
          <div className="min-h-0 flex-1">{chatColumn}</div>
        </div>
      )}
    </div>
  );
}
