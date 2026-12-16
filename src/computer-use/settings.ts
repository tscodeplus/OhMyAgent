// src/computer-use/settings.ts
//
// Computer Use configuration — reads from config.yaml (via AppConfig.computerUse).
// The calling code in bootstrap.ts passes the parsed config section.

import type {
  ComputerUseConfig,
  ComputerUseDeviceConfig,
  ComputerUseFocusFallbackPolicy,
} from '../app/types.js';
import { normalizeComputerUsePlatform } from './device-registry.js';

export interface ComputerUseSSHSettings {
  host: string;
  user: string;
  keyPath: string;
  port: number;
  jumpHost: string;
  display: string;
  hostKeyChecking: 'accept-new' | 'strict';
  knownHostsPath: string;
  /** Target OS of the SSH host. Used for device routing; default linux. */
  platform?: string;
}

export interface ComputerUseNodeSettings {
  /** mimic REST 服务地址(手机端,如 http://127.0.0.1:8473)。 */
  url: string;
  /** mimic 认证 token(经 x-mimic-token 头发送)。可选,默认无。 */
  token?: string;
  /** adb 电源/锁屏管理(唤醒/常亮/恢复)。可选,默认不启用。 */
  adb?: {
    /** adb 命令或绝对路径,默认 'adb' */
    path: string;
    /** 多设备时的序列号 */
    serial?: string;
    /** 操作前唤醒/常亮,完成后恢复。默认 false。 */
    manageScreen: boolean;
  };
}

export interface ComputerUseWindowsHelperSettings {
  /** HTTP base URL of the Session-1 helper, e.g. http://100.64.0.2:8765. */
  url: string;
  /** Bearer token configured on the helper. */
  token?: string;
}

export type ComputerUseDeviceProvider = 'node' | 'windows-helper' | 'ssh' | 'local';

/**
 * A machine the agent can operate. The provider is only its transport; the id
 * and platform are what the tool selects on.
 */
export interface ComputerUseDeviceSettings {
  deviceId: string;
  platform: string;
  provider: ComputerUseDeviceProvider;
  label?: string;
  aliases: string[];
  /** Replaces the global allowed_apps for this device when set. */
  allowedApps?: string[];
  /** Bounded wait (ms) for the user to go idle before a foreground input;
   *  undefined falls back to the global `computer_use.user_active_wait_ms`. */
  userActiveWaitMs?: number;
  /** User-activity threshold (ms) for this device; 0 disables the guard. */
  userActiveMs?: number;
  ssh: ComputerUseSSHSettings;
  node: ComputerUseNodeSettings;
  windowsHelper: ComputerUseWindowsHelperSettings;
}

export interface ComputerUseSettings {
  enabled: boolean;
  allowedApps: string[];
  allowedAgents: string[];
  approvalWhitelist: string[];
  /** What to do when an action has to steal focus/foreground or use physical input. */
  focusFallbackPolicy: ComputerUseFocusFallbackPolicy;
  /** Retained element ref TTL in milliseconds (A3). */
  refTtlMs: number;
  /** Post-action witness readback (A5). */
  witnessEnabled: boolean;
  /** Element page size when view_screen omits max_elements (A6). */
  defaultMaxElements: number;
  /** UIA connection timeout in ms, forwarded to the Windows helper. */
  uiaConnectTimeoutMs: number;
  /** UIA transaction timeout in ms, forwarded to the Windows helper. */
  uiaTransactionTimeoutMs: number;
  /** Bounded wait (ms) for the user to go idle before a foreground input;
   *  0 = check once and refuse when active. */
  userActiveWaitMs: number;
  /** Devices are the only way to configure Computer Use; there is no global
   *  provider anymore. */
  devices: ComputerUseDeviceSettings[];
  /** Device used when the tool call does not name one. */
  defaultDevice?: string;
}

