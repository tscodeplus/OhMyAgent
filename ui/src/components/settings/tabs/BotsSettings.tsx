/**
 * Settings → Bots (§16.6 ②) — a *diagnostics* page, not a config editor.
 *
 * Two jobs, both of which need a live read the YAML cannot give:
 *
 *  1. **Which chat talks to which bot.** `bot_bindings` mixes bindings from
 *     `config.yaml` with chats claimed from the inbox, and a chat bound to the
 *     wrong bot is only visible when both sides of the table are on screen. A
 *     config binding is shown as such, because its unlink does not survive the
 *     next boot (§5.1 re-applies `bots.items[].channels`) — offering a button that
 *     silently reverts would be worse than disabling it with the reason.
 *  2. **"Test SSH".** The plan's acceptance step 0 (`ssh … 'node -v && codex
 *     --version'`) as one click: the probe runs server-side, writes
 *     `workers.status`, and reports per-harness presence inline. That is the only
 *     place per-harness state exists — the row stores reachability, not CLIs.
 *
 * Nothing here edits `config.yaml`: bot identity, workers and policy are the
 * file's, and a half-editor in a modal would be a second source of truth.
 * Immediate actions only, so no dirty-state handle is registered (same shape as
 * the MCP tab).
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Loader2, Unlink, X } from 'lucide-react';
import AccordionItem from '../../ui/AccordionItem';
import Spinner from '../../ui/Spinner';
import { useToast } from '../../ui/Toast';
import {
  bindBotChat,
  fetchBotBindings,
  fetchBotWorkers,
  testBotWorker,
  unbindBotChat,
} from '../../../utils/api';
import { formatRelativeTime } from '../../../lib/utils';
import { useBotsOverview } from '../../../state/bots-store';
import Input from '../../ui/Input';
import Select from '../../ui/Select';
import Button from '../../ui/Button';
import type { BotBinding, BotWorker, BotWorkerProbe } from '../../../types/bots';

/** Status pill for `workers.status` (unknown = never probed, §7.5). */
function workerStatusClass(status: string): string {
  if (status === 'ok') return 'bg-green-50 text-green-700 dark:bg-green-950/50 dark:text-green-300';
  if (status === 'unreachable')
    return 'bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300';
  return 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400';
}

