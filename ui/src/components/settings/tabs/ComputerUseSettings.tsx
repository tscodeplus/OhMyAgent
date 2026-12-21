import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useConfigDirty, type SettingsTabHandle } from '../useConfigDirty';
import Input from '../../ui/Input';
import Select from '../../ui/Select';
import Toggle from '../../ui/Toggle';
import Spinner from '../../ui/Spinner';
import type { RequiredFieldRule } from '../requiredFields';

interface ComputerUseSettingsProps {
  tabId?: string;
  registerHandle?: (tabId: string, handle: SettingsTabHandle | null) => void;
  onDirtyChange?: (tabId: string, dirty: boolean) => void;
}

type DeviceProvider = 'node' | 'windows-helper' | 'ssh' | 'local';

/**
 * One machine as the editor sees it. The gateway selects a device and the
 * provider decides how to reach it, so the form edits both on the same card.
 * There is no gateway-wide provider setting anymore.
 */
interface DeviceDraft {
  id: string;
  platform: string;
  provider: DeviceProvider;
  label: string;
  aliases: string;
  allowedApps: string;
  enabled: boolean;
  url: string;
  token: string;
  host: string;
  user: string;
  port: string;
  keyPath: string;
  jumpHost: string;
  display: string;
  hostKeyChecking: 'accept-new' | 'strict';
  knownHostsPath: string;
  /** Windows user-activity guard overrides (empty = inherit the global value). */
  userActiveWaitMs: string;
  userActiveMs: string;
  /** Fields the editor does not model (adb), preserved on save. */
  adb?: unknown;
}

const PROVIDERS: Array<{ value: DeviceProvider; label: string }> = [
  { value: 'node', label: 'Node (Android mimic)' },
  { value: 'windows-helper', label: 'Windows Helper (Session 1)' },
  { value: 'ssh', label: 'SSH (Linux / macOS)' },
  { value: 'local', label: 'Local (this gateway)' },
];

const PLATFORMS = ['android', 'windows', 'darwin', 'linux'];

/**
 * The transport that actually fits each platform: phones are reached through
 * the mimic node, Windows desktops through the Session-1 helper, and a
 * macOS/Linux machine runs the gateway locally. Picking a platform resets the
 * protocol to this; any other protocol stays one click away.
 */
const RECOMMENDED_PROVIDER: Record<string, DeviceProvider> = {
  android: 'node',
  windows: 'windows-helper',
  darwin: 'local',
  linux: 'local',
};

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    const text = asString(value);
    if (text !== '') return text;
  }
  return '';
}

function normalizePlatform(value: unknown): string {
  const platform = asString(value).trim().toLowerCase();
  if (platform === 'win32' || platform === 'win') return 'windows';
  if (platform === 'macos' || platform === 'osx' || platform === 'mac') return 'darwin';
  return platform || 'windows';
}

function normalizeProvider(value: unknown, raw: Record<string, unknown>): DeviceProvider {
  const provider = asString(value).trim().toLowerCase();
  if (
    provider === 'windows-helper' ||
    provider === 'windows_helper' ||
    provider === 'windows:helper'
  ) {
    return 'windows-helper';
  }
  if (provider === 'node' || provider === 'android') return 'node';
  if (provider === 'ssh') return 'ssh';
  if (provider === 'local') return 'local';

  if (raw.windows_helper || raw.windowsHelper) return 'windows-helper';
  if (raw.ssh) return 'ssh';
  if (raw.node) return 'node';
  const platform = normalizePlatform(raw.platform);
  if (platform === 'android') return 'node';
  if (platform === 'linux' || platform === 'darwin') return 'ssh';
  return 'windows-helper';
}

function parseList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function joinList(value: unknown): string {
  // A dirty draft keeps the comma-separated text exactly as typed; only the
  // saved config holds the parsed array.
  if (typeof value === 'string') return value;
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string').join(', ')
    : '';
}

