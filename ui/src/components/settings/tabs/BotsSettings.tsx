/**
 * Settings → Bots (§16.6 ②).
 *
 * Two jobs:
 *
 *  1. **Which chat talks to which bot.** `bot_bindings` mixes bindings from
 *     `config.yaml` with chats claimed from the inbox, and a chat bound to the
 *     wrong bot is only visible when both sides of the table are on screen. A
 *     config binding is shown as such, because its unlink does not survive the
 *     next boot (§5.1 re-applies `bots.items[].channels`) — offering a button that
 *     silently reverts would be worse than disabling it with the reason.
 *  2. **The layer itself.** `bots.items[]` and `workers[]` are edited here
 *     (`bot-config-routes.ts`), because the phone is where they run and a
 *     hand-edited YAML on a touch keyboard is the failure mode this page exists
 *     to remove. The save writes `config.yaml` and hot-reloads through the same
 *     hook `PUT /api/config` uses; only the layer's on/off switch needs a
 *     restart, which the API reports.
 *
 * "Test SSH" stays: the probe runs server-side, writes `workers.status`, and
 * reports per-harness presence inline. That is the only place per-harness state
 * exists — the row stores reachability, not CLIs.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Loader2, Pencil, Plus, Trash2, Unlink, X } from 'lucide-react';
import AccordionItem from '../../ui/AccordionItem';
import Spinner from '../../ui/Spinner';
import Toggle from '../../ui/Toggle';
import Button from '../../ui/Button';
import Select from '../../ui/Select';
import ConfirmDialog from '../../ui/ConfirmDialog';
import { useToast } from '../../ui/Toast';
import BotConfigDialog from '../../bots/BotConfigDialog';
import WorkerConfigDialog from '../../bots/WorkerConfigDialog';
import { BotLayerIcon } from '../../../lib/bot-icon';
import {
  bindBotChat,
  createBotConfig,
  createBotWorkerConfig,
  deleteBotConfig,
  deleteBotWorkerConfig,
  fetchBotBindings,
  fetchBotConfig,
  fetchBotWorkers,
  setBotsEnabled,
  testBotWorker,
  unbindBotChat,
  updateBotConfig,
  updateBotWorkerConfig,
  apiRequest,
} from '../../../utils/api';
import { formatRelativeTime } from '../../../lib/utils';
import { apiRequestShared } from '../../../utils/api';
import { useBotsOverview, invalidateBotsOverview } from '../../../state/bots-store';
import { isBotConfigComplete } from '../../../lib/bot-config';
import type {
  BotBinding,
  BotConfigInput,
  BotConfigPayload,
  BotConfigView,
  BotWorker,
  BotWorkerProbe,
  WorkerConfigInput,
  WorkerConfigView,
} from '../../../types/bots';
import type { Agent } from '../../../types/agent';
import type { Project } from '../../../types/project';

/** Status pill for `workers.status` (unknown = never probed, §7.5). */
function workerStatusClass(status: string): string {
  if (status === 'ok') return 'bg-green-50 text-green-700 dark:bg-green-950/50 dark:text-green-300';
  if (status === 'unreachable')
    return 'bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300';
  return 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400';
}

/** A failed API call as the toast text: the server's message, never "[object Object]". */
function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return String(err);
}

interface BotsSettingsProps {
  /** Use the shell's shared restart prompt (sticky toast with a restart action). */
  onRestartRequired?: () => void;
}

