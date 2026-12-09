import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Plus,
  Trash2,
  ChevronDown,
  ChevronRight,
  X,
  CreditCard,
  Plug,
  Route,
  Cpu,
  BrainCircuit,
  Gavel,
  Copy,
  type LucideIcon,
} from 'lucide-react';
import { apiRequest } from '../../../utils/api';
import { putConfig } from '../../../utils/config-cache';
import { useToast } from '../../ui/Toast';
import { useConfigDirty, type SettingsTabHandle } from '../useConfigDirty';
import { EMBEDDING_REQUIRED_RULES } from '../requiredFields';
import Input from '../../ui/Input';
import Select from '../../ui/Select';
import Toggle from '../../ui/Toggle';
import Spinner from '../../ui/Spinner';
import Modal from '../../ui/Modal';
import Button from '../../ui/Button';
import SubscriptionsSettings from './SubscriptionsSettings';
import JudgeSettings, { type JudgeSettingsActions } from '../JudgeSettings';
import ModelPicker from '../ModelPicker';
import ModelIdCombobox from '../ModelIdCombobox';
import ModelRefInput from '../ModelRefInput';
import FallbackModelsEditor from '../FallbackModelsEditor';
import { SettingsSection, SettingsCard } from '../SettingsSection';
import {
  deriveJudgeHealth,
  type JudgeConfigResponse,
  type JudgeHealth,
  type JudgeHealthTone,
} from '../judgeHealth';
import type { TFunction } from 'i18next';

/* ───────── Sub-tabs for the Models tab ───────── */

type ModelSubTab = 'subscription' | 'providers' | 'router' | 'judge';
const MODEL_SUB_TABS: Array<{ id: ModelSubTab; labelKey: string; icon: LucideIcon }> = [
  { id: 'subscription', labelKey: 'settings.models.subtabs.subscription', icon: CreditCard },
  { id: 'providers', labelKey: 'settings.models.subtabs.providers', icon: Plug },
  { id: 'router', labelKey: 'settings.models.subtabs.router', icon: Route },
  { id: 'judge', labelKey: 'settings.models.subtabs.judge', icon: Gavel },
];

/** Second level: the two panes that share the router sub-tab. Auxiliary models
    used to be a sibling sub-tab; it reads better next to the primary model it
    is a fallback for, and the outer bar stays short enough to wrap on phones. */
type RouterSubTab = 'primary' | 'auxiliary';
const ROUTER_SUB_TABS: Array<{ id: RouterSubTab; labelKey: string; icon: LucideIcon }> = [
  { id: 'primary', labelKey: 'settings.models.subtabs.primary', icon: Cpu },
  { id: 'auxiliary', labelKey: 'settings.models.subtabs.auxiliary', icon: BrainCircuit },
];

/** Deep links (settings search, chat model pickers) may still name 'auxiliary'
    directly — it now addresses the router sub-tab's second pane. */
function resolveSubTab(requested?: string): { tab: ModelSubTab; router: RouterSubTab } {
  if (requested === 'auxiliary') return { tab: 'router', router: 'auxiliary' };
  const tab = MODEL_SUB_TABS.find((s) => s.id === requested)?.id ?? 'providers';
  return { tab, router: 'primary' };
}

interface ProviderModel {
  id: string;
  name: string;
  api: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
}

interface CustomProvider {
  provider: string;
  apiKey: string;
  baseUrl: string;
  models: ProviderModel[];
}

interface ProviderKeyEntry {
  apiKey?: string;
  baseUrl?: string;
}

/* ───────── Main component ───────── */

interface ModelSettingsProps {
  tabId?: string;
  registerHandle?: (tabId: string, handle: SettingsTabHandle | null) => void;
  onDirtyChange?: (tabId: string, dirty: boolean) => void;
  initialSubTab?: string;
}

/** Four states: the judge dot needs a neutral "layer switched off" beyond red. */
type HealthTone = JudgeHealthTone;

const HEALTH_DOT: Record<HealthTone, string> = {
  ok: 'bg-green-500',
  warn: 'bg-amber-500',
  error: 'bg-red-500',
  off: 'bg-neutral-300 dark:bg-neutral-600',
};

function HealthItem({ label, tone, title }: { label: string; tone: HealthTone; title?: string }) {
  return (
    <div className="flex items-center gap-1.5" title={title}>
      <span className={`h-2 w-2 rounded-full ${HEALTH_DOT[tone]}`} />
      <span className="text-xs text-neutral-600 dark:text-neutral-400">{label}</span>
    </div>
  );
}

/** The judge dot's red/amber states are ambiguous without a reason on hover. */
function judgeHealthTitle(health: JudgeHealth, t: TFunction): string {
  switch (health.tone) {
    case 'off':
      return t('settings.models.judgeHealthOff');
    case 'error':
      return t('settings.models.judgeHealthError');
    case 'warn':
      return t('settings.models.judgeHealthWarn', { usable: health.usable, total: health.total });
    case 'ok':
      return t('settings.models.judgeHealthOk', { total: health.total });
  }
}

