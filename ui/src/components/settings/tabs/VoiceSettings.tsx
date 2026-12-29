import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  Brain,
  MessageSquare,
  Mic,
  Settings2,
  SlidersHorizontal,
  Volume2,
  type LucideIcon,
} from 'lucide-react';
import { useConfigDirty, type SettingsTabHandle } from '../useConfigDirty';
import AccordionItem from '../../ui/AccordionItem';
import Input from '../../ui/Input';
import Select from '../../ui/Select';
import Toggle from '../../ui/Toggle';
import Spinner from '../../ui/Spinner';
import ModelRefInput from '../ModelRefInput';
import { useConfiguredProviders } from '../useConfiguredProviders';
import VoiceprintEnrollmentCard from '../../voice/VoiceprintEnrollmentCard';

interface VoiceSettingsProps {
  tabId?: string;
  registerHandle?: (tabId: string, handle: SettingsTabHandle | null) => void;
  onDirtyChange?: (tabId: string, dirty: boolean) => void;
}

type Cfg = Record<string, unknown>;

const asObj = (x: unknown): Cfg =>
  x && typeof x === 'object' && !Array.isArray(x) ? (x as Cfg) : {};

/**
 * Numeric voice paths. The form keeps number inputs as raw strings while
 * typing (so decimals and intermediate states edit smoothly); the global
 * numeric coercion in useConfigDirty does not know about voice fields, so this
 * tab converts them back to numbers once at save via `voiceTransformPayload`.
 * Otherwise values would be written to config.yaml as quoted strings
 * (`endpointSilenceMs: "800"`); zod coerces them on load, but the file should
 * keep real YAML numbers.
 */
const VOICE_NUMERIC_PATHS = new Set<string>([
  'voice.endpointSilenceMs',
  'voice.minSpeechMs',
  'voice.uplinkPrerollMs',
  'voice.maxUtteranceMs',
  'voice.pttMaxUtteranceMs',
  'voice.idleTimeoutSec',
  'voice.maxCallSeconds',
  'voice.reconnectGraceMs',
  'voice.vad.threshold',
  'voice.vad.exitThreshold',
  'voice.vad.minSpeechMs',
  'voice.vad.endpointSilenceMs',
  'voice.vad.prerollMs',
  'voice.vad.bargeInThreshold',
  'voice.vad.bargeInMinSpeechMs',
  'voice.vad.maxSpeechMs',
  'voice.turnDetection.maxEndpointSilenceMs',
  'voice.turnDetection.minSpeechChars',
  'voice.turnDetection.minSpeechWords',
  'voice.turnDetection.interruptionMinDurationMs',
  'voice.turnDetection.interruptionMinChars',
  'voice.turnDetection.falseInterruptionTimeoutMs',
  'voice.turnDetection.evalSampleLimit',
  'voice.turnDetection.evalSampleMaxChars',
  'voice.isolation.strength',
  'voice.isolation.voiceprintVerifyWindowMs',
  'voice.isolation.diarize.timeoutMs',
  'voice.isolation.diarize.numSpeakers',
  'voice.isolation.quietBypassThresholdDbfs',
  'voice.isolation.quietBypassHangoverMs',
  'voice.rateLimit.maxConcurrentCalls',
  'voice.rateLimit.maxAttemptsPerIp',
  'voice.rateLimit.attemptWindowSec',
  'voice.rateLimit.maxCallsPerIp',
  'voice.rateLimit.callWindowSec',
  'voice.latency.speculativeDebounceMs',
  'voice.latency.speculativeMinChars',
  'voice.output.maxSpeakChars',
  'voice.output.firstClauseMaxChars',
  'voice.output.filler.firstDelayMs',
  'voice.output.filler.retryDelayMs',
  'voice.output.filler.progressIntervalMs',
  'voice.output.filler.maxPerTurn',
  'voice.dialogue.microAck.maxDelayMs',
  'voice.dialogue.narration.minIntervalMs',
  'voice.dialogue.narration.maxPerTurn',
  'voice.dialogue.digest.maxSpeakChars',
  'voice.dialogue.digest.timeoutMs',
  'voice.tts.sampleRate',
  'voice.ttsFallback.sampleRate',
  'voice.tts.speed',
  'voice.ttsFallback.speed',
]);

function voiceTransformPayload(payload: Cfg): Cfg {
  const out: Cfg = {};
  for (const [path, value] of Object.entries(payload)) {
    if (VOICE_NUMERIC_PATHS.has(path) && typeof value === 'string' && value.trim() !== '') {
      const n = Number(value);
      out[path] = Number.isFinite(n) ? n : value;
    } else {
      out[path] = value;
    }
  }
  return out;
}

const SUBTABS: Array<{ id: string; key: string; icon: LucideIcon }> = [
  { id: 'general', key: 'tabs.general', icon: SlidersHorizontal },
  { id: 'stt', key: 'tabs.stt', icon: Mic },
  { id: 'tts', key: 'tabs.tts', icon: Volume2 },
  { id: 'vad', key: 'tabs.vad', icon: Activity },
  { id: 'dialogue', key: 'tabs.dialogue', icon: Brain },
  { id: 'output', key: 'tabs.output', icon: MessageSquare },
  { id: 'advanced', key: 'tabs.advanced', icon: Settings2 },
];

const REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto'];
const DIALOGUE_STYLE_IDS = ['conversational', 'concise', 'warm', 'formal'] as const;

export default function VoiceSettings({
  tabId = 'voice',
  registerHandle,
  onDirtyChange,
}: VoiceSettingsProps) {
  const { t } = useTranslation('common');
  const vt = (key: string) => t(`settings.voice.${key}`);

  const [sub, setSub] = useState<string>('general');

  const { config, loading, getField, setField } = useConfigDirty(
    tabId,
    registerHandle,
    onDirtyChange,
    // Voice providers read the live config on every call (`openCall`), so
    // threshold/key/model changes apply to the next call without a restart.
    undefined,
    undefined,
    voiceTransformPayload,
  );

  // Must run unconditionally before the loading/error early returns. The hook
  // tolerates `undefined` while the first config fetch is in flight.
  const { configuredProviders, extraProviders: extraProviderOptions } = useConfiguredProviders(
    config?.customProviders as Array<{ provider?: string }> | undefined,
  );

  if (loading) {
    return (
      <div className="flex justify-center py-8">
        <Spinner />
      </div>
    );
  }
  if (!config) {
    return <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('common.error')}</p>;
  }

  // ── Effective config sections (zod fills defaults on load) ──
  const voice = asObj(config.voice);
  const vad = asObj(voice.vad);
  const td = asObj(voice.turnDetection);
  const iso = asObj(voice.isolation);
  const diarize = asObj(iso.diarize);
  const dlg = asObj(voice.dialogue);
  const dlgWriter = asObj(dlg.writer);
  const dlgMicroAck = asObj(dlg.microAck);
  const dlgNarration = asObj(dlg.narration);
  const dlgDigest = asObj(dlg.digest);
  const rl = asObj(voice.rateLimit);
  const lat = asObj(voice.latency);
  const out = asObj(voice.output);
  const filler = asObj(out.filler);
  const kinds = asObj(filler.kinds);
  const stt = asObj(voice.stt);
  const sttFb = asObj(voice.sttFallback);
  const tts = asObj(voice.tts);
  const ttsFb = asObj(voice.ttsFallback);

  const resolved = (cur: unknown, def: unknown): unknown =>
    cur === undefined || cur === null ? def : cur;

  /** Dirty-first value for a leaf path. */
  const gv = (path: string, cur: unknown, def: unknown): unknown =>
    getField(path, resolved(cur, def));

  const hintCls = 'text-[11px] leading-relaxed text-neutral-400 dark:text-neutral-500';

  const num = (
    path: string,
    cur: unknown,
    def: number | string,
    label: string,
    hint?: string,
    step?: number,
  ) => (
    <div className="space-y-1">
      <Input
        type="number"
        step={step}
        label={label}
        value={String(gv(path, cur, def))}
        onChange={(e) => setField(path, e.target.value)}
      />
      {hint ? <p className={hintCls}>{hint}</p> : null}
    </div>
  );

  const txt = (
    path: string,
    cur: unknown,
    def: string,
    label: string,
    hint?: string,
    opts?: { password?: boolean; placeholder?: string; required?: boolean },
  ) => (
    <div className="space-y-1">
      <Input
        type={opts?.password ? 'password' : 'text'}
        label={label}
        placeholder={opts?.placeholder}
        required={opts?.required}
        value={String(gv(path, cur, def))}
        onChange={(e) => setField(path, e.target.value)}
      />
      {hint ? <p className={hintCls}>{hint}</p> : null}
    </div>
  );

  const sel = (
    path: string,
    cur: unknown,
    def: string,
    label: string,
    options: Array<{ value: string; label: string; disabled?: boolean }>,
    hint?: string,
    required?: boolean,
  ) => (
    <div className="space-y-1">
      <Select
        label={label}
        value={String(gv(path, cur, def))}
        options={options}
        required={required}
        onChange={(e) => setField(path, e.target.value)}
      />
      {hint ? <p className={hintCls}>{hint}</p> : null}
    </div>
  );

  const tog = (path: string, cur: unknown, def: boolean, label: string, hint?: string) => {
    const checked = Boolean(gv(path, cur, def));
    return (
      <div className="flex items-start justify-between gap-4 py-0.5">
        <div className="min-w-0 flex-1">
          <label className="text-[13px] font-medium text-neutral-700 dark:text-neutral-300">
            {label}
          </label>
          {hint ? <p className={`${hintCls} mt-0.5`}>{hint}</p> : null}
        </div>
        <Toggle checked={checked} onChange={(v) => setField(path, v)} />
      </div>
    );
  };

  const modelRef = (path: string, cur: unknown, def: string, label: string, hint?: string) => (
    <div className="space-y-1">
      <label className="text-[13px] font-medium text-neutral-700 dark:text-neutral-300">
        {label}
      </label>
      <ModelRefInput
        providerLabel={t('settings.models.provider')}
        modelLabel={t('settings.models.model')}
        configuredProviders={configuredProviders}
        extraProviders={extraProviderOptions}
        value={String(gv(path, cur, def))}
        onChange={(v) => setField(path, v)}
      />
      {hint ? <p className={hintCls}>{hint}</p> : null}
    </div>
  );

  const grid = (children: ReactNode) => (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">{children}</div>
  );

  const opt = (value: string, label: string, disabled?: boolean) => ({ value, label, disabled });

  // ── Provider-aware STT/TTS sections ───────────────────────────────────────
  // The voice factory (src/media-providers) registers cloud adapters
  // (dashscope/qwen) and the on-device sherpa-local sidecar. The local adapter
  // needs no API key / region / wss endpoint — only the sidecar HTTP URL — and
  // has its own tuning (partialMode, numeric speaker id/speed). A configured
  // provider id not in the known list is appended so its dropdown never renders
  // blank (e.g. qwen-realtime, mock).
  const PROVIDER_IDS = ['dashscope', 'qwen', 'sherpa-local'];
  const providerOptions = (current: string) => {
    const opts = PROVIDER_IDS.map((id) => opt(id, id));
    if (current && !opts.some((o) => o.value === current)) {
      opts.push(opt(current, current));
    }
    return opts;
  };

  const renderSttSection = (prefix: string, sec: Cfg, isFallback: boolean) => {
    const provider = String(gv(`${prefix}.provider`, sec.provider, '') || '');
    const local = provider === 'sherpa-local';
    return (
      <div className="space-y-4">
        {isFallback ? <p className={hintCls}>{vt('stt.fallbackHint')}</p> : null}
        {sel(
          `${prefix}.provider`,
          sec.provider,
          '',
          vt('stt.provider'),
          providerOptions(provider),
          undefined,
          true,
        )}
        {provider ? (
          <>
            {grid(
              <>
                {txt(
                  `${prefix}.model`,
                  sec.model,
                  '',
                  vt('stt.model'),
                  local ? vt('stt.modelLocalHint') : undefined,
                  { required: !local },
                )}
                {txt(`${prefix}.language`, sec.language, '', vt('stt.language'))}
                {!local && txt(`${prefix}.region`, sec.region, '', vt('stt.region'))}
                {local &&
                  sel(
                    `${prefix}.partialMode`,
                    sec.partialMode,
                    'none',
                    vt('stt.partialMode'),
                    [opt('none', 'none'), opt('prefix', 'prefix'), opt('stream', 'stream')],
                    vt('stt.partialModeHint'),
                  )}
              </>,
            )}
            {txt(
              `${prefix}.baseUrl`,
              sec.baseUrl,
              '',
              local ? vt('stt.localBaseUrl') : vt('stt.baseUrl'),
              local ? vt('stt.localBaseUrlHint') : undefined,
              {
                required: !local,
                placeholder: local ? 'http://127.0.0.1:8788' : 'wss://...',
              },
            )}
            {!local &&
              txt(`${prefix}.apiKey`, sec.apiKey, '', vt('stt.apiKey'), vt('stt.apiKeyHint'), {
                password: true,
                required: true,
              })}
          </>
        ) : null}
      </div>
    );
  };

  const renderTtsSection = (prefix: string, sec: Cfg, isFallback: boolean) => {
    const provider = String(gv(`${prefix}.provider`, sec.provider, '') || '');
    const local = provider === 'sherpa-local';
    return (
      <div className="space-y-4">
        {isFallback ? <p className={hintCls}>{vt('tts.fallbackHint')}</p> : null}
        {sel(
          `${prefix}.provider`,
          sec.provider,
          '',
          vt('tts.provider'),
          providerOptions(provider),
          undefined,
          true,
        )}
        {provider ? (
          <>
            {grid(
              <>
                {txt(
                  `${prefix}.model`,
                  sec.model,
                  '',
                  vt('tts.model'),
                  local ? vt('tts.modelLocalHint') : undefined,
                  { required: !local },
                )}
                {!local &&
                  txt(`${prefix}.voice`, sec.voice, '', vt('tts.voice'), undefined, {
                    required: true,
                  })}
                {local && txt(`${prefix}.voice`, sec.voice, '', vt('tts.sid'), vt('tts.sidHint'))}
                {!local && txt(`${prefix}.region`, sec.region, '', vt('tts.region'))}
                {!local &&
                  txt(`${prefix}.languageType`, sec.languageType, '', vt('tts.languageType'))}
                {num(`${prefix}.sampleRate`, sec.sampleRate, 24000, vt('tts.sampleRate'))}
                {local &&
                  num(`${prefix}.speed`, sec.speed, 1, vt('tts.speed'), vt('tts.speedHint'), 0.1)}
              </>,
            )}
            {txt(
              `${prefix}.baseUrl`,
              sec.baseUrl,
              '',
              local ? vt('tts.localBaseUrl') : vt('tts.baseUrl'),
              local ? vt('tts.localBaseUrlHint') : undefined,
              {
                required: !local,
                placeholder: local ? 'http://127.0.0.1:8788' : 'wss://...',
              },
            )}
            {!local &&
              txt(`${prefix}.apiKey`, sec.apiKey, '', vt('tts.apiKey'), vt('tts.apiKeyHint'), {
                password: true,
                required: true,
              })}
          </>
        ) : null}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Master switch + intro */}
      <div className="rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-4 py-3 space-y-2">
        <div className="flex items-center justify-between gap-4">
          <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {vt('title')}
          </h3>
          <Toggle
            checked={Boolean(gv('voice.enabled', voice.enabled, false))}
            onChange={(v) => setField('voice.enabled', v)}
            ariaLabel={vt('general.enabled')}
          />
        </div>
        <p className={hintCls}>{vt('intro')}</p>
      </div>

      {/* Sub-tab bar — segmented control. Phones use a compact 3-column grid
          (7 tabs → 3 rows); sm+ wraps instead of clipping if labels run long. */}
      <div
        className="grid grid-cols-3 gap-0.5 rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-800 sm:flex sm:flex-wrap sm:gap-1 sm:p-1"
        role="tablist"
      >
        {SUBTABS.map((tb) => {
          const Icon = tb.icon;
          const active = sub === tb.id;
          const label = vt(tb.key);
          return (
            <button
              key={tb.id}
              type="button"
              role="tab"
              aria-selected={active}
              title={label}
              onClick={() => setSub(tb.id)}
              className={`flex min-w-0 items-center justify-center gap-1 rounded-md px-2 py-2 text-[13px] transition-all sm:shrink-0 sm:px-2.5 ${
                active
                  ? 'bg-white dark:bg-neutral-700 text-neutral-900 dark:text-neutral-100 shadow-sm font-medium'
                  : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
              }`}
            >
              <Icon size={14} strokeWidth={1.75} className="hidden shrink-0 sm:block" />
              <span className="truncate">{label}</span>
            </button>
          );
        })}
      </div>

      {/* ── 通用 ── */}
      {sub === 'general' && (
        <div className="space-y-3">
          <AccordionItem title={vt('groups.basic')} defaultOpen>
            <div className="space-y-4">
              {sel(
                'voice.mode',
                voice.mode,
                'cascade',
                vt('general.mode'),
                [opt('cascade', vt('general.modeCascade'))],
                vt('general.modeHint'),
              )}
              {txt(
                'voice.language',
                voice.language,
                'zh-CN',
                vt('general.language'),
                vt('general.languageHint'),
              )}
              {modelRef(
                'voice.voiceModelRef',
                voice.voiceModelRef,
                '',
                vt('general.voiceModelRef'),
                vt('general.voiceModelRefHint'),
              )}
              {sel(
                'voice.reasoningLevel',
                voice.reasoningLevel,
                'low',
                vt('general.reasoningLevel'),
                REASONING_LEVELS.map((l) => opt(l, l)),
                vt('general.reasoningLevelHint'),
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.uplink')}>
            <div className="space-y-4">
              {sel(
                'voice.uplinkMode',
                voice.uplinkMode,
                'continuous',
                vt('general.uplinkMode'),
                [
                  opt('continuous', vt('general.uplinkContinuous')),
                  opt('gated', vt('general.uplinkGated')),
                ],
                vt('general.uplinkModeHint'),
              )}
              {grid(
                <>
                  {num(
                    'voice.endpointSilenceMs',
                    voice.endpointSilenceMs,
                    500,
                    vt('general.endpointSilenceMs'),
                    vt('general.endpointSilenceMsHint'),
                  )}
                  {num(
                    'voice.minSpeechMs',
                    voice.minSpeechMs,
                    200,
                    vt('general.minSpeechMs'),
                    vt('general.minSpeechMsHint'),
                  )}
                  {num(
                    'voice.uplinkPrerollMs',
                    voice.uplinkPrerollMs,
                    320,
                    vt('general.uplinkPrerollMs'),
                    vt('general.uplinkPrerollMsHint'),
                  )}
                </>,
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.session')}>
            <div className="space-y-4">
              {grid(
                <>
                  {num(
                    'voice.maxUtteranceMs',
                    voice.maxUtteranceMs,
                    60000,
                    vt('general.maxUtteranceMs'),
                  )}
                  {num(
                    'voice.pttMaxUtteranceMs',
                    voice.pttMaxUtteranceMs,
                    1800000,
                    vt('general.pttMaxUtteranceMs'),
                    vt('general.pttMaxUtteranceMsHint'),
                  )}
                  {num(
                    'voice.idleTimeoutSec',
                    voice.idleTimeoutSec,
                    120,
                    vt('general.idleTimeoutSec'),
                  )}
                  {num(
                    'voice.maxCallSeconds',
                    voice.maxCallSeconds,
                    1800,
                    vt('general.maxCallSeconds'),
                  )}
                  {num(
                    'voice.reconnectGraceMs',
                    voice.reconnectGraceMs,
                    20000,
                    vt('general.reconnectGraceMs'),
                    vt('general.reconnectGraceMsHint'),
                  )}
                </>,
              )}
              {sel(
                'voice.onHangup',
                voice.onHangup,
                'continue',
                vt('general.onHangup'),
                [
                  opt('continue', vt('general.onHangupContinue')),
                  opt('abort', vt('general.onHangupAbort')),
                ],
                vt('general.onHangupHint'),
              )}
            </div>
          </AccordionItem>
        </div>
      )}

      {/* ── 语音识别 STT ── */}
      {sub === 'stt' && (
        <div className="space-y-3">
          <AccordionItem title={vt('groups.sttPrimary')} defaultOpen>
            {renderSttSection('voice.stt', stt, false)}
          </AccordionItem>

          <AccordionItem title={vt('groups.sttFallback')}>
            {renderSttSection('voice.sttFallback', sttFb, true)}
          </AccordionItem>
        </div>
      )}

      {/* ── 语音合成 TTS ── */}
      {sub === 'tts' && (
        <div className="space-y-3">
          <AccordionItem title={vt('groups.ttsPrimary')} defaultOpen>
            {renderTtsSection('voice.tts', tts, false)}
          </AccordionItem>

          <AccordionItem title={vt('groups.ttsFallback')}>
            {renderTtsSection('voice.ttsFallback', ttsFb, true)}
          </AccordionItem>
        </div>
      )}

      {/* ── 监听与打断 ── */}
      {sub === 'vad' && (
        <div className="space-y-3">
          <AccordionItem title={vt('groups.vad')} defaultOpen>
            <div className="space-y-4">
              {grid(
                <>
                  {sel(
                    'voice.vad.location',
                    vad.location,
                    'server',
                    vt('vad.location'),
                    [
                      opt('server', vt('vad.locationServer')),
                      opt('client', vt('vad.locationClient')),
                    ],
                    vt('vad.locationHint'),
                  )}
                  {sel(
                    'voice.vad.provider',
                    vad.provider,
                    'silero',
                    vt('vad.provider'),
                    [opt('silero', 'silero')],
                    vt('vad.providerHint'),
                  )}
                  {txt('voice.vad.model', vad.model, 'silero_vad_v6.onnx', vt('vad.model'))}
                  {txt('voice.vad.modelPath', vad.modelPath, '', vt('vad.modelPath'))}
                </>,
              )}
              {grid(
                <>
                  {num(
                    'voice.vad.threshold',
                    vad.threshold,
                    0.5,
                    vt('vad.threshold'),
                    vt('vad.thresholdHint'),
                    0.05,
                  )}
                  {num(
                    'voice.vad.exitThreshold',
                    vad.exitThreshold,
                    0.35,
                    vt('vad.exitThreshold'),
                    vt('vad.exitThresholdHint'),
                    0.05,
                  )}
                  {num('voice.vad.minSpeechMs', vad.minSpeechMs, 120, vt('vad.minSpeechMs'))}
                  {num(
                    'voice.vad.endpointSilenceMs',
                    vad.endpointSilenceMs,
                    300,
                    vt('vad.endpointSilenceMs'),
                  )}
                  {num('voice.vad.prerollMs', vad.prerollMs, 320, vt('vad.prerollMs'))}
                  {num(
                    'voice.vad.bargeInThreshold',
                    vad.bargeInThreshold,
                    0.65,
                    vt('vad.bargeInThreshold'),
                    vt('vad.bargeInThresholdHint'),
                    0.05,
                  )}
                  {num(
                    'voice.vad.bargeInMinSpeechMs',
                    vad.bargeInMinSpeechMs,
                    350,
                    vt('vad.bargeInMinSpeechMs'),
                  )}
                  {num('voice.vad.maxSpeechMs', vad.maxSpeechMs, 60000, vt('vad.maxSpeechMs'))}
                </>,
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.turn')}>
            <div className="space-y-4">
              {tog(
                'voice.turnDetection.semantic',
                td.semantic,
                true,
                vt('turn.semantic'),
                vt('turn.semanticHint'),
              )}
              {num(
                'voice.turnDetection.maxEndpointSilenceMs',
                td.maxEndpointSilenceMs,
                1500,
                vt('turn.maxEndpointSilenceMs'),
                vt('turn.maxEndpointSilenceMsHint'),
              )}
              {grid(
                <>
                  {num(
                    'voice.turnDetection.minSpeechChars',
                    td.minSpeechChars,
                    2,
                    vt('turn.minSpeechChars'),
                  )}
                  {num(
                    'voice.turnDetection.minSpeechWords',
                    td.minSpeechWords,
                    1,
                    vt('turn.minSpeechWords'),
                  )}
                  {num(
                    'voice.turnDetection.interruptionMinDurationMs',
                    td.interruptionMinDurationMs,
                    350,
                    vt('turn.interruptionMinDurationMs'),
                  )}
                  {num(
                    'voice.turnDetection.interruptionMinChars',
                    td.interruptionMinChars,
                    2,
                    vt('turn.interruptionMinChars'),
                  )}
                  {num(
                    'voice.turnDetection.falseInterruptionTimeoutMs',
                    td.falseInterruptionTimeoutMs,
                    1200,
                    vt('turn.falseInterruptionTimeoutMs'),
                  )}
                </>,
              )}
              {tog(
                'voice.turnDetection.adaptiveInterruption',
                td.adaptiveInterruption,
                false,
                vt('turn.adaptive'),
                vt('turn.adaptiveHint'),
              )}
              {tog(
                'voice.turnDetection.evalSamplesEnabled',
                td.evalSamplesEnabled,
                false,
                vt('turn.evalEnabled'),
                vt('turn.evalEnabledHint'),
              )}
              {grid(
                <>
                  {num(
                    'voice.turnDetection.evalSampleLimit',
                    td.evalSampleLimit,
                    200,
                    vt('turn.evalLimit'),
                  )}
                  {num(
                    'voice.turnDetection.evalSampleMaxChars',
                    td.evalSampleMaxChars,
                    240,
                    vt('turn.evalMaxChars'),
                  )}
                </>,
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.isolation')}>
            <div className="space-y-4">
              {tog(
                'voice.isolation.enabled',
                iso.enabled,
                false,
                vt('isolation.enabled'),
                vt('isolation.enabledHint'),
              )}
              {grid(
                <>
                  {sel(
                    'voice.isolation.provider',
                    iso.provider,
                    'alkove',
                    vt('isolation.provider'),
                    [opt('alkove', 'alkove')],
                  )}
                  {sel(
                    'voice.isolation.location',
                    iso.location,
                    'server',
                    vt('isolation.location'),
                    [
                      opt('server', vt('isolation.locationServer')),
                      opt('client', vt('isolation.locationClient'), true),
                    ],
                    vt('isolation.locationHint'),
                  )}
                  {num(
                    'voice.isolation.strength',
                    iso.strength,
                    0.5,
                    vt('isolation.strength'),
                    vt('isolation.strengthHint'),
                    0.05,
                  )}
                  {num(
                    'voice.isolation.quietBypassThresholdDbfs',
                    iso.quietBypassThresholdDbfs,
                    -55,
                    vt('isolation.quietBypassDbfs'),
                    vt('isolation.quietBypassDbfsHint'),
                  )}
                  {num(
                    'voice.isolation.quietBypassHangoverMs',
                    iso.quietBypassHangoverMs,
                    400,
                    vt('isolation.quietBypassHangoverMs'),
                  )}
                </>,
              )}
              {tog(
                'voice.isolation.whispers',
                iso.whispers,
                true,
                vt('isolation.whispers'),
                vt('isolation.whispersHint'),
              )}
              {tog(
                'voice.isolation.quietBypass',
                iso.quietBypass,
                true,
                vt('isolation.quietBypass'),
                vt('isolation.quietBypassHint'),
              )}
              {tog(
                'voice.isolation.voiceprint',
                iso.voiceprint,
                false,
                vt('isolation.voiceprintEnabled'),
                vt('isolation.voiceprintEnabledHint'),
              )}
              {Boolean(gv('voice.isolation.voiceprint', iso.voiceprint, false)) ? (
                <>
                  {tog(
                    'voice.isolation.voiceprintVerify',
                    iso.voiceprintVerify,
                    true,
                    vt('isolation.voiceprintVerify'),
                    vt('isolation.voiceprintVerifyHint'),
                  )}
                  {sel(
                    'voice.isolation.voiceprintVerifyLevel',
                    iso.voiceprintVerifyLevel,
                    'balanced',
                    vt('isolation.voiceprintVerifyLevel'),
                    [
                      opt('lenient', 'lenient'),
                      opt('balanced', 'balanced'),
                      opt('strict', 'strict'),
                    ],
                    vt('isolation.voiceprintVerifyLevelHint'),
                  )}
                  {num(
                    'voice.isolation.voiceprintVerifyWindowMs',
                    iso.voiceprintVerifyWindowMs,
                    1000,
                    vt('isolation.voiceprintVerifyWindowMs'),
                    vt('isolation.voiceprintVerifyWindowMsHint'),
                  )}
                  {tog(
                    'voice.isolation.diarize.enabled',
                    diarize.enabled,
                    false,
                    vt('isolation.diarizeEnabled'),
                    vt('isolation.diarizeEnabledHint'),
                  )}
                  {Boolean(gv('voice.isolation.diarize.enabled', diarize.enabled, false)) ? (
                    <>
                      {txt(
                        'voice.isolation.diarize.baseUrl',
                        diarize.baseUrl,
                        'http://127.0.0.1:8788',
                        vt('isolation.diarizeBaseUrl'),
                        vt('isolation.diarizeBaseUrlHint'),
                      )}
                      {grid(
                        <>
                          {num(
                            'voice.isolation.diarize.timeoutMs',
                            diarize.timeoutMs,
                            2500,
                            vt('isolation.diarizeTimeoutMs'),
                            vt('isolation.diarizeTimeoutMsHint'),
                          )}
                          {num(
                            'voice.isolation.diarize.numSpeakers',
                            diarize.numSpeakers,
                            0,
                            vt('isolation.diarizeNumSpeakers'),
                            vt('isolation.diarizeNumSpeakersHint'),
                          )}
                        </>,
                      )}
                    </>
                  ) : null}
                  <div className="space-y-2">
                    <VoiceprintEnrollmentCard />
                    <VoiceprintEnrollmentCard kind="whisper" />
                  </div>
                </>
              ) : null}
            </div>
          </AccordionItem>
        </div>
      )}

      {/* ── 对话大脑 ── */}
      {sub === 'dialogue' && (
        <div className="space-y-3">
          <AccordionItem title={vt('groups.dialogue')} defaultOpen>
            <div className="space-y-4">
              {tog(
                'voice.dialogue.enabled',
                dlg.enabled,
                true,
                vt('dialogue.enabled'),
                vt('dialogue.enabledHint'),
              )}
              {modelRef(
                'voice.dialogue.modelRef',
                dlg.modelRef,
                '',
                vt('dialogue.modelRef'),
                vt('dialogue.modelRefHint'),
              )}
              {sel(
                'voice.dialogue.style',
                dlg.style,
                'conversational',
                vt('dialogue.style'),
                DIALOGUE_STYLE_IDS.map((id) => opt(id, vt(`dialogue.styleOptions.${id}`))),
                vt('dialogue.styleHint'),
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.dialogueWriter')}>
            <div className="space-y-4">
              {tog(
                'voice.dialogue.writer.enabled',
                dlgWriter.enabled,
                true,
                vt('dialogue.writerEnabled'),
                vt('dialogue.writerEnabledHint'),
              )}
              {modelRef(
                'voice.dialogue.writer.modelRef',
                dlgWriter.modelRef,
                '',
                vt('dialogue.writerModelRef'),
                vt('dialogue.writerModelRefHint'),
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.dialogueMicroAck')}>
            <div className="space-y-4">
              {tog(
                'voice.dialogue.microAck.enabled',
                dlgMicroAck.enabled,
                true,
                vt('dialogue.microAckEnabled'),
                vt('dialogue.microAckEnabledHint'),
              )}
              {num(
                'voice.dialogue.microAck.maxDelayMs',
                dlgMicroAck.maxDelayMs,
                400,
                vt('dialogue.microAckMaxDelayMs'),
                vt('dialogue.microAckMaxDelayMsHint'),
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.dialogueNarration')}>
            <div className="space-y-4">
              {tog(
                'voice.dialogue.narration.enabled',
                dlgNarration.enabled,
                true,
                vt('dialogue.narrationEnabled'),
                vt('dialogue.narrationEnabledHint'),
              )}
              {grid(
                <>
                  {num(
                    'voice.dialogue.narration.minIntervalMs',
                    dlgNarration.minIntervalMs,
                    5000,
                    vt('dialogue.narrationMinIntervalMs'),
                    vt('dialogue.narrationMinIntervalMsHint'),
                  )}
                  {num(
                    'voice.dialogue.narration.maxPerTurn',
                    dlgNarration.maxPerTurn,
                    6,
                    vt('dialogue.narrationMaxPerTurn'),
                    vt('dialogue.narrationMaxPerTurnHint'),
                  )}
                </>,
              )}
              {tog(
                'voice.dialogue.narration.requireGrounding',
                dlgNarration.requireGrounding,
                true,
                vt('dialogue.narrationRequireGrounding'),
                vt('dialogue.narrationRequireGroundingHint'),
              )}
              {tog(
                'voice.dialogue.narration.allowPrediction',
                dlgNarration.allowPrediction,
                false,
                vt('dialogue.narrationAllowPrediction'),
                vt('dialogue.narrationAllowPredictionHint'),
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.dialogueDigest')}>
            <div className="space-y-4">
              {tog(
                'voice.dialogue.digest.requireSpoken',
                dlgDigest.requireSpoken,
                true,
                vt('dialogue.digestRequireSpoken'),
                vt('dialogue.digestRequireSpokenHint'),
              )}
              {grid(
                <>
                  {num(
                    'voice.dialogue.digest.maxSpeakChars',
                    dlgDigest.maxSpeakChars,
                    400,
                    vt('dialogue.digestMaxSpeakChars'),
                    vt('dialogue.digestMaxSpeakCharsHint'),
                  )}
                  {num(
                    'voice.dialogue.digest.timeoutMs',
                    dlgDigest.timeoutMs,
                    10000,
                    vt('dialogue.digestTimeoutMs'),
                    vt('dialogue.digestTimeoutMsHint'),
                  )}
                </>,
              )}
            </div>
          </AccordionItem>
        </div>
      )}

      {/* ── 回复与填充 ── */}
      {sub === 'output' && (
        <div className="space-y-3">
          <AccordionItem title={vt('groups.reply')} defaultOpen>
            <div className="space-y-4">
              {grid(
                <>
                  {num(
                    'voice.output.maxSpeakChars',
                    out.maxSpeakChars,
                    400,
                    vt('output.maxSpeakChars'),
                  )}
                  {num(
                    'voice.output.firstClauseMaxChars',
                    out.firstClauseMaxChars,
                    '',
                    vt('output.firstClauseMaxChars'),
                    vt('output.firstClauseMaxCharsHint'),
                  )}
                </>,
              )}
              {sel(
                'voice.output.answerQuestionsByVoice',
                out.answerQuestionsByVoice,
                'options',
                vt('output.answerByVoice'),
                [
                  opt('options', vt('output.ansOptions')),
                  opt('all', vt('output.ansAll')),
                  opt('off', vt('output.ansOff')),
                ],
                vt('output.answerByVoiceHint'),
              )}
              {tog(
                'voice.output.speakQuestions',
                out.speakQuestions,
                true,
                vt('output.speakQuestions'),
              )}
              {tog(
                'voice.output.speakApprovalNotice',
                out.speakApprovalNotice,
                true,
                vt('output.speakApproval'),
              )}
              {tog(
                'voice.output.voiceApproval',
                out.voiceApproval,
                false,
                vt('output.voiceApproval'),
                vt('output.voiceApprovalHint'),
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.filler')}>
            <div className="space-y-4">
              {tog('voice.output.filler.enabled', filler.enabled, true, vt('filler.enabled'))}
              {grid(
                <>
                  {num(
                    'voice.output.filler.firstDelayMs',
                    filler.firstDelayMs,
                    500,
                    vt('filler.firstDelayMs'),
                  )}
                  {num(
                    'voice.output.filler.retryDelayMs',
                    filler.retryDelayMs,
                    1500,
                    vt('filler.retryDelayMs'),
                  )}
                  {num(
                    'voice.output.filler.progressIntervalMs',
                    filler.progressIntervalMs,
                    12000,
                    vt('filler.progressIntervalMs'),
                  )}
                  {num(
                    'voice.output.filler.maxPerTurn',
                    filler.maxPerTurn,
                    3,
                    vt('filler.maxPerTurn'),
                  )}
                </>,
              )}
              <div className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-neutral-500 dark:text-neutral-400">
                  {vt('filler.kindsTitle')}
                </h4>
                {grid(
                  <>
                    {tog(
                      'voice.output.filler.kinds.thinking',
                      kinds.thinking,
                      true,
                      vt('filler.kindThinking'),
                    )}
                    {tog('voice.output.filler.kinds.tool', kinds.tool, true, vt('filler.kindTool'))}
                    {tog(
                      'voice.output.filler.kinds.progress',
                      kinds.progress,
                      true,
                      vt('filler.kindProgress'),
                    )}
                    {tog(
                      'voice.output.filler.kinds.retry',
                      kinds.retry,
                      true,
                      vt('filler.kindRetry'),
                    )}
                  </>,
                )}
              </div>
            </div>
          </AccordionItem>
        </div>
      )}

      {/* ── 高级 ── */}
      {sub === 'advanced' && (
        <div className="space-y-3">
          <AccordionItem title={vt('groups.latency')} defaultOpen>
            <div className="space-y-4">
              {tog(
                'voice.latency.prewarmRuntime',
                lat.prewarmRuntime,
                true,
                vt('latency.prewarmRuntime'),
                vt('latency.prewarmRuntimeHint'),
              )}
              {tog(
                'voice.latency.prefetchOnPartial',
                lat.prefetchOnPartial,
                true,
                vt('latency.prefetchOnPartial'),
              )}
              {tog(
                'voice.latency.prewarmFillers',
                lat.prewarmFillers,
                true,
                vt('latency.prewarmFillers'),
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.speculative')}>
            <div className="space-y-4">
              {tog(
                'voice.latency.speculativeTurn',
                lat.speculativeTurn,
                false,
                vt('latency.speculative'),
                vt('latency.speculativeHint'),
              )}
              {grid(
                <>
                  {num(
                    'voice.latency.speculativeDebounceMs',
                    lat.speculativeDebounceMs,
                    500,
                    vt('latency.specDebounceMs'),
                  )}
                  {num(
                    'voice.latency.speculativeMinChars',
                    lat.speculativeMinChars,
                    5,
                    vt('latency.specMinChars'),
                  )}
                </>,
              )}
            </div>
          </AccordionItem>

          <AccordionItem title={vt('groups.rateLimit')}>
            <div className="space-y-4">
              {grid(
                <>
                  {num(
                    'voice.rateLimit.maxConcurrentCalls',
                    rl.maxConcurrentCalls,
                    8,
                    vt('rateLimit.maxConcurrent'),
                  )}
                  {num(
                    'voice.rateLimit.maxAttemptsPerIp',
                    rl.maxAttemptsPerIp,
                    30,
                    vt('rateLimit.maxAttemptsPerIp'),
                  )}
                  {num(
                    'voice.rateLimit.attemptWindowSec',
                    rl.attemptWindowSec,
                    60,
                    vt('rateLimit.attemptWindowSec'),
                  )}
                  {num(
                    'voice.rateLimit.maxCallsPerIp',
                    rl.maxCallsPerIp,
                    20,
                    vt('rateLimit.maxCallsPerIp'),
                  )}
                  {num(
                    'voice.rateLimit.callWindowSec',
                    rl.callWindowSec,
                    600,
                    vt('rateLimit.callWindowSec'),
                  )}
                </>,
              )}
            </div>
          </AccordionItem>
        </div>
      )}
    </div>
  );
}
