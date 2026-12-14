// src/computer-use/settings.ts
//
// Computer Use configuration — reads from config.yaml (via AppConfig.computerUse).
// The calling code in bootstrap.ts passes the parsed config section.

import type { ComputerUseConfig, ComputerUseDeviceConfig } from '../app/types.js';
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
  ssh: ComputerUseSSHSettings;
  node: ComputerUseNodeSettings;
  windowsHelper: ComputerUseWindowsHelperSettings;
}

export type ComputerUseProviderMode = 'auto' | 'ssh' | 'local' | 'node' | 'windows-helper';

export interface ComputerUseSettings {
  enabled: boolean;
  provider: ComputerUseProviderMode;
  ssh: ComputerUseSSHSettings;
  node: ComputerUseNodeSettings;
  windowsHelper: ComputerUseWindowsHelperSettings;
  allowedApps: string[];
  allowedAgents: string[];
  approvalWhitelist: string[];
  perPlatformProvider: Record<string, string>;
  /** First-class device list (legacy provider blocks are folded into this). */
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
      provider: 'auto',
      ssh: { ...EMPTY_SSH },
      node: cloneNode(EMPTY_NODE),
      windowsHelper: { ...EMPTY_HELPER },
      allowedApps: [],
      allowedAgents: [],
      approvalWhitelist: [],
      perPlatformProvider: {},
      devices: [],
      defaultDevice: undefined,
    };
  }

  const ssh = normalizeSshSettings(cfg.ssh);
  const node = normalizeNodeSettings(cfg.node);
  const windowsHelper = normalizeWindowsHelperSettings(cfg.windowsHelper);

  return {
    enabled: true,
    provider: (cfg.provider as ComputerUseProviderMode) || 'auto',
    ssh,
    node,
    windowsHelper,
    allowedApps: cfg.allowedApps ?? [],
    allowedAgents: cfg.allowedAgents ?? [],
    approvalWhitelist: cfg.approvalWhitelist || [],
    perPlatformProvider: cfg.perPlatformProvider || {},
    devices: normalizeDevices(cfg, { ssh, node, windowsHelper }),
    defaultDevice: cfg.defaultDevice?.trim() || undefined,
  };
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

function normalizeDevices(
  cfg: ComputerUseConfig,
  globals: {
    ssh: ComputerUseSSHSettings;
    node: ComputerUseNodeSettings;
    windowsHelper: ComputerUseWindowsHelperSettings;
  },
): ComputerUseDeviceSettings[] {
  const out: ComputerUseDeviceSettings[] = [];
  const explicit = cfg.devices;

  if (explicit && Object.keys(explicit).length > 0) {
    for (const [deviceId, raw] of Object.entries(explicit)) {
      if (!raw || raw.enabled === false) continue;
      const provider = inferDeviceProvider(deviceId, raw);
      out.push({
        deviceId,
        platform: normalizeComputerUsePlatform(
          raw.platform ?? defaultPlatformForProvider(provider),
        ),
        provider,
        label: raw.label?.trim() || undefined,
        aliases: normalizeAliases(raw.aliases),
        allowedApps: normalizeAllowedApps(raw),
        ssh: buildDeviceSsh(raw, provider, globals.ssh),
        node: buildDeviceNode(raw, provider, globals.node),
        windowsHelper: buildDeviceHelper(raw, provider, globals.windowsHelper),
      });
    }
    return out;
  }

  // Legacy top-level blocks become implicit devices with stable ids, so an
  // existing config works unchanged.
  if (globals.node.url) {
    out.push({
      deviceId: 'phone',
      platform: 'android',
      provider: 'node',
      label: 'Phone (mimic)',
      aliases: ['phone', 'android', '手机'],
      ssh: { ...EMPTY_SSH },
      node: cloneNode(globals.node),
      windowsHelper: { ...EMPTY_HELPER },
    });
  }
  if (globals.windowsHelper.url) {
    out.push({
      deviceId: 'windows',
      platform: 'windows',
      provider: 'windows-helper',
      label: 'Windows desktop',
      aliases: ['windows', 'desktop', 'pc', '电脑', '台式机'],
      ssh: { ...EMPTY_SSH },
      node: cloneNode(EMPTY_NODE),
      windowsHelper: { ...globals.windowsHelper },
    });
  }
  if (globals.ssh.host && globals.ssh.user && globals.ssh.keyPath) {
    out.push({
      deviceId: 'ssh',
      platform: normalizeComputerUsePlatform(globals.ssh.platform ?? 'linux'),
      provider: 'ssh',
      label: 'SSH desktop',
      aliases: ['ssh', 'remote', '远程'],
      ssh: { ...globals.ssh },
      node: cloneNode(EMPTY_NODE),
      windowsHelper: { ...EMPTY_HELPER },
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

  if (raw.windowsHelper || raw.windows_helper) return 'windows-helper';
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
  globalSsh: ComputerUseSSHSettings,
): ComputerUseSSHSettings {
  if (raw.ssh) {
    return normalizeSshSettings({
      ...raw.ssh,
      // Flat fields win only when the nested block omits them.
      host: raw.ssh.host || raw.host || '',
      user: raw.ssh.user || raw.user || '',
      keyPath: raw.ssh.keyPath || raw.keyPath || '',
    } as ComputerUseConfig['ssh']);
  }
  if (raw.host || raw.user || raw.keyPath) {
    return normalizeSshSettings({
      host: raw.host ?? '',
      user: raw.user ?? '',
      keyPath: raw.keyPath ?? '',
      port: raw.port,
      jumpHost: raw.jumpHost,
      display: raw.display,
    } as ComputerUseConfig['ssh']);
  }
  if (provider === 'ssh') return { ...globalSsh };
  return { ...EMPTY_SSH };
}

function buildDeviceNode(
  raw: ComputerUseDeviceConfig,
  provider: ComputerUseDeviceProvider,
  globalNode: ComputerUseNodeSettings,
): ComputerUseNodeSettings {
  if (raw.node) return normalizeNodeSettings(raw.node);
  if (raw.url || raw.token) {
    return normalizeNodeSettings({
      url: raw.url ?? '',
      token: raw.token,
      adb: raw.adb,
    });
  }
  if (provider === 'node') return cloneNode(globalNode);
  return cloneNode(EMPTY_NODE);
}

function buildDeviceHelper(
  raw: ComputerUseDeviceConfig,
  provider: ComputerUseDeviceProvider,
  globalHelper: ComputerUseWindowsHelperSettings,
): ComputerUseWindowsHelperSettings {
  const nested = raw.windowsHelper ?? raw.windows_helper;
  if (nested) {
    return {
      url: nested.url || raw.url || '',
      token: nested.token ?? raw.token,
    };
  }
  if (provider === 'windows-helper' && (raw.url || raw.token)) {
    return { url: raw.url ?? '', token: raw.token };
  }
  if (provider === 'windows-helper') return { ...globalHelper };
  return { ...EMPTY_HELPER };
}

// ---------------------------------------------------------------------------
// Legacy provider blocks
// ---------------------------------------------------------------------------

/** Normalize the SSH section; all fields default to safe values. */
export function normalizeSshSettings(cfg?: ComputerUseConfig['ssh']): ComputerUseSSHSettings {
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
export function normalizeNodeSettings(cfg?: ComputerUseConfig['node']): ComputerUseNodeSettings {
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
  cfg?: ComputerUseConfig['windowsHelper'],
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