function deviceFromConfig(id: string, value: unknown): DeviceDraft {
  const raw = asRecord(value);
  const node = asRecord(raw.node);
  const helper = asRecord(raw.windows_helper ?? raw.windowsHelper);
  const ssh = asRecord(raw.ssh);
  const provider = normalizeProvider(raw.provider, raw);
  const isNode = provider === 'node';
  const isHelper = provider === 'windows-helper';
  // No `|| '22'` here: the field is a draft while editing, and an emptied port
  // must stay empty (the loader applies the 22 default when the key is absent).
  const port = firstString(raw.port, ssh.port);

  return {
    id,
    platform: normalizePlatform(raw.platform),
    provider,
    label: asString(raw.label),
    aliases: joinList(raw.aliases),
    allowedApps: joinList(raw.allowed_apps ?? raw.allowedApps),
    enabled: raw.enabled !== false,
    url: firstString(raw.url, isNode ? node.url : isHelper ? helper.url : ''),
    token: firstString(raw.token, isNode ? node.token : isHelper ? helper.token : ''),
    host: firstString(raw.host, ssh.host),
    user: firstString(raw.user, ssh.user),
    port,
    keyPath: firstString(raw.key_path, raw.keyPath, ssh.key_path, ssh.keyPath),
    jumpHost: firstString(raw.jump_host, raw.jumpHost, ssh.jump_host, ssh.jumpHost),
    display: firstString(raw.display, ssh.display),
    hostKeyChecking:
      firstString(
        raw.host_key_checking,
        raw.hostKeyChecking,
        ssh.host_key_checking,
        ssh.hostKeyChecking,
      ) === 'strict'
        ? 'strict'
        : 'accept-new',
    knownHostsPath: firstString(
      raw.known_hosts_path,
      raw.knownHostsPath,
      ssh.known_hosts_path,
      ssh.knownHostsPath,
    ),
    userActiveWaitMs: firstString(raw.user_active_wait_ms, raw.userActiveWaitMs),
    userActiveMs: firstString(raw.user_active_ms, raw.userActiveMs),
    adb: raw.adb ?? node.adb,
  };
}

/**
 * Editor shape → the camelCase device config `jsConfigToYaml()` maps back to
 * snake_case. Only the fields of the selected provider are written, so
 * switching protocol does not leave a stale URL on an SSH device.
 */
function deviceToConfig(device: DeviceDraft): Record<string, unknown> {
  const config: Record<string, unknown> = {
    platform: device.platform,
    provider: device.provider,
    enabled: device.enabled,
  };
  if (device.label.trim()) config.label = device.label.trim();
  const aliases = parseList(device.aliases);
  if (aliases.length > 0) config.aliases = aliases;
  const allowedApps = parseList(device.allowedApps);
  if (allowedApps.length > 0) config.allowedApps = allowedApps;
  // Empty means "inherit": the key is omitted so the global fallback applies.
  const userActiveWaitMs = Number(device.userActiveWaitMs);
  if (device.userActiveWaitMs.trim() !== '' && Number.isFinite(userActiveWaitMs)) {
    config.userActiveWaitMs = userActiveWaitMs;
  }
  const userActiveMs = Number(device.userActiveMs);
  if (device.userActiveMs.trim() !== '' && Number.isFinite(userActiveMs)) {
    config.userActiveMs = userActiveMs;
  }
  if (device.adb !== undefined) config.adb = device.adb;

  switch (device.provider) {
    case 'node':
    case 'windows-helper':
      config.url = device.url.trim();
      if (device.token.trim()) config.token = device.token.trim();
      break;
    case 'ssh':
      config.host = device.host.trim();
      config.user = device.user.trim();
      // An empty port is omitted so the loader default (22) applies rather
      // than writing an invalid `port: ''`.
      if (device.port.trim() !== '') {
        const port = Number(device.port);
        if (Number.isFinite(port) && port > 0) config.port = port;
      }
      if (device.keyPath.trim()) config.keyPath = device.keyPath.trim();
      if (device.jumpHost.trim()) config.jumpHost = device.jumpHost.trim();
      if (device.display.trim()) config.display = device.display.trim();
      config.hostKeyChecking = device.hostKeyChecking;
      if (device.knownHostsPath.trim()) config.knownHostsPath = device.knownHostsPath.trim();
      break;
    case 'local':
      break;
  }
  return config;
}

/**
 * Editor drafts stay verbatim in the dirty state (a trailing space or a
 * half-typed number must never be normalised away mid-keystroke), so the
 * payload is converted to config shape once, here, right before it is PUT.
 */
function transformComputerUsePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out = { ...payload };
  const devices = out['computerUse.devices'];
  if (devices && typeof devices === 'object' && !Array.isArray(devices)) {
    const converted: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(devices as Record<string, DeviceDraft>)) {
      converted[id] = deviceToConfig(value);
    }
    out['computerUse.devices'] = converted;
  }
  // Raw text while typing; an empty or invalid value is dropped so the config
  // default applies instead of writing `''` (which the zod schema rejects).
  for (const path of ['computerUse.defaultMaxElements', 'computerUse.refTtlSeconds']) {
    if (!(path in out)) continue;
    const raw = asString(out[path]).trim();
    const parsed = Number(raw);
    if (raw !== '' && Number.isFinite(parsed) && parsed >= 1) out[path] = parsed;
    else delete out[path];
  }
  return out;
}

function blankDevice(id: string): DeviceDraft {
  return {
    id,
    platform: 'windows',
    provider: 'windows-helper',
    label: '',
    aliases: '',
    allowedApps: '',
    enabled: true,
    url: '',
    token: '',
    host: '',
    user: '',
    port: '22',
    keyPath: '',
    jumpHost: '',
    display: ':0',
    hostKeyChecking: 'accept-new',
    knownHostsPath: '',
    userActiveWaitMs: '',
    userActiveMs: '',
  };
}