const EMPTY_SSH: ComputerUseSSHSettings = {
  host: '',
  user: '',
  keyPath: '',
  port: 22,
  jumpHost: '',
  display: ':0',
  hostKeyChecking: 'accept-new',
  knownHostsPath: '',
};

const EMPTY_NODE: ComputerUseNodeSettings = {
  url: '',
  token: undefined,
  adb: { path: 'adb', serial: undefined, manageScreen: false },
};

const EMPTY_HELPER: ComputerUseWindowsHelperSettings = { url: '', token: undefined };

/**
 * Convert a parsed config.yaml computer_use section into ComputerUseSettings.
 * All fields have defaults; missing config simply disables Computer Use.
 */
export function normalizeComputerUseSettings(cfg?: ComputerUseConfig): ComputerUseSettings {
  if (!cfg || cfg.enabled !== true) {
    return {
      enabled: false,
      allowedApps: [],
      allowedAgents: [],
      approvalWhitelist: [],
      focusFallbackPolicy: 'allow',
      refTtlMs: DEFAULT_REF_TTL_MS,
      witnessEnabled: true,
      defaultMaxElements: DEFAULT_MAX_ELEMENTS,
      uiaConnectTimeoutMs: DEFAULT_UIA_CONNECT_TIMEOUT_MS,
      uiaTransactionTimeoutMs: DEFAULT_UIA_TRANSACTION_TIMEOUT_MS,
      userActiveWaitMs: DEFAULT_USER_ACTIVE_WAIT_MS,
      devices: [],
      defaultDevice: undefined,
    };
  }

  return {
    enabled: true,
    allowedApps: cfg.allowedApps ?? [],
    allowedAgents: cfg.allowedAgents ?? [],
    approvalWhitelist: cfg.approvalWhitelist || [],
    focusFallbackPolicy: normalizeFocusFallbackPolicy(cfg.focusFallbackPolicy),
    refTtlMs: normalizePositiveInt(cfg.refTtlSeconds, DEFAULT_REF_TTL_SECONDS) * 1000,
    witnessEnabled: cfg.witnessEnabled !== false,
    defaultMaxElements: normalizePositiveInt(cfg.defaultMaxElements, DEFAULT_MAX_ELEMENTS),
    uiaConnectTimeoutMs: normalizePositiveInt(
      cfg.uiaConnectTimeoutMs,
      DEFAULT_UIA_CONNECT_TIMEOUT_MS,
    ),
    uiaTransactionTimeoutMs: normalizePositiveInt(
      cfg.uiaTransactionTimeoutMs,
      DEFAULT_UIA_TRANSACTION_TIMEOUT_MS,
    ),
    userActiveWaitMs: normalizeNonNegativeInt(cfg.userActiveWaitMs, DEFAULT_USER_ACTIVE_WAIT_MS),
    devices: normalizeDevices(cfg),
    defaultDevice: cfg.defaultDevice?.trim() || undefined,
  };
}

export const DEFAULT_REF_TTL_SECONDS = 900;
export const DEFAULT_REF_TTL_MS = DEFAULT_REF_TTL_SECONDS * 1000;
export const DEFAULT_MAX_ELEMENTS = 100;
export const DEFAULT_UIA_CONNECT_TIMEOUT_MS = 2_000;
export const DEFAULT_UIA_TRANSACTION_TIMEOUT_MS = 5_000;
export const DEFAULT_USER_ACTIVE_WAIT_MS = 2_000;

function normalizePositiveInt(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`computer_use: expected a positive number, got "${String(value)}"`);
  }
  return Math.floor(parsed);
}

function normalizeNonNegativeInt(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`computer_use: expected a non-negative number, got "${String(value)}"`);
  }
  return Math.floor(parsed);
}

/** Like normalizeNonNegativeInt, but an absent value stays undefined so the
 *  caller can fall back to the global default instead of pinning one here. */
