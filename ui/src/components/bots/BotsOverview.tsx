/**
 * `BotsOverview` — the grid of every bot (`/bots`, §16.2).
 *
 * One card per bot, and each card answers the only question a grid is for: *is
 * anything happening, and where do I go to see it*. The counts come from the shared
 * `/api/bots` read (`state/bots-store.ts`), so the shell's sidebar gate and this
 * grid cannot disagree about which bots exist.
 *
 * The layer being off is a first-class state, not an error: §17.1 keeps an entry
 * point (an empty state that says how to switch `bots:` on) rather than a 404.
 */

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Clock, Loader2, TriangleAlert } from 'lucide-react';
import { BotLayerIcon } from '../../lib/bot-icon';
import Spinner from '../ui/Spinner';
import BotsEmptyState from './BotsEmptyState';
import { useBotsLiveRefresh } from './useBotsLiveRefresh';
import { jobStatusKey, jobStatusTone } from './botsModel';
import { useBotsOverview } from '../../state/bots-store';
import type { BotOverview } from '../../types/bots';

/** Dot + label for a bot's activity, in the palette the rest of the app uses. */
function ActivityBadge({ bot }: { bot: BotOverview }) {
  const { t } = useTranslation('common');
  if (bot.running > 0) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400">
        <Loader2 size={11} className="animate-spin" />
        {t('bots.overview.runningCount', { count: bot.running })}
      </span>
    );
  }
  if (bot.needsYou > 0) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400">
        <TriangleAlert size={11} />
        {t('bots.overview.needsYouCount', { count: bot.needsYou })}
      </span>
    );
  }
  if (bot.queued > 0) {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
        <Clock size={11} />
        {t('bots.overview.queuedCount', { count: bot.queued })}
      </span>
    );
  }
  return (
    <span className="text-[11px] text-neutral-400 dark:text-neutral-500">
      {t('bots.overview.idle')}
    </span>
  );
}

export default function BotsOverview() {
  const { t } = useTranslation('common');
  const { enabled, bots, loading, error, reload } = useBotsOverview();

  // A job finishing anywhere changes a card's counts: the socket is the cheapest
  // signal, and the 5 s fallback keeps the grid honest while it is down (§16.7).
  useBotsLiveRefresh(
    useCallback(() => {
      reload(true);
    }, [reload]),
    enabled === true,
  );

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }

  if (enabled === false || (enabled === null && !error)) return <BotsEmptyState />;

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('bots.board.failed')}</p>
        <button
          type="button"
          onClick={() => reload(true)}
          className="rounded-md border border-neutral-300 px-3 py-1 text-xs text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
        >
          {t('bots.board.retry')}
        </button>
      </div>
    );
  }

  if (bots.length === 0) return <BotsEmptyState />;

  return (
    <div className="h-full overflow-y-auto px-4 py-4 sm:px-8 sm:py-6">
      <h1 className="mb-4 text-base font-semibold text-neutral-900 sm:text-lg dark:text-neutral-100">
        {t('bots.title')}
      </h1>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {bots.map((bot) => (
          <Link
            key={bot.id}
            to={`/bots/${encodeURIComponent(bot.id)}`}
            className="flex flex-col gap-2 rounded-xl border border-neutral-200 bg-white p-4 transition-colors hover:border-neutral-300 hover:bg-neutral-50 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-neutral-700 dark:hover:bg-neutral-800/60"
          >
            <div className="flex items-center gap-2">
              <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-neutral-100 dark:bg-neutral-800">
                <BotLayerIcon
                  className="h-4 w-4 text-neutral-500 dark:text-neutral-400"
                  strokeWidth={1.75}
                />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                  {bot.name}
                </p>
                <p className="truncate font-mono text-[11px] text-neutral-400 dark:text-neutral-500">
                  {bot.id} · {bot.agentId}
                </p>
              </div>
              <ActivityBadge bot={bot} />
            </div>

            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-neutral-500 dark:text-neutral-400">
              <span>
                {t('bots.overview.channels', {
                  count: bot.bindings.length,
                  channels:
                    bot.bindings
                      .map((binding) => binding.channel)
                      .filter((channel, index, all) => all.indexOf(channel) === index)
                      .join(', ') || '—',
                })}
              </span>
              <span>{bot.workers.join(', ') || t('bots.board.noWorker')}</span>
              <span>{t('bots.board.approvals', { count: bot.requireApprovalCount })}</span>
            </div>

            {bot.lastJob && (
              <div className="flex min-w-0 items-center gap-1.5 border-t border-neutral-100 pt-2 text-[11px] dark:border-neutral-800">
                <span className={jobStatusTone(bot.lastJob.status)}>
                  {t(jobStatusKey(bot.lastJob.status))}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-neutral-400 dark:text-neutral-500">
                  {bot.lastJob.progressLine ?? bot.lastJob.id}
                </span>
              </div>
            )}
          </Link>
        ))}
      </div>
    </div>
  );
}