export default function ComputerUseSettings({
  tabId = 'computer',
  registerHandle,
  onDirtyChange,
}: ComputerUseSettingsProps) {
  const { t } = useTranslation('common');
  // The device list is long and rarely edited: collapsed by default.
  const [devicesOpen, setDevicesOpen] = useState(false);

  // Device rules are derived from the draft list, which itself depends on the
  // hook's config. The hook evaluates this ref lazily at validation time.
  const requiredRulesRef = useRef<RequiredFieldRule[]>([]);
  const { config, loading, dirtyCount, getField, setField, requiredError } = useConfigDirty(
    tabId,
    registerHandle,
    onDirtyChange,
    undefined,
    () => requiredRulesRef.current,
    transformComputerUsePayload,
  );

  // Warn before leaving the page if there are unsaved changes
  useEffect(() => {
    if (dirtyCount === 0) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirtyCount]);

  if (loading)
    return (
      <div className="flex justify-center py-8">
        <Spinner />
      </div>
    );
  if (!config)
    return <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('common.error')}</p>;

  const cu = asRecord(config.computerUse);
  const enabled = getField('computerUse.enabled', !!cu.enabled) as boolean;

  // The dirty value (if any) is the whole devices block, so reading it first
  // keeps in-progress edits — including emptied fields — stable across renders.
  const storedDevices = getField<Record<string, unknown> | undefined>(
    'computerUse.devices',
    undefined,
  );
  const rawDevices = asRecord(storedDevices ?? cu.devices);
  const devices = Object.entries(rawDevices)
    .filter(([, value]) => typeof value === 'object' && value !== null)
    .map(([id, value]) => deviceFromConfig(id, value));
  const hasDevices = devices.length > 0;

  const commitDevices = (next: DeviceDraft[]) => {
    // Store the drafts, not the normalised config: `transformComputerUsePayload`
    // converts them on save. `deviceFromConfig` reads a draft back losslessly.
    const drafts: Record<string, DeviceDraft> = {};
    for (const device of next) drafts[device.id] = device;
    setField('computerUse.devices', drafts);
  };

  const patchDevice = (id: string, patch: Partial<DeviceDraft>) => {
    commitDevices(devices.map((device) => (device.id === id ? { ...device, ...patch } : device)));
  };

  const addDevice = () => {
    let index = devices.length + 1;
    while (devices.some((device) => device.id === `device-${index}`)) index += 1;
    commitDevices([...devices, blankDevice(`device-${index}`)]);
  };

  const removeDevice = (id: string) => {
    commitDevices(devices.filter((device) => device.id !== id));
    if (getField('computerUse.defaultDevice', asString(cu.defaultDevice)) === id) {
      setField('computerUse.defaultDevice', '');
    }
  };

  const renameDevice = (oldId: string, nextId: string) => {
    const id = nextId.trim().replace(/[^A-Za-z0-9_-]/g, '-');
    if (!id || id === oldId || devices.some((device) => device.id === id)) return;
    commitDevices(devices.map((device) => (device.id === oldId ? { ...device, id } : device)));
    if (getField('computerUse.defaultDevice', asString(cu.defaultDevice)) === oldId) {
      setField('computerUse.defaultDevice', id);
    }
  };

  const defaultDevice = getField('computerUse.defaultDevice', asString(cu.defaultDevice)) as string;
  const defaultOptions = [
    { value: '', label: t('settings.computer.defaultDeviceAuto') },
    ...devices.map((device) => ({
      value: device.id,
      label: device.label.trim() ? `${device.id} — ${device.label.trim()}` : device.id,
    })),
  ];
  if (defaultDevice && !defaultOptions.some((option) => option.value === defaultDevice)) {
    defaultOptions.push({ value: defaultDevice, label: defaultDevice });
  }

  // The local asString helper takes one argument; the require_approval default
  // for a missing/empty config value is applied with || at the call site. The
  // loader accepts allow_without_approval as an input alias, but the Select
  // only offers canonical values, so normalize stored aliases before render.
  const storedFocusFallbackPolicy = asString(cu.focusFallbackPolicy) || 'allow';
  const focusFallbackPolicy = getField(
    'computerUse.focusFallbackPolicy',
    storedFocusFallbackPolicy === 'allow_without_approval' ? 'allow' : storedFocusFallbackPolicy,
  ) as string;
  const witnessEnabled = getField(
    'computerUse.witnessEnabled',
    cu.witnessEnabled !== false,
  ) as boolean;
  const defaultMaxElements = String(
    getField('computerUse.defaultMaxElements', asString(cu.defaultMaxElements) || '100'),
  );
  const refTtlSeconds = String(
    getField('computerUse.refTtlSeconds', asString(cu.refTtlSeconds) || '900'),
  );

  const rules: RequiredFieldRule[] = [];
  if (enabled) {
    for (const device of devices) {
      if (!device.enabled) continue;
      const base = `computerUse.devices.${device.id}`;
      if (device.provider === 'node' || device.provider === 'windows-helper') {
        rules.push({ path: `${base}.url`, label: 'URL' });
      }
      if (device.provider === 'ssh') {
        rules.push({ path: `${base}.host`, label: 'Host' });
        rules.push({ path: `${base}.user`, label: 'User' });
      }
    }
  }
  requiredRulesRef.current = rules;

  return (
    <div className="space-y-6">
      <section>
        <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 mb-3">
          {t('settings.computer.title')}
        </h3>
        <div className="space-y-4 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4">
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium text-neutral-900 dark:text-neutral-100">
              {t('settings.computer.enabled')}
            </label>
            <Toggle checked={enabled} onChange={(v) => setField('computerUse.enabled', v)} />
          </div>
          {hasDevices && (
            <Select
              label={t('settings.computer.defaultDevice')}
              value={defaultDevice}
              onChange={(e) => setField('computerUse.defaultDevice', e.target.value)}
              options={defaultOptions}
            />
          )}
          <Select
            label={t('settings.computer.focusFallbackPolicy')}
            value={focusFallbackPolicy}
            onChange={(e) => setField('computerUse.focusFallbackPolicy', e.target.value)}
            options={[
              {
                value: 'require_approval',
                label: t('settings.computer.focusFallbackPolicyRequireApproval'),
              },
              {
                value: 'allow',
                label: t('settings.computer.focusFallbackPolicyAllow'),
              },
            ]}
          />
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.computer.focusFallbackPolicyHint')}
          </p>
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium text-neutral-900 dark:text-neutral-100">
              {t('settings.computer.witnessEnabled')}
            </label>
            <Toggle
              checked={witnessEnabled}
              onChange={(v) => setField('computerUse.witnessEnabled', v)}
            />
          </div>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.computer.witnessEnabledHint')}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <Input
                label={t('settings.computer.defaultMaxElements')}
                type="number"
                min={1}
                value={defaultMaxElements}
                onChange={(e) => setField('computerUse.defaultMaxElements', e.target.value)}
              />
              <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                {t('settings.computer.defaultMaxElementsHint')}
              </p>
            </div>
            <div>
              <Input
                label={t('settings.computer.refTtlSeconds')}
                type="number"
                min={1}
                value={refTtlSeconds}
                onChange={(e) => setField('computerUse.refTtlSeconds', e.target.value)}
              />
              <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                {t('settings.computer.refTtlSecondsHint')}
              </p>
            </div>
          </div>
        </div>
      </section>

      <section>
        <div className="mb-3 flex items-center justify-between">
          <button
            type="button"
            onClick={() => setDevicesOpen((open) => !open)}
            aria-expanded={devicesOpen}
            aria-controls="computer-use-devices"
            className="flex items-center gap-1.5 text-sm font-semibold text-neutral-900 dark:text-neutral-100"
          >
            <ChevronDownOrRight open={devicesOpen} />
            {t('settings.computer.devices')}
            {hasDevices && (
              <span className="text-xs font-normal text-neutral-500 dark:text-neutral-400">
                ({devices.length})
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setDevicesOpen(true);
              addDevice();
            }}
            className="px-3 py-1.5 text-xs font-medium rounded-md border border-neutral-300 dark:border-neutral-700 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-50 dark:hover:bg-neutral-800 transition-colors"
          >
            + {t('settings.computer.addDevice')}
          </button>
        </div>

        {devicesOpen && (
          <div id="computer-use-devices">
            <p className="mb-3 text-xs text-neutral-500 dark:text-neutral-400">
              {t('settings.computer.devicesHint')}
            </p>
            {!hasDevices ? (
              <p className="text-sm text-neutral-500 dark:text-neutral-400">
                {t('settings.computer.noDevices')}
              </p>
            ) : (
              <div className="space-y-4">
                {devices.map((device) => (
                  <DeviceCard
                    key={device.id}
                    device={device}
                    requiredError={requiredError}
                    onChange={(patch) => patchDevice(device.id, patch)}
                    onRename={(nextId) => renameDevice(device.id, nextId)}
                    onRemove={() => removeDevice(device.id)}
                  />
                ))}
              </div>
            )}
            <p className="mt-3 text-xs text-neutral-500 dark:text-neutral-400">
              {t('settings.computer.deviceRestartHint')}
            </p>
          </div>
        )}
      </section>
    </div>
  );
}