function normalizeOptionalNonNegativeInt(value: unknown, path: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${path}: expected a non-negative number, got "${String(value)}"`);
  }
  return Math.floor(parsed);
}

function normalizeFocusFallbackPolicy(value: unknown): ComputerUseFocusFallbackPolicy {
  if (value === undefined || value === null || value === '') return 'allow';
  const normalized = String(value).trim().toLowerCase().replace(/-/g, '_');
  if (normalized === 'require_approval' || normalized === 'required' || normalized === 'approval') {
    return 'require_approval';
  }
  if (normalized === 'allow' || normalized === 'allow_without_approval' || normalized === 'auto') {
    return 'allow';
  }
  throw new Error(
    `computer_use.focus_fallback_policy: invalid value "${String(value)}"; expected require_approval or allow`,
  );
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

function normalizeDevices(cfg: ComputerUseConfig): ComputerUseDeviceSettings[] {
  const out: ComputerUseDeviceSettings[] = [];
  for (const [deviceId, raw] of Object.entries(cfg.devices ?? {})) {
    if (!raw || raw.enabled === false) continue;
    const provider = inferDeviceProvider(deviceId, raw);
    out.push({
      deviceId,
      platform: normalizeComputerUsePlatform(raw.platform ?? defaultPlatformForProvider(provider)),
      provider,
      label: raw.label?.trim() || undefined,
      aliases: normalizeAliases(raw.aliases),
      allowedApps: normalizeAllowedApps(raw),
      userActiveWaitMs: normalizeOptionalNonNegativeInt(
        raw.userActiveWaitMs ?? raw.user_active_wait_ms,
        `computer_use.devices.${deviceId}.user_active_wait_ms`,
      ),
      userActiveMs: normalizeOptionalNonNegativeInt(
        raw.userActiveMs ?? raw.user_active_ms,
        `computer_use.devices.${deviceId}.user_active_ms`,
      ),
      ssh: buildDeviceSsh(raw, provider),
      node: buildDeviceNode(raw, provider),
      windowsHelper: buildDeviceHelper(raw, provider),
    });
  }
  return out;
}

function inferDeviceProvider(
  deviceId: string,
  raw: ComputerUseDeviceConfig,
): ComputerUseDeviceProvider {
  const explicit = normalizeProviderName(raw.provider);
  if (explicit) return explicit;

  if (raw.windowsHelper) return 'windows-helper';
  if (raw.ssh || raw.host) return 'ssh';
  if (raw.node) return 'node';
  if (raw.platform && normalizeComputerUsePlatform(raw.platform) === 'android') return 'node';
  if (raw.platform && normalizeComputerUsePlatform(raw.platform) === 'windows') {
    return 'windows-helper';
  }

  throw new Error(`computer_use.devices.${deviceId}: "provider" is required`);
}

function normalizeProviderName(value: unknown): ComputerUseDeviceProvider | undefined {
  const provider = String(value ?? '')
    .trim()
    .toLowerCase();
  switch (provider) {
    case 'windows-helper':
    case 'windows_helper':
    case 'windows:helper':
      return 'windows-helper';
    case 'node':
    case 'android':
      return 'node';
    case 'ssh':
      return 'ssh';
    case 'local':
      return 'local';
    default:
      return undefined;
  }
}

function defaultPlatformForProvider(provider: ComputerUseDeviceProvider): string {
  switch (provider) {
    case 'node':
      return 'android';
    case 'windows-helper':
      return 'windows';
    case 'local':
      return normalizeComputerUsePlatform(process.platform);
    case 'ssh':
    default:
      return 'linux';
  }
}

function normalizeAliases(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((alias): alias is string => typeof alias === 'string')
    .map((alias) => alias.trim())
    .filter(Boolean);
}

function normalizeAllowedApps(raw: ComputerUseDeviceConfig): string[] | undefined {
  const value = raw.allowedApps ?? raw.allowed_apps;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  return value.filter((app): app is string => typeof app === 'string');
}

function buildDeviceSsh(
  raw: ComputerUseDeviceConfig,
  provider: ComputerUseDeviceProvider,
): ComputerUseSSHSettings {
  if (raw.ssh) {
    return normalizeSshSettings({
      ...raw.ssh,
      // Flat fields win only when the nested block omits them.
      host: raw.ssh.host || raw.host || '',
      user: raw.ssh.user || raw.user || '',
      keyPath: raw.ssh.keyPath || raw.keyPath || '',
    } as ComputerUseDeviceConfig['ssh']);
  }
  if (raw.host || raw.user || raw.keyPath) {
    return normalizeSshSettings({
      host: raw.host ?? '',
      user: raw.user ?? '',
      keyPath: raw.keyPath ?? '',
      port: raw.port,
      jumpHost: raw.jumpHost ?? raw.jump_host,
      display: raw.display,
      hostKeyChecking: raw.hostKeyChecking,
      knownHostsPath: raw.knownHostsPath,
    } as ComputerUseDeviceConfig['ssh']);
  }
  void provider;
  return { ...EMPTY_SSH };
}

function buildDeviceNode(
  raw: ComputerUseDeviceConfig,
  provider: ComputerUseDeviceProvider,
): ComputerUseNodeSettings {
  if (raw.node) return normalizeNodeSettings(raw.node);
  if (raw.url || raw.token) {
    return normalizeNodeSettings({
      url: raw.url ?? '',
      token: raw.token,
      adb: raw.adb,
    });
  }
  void provider;
  return cloneNode(EMPTY_NODE);
}

function buildDeviceHelper(
  raw: ComputerUseDeviceConfig,
  provider: ComputerUseDeviceProvider,
): ComputerUseWindowsHelperSettings {
  const nested = raw.windowsHelper;
  if (nested) {
    return {
      url: nested.url || raw.url || '',
      token: nested.token ?? raw.token,
    };
  }
  if (provider === 'windows-helper' && (raw.url || raw.token)) {
    return { url: raw.url ?? '', token: raw.token };
  }
  void provider;
  return { ...EMPTY_HELPER };
}

// ---------------------------------------------------------------------------
// Provider blocks
// ---------------------------------------------------------------------------

/** Normalize the SSH section; all fields default to safe values. */
export function normalizeSshSettings(cfg?: ComputerUseDeviceConfig['ssh']): ComputerUseSSHSettings {
  return {
    host: cfg?.host || '',
    user: cfg?.user || '',
    keyPath: cfg?.keyPath || '',
    port: cfg?.port || 22,
    jumpHost: cfg?.jumpHost || '',
    display: cfg?.display || ':0',
    hostKeyChecking: cfg?.hostKeyChecking || 'accept-new',
    knownHostsPath: cfg?.knownHostsPath || '',
    platform: cfg?.platform,
  };
}

/** Normalize the node (mimic) section; all fields default to safe values. */
export function normalizeNodeSettings(
  cfg?: ComputerUseDeviceConfig['node'],
): ComputerUseNodeSettings {
  return {
    url: cfg?.url || '',
    token: cfg?.token || undefined,
    adb: {
      path: cfg?.adb?.path || 'adb',
      serial: cfg?.adb?.serial || undefined,
      manageScreen: cfg?.adb?.manageScreen === true,
    },
  };
}

export function normalizeWindowsHelperSettings(
  cfg?: ComputerUseDeviceConfig['windowsHelper'],
): ComputerUseWindowsHelperSettings {
  return {
    url: cfg?.url || '',
    token: cfg?.token || undefined,
  };
}

function cloneNode(node: ComputerUseNodeSettings): ComputerUseNodeSettings {
  return {
    url: node.url,
    token: node.token,
    adb: node.adb
      ? { path: node.adb.path, serial: node.adb.serial, manageScreen: node.adb.manageScreen }
      : undefined,
  };
}