export default function BotsSettings() {
  const { t } = useTranslation('common');
  const { showToast } = useToast();
  const [bindings, setBindings] = useState<BotBinding[] | null>(null);
  const [workers, setWorkers] = useState<BotWorker[] | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [unlinking, setUnlinking] = useState<string | null>(null);
  /** Claim form: the plan's "a new channel in 10 seconds" (§16.6 ①). */
  const [claimBotId, setClaimBotId] = useState('');
  const [claimChannel, setClaimChannel] = useState('feishu');
  const [claimChatId, setClaimChatId] = useState('');
  const [claiming, setClaiming] = useState(false);
  const { bots: knownBots } = useBotsOverview();
  /** Latest probe per worker — per-harness presence lives only in a probe answer. */
  const [probes, setProbes] = useState<Record<string, BotWorkerProbe>>({});
  const [testing, setTesting] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      // Bindings first: its `enabled` flag is the layer's own answer, and the
      // workers read is meaningless (empty) while the layer is off.
      const bindingPayload = await fetchBotBindings();
      setEnabled(bindingPayload.enabled);
      setBindings(bindingPayload.bindings);
      if (!bindingPayload.enabled) {
        setWorkers([]);
        return;
      }
      const workerPayload = await fetchBotWorkers();
      setWorkers(workerPayload.workers);
    } catch {
      setBindings([]);
      setWorkers([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onUnlink = useCallback(
    async (binding: BotBinding) => {
      const key = `${binding.botId}:${binding.channel}:${binding.chatId}`;
      setUnlinking(key);
      try {
        await unbindBotChat(binding.botId, binding.channel, binding.chatId);
        showToast(t('settings.bots.unlinked', { chat: binding.chatId }), 'success');
        await load();
      } catch {
        showToast(t('bots.job.actionFailed'), 'error');
      } finally {
        setUnlinking(null);
      }
    },
    [load, showToast, t],
  );

  const onClaim = useCallback(async () => {
    const botId = claimBotId || knownBots[0]?.id;
    if (!botId || !claimChannel.trim() || !claimChatId.trim()) return;
    setClaiming(true);
    try {
      await bindBotChat(botId, claimChannel.trim(), claimChatId.trim());
      showToast(t('settings.bots.bound', { chat: claimChatId.trim() }), 'success');
      setClaimChatId('');
      await load();
    } catch {
      showToast(t('bots.job.actionFailed'), 'error');
    } finally {
      setClaiming(false);
    }
  }, [claimBotId, claimChannel, claimChatId, knownBots, load, showToast, t]);

  const onTest = useCallback(
    async (worker: BotWorker) => {
      setTesting(worker.id);
      try {
        const result = await testBotWorker(worker.id);
        if (result.probe) {
          setProbes((prev) => ({ ...prev, [worker.id]: result.probe! }));
          showToast(
            result.ok
              ? t('settings.bots.testOk', { worker: worker.id })
              : t('settings.bots.testFailed', { worker: worker.id }),
            result.ok ? 'success' : 'error',
          );
        } else {
          showToast(t('settings.bots.testFailed', { worker: worker.id }), 'error');
        }
        await load();
      } catch {
        showToast(t('settings.bots.testFailed', { worker: worker.id }), 'error');
      } finally {
        setTesting(null);
      }
    },
    [load, showToast, t],
  );

  if (bindings === null) {
    return (
      <div className="flex h-40 items-center justify-center">
        <Spinner />
      </div>
    );
  }

  if (enabled === false) {
    return (
      <p className="text-sm text-neutral-500 dark:text-neutral-400">
        {t('settings.bots.disabled')}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <AccordionItem title={t('settings.bots.bindings')} defaultOpen>
        {bindings.length === 0 ? (
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.bots.noBindings')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-[11px] uppercase tracking-wide text-neutral-400 dark:text-neutral-500">
                <tr>
                  <th className="py-1 pr-3 font-semibold">{t('settings.bots.bot')}</th>
                  <th className="py-1 pr-3 font-semibold">{t('settings.bots.channel')}</th>
                  <th className="py-1 pr-3 font-semibold">{t('settings.bots.chat')}</th>
                  <th className="py-1 pr-3 font-semibold">{t('settings.bots.source')}</th>
                  <th className="py-1 font-semibold" />
                </tr>
              </thead>
              <tbody>
                {bindings.map((binding) => {
                  const key = `${binding.botId}:${binding.channel}:${binding.chatId}`;
                  return (
                    <tr key={key} className="border-t border-neutral-100 dark:border-neutral-800">
                      <td className="py-1.5 pr-3 font-medium text-neutral-800 dark:text-neutral-200">
                        {binding.botId}
                      </td>
                      <td className="py-1.5 pr-3 text-neutral-600 dark:text-neutral-300">
                        {binding.channel}
                      </td>
                      <td className="py-1.5 pr-3 font-mono text-[11px] text-neutral-600 dark:text-neutral-300">
                        {binding.chatId}
                      </td>
                      <td className="py-1.5 pr-3 text-[11px] text-neutral-500 dark:text-neutral-400">
                        {binding.fromConfig
                          ? t('settings.bots.fromConfig')
                          : t('settings.bots.claimed')}
                      </td>
                      <td className="py-1.5 text-right">
                        <button
                          type="button"
                          onClick={() => void onUnlink(binding)}
                          disabled={binding.fromConfig || unlinking === key}
                          title={
                            binding.fromConfig
                              ? t('settings.bots.fromConfigHint')
                              : t('settings.bots.unlink')
                          }
                          aria-label={t('settings.bots.unlink')}
                          className="inline-flex items-center gap-1 rounded-md border border-neutral-300 px-2 py-1 text-[11px] text-neutral-600 transition-colors hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
                        >
                          {unlinking === key ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <Unlink size={11} />
                          )}
                          {t('settings.bots.unlink')}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-[11px] leading-relaxed text-neutral-400 dark:text-neutral-500">
          {t('settings.bots.claimHint')}
        </p>

        {/* Claiming is the reason this table is not read-only: a chat id is
            unguessable, and picking it out of an IM list lives in the inbox (§16.6 ①). */}
        <div className="mt-3 border-t border-neutral-100 pt-3 dark:border-neutral-800">
          <p className="mb-2 text-xs font-medium text-neutral-700 dark:text-neutral-200">
            {t('settings.bots.claim')}
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-32">
              <Select
                compact
                value={claimBotId || knownBots[0]?.id || ''}
                onChange={(event) => setClaimBotId(event.target.value)}
                options={knownBots.map((bot) => ({ value: bot.id, label: bot.name }))}
              />
            </div>
            <div className="w-28">
              <Select
                compact
                value={claimChannel}
                onChange={(event) => setClaimChannel(event.target.value)}
                options={['feishu', 'telegram', 'wechat', 'qq', 'webui'].map((channel) => ({
                  value: channel,
                  label: channel,
                }))}
              />
            </div>
            <div className="min-w-40 flex-1">
              <Input
                compact
                placeholder={t('settings.bots.claimChatId')}
                value={claimChatId}
                onChange={(event) => setClaimChatId(event.target.value)}
              />
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void onClaim()}
              loading={claiming}
              disabled={!claimChatId.trim() || knownBots.length === 0}
            >
              {t('settings.bots.claimAction')}
            </Button>
          </div>
        </div>
      </AccordionItem>

      <AccordionItem title={t('settings.bots.workers')} defaultOpen>
        {workers === null ? (
          <Spinner size="sm" />
        ) : workers.length === 0 ? (
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.bots.noWorkers')}
          </p>
        ) : (
          <div className="space-y-3">
            {workers.map((worker) => {
              const probe = probes[worker.id];
              return (
                <div
                  key={worker.id}
                  className="rounded-lg border border-neutral-200 px-3 py-2 dark:border-neutral-800"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-neutral-800 dark:text-neutral-200">
                      {worker.id}
                    </span>
                    <span className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400">
                      {worker.user}@{worker.host}:{worker.port}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${workerStatusClass(worker.status)}`}
                    >
                      {worker.status === 'ok'
                        ? t('bots.worker.reachable')
                        : worker.status === 'unreachable'
                          ? t('bots.worker.unreachable')
                          : t('bots.worker.unknown')}
                    </span>
                    <span className="text-[11px] text-neutral-400 dark:text-neutral-500">
                      {worker.lastSeenAt === null
                        ? t('bots.worker.neverSeen')
                        : t('bots.worker.lastSeen', { ago: formatRelativeTime(worker.lastSeenAt) })}
                    </span>
                    <button
                      type="button"
                      onClick={() => void onTest(worker)}
                      disabled={testing !== null}
                      className="ml-auto inline-flex items-center gap-1 rounded-md border border-neutral-300 px-2 py-1 text-[11px] text-neutral-700 transition-colors hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
                    >
                      {testing === worker.id ? (
                        <Loader2 size={11} className="animate-spin" />
                      ) : null}
                      {testing === worker.id ? t('bots.worker.testing') : t('bots.worker.test')}
                    </button>
                  </div>

                  {/* Per-harness presence: only a probe knows it, so it appears after
                      one has run — never guessed from `workers.harnesses`, which only
                      says what the file claims the host can run. */}
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {worker.harnesses.map((harness) => {
                      const answer = probe?.harnesses.find((entry) => entry.harness === harness);
                      const present = answer?.present === true;
                      return (
                        <span
                          key={harness}
                          title={answer?.version ?? undefined}
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] ${
                            answer === undefined
                              ? 'bg-neutral-100 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400'
                              : present
                                ? 'bg-green-50 text-green-700 dark:bg-green-950/50 dark:text-green-300'
                                : 'bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300'
                          }`}
                        >
                          {answer === undefined ? null : present ? (
                            <Check size={10} />
                          ) : (
                            <X size={10} />
                          )}
                          {harness}
                        </span>
                      );
                    })}
                    {probe?.error && (
                      <span className="min-w-0 truncate text-[11px] text-red-600 dark:text-red-400">
                        {probe.error}
                      </span>
                    )}
                    {probe?.nodeVersion && (
                      <span className="font-mono text-[10px] text-neutral-400 dark:text-neutral-500">
                        node {probe.nodeVersion}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </AccordionItem>

      <p className="text-[11px] leading-relaxed text-neutral-400 dark:text-neutral-500">
        {t('settings.bots.fileHint')}
      </p>
    </div>
  );
}