interface DeviceCardProps {
  device: DeviceDraft;
  requiredError: (path: string) => string | undefined;
  onChange: (patch: Partial<DeviceDraft>) => void;
  onRename: (nextId: string) => void;
  onRemove: () => void;
}

/** Folded chevron points right, expanded points down (lucide-react, like the
 *  other settings accordions). */
function ChevronDownOrRight({ open }: { open: boolean }) {
  return open ? <ChevronDown size={14} /> : <ChevronRight size={14} />;
}

function DeviceCard({ device, requiredError, onChange, onRename, onRemove }: DeviceCardProps) {
  const { t } = useTranslation('common');
  // Renaming rebuilds the devices object key, which remounts this card. Keep
  // the id in local state and commit it on blur so typing does not lose focus.
  const [idDraft, setIdDraft] = useState(device.id);
  useEffect(() => setIdDraft(device.id), [device.id]);
  // A device form is long: the header stays usable while the body is collapsed.
  const [open, setOpen] = useState(false);
  const bodyId = `computer-use-device-${device.id}`;
  // Windows, macOS and Linux providers all honor the user-activity guard
  const supportsUserActivity =
    device.platform === 'windows' || device.platform === 'darwin' || device.platform === 'linux';

  return (
    <div
      className={`rounded-lg border bg-white dark:bg-neutral-900 ${
        device.enabled
          ? 'border-neutral-200 dark:border-neutral-800'
          : 'border-dashed border-neutral-300 dark:border-neutral-700 opacity-70'
      }`}
    >
      <div className="flex flex-wrap items-end gap-3 border-b border-neutral-200 p-4 dark:border-neutral-800">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={t('settings.computer.toggleDevice')}
          className="mb-1.5 rounded-md p-1 text-neutral-500 transition-colors hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
        >
          <ChevronDownOrRight open={open} />
        </button>
        <div className="min-w-[10rem] flex-1">
          <Input
            label={t('settings.computer.deviceId')}
            value={idDraft}
            onChange={(e) => setIdDraft(e.target.value)}
            onBlur={() => onRename(idDraft)}
          />
        </div>
        <div className="min-w-[9rem]">
          <Select
            label={t('settings.computer.platform')}
            value={device.platform}
            onChange={(e) => {
              const platform = e.target.value;
              onChange({ platform, provider: RECOMMENDED_PROVIDER[platform] ?? device.provider });
            }}
            options={PLATFORMS.map((platform) => ({ value: platform, label: platform }))}
          />
        </div>
        <div className="flex items-center gap-2 pb-2.5">
          <Toggle
            checked={device.enabled}
            onChange={(checked) => onChange({ enabled: checked })}
            ariaLabel={t('settings.computer.enabledDevice')}
          />
          <span className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.computer.enabledDevice')}
          </span>
        </div>
        <button
          type="button"
          onClick={onRemove}
          className="mb-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors"
        >
          {t('settings.computer.removeDevice')}
        </button>
      </div>

      {open && (
        <div id={bodyId} className="space-y-4 p-4">
          <Select
            label={t('settings.computer.protocol')}
            value={device.provider}
            onChange={(e) => onChange({ provider: e.target.value as DeviceProvider })}
            options={PROVIDERS}
          />

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Input
              label={t('settings.computer.label')}
              value={device.label}
              placeholder="主力 Windows 台式机"
              onChange={(e) => onChange({ label: e.target.value })}
            />
            <Input
              label={t('settings.computer.aliases')}
              value={device.aliases}
              placeholder="desktop, 台式机, 电脑"
              onChange={(e) => onChange({ aliases: e.target.value })}
            />
          </div>

          <Input
            label={t('settings.computer.allowedApps')}
            value={device.allowedApps}
            placeholder="*"
            onChange={(e) => onChange({ allowedApps: e.target.value })}
          />

          {(device.provider === 'node' || device.provider === 'windows-helper') && (
            <>
              <Input
                label="URL"
                required
                error={requiredError(`computerUse.devices.${device.id}.url`)}
                value={device.url}
                placeholder="http://192.168.1.203:8765"
                onChange={(e) => onChange({ url: e.target.value })}
              />
              <div>
                <Input
                  label={t('settings.computer.token')}
                  type="password"
                  value={device.token}
                  placeholder="${CUA_HELPER_TOKEN}"
                  onChange={(e) => onChange({ token: e.target.value })}
                />
                <p className="mt-1.5 text-xs text-neutral-500 dark:text-neutral-400">
                  {t('settings.computer.deviceTokenHint')}
                </p>
              </div>
            </>
          )}

          {device.provider === 'ssh' && (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Input
                  label="Host"
                  required
                  error={requiredError(`computerUse.devices.${device.id}.host`)}
                  value={device.host}
                  onChange={(e) => onChange({ host: e.target.value })}
                />
                <Input
                  label="User"
                  required
                  error={requiredError(`computerUse.devices.${device.id}.user`)}
                  value={device.user}
                  onChange={(e) => onChange({ user: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Input
                  label="Port"
                  type="number"
                  placeholder="22"
                  value={device.port}
                  onChange={(e) => onChange({ port: e.target.value })}
                />
                <Input
                  label="Key Path"
                  value={device.keyPath}
                  placeholder="~/.ssh/id_ed25519"
                  onChange={(e) => onChange({ keyPath: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Input
                  label="Jump Host"
                  value={device.jumpHost}
                  onChange={(e) => onChange({ jumpHost: e.target.value })}
                />
                <Input
                  label={t('settings.computer.display')}
                  value={device.display}
                  placeholder=":0"
                  onChange={(e) => onChange({ display: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Select
                  label={t('settings.computer.hostKeyChecking')}
                  value={device.hostKeyChecking}
                  onChange={(e) =>
                    onChange({ hostKeyChecking: e.target.value as 'accept-new' | 'strict' })
                  }
                  options={[
                    { value: 'accept-new', label: 'accept-new' },
                    { value: 'strict', label: 'strict' },
                  ]}
                />
                <Input
                  label={t('settings.computer.knownHostsPath')}
                  value={device.knownHostsPath}
                  onChange={(e) => onChange({ knownHostsPath: e.target.value })}
                />
              </div>
            </>
          )}

          {device.provider === 'local' && (
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {t('settings.computer.localProviderHint')}
            </p>
          )}

          {supportsUserActivity && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <Input
                  label={t('settings.computer.userActiveWaitMs')}
                  type="number"
                  min={0}
                  placeholder="2000"
                  value={device.userActiveWaitMs}
                  onChange={(e) => onChange({ userActiveWaitMs: e.target.value })}
                />
                <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                  {t('settings.computer.userActiveWaitMsHint')}
                </p>
              </div>
              <div>
                <Input
                  label={t('settings.computer.userActiveMs')}
                  type="number"
                  min={0}
                  placeholder="3000"
                  value={device.userActiveMs}
                  onChange={(e) => onChange({ userActiveMs: e.target.value })}
                />
                <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                  {t('settings.computer.userActiveMsHint')}
                </p>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