export default function ModelSettings({
  tabId = 'models',
  registerHandle,
  onDirtyChange,
  initialSubTab,
}: ModelSettingsProps) {
  const { t, i18n } = useTranslation('common');
  const listSeparator = i18n.language?.startsWith('zh') ? '、' : ', ';
  const { showToast } = useToast();
  const {
    config,
    loading,
    getField,
    setField,
    save: saveSimple,
    cancel: cancelSimple,
    fetchConfig,
    dirtyCount,
    dirtyPaths,
    requiredError,
    validateRequired: validateRequiredSimple,
  } = useConfigDirty(tabId, undefined, undefined, undefined, EMBEDDING_REQUIRED_RULES);
  const validateRequiredSimpleRef = useRef(validateRequiredSimple);
  validateRequiredSimpleRef.current = validateRequiredSimple;

  /* ─── Sub-tab state ─── */
  const [activeSubTab, setActiveSubTab] = useState<ModelSubTab>(
    () => resolveSubTab(initialSubTab).tab,
  );
  const [routerSubTab, setRouterSubTab] = useState<RouterSubTab>(
    () => resolveSubTab(initialSubTab).router,
  );

  useEffect(() => {
    if (!initialSubTab) return;
    const resolved = resolveSubTab(initialSubTab);
    setActiveSubTab(resolved.tab);
    setRouterSubTab(resolved.router);
  }, [initialSubTab]);

  /* ─── Built-in providers fetched from pi-mono (avoids drift) ─── */
  const [builtinProviders, setBuiltinProviders] = useState<Record<string, string>>({});

  useEffect(() => {
    apiRequest<{ providers: Array<{ id: string; name: string; baseUrl?: string }> }>(
      '/api/providers',
    )
      .then((data) => {
        const map: Record<string, string> = {};
        for (const p of data.providers) {
          if (p.baseUrl) map[p.id] = p.baseUrl;
        }
        setBuiltinProviders(map);
      })
      .catch(() => setBuiltinProviders({}));
  }, []);

  /* ─── Complex object state (deferred save via global Save button) ─── */
  const [customProviders, setCustomProviders] = useState<CustomProvider[]>([]);
  const [providerKeys, setProviderKeys] = useState<Record<string, ProviderKeyEntry>>({});
  const [providerKeysDirty, setProviderKeysDirty] = useState(false);
  const [customProvidersDirty, setCustomProvidersDirty] = useState(false);
  const [customProvidersNeedsRestart, setCustomProvidersNeedsRestart] = useState(false);

  /* ─── Judge kernel sub-tab (JudgeSettings owns its own save; hot-reload section). ─── */
  const [judgeDirty, setJudgeDirty] = useState(false);
  const judgeActionsRef = useRef<JudgeSettingsActions | null>(null);
  const registerJudgeActions = useCallback((actions: JudgeSettingsActions | null) => {
    judgeActionsRef.current = actions;
  }, []);
  const notifyJudgeDirty = useCallback((dirty: boolean) => setJudgeDirty(dirty), []);
  const jumpToProvidersSubTab = useCallback(() => setActiveSubTab('providers'), []);

  /* ─── Judge-kernel health dot ───
     Derived from GET /api/judge/config (the only source that resolves keys
     including env vars). Refetched per sub-tab switch so keys saved inside the
     judge sub-tab — its own POST /api/judge/key — land on the dot too. */
  const [judgeHealth, setJudgeHealth] = useState<JudgeHealth>(() => deriveJudgeHealth(null));
  const refreshJudgeHealth = useCallback(async () => {
    try {
      const data = await apiRequest<JudgeConfigResponse>('/api/judge/config');
      setJudgeHealth(deriveJudgeHealth(data));
    } catch {
      // Older server without the judge routes → the layer is inert, not broken.
      setJudgeHealth(deriveJudgeHealth(null));
    }
  }, []);

  // Never rejects (both branches are handled above), so `void` is not hiding one.
  useEffect(() => {
    void refreshJudgeHealth();
  }, [refreshJudgeHealth, activeSubTab]);

  // Embedding fields become required as a set once any of them is filled
  // (partial embedding config silently disables vector memory server-side).
  const embeddingSetUsed = (
    ['embedding.baseUrl', 'embedding.apiKey', 'embedding.model'] as const
  ).some((p) => String(getField(p, '') ?? '').trim() !== '');

  /* ─── Add/Edit Model Modal ─── */
  // Set to true when the user clicks Save with missing required fields; shows
  // red errors + a "still needed" hint instead of a silently disabled button.
  const [showBuiltinHint, setShowBuiltinHint] = useState(false);
  const [showCustomHint, setShowCustomHint] = useState(false);
  const [showModelHint, setShowModelHint] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalProviderIdx, setModalProviderIdx] = useState<number>(0);
  const [modalModel, setModalModel] = useState<ProviderModel | null>(null);

  const openAddModelModal = (pIdx: number) => {
    setModalProviderIdx(pIdx);
    setModalModel({ id: '', name: '', api: 'openai-completions', reasoning: false });
    setShowModelHint(false);
    setModalOpen(true);
  };

  const openCopyModelModal = (pIdx: number, mIdx: number) => {
    const modelToCopy = customProviders[pIdx]?.models[mIdx];
    if (!modelToCopy) return;
    setModalProviderIdx(pIdx);
    setModalModel({ ...modelToCopy, id: '', name: '' });
    setModalOpen(true);
  };

  const handleModalSave = () => {
    if (modalModel && modalModel.id.trim()) {
      setCustomProviders((prev) =>
        prev.map((p, i) =>
          i === modalProviderIdx ? { ...p, models: [...p.models, { ...modalModel }] } : p,
        ),
      );
      setCustomProvidersDirty(true);
      setCustomProvidersNeedsRestart(true);
      setModalOpen(false);
    }
  };

  /* Custom providers as extra options for ModelPicker (labelled custom/<name>).
     Must stay BEFORE the conditional early-returns below (Rules of Hooks). */
  const extraProviderOptions = useMemo(
    () =>
      customProviders
        .filter((cp) => cp.provider && !builtinProviders[cp.provider])
        .map((cp) => ({ value: cp.provider, label: `custom/${cp.provider}` })),
    [customProviders, builtinProviders],
  );

  /* ─── UI state (kept as-is) ─── */
  const [expandedCustom, setExpandedCustom] = useState<Set<number>>(new Set());
  const [expandedBuiltin, setExpandedBuiltin] = useState<Set<string>>(new Set());
  /* In-progress provider-name edit for a built-in provider key. `provider_keys`
     is keyed by provider name, so writing every keystroke into the record
     re-keyed the row → React unmounted the input and the field lost focus after
     one character. The draft keeps the typed text out of the record until
     blur/Enter, then commits it in one rename. */
  const [providerNameDraft, setProviderNameDraft] = useState<{
    from: string;
    value: string;
  } | null>(null);
  const [showBuiltinModal, setShowBuiltinModal] = useState(false);
  const [showCustomModal, setShowCustomModal] = useState(false);
  const [newBuiltinForm, setNewBuiltinForm] = useState({ provider: '', apiKey: '', baseUrl: '' });
  const [newCustomForm, setNewCustomForm] = useState({ provider: '', apiKey: '', baseUrl: '' });

  /* ─── Sync complex objects from config whenever it loads/changes ─── */
  useEffect(() => {
    if (!config) return;
    setCustomProviders((config.customProviders as CustomProvider[]) || []);
    const pks = (config.providerKeys || config.provider_keys) as
      Record<string, ProviderKeyEntry> | undefined;
    setProviderKeys(pks || {});
  }, [config]);

  /* ─── Provider Keys (Builtin) ─── */

  const addProviderKey = () => {
    const { provider, apiKey, baseUrl } = newBuiltinForm;
    if (!provider || providerKeys[provider]) return;
    const updated = {
      ...providerKeys,
      [provider]: { apiKey: apiKey || undefined, baseUrl: baseUrl || undefined },
    };
    setProviderKeys(updated);
    setProviderKeysDirty(true);
    setExpandedBuiltin((prev) => new Set(prev).add(provider));
    setShowBuiltinModal(false);
    setNewBuiltinForm({ provider: '', apiKey: '', baseUrl: '' });
  };

  const removeProviderKey = (name: string) => {
    const updated = { ...providerKeys };
    delete updated[name];
    setProviderKeys(updated);
    setProviderKeysDirty(true);
    setProviderNameDraft((draft) => (draft?.from === name ? null : draft));
  };

  const updateProviderKeyName = (oldName: string, newName: string) => {
    if (oldName === newName) return;
    const updated: Record<string, ProviderKeyEntry> = {};
    for (const [k, v] of Object.entries(providerKeys)) {
      if (k === oldName) {
        if (newName) updated[newName] = v;
      } else {
        updated[k] = v;
      }
    }
    setProviderKeys(updated);
    setProviderKeysDirty(true);
    // The rename re-keys the row; carry the expanded flag over so the card the
    // user is editing does not collapse under them.
    setExpandedBuiltin((prev) => {
      if (!prev.has(oldName) || !newName) return prev;
      const next = new Set(prev);
      next.delete(oldName);
      next.add(newName);
      return next;
    });
  };

  const commitProviderNameDraft = () => {
    if (!providerNameDraft) return;
    const next = providerNameDraft.value.trim();
    if (next && next !== providerNameDraft.from) {
      updateProviderKeyName(providerNameDraft.from, next);
    }
    setProviderNameDraft(null);
  };

  const updateProviderKey = (name: string, field: keyof ProviderKeyEntry, value: string) => {
    const updated = {
      ...providerKeys,
      [name]: { ...providerKeys[name], [field]: value || undefined },
    };
    setProviderKeys(updated);
    setProviderKeysDirty(true);
  };

  /* ─── Custom Providers ─── */

  const addCustomProviderHandler = () => {
    const { provider, apiKey, baseUrl } = newCustomForm;
    if (!provider) return;
    const updated = [...customProviders, { provider, apiKey, baseUrl, models: [] }];
    setCustomProviders(updated);
    setCustomProvidersDirty(true);
    setCustomProvidersNeedsRestart(true);
    setExpandedCustom((prev) => new Set(prev).add(updated.length - 1));
    setShowCustomModal(false);
    setNewCustomForm({ provider: '', apiKey: '', baseUrl: '' });
  };

  const removeCustomProvider = (idx: number) => {
    const updated = customProviders.filter((_, i) => i !== idx);
    setCustomProviders(updated);
    setCustomProvidersDirty(true);
    setCustomProvidersNeedsRestart(true);
  };

  const updateCustomProvider = (idx: number, field: keyof CustomProvider, value: unknown) => {
    const updated = customProviders.map((p, i) => (i === idx ? { ...p, [field]: value } : p));
    setCustomProviders(updated);
    setCustomProvidersDirty(true);
    setCustomProvidersNeedsRestart(true);
  };

  const toggleCustomProvider = (idx: number) => {
    setExpandedCustom((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  /* ─── Custom Provider Models ─── */

  const removeModel = (pIdx: number, mIdx: number) => {
    const updated = customProviders.map((p, i) => {
      if (i !== pIdx) return p;
      return { ...p, models: p.models.filter((_, mi) => mi !== mIdx) };
    });
    setCustomProviders(updated);
    setCustomProvidersDirty(true);
    setCustomProvidersNeedsRestart(true);
  };

  const updateModel = (pIdx: number, mIdx: number, field: keyof ProviderModel, value: unknown) => {
    const updated = customProviders.map((p, i) => {
      if (i !== pIdx) return p;
      return {
        ...p,
        models: p.models.map((m, mi) => (mi === mIdx ? { ...m, [field]: value } : m)),
      };
    });
    setCustomProviders(updated);
    setCustomProvidersDirty(true);
    setCustomProvidersNeedsRestart(true);
  };

  const toggleModelInput = (pIdx: number, mIdx: number, inputType: string) => {
    const updated = customProviders.map((p, i) => {
      if (i !== pIdx) return p;
      return {
        ...p,
        models: p.models.map((m, mi) => {
          if (mi !== mIdx) return m;
          const current = m.input || [];
          const next = current.includes(inputType)
            ? current.filter((v) => v !== inputType)
            : [...current, inputType];
          return { ...m, input: next };
        }),
      };
    });
    setCustomProviders(updated);
    setCustomProvidersDirty(true);
    setCustomProvidersNeedsRestart(true);
  };

  /* ─── Combined save / cancel / dirty ─── */

  const handleSave = useCallback(
    async (opts?: { silent?: boolean }) => {
      try {
        if (judgeDirty) {
          await judgeActionsRef.current?.save({ silent: true });
        }
        if (providerKeysDirty) {
          await putConfig({ provider_keys: providerKeys });
        }
        if (customProvidersDirty) {
          await putConfig({ customProviders });
        }
        await saveSimple(opts);
        setProviderKeysDirty(false);
        setCustomProvidersDirty(false);
        setCustomProvidersNeedsRestart(false);
        // The judge dot reads the persisted section, not the draft.
        await refreshJudgeHealth();
      } catch (e) {
        showToast(t('settings.saveError'), 'error');
        throw e;
      }
    },
    [
      saveSimple,
      judgeDirty,
      providerKeysDirty,
      customProvidersDirty,
      providerKeys,
      customProviders,
      refreshJudgeHealth,
      showToast,
      t,
    ],
  );

  const handleCancel = useCallback(() => {
    cancelSimple();
    judgeActionsRef.current?.cancel();
    setProviderKeysDirty(false);
    setCustomProvidersDirty(false);
    setCustomProvidersNeedsRestart(false);
    fetchConfig(false);
  }, [cancelSimple, fetchConfig]);

  /* ─── Register handle with parent modal ─── */

  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;
  const handleCancelRef = useRef(handleCancel);
  handleCancelRef.current = handleCancel;
  const customProvidersDirtyRef = useRef(customProvidersDirty);
  customProvidersDirtyRef.current = customProvidersDirty;
  const customProvidersNeedsRestartRef = useRef(customProvidersNeedsRestart);
  customProvidersNeedsRestartRef.current = customProvidersNeedsRestart;
  const judgeDirtyRef = useRef(judgeDirty);
  judgeDirtyRef.current = judgeDirty;

  useEffect(() => {
    const handle: SettingsTabHandle = {
      save: (opts) => handleSaveRef.current(opts),
      cancel: () => handleCancelRef.current(),
      isDirty: () =>
        dirtyCount > 0 || providerKeysDirty || customProvidersDirty || judgeDirtyRef.current,
      // Merge the judge sub-tab's chain validation with this tab's own rules
      // (embedding) so the shared Save button gates on ONE combined list.
      validateRequired: (opts) => [
        ...validateRequiredSimpleRef.current(opts),
        ...(judgeActionsRef.current?.validateRequired?.(opts) ?? []),
      ],
      needsRestart: () => customProvidersNeedsRestartRef.current,
    };
    registerHandle?.(tabId, handle);
    return () => registerHandle?.(tabId, null);
  }, [
    tabId,
    registerHandle,
    dirtyCount,
    providerKeysDirty,
    customProvidersDirty,
    customProvidersNeedsRestart,
  ]);

  /* ─── Report dirty state to parent ─── */

  useEffect(() => {
    onDirtyChange?.(
      tabId,
      dirtyCount > 0 || providerKeysDirty || customProvidersDirty || judgeDirtyRef.current,
    );
  }, [tabId, dirtyCount, providerKeysDirty, customProvidersDirty, judgeDirty, onDirtyChange]);

  /* ─── Render ─── */

  if (loading)
    return (
      <div className="flex justify-center py-8">
        <Spinner />
      </div>
    );
  if (!config)
    return <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('common.error')}</p>;

  const piAi = (config.piAi as Record<string, string>) || {};
  const fallbackModels = (config.fallbackModels as string[]) || [];
  const defReasoningLevel = (config.defaultReasoningLevel as string) || '';
  const embedding = (config.embedding as Record<string, unknown>) || {};
  const memoryAux = (config.memoryAuxModels as Record<string, unknown>) || {};

  const selectedProvider = getField('piAi.provider', piAi.provider || 'deepseek') as string;
  const selectedPkEntry = providerKeys[selectedProvider];
  const selectedCustom = customProviders.find((cp) => cp.provider === selectedProvider);
  const hasProviderKey = !!(selectedPkEntry?.apiKey || selectedCustom?.apiKey);

  const configuredProviders: string[] = (() => {
    const ids = new Set<string>();
    for (const [name, entry] of Object.entries(providerKeys)) {
      if (entry.apiKey) ids.add(name);
    }
    if (piAi.provider && piAi.apiKey) ids.add(piAi.provider);
    for (const cp of customProviders) {
      if (cp.apiKey) ids.add(cp.provider);
    }
    return Array.from(ids);
  })();

  // Build merged provider keys view: providerKeys entries + piAi provider if it has a key
  const builtinEntries: Array<{
    name: string;
    entry: ProviderKeyEntry;
    source: 'providerKeys' | 'piAi' | 'custom';
  }> = [];

  // 1. Entries from providerKeys config
  for (const [name, entry] of Object.entries(providerKeys)) {
    builtinEntries.push({ name, entry, source: 'providerKeys' });
  }

  // 2. Primary model's provider (piAi) — if has apiKey, is a builtin, and not already in providerKeys
  const piAiProvider = piAi.provider;
  if (
    piAiProvider &&
    piAi.apiKey &&
    !providerKeys[piAiProvider] &&
    piAiProvider in builtinProviders
  ) {
    builtinEntries.push({
      name: piAiProvider,
      entry: { apiKey: piAi.apiKey, baseUrl: piAi.baseUrl || undefined },
      source: 'piAi',
    });
  }

  // Show builtin entries that have API key, OR are empty (being edited)
  const displayBuiltin = builtinEntries.filter((b) => b.entry.apiKey || b.name);

  /* ─── Sub-tab dirty state (for badges) ───
     providers: providerKeys/customProviders are deferred-save (own flags);
     router: primary pane = piAi.* / fallbackModels / defaultReasoningLevel,
     auxiliary pane = memoryAuxModels.* / embedding.* — the outer badge
     aggregates both panes so neither can be forgotten one level up. */
  const primaryDirty = dirtyPaths.some(
    (p) => p === 'fallbackModels' || p === 'defaultReasoningLevel' || p.startsWith('piAi.'),
  );
  const auxiliaryDirty = dirtyPaths.some(
    (p) => p.startsWith('memoryAuxModels.') || p.startsWith('embedding.'),
  );
  const subTabDirty: Record<ModelSubTab, boolean> = {
    subscription: false,
    providers: providerKeysDirty || customProvidersDirty,
    router: primaryDirty || auxiliaryDirty,
    judge: judgeDirty,
  };
  const routerSubTabDirty: Record<RouterSubTab, boolean> = {
    primary: primaryDirty,
    auxiliary: auxiliaryDirty,
  };

  return (
    <div className="space-y-3">
      {/* ── Health status bar ── */}
      <div className="flex items-center gap-4 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/50 px-3 py-2">
        <HealthItem
          label={t('settings.models.title')}
          tone={piAi.provider && (piAi.apiKey || hasProviderKey) ? 'ok' : 'error'}
        />
        <span className="h-4 w-px bg-neutral-200 dark:bg-neutral-700" />
        <HealthItem
          label={t('settings.models.embeddingTitle')}
          tone={embedding.model && embedding.apiKey ? 'ok' : embedding.model ? 'error' : 'warn'}
        />
        <span className="h-4 w-px bg-neutral-200 dark:bg-neutral-700" />
        <HealthItem
          label={t('settings.models.judgeTitle')}
          tone={judgeHealth.tone}
          title={judgeHealthTitle(judgeHealth, t)}
        />
      </div>

      {/* ── Sub-tab bar (segmented control) ──
          Phones get a 2-column grid instead of a scrolling strip: with the
          auxiliary pane folded into the router, four items wrap into two
          visible rows, so nothing hides off-screen. */}
      <div
        className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-neutral-100 dark:bg-neutral-800 sm:flex"
        role="tablist"
      >
        {MODEL_SUB_TABS.map((st) => {
          const Icon = st.icon;
          const active = activeSubTab === st.id;
          return (
            <button
              key={st.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveSubTab(st.id)}
              className={`flex min-w-0 items-center justify-center gap-1.5 px-2 py-1.5 text-[13px] sm:px-3 rounded-md transition-all sm:shrink-0 sm:justify-start ${
                active
                  ? 'bg-white dark:bg-neutral-700 text-neutral-900 dark:text-neutral-100 shadow-sm font-medium'
                  : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
              }`}
            >
              <Icon size={14} strokeWidth={1.75} className="shrink-0" />
              <span className="truncate">{t(st.labelKey)}</span>
              {subTabDirty[st.id] && !active && (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
              )}
            </button>
          );
        })}
      </div>

      {/* ── Sub-tab: Subscription logins ── */}
      <div
        style={{ display: activeSubTab === 'subscription' ? undefined : 'none' }}
        className="space-y-3 pt-3"
      >
        <SubscriptionsSettings />
      </div>

      {/* ── Sub-tab: Providers (Builtin + Custom) ── */}
      <div
        style={{ display: activeSubTab === 'providers' ? undefined : 'none' }}
        className="space-y-3"
      >
        {/* ── Builtin Providers ── */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <h4 className="text-xs font-semibold text-neutral-600 dark:text-neutral-400">
              {t('settings.models.builtinProviders')}
            </h4>
            <button
              onClick={() => {
                setNewBuiltinForm({ provider: '', apiKey: '', baseUrl: '' });
                setShowBuiltinHint(false);
                setShowBuiltinModal(true);
              }}
              className="flex items-center gap-1 text-[11px] text-blue-600 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 transition-colors"
            >
              <Plus size={12} />
              {t('settings.models.addProviderKey')}
            </button>
          </div>

          {displayBuiltin.length === 0 ? (
            <p className="text-xs text-neutral-400 dark:text-neutral-500 py-3 text-center border border-dashed border-neutral-200 dark:border-neutral-800 rounded-lg">
              {t('settings.models.noProviderKeys')}
            </p>
          ) : (
            <div className="space-y-1.5">
              {displayBuiltin.map(({ name, entry, source }) => {
                const isExpanded = expandedBuiltin.has(name);
                const toggle = () =>
                  setExpandedBuiltin((prev) => {
                    const next = new Set(prev);
                    if (next.has(name)) next.delete(name);
                    else next.add(name);
                    return next;
                  });
                return (
                  <div
                    key={`${source}:${name || '__new__'}`}
                    className="rounded-lg border border-neutral-100 dark:border-neutral-800 overflow-hidden"
                  >
                    {/* Header */}
                    <div className="flex items-center gap-2 px-3 py-2 bg-neutral-50 dark:bg-neutral-950/50">
                      <button
                        onClick={toggle}
                        className="text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors"
                      >
                        {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </button>
                      <span
                        className={`h-2 w-2 rounded-full shrink-0 ${entry.apiKey ? 'bg-green-500' : 'bg-neutral-300 dark:bg-neutral-600'}`}
                      />
                      <span className="text-xs font-medium text-neutral-700 dark:text-neutral-200 flex-1 truncate">
                        {name || t('settings.models.newProvider')}
                      </span>
                      {source === 'piAi' && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 shrink-0">
                          Primary Model
                        </span>
                      )}
                      {source === 'custom' && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 shrink-0">
                          Custom
                        </span>
                      )}
                      <span className="text-[10px] text-neutral-400 dark:text-neutral-500 shrink-0 font-mono">
                        {entry.apiKey ? '••••••••' : 'no key'}
                      </span>
                      {source === 'providerKeys' ? (
                        <button
                          onClick={() => removeProviderKey(name)}
                          className="text-neutral-400 hover:text-red-500 dark:hover:text-red-400 transition-colors shrink-0"
                          title={t('settings.models.removeProvider')}
                        >
                          <Trash2 size={12} />
                        </button>
                      ) : (
                        <span className="text-[10px] text-neutral-400 dark:text-neutral-500 shrink-0">
                          {source === 'piAi' ? 'Primary Model' : 'Custom Providers'}
                        </span>
                      )}
                    </div>
                    {/* Expanded body */}
                    {isExpanded && (
                      <div className="px-3 py-3 space-y-3 border-t border-neutral-100 dark:border-neutral-800">
                        {(() => {
                          const defaultBaseUrl = builtinProviders[name] || undefined;
                          const resolvedBaseUrl = entry.baseUrl || defaultBaseUrl;
                          return source === 'providerKeys' ? (
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                              <Input
                                label={t('settings.models.providerName')}
                                value={
                                  providerNameDraft?.from === name ? providerNameDraft.value : name
                                }
                                onChange={(e) =>
                                  setProviderNameDraft({ from: name, value: e.target.value })
                                }
                                onBlur={commitProviderNameDraft}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    commitProviderNameDraft();
                                  }
                                }}
                                placeholder="e.g. deepseek"
                              />
                              <Input
                                label="API Key"
                                type="password"
                                value={entry.apiKey || ''}
                                onChange={(e) => updateProviderKey(name, 'apiKey', e.target.value)}
                              />
                              <div>
                                <label className="text-[11px] font-medium text-neutral-500">
                                  Base URL
                                </label>
                                <p
                                  className="text-sm text-neutral-700 dark:text-neutral-200 mt-1 truncate"
                                  title={resolvedBaseUrl}
                                >
                                  {resolvedBaseUrl || '—'}
                                </p>
                              </div>
                            </div>
                          ) : (
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                              <div>
                                <label className="text-[11px] font-medium text-neutral-500">
                                  {t('settings.models.providerName')}
                                </label>
                                <p className="text-sm text-neutral-700 dark:text-neutral-200 mt-1">
                                  {name}
                                </p>
                              </div>
                              <div>
                                <label className="text-[11px] font-medium text-neutral-500">
                                  API Key
                                </label>
                                <p className="text-sm text-neutral-700 dark:text-neutral-200 mt-1 font-mono">
                                  {entry.apiKey ? '••••••••' : '—'}
                                </p>
                              </div>
                              <div>
                                <label className="text-[11px] font-medium text-neutral-500">
                                  Base URL
                                </label>
                                <p
                                  className="text-sm text-neutral-700 dark:text-neutral-200 mt-1 truncate"
                                  title={resolvedBaseUrl}
                                >
                                  {resolvedBaseUrl || '—'}
                                </p>
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* ── Custom Providers ── */}
        <div className="border-t border-neutral-200 dark:border-neutral-800 pt-3">
          <div className="flex items-center justify-between mb-2">
            <h4 className="text-xs font-semibold text-neutral-600 dark:text-neutral-400">
              {t('settings.models.customProviders')}
            </h4>
            <button
              onClick={() => {
                setNewCustomForm({ provider: '', apiKey: '', baseUrl: '' });
                setShowCustomHint(false);
                setShowCustomModal(true);
              }}
              className="flex items-center gap-1 text-[11px] text-blue-600 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 transition-colors"
            >
              <Plus size={12} />
              {t('settings.models.addProvider')}
            </button>
          </div>

          {customProviders.length === 0 ? (
            <p className="text-xs text-neutral-400 dark:text-neutral-500 py-3 text-center border border-dashed border-neutral-200 dark:border-neutral-800 rounded-lg">
              {t('settings.models.noProviders')}
            </p>
          ) : (
            <div className="space-y-2">
              {customProviders.map((cp, pIdx) => (
                // overflow-hidden only while collapsed: when open it would clip the
                // absolutely-positioned ModelIdCombobox / Select dropdowns inside.
                <div
                  key={pIdx}
                  className={`rounded-lg border border-neutral-100 dark:border-neutral-800 ${
                    expandedCustom.has(pIdx) ? '' : 'overflow-hidden'
                  }`}
                >
                  <div className="flex items-center gap-2 px-3 py-2 bg-neutral-50 dark:bg-neutral-950/50 rounded-t-lg">
                    <button
                      onClick={() => toggleCustomProvider(pIdx)}
                      className="text-neutral-500 dark:text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors"
                    >
                      {expandedCustom.has(pIdx) ? (
                        <ChevronDown size={12} />
                      ) : (
                        <ChevronRight size={12} />
                      )}
                    </button>
                    <span className="text-xs font-medium text-neutral-700 dark:text-neutral-200 flex-1">
                      {cp.provider || `Provider #${pIdx + 1}`}
                    </span>
                    <span className="text-[11px] text-neutral-400 dark:text-neutral-500">
                      {cp.models.length}
                      {t('settings.models.modelsCount')}
                    </span>
                    <button
                      onClick={() => openAddModelModal(pIdx)}
                      className="flex items-center gap-1 text-[11px] text-blue-600 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 transition-colors"
                      title={t('settings.models.addModel')}
                    >
                      <Plus size={11} />
                      {t('settings.models.addModel')}
                    </button>
                    <button
                      onClick={() => removeCustomProvider(pIdx)}
                      className="text-neutral-400 hover:text-red-500 dark:hover:text-red-400 transition-colors"
                      title={t('settings.models.removeProvider')}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                  {expandedCustom.has(pIdx) && (
                    <div className="px-3 py-3 space-y-3 border-t border-neutral-100 dark:border-neutral-800 rounded-b-lg">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <Input
                          label={t('settings.models.providerName')}
                          value={cp.provider}
                          onChange={(e) => updateCustomProvider(pIdx, 'provider', e.target.value)}
                          placeholder="e.g. openrouter"
                        />
                        <Input
                          label={t('settings.models.providerApiKey')}
                          type="password"
                          value={cp.apiKey}
                          onChange={(e) => updateCustomProvider(pIdx, 'apiKey', e.target.value)}
                        />
                        <Input
                          label={t('settings.models.providerBaseUrl')}
                          required
                          value={cp.baseUrl}
                          onChange={(e) => updateCustomProvider(pIdx, 'baseUrl', e.target.value)}
                          placeholder="e.g. https://api.example.com/v1"
                        />
                      </div>
                      {/* Models */}
                      <div className="border-t border-neutral-100 dark:border-neutral-800 pt-3">
                        <div className="flex items-center justify-between mb-2">
                          <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                            {t('settings.models.models')}
                          </span>
                          <button
                            onClick={() => openAddModelModal(pIdx)}
                            className="flex items-center gap-1 text-xs text-blue-600 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 transition-colors"
                          >
                            <Plus size={12} />
                            {t('settings.models.addModel')}
                          </button>
                        </div>
                        {cp.models.length === 0 ? (
                          <p className="text-xs text-neutral-400 dark:text-neutral-500 py-2 text-center">
                            {t('settings.models.noModels')}
                          </p>
                        ) : (
                          <div className="space-y-2">
                            {cp.models.map((model, mIdx) => (
                              <div
                                key={mIdx}
                                className="rounded border border-neutral-100 dark:border-neutral-800 p-2.5 bg-neutral-50/50 dark:bg-neutral-950/30"
                              >
                                <div className="flex items-center justify-between mb-2">
                                  <span className="text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                                    {model.name || model.id || `Model #${mIdx + 1}`}
                                  </span>
                                  <div className="flex items-center gap-1">
                                    <button
                                      onClick={() => openCopyModelModal(pIdx, mIdx)}
                                      className="no-min-tap p-1 text-neutral-400 hover:text-neutral-600 dark:hover:text-neutral-300 transition-colors"
                                      title={t('settings.models.copyModel')}
                                    >
                                      <Copy size={11} />
                                    </button>
                                    <button
                                      onClick={() => removeModel(pIdx, mIdx)}
                                      className="no-min-tap p-1 text-neutral-400 hover:text-red-500 dark:hover:text-red-400 transition-colors"
                                      title={t('settings.models.deleteModel')}
                                    >
                                      <Trash2 size={11} />
                                    </button>
                                  </div>
                                </div>
                                <div className="grid grid-cols-2 gap-2">
                                  <ModelIdCombobox
                                    provider={cp.provider}
                                    label={t('settings.models.modelId')}
                                    required
                                    value={model.id}
                                    onChange={(id) => updateModel(pIdx, mIdx, 'id', id)}
                                    placeholder="e.g. gpt-4o"
                                  />
                                  <Input
                                    label={t('settings.models.modelName')}
                                    value={model.name}
                                    onChange={(e) =>
                                      updateModel(pIdx, mIdx, 'name', e.target.value)
                                    }
                                    placeholder="e.g. GPT-4o"
                                  />
                                  {(() => {
                                    const knownApis = [
                                      'anthropic-messages',
                                      'azure-openai-responses',
                                      'bedrock-converse-stream',
                                      'google-generative-ai',
                                      'google-vertex',
                                      'mistral-conversations',
                                      'openai-codex-responses',
                                      'openai-completions',
                                      'openai-responses',
                                    ];
                                    const currentApi = model.api || '';
                                    const isCustom = currentApi && !knownApis.includes(currentApi);
                                    const options = [
                                      ...(isCustom
                                        ? [{ value: currentApi, label: currentApi }]
                                        : []),
                                      ...knownApis.map((api) => ({ value: api, label: api })),
                                    ];
                                    return (
                                      <Select
                                        label={t('settings.models.modelApi')}
                                        value={currentApi}
                                        onChange={(e) =>
                                          updateModel(pIdx, mIdx, 'api', e.target.value)
                                        }
                                        options={options}
                                      />
                                    );
                                  })()}
                                  <div className="flex items-end gap-4">
                                    <div className="flex items-center gap-1.5 pb-[9px]">
                                      <Toggle
                                        checked={!!model.reasoning}
                                        onChange={(v) => updateModel(pIdx, mIdx, 'reasoning', v)}
                                      />
                                      <span className="text-[11px] font-semibold text-neutral-600 dark:text-neutral-400">
                                        {t('settings.models.modelReasoning')}
                                      </span>
                                    </div>
                                  </div>
                                  <Input
                                    label={t('settings.models.modelContextWindow')}
                                    type="number"
                                    value={model.contextWindow ? String(model.contextWindow) : ''}
                                    onChange={(e) =>
                                      updateModel(
                                        pIdx,
                                        mIdx,
                                        'contextWindow',
                                        e.target.value ? Number(e.target.value) : undefined,
                                      )
                                    }
                                    placeholder="e.g. 128000"
                                  />
                                  <Input
                                    label={t('settings.models.modelMaxTokens')}
                                    type="number"
                                    value={model.maxTokens ? String(model.maxTokens) : ''}
                                    onChange={(e) =>
                                      updateModel(
                                        pIdx,
                                        mIdx,
                                        'maxTokens',
                                        e.target.value ? Number(e.target.value) : undefined,
                                      )
                                    }
                                    placeholder="e.g. 16384"
                                  />
                                  <div className="col-span-2">
                                    <label className="text-[13px] font-medium text-neutral-700 dark:text-neutral-300 block mb-1.5">
                                      {t('settings.models.modelInput')}
                                    </label>
                                    <div className="flex items-center gap-4">
                                      {(['text', 'image', 'video'] as const).map((inputType) => {
                                        const checked = (model.input || []).includes(inputType);
                                        return (
                                          <label
                                            key={inputType}
                                            className="flex items-center gap-1.5 cursor-pointer select-none"
                                          >
                                            <input
                                              type="checkbox"
                                              checked={checked}
                                              onChange={() =>
                                                toggleModelInput(pIdx, mIdx, inputType)
                                              }
                                              className="w-4 h-4 rounded border-neutral-300 dark:border-neutral-600 text-blue-600 focus-visible:ring-blue-500 cursor-pointer"
                                            />
                                            <span className="text-[13px] text-neutral-700 dark:text-neutral-300">
                                              {inputType}
                                            </span>
                                          </label>
                                        );
                                      })}
                                    </div>
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── Sub-tab: Router — primary model chain + auxiliary models ── */}
      <div
        style={{ display: activeSubTab === 'router' ? undefined : 'none' }}
        className="space-y-4"
      >
        {/* Second level: 主模型 / 辅助模型. Phones get a full-width 2-column
            grid (both labels fit), desktop an inline segmented control. */}
        <div
          className="grid grid-cols-2 gap-1 rounded-lg border border-neutral-200 p-1 dark:border-neutral-800 sm:inline-flex"
          role="tablist"
        >
          {ROUTER_SUB_TABS.map((st) => {
            const Icon = st.icon;
            const active = routerSubTab === st.id;
            return (
              <button
                key={st.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setRouterSubTab(st.id)}
                className={`flex min-w-0 items-center justify-center gap-1.5 px-2 py-1.5 text-[13px] sm:px-3 rounded-md transition-all sm:shrink-0 ${
                  active
                    ? 'bg-neutral-200/70 dark:bg-neutral-700 text-neutral-900 dark:text-neutral-100 font-medium'
                    : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
                }`}
              >
                <Icon size={14} strokeWidth={1.75} className="shrink-0" />
                <span className="truncate">{t(st.labelKey)}</span>
                {routerSubTabDirty[st.id] && !active && (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                )}
              </button>
            );
          })}
        </div>

        {/* Router pane 1/2: primary model / fallback chain / reasoning level */}
        <div
          style={{ display: routerSubTab === 'primary' ? undefined : 'none' }}
          className="space-y-6"
        >
          {/* Primary Model */}
          <SettingsSection title={t('settings.models.title')}>
            <SettingsCard>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-3">
                  <ModelPicker
                    provider={selectedProvider}
                    model={getField('piAi.model', piAi.model || '') as string}
                    extraProviders={extraProviderOptions}
                    onChangeProvider={(v) => setField('piAi.provider', v)}
                    onChangeModel={(v) => setField('piAi.model', v)}
                    providerLabel={t('settings.models.provider')}
                    modelLabel={t('settings.models.model')}
                    showMetaBadges={false}
                    configuredProviders={configuredProviders}
                    required
                  />
                </div>
                <div className="space-y-3">
                  <Input
                    label={t('settings.models.apiKey')}
                    type="password"
                    value={getField('piAi.apiKey', piAi.apiKey || '') as string}
                    onChange={(e) => setField('piAi.apiKey', e.target.value)}
                    placeholder={
                      selectedPkEntry?.apiKey
                        ? t('settings.models.apiKeyFromBuiltin')
                        : selectedCustom?.apiKey
                          ? t('settings.models.apiKeyFromCustom2')
                          : undefined
                    }
                  />
                  {hasProviderKey ? (
                    <p className="text-[11px] text-green-600 dark:text-green-400">
                      {t('settings.models.apiKeyInherited')}
                    </p>
                  ) : (
                    !piAi.apiKey && (
                      <p className="text-[11px] text-amber-600 dark:text-amber-400">
                        {t('settings.models.apiKeyNotConfigured')}
                      </p>
                    )
                  )}
                </div>
                <Input
                  label={t('settings.models.reasoningModel')}
                  value={getField('piAi.reasoningModel', piAi.reasoningModel || '') as string}
                  onChange={(e) => setField('piAi.reasoningModel', e.target.value)}
                  placeholder={t('settings.models.reasoningModelPlaceholder')}
                />
                <Input
                  label={t('settings.models.baseUrl')}
                  value={getField('piAi.baseUrl', piAi.baseUrl || '') as string}
                  onChange={(e) => setField('piAi.baseUrl', e.target.value)}
                  placeholder={
                    selectedPkEntry?.baseUrl
                      ? t('settings.models.baseUrlFromBuiltin')
                      : selectedCustom?.baseUrl
                        ? t('settings.models.baseUrlFromCustom2')
                        : undefined
                  }
                />
              </div>
            </SettingsCard>
          </SettingsSection>

          {/* Fallback Models */}
          <SettingsSection title={t('settings.models.fallbackModels')}>
            <SettingsCard>
              <FallbackModelsEditor
                value={getField('fallbackModels', fallbackModels) as string[]}
                onChange={(v) => setField('fallbackModels', v)}
                configuredProviders={configuredProviders}
                extraProviders={extraProviderOptions}
              />
            </SettingsCard>
          </SettingsSection>

          {/* Default Reasoning Level */}
          <SettingsSection title={t('settings.models.defaultReasoningLevel')}>
            <SettingsCard>
              <Select
                label={t('settings.models.defaultReasoningLevel')}
                value={getField('defaultReasoningLevel', defReasoningLevel || 'off') as string}
                onChange={(e) => setField('defaultReasoningLevel', e.target.value)}
                options={[
                  { value: 'auto', label: t('settings.models.reasoningLevels.auto') },
                  { value: 'max', label: t('settings.models.reasoningLevels.max') },
                  { value: 'xhigh', label: t('settings.models.reasoningLevels.xhigh') },
                  { value: 'high', label: t('settings.models.reasoningLevels.high') },
                  { value: 'medium', label: t('settings.models.reasoningLevels.medium') },
                  { value: 'low', label: t('settings.models.reasoningLevels.low') },
                  { value: 'minimal', label: t('settings.models.reasoningLevels.minimal') },
                  { value: 'off', label: t('settings.models.reasoningLevels.off') },
                ]}
              />
              {getField('defaultReasoningLevel', defReasoningLevel || 'off') === 'auto' && (
                <p className="mt-1 text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
                  {t('settings.models.reasoningLevels.autoHint')}
                </p>
              )}
            </SettingsCard>
          </SettingsSection>
        </div>

        {/* Router pane 2/2: auxiliary models + embedding — used to be its own
            sub-tab, now the sibling of the primary model it backs up. */}
        <div
          style={{ display: routerSubTab === 'auxiliary' ? undefined : 'none' }}
          className="space-y-6"
        >
          <SettingsSection title={t('settings.models.memoryAuxModels')}>
            <SettingsCard>
              <ModelRefInput
                label={t('settings.models.memoryAuxPrimary')}
                value={
                  getField('memoryAuxModels.primary', (memoryAux.primary as string) || '') as string
                }
                onChange={(v) => setField('memoryAuxModels.primary', v)}
                placeholder="e.g. deepseek-chat"
                configuredProviders={configuredProviders}
                extraProviders={extraProviderOptions}
              />
              {/* Request shape for every aux task (query expansion, merge, summary,
                notes distillation). Kept next to the model because the right value
                depends on what that model does by default: a thinking model spends
                the extraction budget on deliberation, and `max_tokens` is shared
                between the two. */}
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <Select
                    label={t('settings.models.auxThinking')}
                    value={
                      getField(
                        'memoryAuxModels.thinking',
                        (memoryAux.thinking as string) || 'auto',
                      ) as string
                    }
                    onChange={(e) => setField('memoryAuxModels.thinking', e.target.value)}
                    options={[
                      { value: 'auto', label: t('settings.models.auxThinkingAuto') },
                      { value: 'off', label: t('settings.models.auxThinkingOff') },
                    ]}
                  />
                  <p className="mt-1 text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
                    {t('settings.models.auxThinkingHint')}
                  </p>
                </div>
                <div>
                  <Input
                    label={t('settings.models.auxTemperature')}
                    type="number"
                    step="0.1"
                    min={0}
                    max={2}
                    value={
                      getField(
                        'memoryAuxModels.temperature',
                        String(memoryAux.temperature ?? 0.3),
                      ) as string
                    }
                    onChange={(e) => setField('memoryAuxModels.temperature', e.target.value)}
                  />
                  <p className="mt-1 text-[11px] leading-relaxed text-neutral-500 dark:text-neutral-400">
                    {t('settings.models.auxTemperatureHint')}
                  </p>
                </div>
              </div>
              <div className="pt-2">
                <label className="block text-[13px] font-medium text-neutral-700 dark:text-neutral-300 mb-2">
                  {t('settings.models.fallbackModels')}
                </label>
                <FallbackModelsEditor
                  value={
                    getField(
                      'memoryAuxModels.fallback_models',
                      (memoryAux.fallback_models as string[]) || [],
                    ) as string[]
                  }
                  onChange={(v) => setField('memoryAuxModels.fallback_models', v)}
                  configuredProviders={configuredProviders}
                  extraProviders={extraProviderOptions}
                />
              </div>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title={t('settings.models.embeddingTitle')}>
            <SettingsCard>
              <Input
                label="Base URL"
                required={embeddingSetUsed}
                error={requiredError('embedding.baseUrl')}
                value={getField('embedding.baseUrl', (embedding.baseUrl as string) || '') as string}
                onChange={(e) => setField('embedding.baseUrl', e.target.value)}
              />
              <Input
                label="API Key"
                type="password"
                required={embeddingSetUsed}
                error={requiredError('embedding.apiKey')}
                value={getField('embedding.apiKey', (embedding.apiKey as string) || '') as string}
                onChange={(e) => setField('embedding.apiKey', e.target.value)}
              />
              <Input
                label={t('settings.models.embeddingModel')}
                required={embeddingSetUsed}
                error={requiredError('embedding.model')}
                value={getField('embedding.model', (embedding.model as string) || '') as string}
                onChange={(e) => setField('embedding.model', e.target.value)}
              />
              <Input
                label={t('settings.models.embeddingDimension')}
                type="number"
                value={
                  getField(
                    'embedding.dimension',
                    embedding.dimension ? String(embedding.dimension) : '',
                  ) as string
                }
                onChange={(e) => setField('embedding.dimension', e.target.value)}
              />
            </SettingsCard>
          </SettingsSection>
        </div>
      </div>

      {/* ── Sub-tab: Judge kernel (jev judgment engine, M0.5) ── */}
      <div style={{ display: activeSubTab === 'judge' ? undefined : 'none' }} className="space-y-3">
        <JudgeSettings
          registerActions={registerJudgeActions}
          onDirtyChange={notifyJudgeDirty}
          onJumpToProviders={jumpToProvidersSubTab}
        />
      </div>

      {/* ── Add Builtin Provider Modal ── */}
      {showBuiltinModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          onClick={() => setShowBuiltinModal(false)}
        >
          <div
            className="bg-white dark:bg-neutral-900 rounded-lg border border-neutral-200 dark:border-neutral-800 shadow-xl mx-4 w-full max-w-[420px] p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                {t('settings.models.addProviderKey')}
              </h3>
              <button
                onClick={() => setShowBuiltinModal(false)}
                className="text-neutral-400 hover:text-neutral-600 dark:hover:text-neutral-300"
              >
                <X size={16} />
              </button>
            </div>
            <div className="space-y-3">
              <Select
                label={t('settings.models.providerName')}
                required
                error={
                  !newBuiltinForm.provider && showBuiltinHint
                    ? t('settings.validation.required')
                    : undefined
                }
                value={newBuiltinForm.provider}
                onChange={(e) => setNewBuiltinForm({ ...newBuiltinForm, provider: e.target.value })}
                options={[
                  { value: '', label: `— ${t('settings.models.selectProvider')} —` },
                  ...Object.keys(builtinProviders)
                    .filter((p) => p !== 'custom' && !providerKeys[p])
                    .map((p) => ({ value: p, label: p })),
                ]}
              />
              <Input
                label="API Key"
                type="password"
                required
                error={
                  !newBuiltinForm.apiKey.trim() && showBuiltinHint
                    ? t('settings.validation.required')
                    : undefined
                }
                value={newBuiltinForm.apiKey}
                onChange={(e) => setNewBuiltinForm({ ...newBuiltinForm, apiKey: e.target.value })}
              />
              <div>
                <label className="text-[13px] font-medium text-neutral-700 dark:text-neutral-300">
                  Base URL
                </label>
                <p
                  className="text-sm text-neutral-500 dark:text-neutral-400 mt-1.5 truncate"
                  title={
                    newBuiltinForm.provider
                      ? builtinProviders[newBuiltinForm.provider] || undefined
                      : undefined
                  }
                >
                  {newBuiltinForm.provider ? builtinProviders[newBuiltinForm.provider] || '—' : '—'}
                </p>
              </div>
            </div>
            {showBuiltinHint && (!newBuiltinForm.provider || !newBuiltinForm.apiKey.trim()) && (
              <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                {t('common.missingRequired', {
                  fields: [
                    !newBuiltinForm.provider ? t('settings.models.providerName') : null,
                    !newBuiltinForm.apiKey.trim() ? 'API Key' : null,
                  ]
                    .filter(Boolean)
                    .join(listSeparator),
                })}
              </p>
            )}
            <div className="flex justify-end gap-2 mt-4">
              <button
                onClick={() => setShowBuiltinModal(false)}
                className="px-3 py-1.5 text-xs rounded border border-neutral-200 dark:border-neutral-800 text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => {
                  if (!newBuiltinForm.provider || !newBuiltinForm.apiKey.trim()) {
                    setShowBuiltinHint(true);
                    return;
                  }
                  addProviderKey();
                }}
                className="px-3 py-1.5 text-xs rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                {t('common.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Add Custom Provider Modal ── */}
      {showCustomModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          onClick={() => setShowCustomModal(false)}
        >
          <div
            className="bg-white dark:bg-neutral-900 rounded-lg border border-neutral-200 dark:border-neutral-800 shadow-xl mx-4 w-full max-w-[420px] p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                {t('settings.models.addProvider')}
              </h3>
              <button
                onClick={() => setShowCustomModal(false)}
                className="text-neutral-400 hover:text-neutral-600 dark:hover:text-neutral-300"
              >
                <X size={16} />
              </button>
            </div>
            <div className="space-y-3">
              <Input
                label={t('settings.models.providerName')}
                required
                error={
                  !newCustomForm.provider.trim() && showCustomHint
                    ? t('settings.validation.required')
                    : undefined
                }
                value={newCustomForm.provider}
                onChange={(e) => setNewCustomForm({ ...newCustomForm, provider: e.target.value })}
                placeholder="e.g. openrouter"
              />
              <Input
                label="API Key"
                type="password"
                required
                error={
                  !newCustomForm.apiKey.trim() && showCustomHint
                    ? t('settings.validation.required')
                    : undefined
                }
                value={newCustomForm.apiKey}
                onChange={(e) => setNewCustomForm({ ...newCustomForm, apiKey: e.target.value })}
              />
              <Input
                label="Base URL"
                required
                error={
                  !newCustomForm.baseUrl.trim() && showCustomHint
                    ? t('settings.validation.required')
                    : undefined
                }
                value={newCustomForm.baseUrl}
                onChange={(e) => setNewCustomForm({ ...newCustomForm, baseUrl: e.target.value })}
                placeholder="e.g. https://api.example.com/v1"
              />
            </div>
            {showCustomHint && (!newCustomForm.provider.trim() || !newCustomForm.apiKey.trim()) && (
              <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                {t('common.missingRequired', {
                  fields: [
                    !newCustomForm.provider.trim() ? t('settings.models.providerName') : null,
                    !newCustomForm.apiKey.trim() ? 'API Key' : null,
                  ]
                    .filter(Boolean)
                    .join(listSeparator),
                })}
              </p>
            )}
            <div className="flex justify-end gap-2 mt-4">
              <button
                onClick={() => setShowCustomModal(false)}
                className="px-3 py-1.5 text-xs rounded border border-neutral-200 dark:border-neutral-800 text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => {
                  if (
                    !newCustomForm.provider.trim() ||
                    !newCustomForm.apiKey.trim() ||
                    !newCustomForm.baseUrl.trim()
                  ) {
                    setShowCustomHint(true);
                    return;
                  }
                  addCustomProviderHandler();
                }}
                className="px-3 py-1.5 text-xs rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                {t('common.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Add/Copy Model Modal ── */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={t('settings.models.addModel')}
        size="lg"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setModalOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              onClick={() => {
                if (!modalModel?.id.trim()) {
                  setShowModelHint(true);
                  return;
                }
                handleModalSave();
              }}
            >
              {t('common.save')}
            </Button>
          </>
        }
      >
        {modalModel && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <ModelIdCombobox
                provider={customProviders[modalProviderIdx]?.provider || ''}
                label={t('settings.models.modelId')}
                required
                value={modalModel.id}
                onChange={(id) => setModalModel({ ...modalModel, id })}
                placeholder="e.g. gpt-4o"
              />
              <Input
                label={t('settings.models.modelName')}
                value={modalModel.name}
                onChange={(e) => setModalModel({ ...modalModel, name: e.target.value })}
                placeholder="e.g. GPT-4o"
              />
            </div>
            {showModelHint && !modalModel.id.trim() && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                {t('common.missingRequired', { fields: t('settings.models.modelId') })}
              </p>
            )}
            <div className="grid grid-cols-2 gap-3">
              <Select
                label={t('settings.models.modelApi')}
                value={modalModel.api}
                onChange={(e) => setModalModel({ ...modalModel, api: e.target.value })}
                options={[
                  'anthropic-messages',
                  'azure-openai-responses',
                  'bedrock-converse-stream',
                  'google-generative-ai',
                  'google-vertex',
                  'mistral-conversations',
                  'openai-codex-responses',
                  'openai-completions',
                  'openai-responses',
                ].map((api) => ({ value: api, label: api }))}
              />
              <div className="flex items-end gap-4">
                <div className="flex items-center gap-1.5 pb-[9px]">
                  <Toggle
                    checked={!!modalModel.reasoning}
                    onChange={(v) => setModalModel({ ...modalModel, reasoning: v })}
                  />
                  <span className="text-[11px] font-semibold text-neutral-600 dark:text-neutral-400">
                    {t('settings.models.modelReasoning')}
                  </span>
                </div>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Input
                label={t('settings.models.modelContextWindow')}
                type="number"
                value={modalModel.contextWindow ? String(modalModel.contextWindow) : ''}
                onChange={(e) =>
                  setModalModel({
                    ...modalModel,
                    contextWindow: e.target.value ? Number(e.target.value) : undefined,
                  })
                }
                placeholder="e.g. 128000"
              />
              <Input
                label={t('settings.models.modelMaxTokens')}
                type="number"
                value={modalModel.maxTokens ? String(modalModel.maxTokens) : ''}
                onChange={(e) =>
                  setModalModel({
                    ...modalModel,
                    maxTokens: e.target.value ? Number(e.target.value) : undefined,
                  })
                }
                placeholder="e.g. 16384"
              />
            </div>
            <div>
              <label className="text-[13px] font-medium text-neutral-700 dark:text-neutral-300 block mb-1.5">
                {t('settings.models.modelInput')}
              </label>
              <div className="flex items-center gap-4">
                {(['text', 'image', 'video'] as const).map((inputType) => (
                  <label
                    key={inputType}
                    className="flex items-center gap-1.5 cursor-pointer select-none"
                  >
                    <input
                      type="checkbox"
                      checked={(modalModel.input || []).includes(inputType)}
                      onChange={() => {
                        const current = modalModel.input || [];
                        const updated = current.includes(inputType)
                          ? current.filter((t) => t !== inputType)
                          : [...current, inputType];
                        setModalModel({ ...modalModel, input: updated });
                      }}
                      className="w-4 h-4 rounded border-neutral-300 dark:border-neutral-600 text-blue-600 focus-visible:ring-blue-500 cursor-pointer"
                    />
                    <span className="text-[13px] text-neutral-700 dark:text-neutral-300">
                      {inputType}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