export default function BotsSettings({ onRestartRequired }: BotsSettingsProps) {
  const { t } = useTranslation('common');
  const { showToast } = useToast();

  // ── Runtime view (bindings, worker health) ──
  const [bindings, setBindings] = useState<BotBinding[] | null>(null);
  const [workers, setWorkers] = useState<BotWorker[] | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [unlinking, setUnlinking] = useState<string | null>(null);
  /** Claim form: the plan's "a new channel in 10 seconds" (§16.6 ①). */
  const [claimBotId, setClaimBotId] = useState('');
  const [claimChannel, setClaimChannel] = useState('feishu');
  /** WebUI needs a space: its chat handle is `webui:<projectId>` (§16.6 ①). */
  const [claimProjectId, setClaimProjectId] = useState('');
  const [spaces, setSpaces] = useState<Project[]>([]);
  const [claiming, setClaiming] = useState(false);
  const { bots: knownBots, reload: reloadBots } = useBotsOverview();
  /** Latest probe per worker — per-harness presence lives only in a probe answer. */
  const [probes, setProbes] = useState<Record<string, BotWorkerProbe>>({});
  const [testing, setTesting] = useState<string | null>(null);

  // ── Editable config (bots.items[], workers[], enabled) ──
  const [config, setConfig] = useState<BotConfigPayload | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [botDialog, setBotDialog] = useState<{ open: boolean; bot: BotConfigView | null }>({
    open: false,
    bot: null,
  });
  const [workerDialog, setWorkerDialog] = useState<{
    open: boolean;
    worker: WorkerConfigView | null;
  }>({ open: false, worker: null });
  const [confirmBotDelete, setConfirmBotDelete] = useState<BotConfigView | null>(null);
  const [confirmWorkerDelete, setConfirmWorkerDelete] = useState<WorkerConfigView | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    // The editable sections are readable whether or not the layer is on.
    try {
      setConfig(await fetchBotConfig());
    } catch {
      setConfig(null);
    }
    try {
      const bindingPayload = await fetchBotBindings();
      setEnabled(bindingPayload.enabled);
      setBindings(bindingPayload.bindings);
      if (bindingPayload.enabled) {
        setWorkers((await fetchBotWorkers()).workers);
      } else {
        setWorkers([]);
      }
    } catch {
      setBindings([]);
      setWorkers([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    apiRequest<Agent[]>('/api/agents')
      .then(setAgents)
      .catch(() => setAgents([]));
    apiRequestShared<Project[]>('/api/projects')
      .then(setSpaces)
      .catch(() => setSpaces([]));
  }, []);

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
    // An IM channel is bound whole ('*'): no chat id is needed to say "this QQ
    // bot is the 运维 bot", and an exact chat binding written elsewhere still
    // wins over it (BotRouter.resolve). WebUI has no single bot but one handle
    // per space, so it must name the space.
    const chatId =
      claimChannel === 'webui' ? (claimProjectId ? `webui:${claimProjectId}` : '') : '*';
    if (!botId || !claimChannel.trim() || !chatId) return;
    setClaiming(true);
    try {
      await bindBotChat(botId, claimChannel.trim(), chatId);
      showToast(
        claimChannel === 'webui'
          ? t('settings.bots.bound', { chat: chatId })
          : t('settings.bots.boundWholeChannel', { channel: claimChannel.trim() }),
        'success',
      );
      await load();
    } catch {
      showToast(t('bots.job.actionFailed'), 'error');
    } finally {
      setClaiming(false);
    }
  }, [claimBotId, claimChannel, claimProjectId, knownBots, load, showToast, t]);

  const onTest = useCallback(
    async (workerId: string) => {
      setTesting(workerId);
      try {
        const result = await testBotWorker(workerId);
        if (result.probe) {
          setProbes((prev) => ({ ...prev, [workerId]: result.probe! }));
          showToast(
            result.ok
              ? t('settings.bots.testOk', { worker: workerId })
              : t('settings.bots.testFailed', { worker: workerId }),
            result.ok ? 'success' : 'error',
          );
        } else {
          showToast(t('settings.bots.testFailed', { worker: workerId }), 'error');
        }
        await load();
      } catch {
        showToast(t('settings.bots.testFailed', { worker: workerId }), 'error');
      } finally {
        setTesting(null);
      }
    },
    [load, showToast, t],
  );

  /** One place for "the write landed": refresh every read the page shows. */
  const afterSave = useCallback(async () => {
    invalidateBotsOverview();
    reloadBots(true);
    await load();
  }, [load, reloadBots]);

  const onToggleEnabled = useCallback(
    async (next: boolean) => {
      setTogglingEnabled(true);
      try {
        const result = await setBotsEnabled(next);
        if (result.restartRequired) {
          if (onRestartRequired) onRestartRequired();
          else showToast(t('settings.restartNeeded'), 'info', 6000);
        } else {
          showToast(t('settings.bots.saved'), 'success');
        }
        await afterSave();
      } catch (err) {
        showToast(errorText(err), 'error');
      } finally {
        setTogglingEnabled(false);
      }
    },
    [afterSave, onRestartRequired, showToast, t],
  );

  const onSaveBot = useCallback(
    async (input: BotConfigInput): Promise<boolean> => {
      try {
        if (botDialog.bot) {
          const { id: _id, ...rest } = input;
          await updateBotConfig(botDialog.bot.id, rest);
        } else {
          await createBotConfig(input);
        }
        showToast(t('settings.bots.saved'), 'success');
        await afterSave();
        return true;
      } catch (err) {
        showToast(errorText(err), 'error');
        return false;
      }
    },
    [afterSave, botDialog.bot, showToast, t],
  );

  const onSaveWorker = useCallback(
    async (input: WorkerConfigInput): Promise<boolean> => {
      try {
        if (workerDialog.worker) {
          const { id: _id, ...rest } = input;
          await updateBotWorkerConfig(workerDialog.worker.id, rest);
        } else {
          await createBotWorkerConfig(input);
        }
        showToast(t('settings.bots.saved'), 'success');
        await afterSave();
        return true;
      } catch (err) {
        showToast(errorText(err), 'error');
        return false;
      }
    },
    [afterSave, showToast, t, workerDialog.worker],
  );

  const onDeleteBot = useCallback(async () => {
    if (!confirmBotDelete) return;
    setDeleting(true);
    try {
      await deleteBotConfig(confirmBotDelete.id);
      showToast(t('settings.bots.deleted', { id: confirmBotDelete.id }), 'success');
      await afterSave();
    } catch (err) {
      showToast(errorText(err), 'error');
    } finally {
      setDeleting(false);
      setConfirmBotDelete(null);
    }
  }, [afterSave, confirmBotDelete, showToast, t]);

  const onDeleteWorker = useCallback(async () => {
    if (!confirmWorkerDelete) return;
    setDeleting(true);
    try {
      await deleteBotWorkerConfig(confirmWorkerDelete.id);
      showToast(t('settings.bots.deleted', { id: confirmWorkerDelete.id }), 'success');
      await afterSave();
    } catch (err) {
      showToast(errorText(err), 'error');
    } finally {
      setDeleting(false);
      setConfirmWorkerDelete(null);
    }
  }, [afterSave, confirmWorkerDelete, showToast, t]);

  // ── Render ──
  const runtimeById = new Map((workers ?? []).map((worker) => [worker.id, worker]));
  const configWorkers = config?.workers ?? [];
  const configBots = config?.bots ?? [];
  const configComplete = isBotConfigComplete(config, bindings?.length ?? 0);

  const iconButton =
    'inline-flex h-7 w-7 items-center justify-center rounded-md text-neutral-400 transition-colors hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200';

  if (bindings === null && config === null) {
    return (
      <div className="flex h-40 items-center justify-center">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Layer switch. Turning it on/off rebuilds the runtime, so the answer
          says a restart is needed; everything below it is hot-applied. */}
      <div className="flex items-center justify-between gap-3 rounded-lg border border-neutral-200 px-3 py-2.5 dark:border-neutral-800">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-xs font-medium text-neutral-800 dark:text-neutral-200">
            <BotLayerIcon className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            {t('settings.bots.layerTitle')}
          </p>
          <p className="mt-0.5 text-[11px] text-neutral-500 dark:text-neutral-400">
            {enabled
              ? configComplete
                ? t('settings.bots.layerOn')
                : t('settings.bots.layerIncomplete')
              : configComplete
                ? t('settings.bots.layerOff')
                : t('settings.bots.notConfigured')}
          </p>
        </div>
        <Toggle
          checked={config?.enabled ?? enabled ?? false}
          disabled={config === null || togglingEnabled}
          ariaLabel={t('settings.bots.layerTitle')}
          onChange={(next) => void onToggleEnabled(next)}
        />
      </div>

      {/* Workers: config entries + the live status a probe writes. */}
      <AccordionItem title={`${t('settings.bots.workers')} (${configWorkers.length})`} defaultOpen>
        {configWorkers.length === 0 ? (
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.bots.noWorkers')}
          </p>
        ) : (
          <div className="space-y-2">
            {configWorkers.map((worker) => {
              const live = runtimeById.get(worker.id);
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
                    <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
                      {worker.os}
                    </span>
                    {enabled && (
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${workerStatusClass(
                          live?.status ?? 'unknown',
                        )}`}
                      >
                        {live?.status === 'ok'
                          ? t('bots.worker.reachable')
                          : live?.status === 'unreachable'
                            ? t('bots.worker.unreachable')
                            : t('bots.worker.unknown')}
                      </span>
                    )}
                    <span className="ml-auto flex items-center gap-1">
                      {enabled && (
                        <button
                          type="button"
                          onClick={() => void onTest(worker.id)}
                          disabled={testing !== null}
                          className="inline-flex items-center gap-1 rounded-md border border-neutral-300 px-2 py-1 text-[11px] text-neutral-700 transition-colors hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
                        >
                          {testing === worker.id ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : null}
                          {testing === worker.id ? t('bots.worker.testing') : t('bots.worker.test')}
                        </button>
                      )}
                      <button
                        type="button"
                        className={iconButton}
                        aria-label={t('settings.bots.editWorker')}
                        onClick={() => setWorkerDialog({ open: true, worker })}
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        className={`${iconButton} hover:text-red-600 dark:hover:text-red-400`}
                        aria-label={t('settings.bots.deleteWorker')}
                        onClick={() => setConfirmWorkerDelete(worker)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2">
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
                    {live?.lastSeenAt != null && (
                      <span className="text-[11px] text-neutral-400 dark:text-neutral-500">
                        {t('bots.worker.lastSeen', { ago: formatRelativeTime(live.lastSeenAt) })}
                      </span>
                    )}
                    {probe?.error && (
                      <span className="min-w-0 truncate text-[11px] text-red-600 dark:text-red-400">
                        {probe.error}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <Button
          variant="secondary"
          size="sm"
          className="mt-2"
          onClick={() => setWorkerDialog({ open: true, worker: null })}
        >
          <Plus size={12} />
          {t('settings.bots.newWorker')}
        </Button>
      </AccordionItem>

      {/* Bots: the config entries, editable. */}
      <AccordionItem title={`${t('settings.bots.botConfig')} (${configBots.length})`} defaultOpen>
        {configBots.length === 0 ? (
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.bots.noBots')}
          </p>
        ) : (
          <div className="space-y-1.5">
            {configBots.map((bot) => (
              <div
                key={bot.id}
                className="flex items-center gap-2 rounded-lg border border-neutral-200 px-2.5 py-2 dark:border-neutral-800"
              >
                <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-neutral-100 dark:bg-neutral-800">
                  <BotLayerIcon
                    className="h-3.5 w-3.5 text-neutral-500 dark:text-neutral-400"
                    strokeWidth={1.75}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-neutral-800 dark:text-neutral-200">
                    {bot.name}
                    <span className="ml-1.5 font-mono text-[10px] font-normal text-neutral-400 dark:text-neutral-500">
                      {bot.id}
                    </span>
                  </p>
                  <p className="truncate text-[11px] text-neutral-500 dark:text-neutral-400">
                    {[
                      bot.agent,
                      bot.workers.length > 0
                        ? bot.workers.join(', ')
                        : t('settings.bots.noWorkerBound'),
                      t('settings.bots.channelCount', { count: bot.channels.length }),
                    ].join(' · ')}
                  </p>
                </div>
                <button
                  type="button"
                  className={iconButton}
                  aria-label={t('settings.bots.editBot')}
                  onClick={() => setBotDialog({ open: true, bot })}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  className={`${iconButton} hover:text-red-600 dark:hover:text-red-400`}
                  aria-label={t('settings.bots.deleteBot')}
                  onClick={() => setConfirmBotDelete(bot)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <Button
          variant="secondary"
          size="sm"
          className="mt-2"
          onClick={() => setBotDialog({ open: true, bot: null })}
        >
          <Plus size={12} />
          {t('settings.bots.newBot')}
        </Button>
      </AccordionItem>

      {/* Entry bindings: only meaningful while the runtime exists. */}
      {enabled && (
        <AccordionItem title={t('settings.bots.bindings')} defaultOpen>
          {bindings && bindings.length > 0 ? (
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
                          {binding.chatId === '*' ? (
                            <span className="rounded bg-amber-50 px-1.5 py-0.5 font-sans font-medium text-amber-700 dark:bg-amber-950/50 dark:text-amber-300">
                              {t('settings.bots.wholeChannel')}
                            </span>
                          ) : binding.chatId.startsWith('webui:') ? (
                            (spaces.find((space) => `webui:${space.id}` === binding.chatId)?.name ??
                            binding.chatId)
                          ) : (
                            binding.chatId
                          )}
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
          ) : (
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {t('settings.bots.noBindings')}
            </p>
          )}
          <p className="mt-3 text-[11px] leading-relaxed text-neutral-400 dark:text-neutral-500">
            {t('settings.bots.claimHint')}
          </p>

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
                  options={(
                    config?.channelOptions ?? ['feishu', 'telegram', 'wechat', 'qq', 'webui']
                  ).map((channel) => ({
                    value: channel,
                    label: channel,
                  }))}
                />
              </div>
              {claimChannel === 'webui' && (
                <div className="w-40">
                  <Select
                    compact
                    value={claimProjectId}
                    onChange={(event) => setClaimProjectId(event.target.value)}
                    options={[
                      { value: '', label: t('settings.bots.claimSpace') },
                      ...spaces.map((space) => ({ value: space.id, label: space.name })),
                    ]}
                  />
                </div>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void onClaim()}
                loading={claiming}
                disabled={knownBots.length === 0 || (claimChannel === 'webui' && !claimProjectId)}
              >
                {t('settings.bots.claimAction')}
              </Button>
            </div>
          </div>
        </AccordionItem>
      )}

      {/* Dialogs: the write happens on 保存, a failure keeps the form open. */}
      <BotConfigDialog
        open={botDialog.open}
        bot={botDialog.bot}
        agents={agents.map((agent) => ({ id: agent.id, name: agent.name }))}
        workers={configWorkers.map((worker) => ({ id: worker.id }))}
        policyDefaults={config?.policyDefaults ?? ({} as BotConfigPayload['policyDefaults'])}
        channelOptions={config?.channelOptions}
        onSave={onSaveBot}
        onClose={() => setBotDialog({ open: false, bot: null })}
      />
      <WorkerConfigDialog
        open={workerDialog.open}
        worker={workerDialog.worker}
        onSave={onSaveWorker}
        onClose={() => setWorkerDialog({ open: false, worker: null })}
      />

      <ConfirmDialog
        open={confirmBotDelete !== null}
        title={t('settings.bots.deleteBot')}
        message={t('settings.bots.confirmDeleteBot', { id: confirmBotDelete?.id ?? '' })}
        confirmLabel={t('sidebar.delete')}
        loading={deleting}
        onConfirm={() => void onDeleteBot()}
        onCancel={() => setConfirmBotDelete(null)}
      />
      <ConfirmDialog
        open={confirmWorkerDelete !== null}
        title={t('settings.bots.deleteWorker')}
        message={t('settings.bots.confirmDeleteWorker', { id: confirmWorkerDelete?.id ?? '' })}
        confirmLabel={t('sidebar.delete')}
        loading={deleting}
        onConfirm={() => void onDeleteWorker()}
        onCancel={() => setConfirmWorkerDelete(null)}
      />
    </div>
  );
}
