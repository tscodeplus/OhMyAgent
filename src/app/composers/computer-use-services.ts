/**
 * Computer Use services composer.
 *
 * Extracted from bootstrap.ts (Phase 9c). Detects the runtime platform (WSL,
 * Termux, native), builds the device registry — one entry per machine, with
 * its provider protocol — and creates the ComputerUseHost.
 */

import { existsSync } from 'node:fs';
import {
  normalizeComputerUseSettings,
  type ComputerUseDeviceSettings,
} from '../../computer-use/settings.js';
import {
  ComputerDeviceRegistry,
  normalizeComputerUsePlatform,
} from '../../computer-use/device-registry.js';
import { ComputerLeaseRegistry } from '../../computer-use/lease-registry.js';
import { ComputerUseHost } from '../../computer-use/computer-host.js';
import { SSHComputerUseProvider } from '../../computer-use/providers/ssh-provider.js';
import { LocalWindowsProvider } from '../../computer-use/providers/local-windows.js';
import { WindowsHelperProvider } from '../../computer-use/providers/windows-helper.js';
import { LocalDarwinProvider } from '../../computer-use/providers/local-darwin.js';
import { LocalLinuxProvider } from '../../computer-use/providers/local-linux.js';
import { NodeComputerUseProvider } from '../../computer-use/providers/node-provider.js';
import { SSHPool } from '../../computer-use/transports/ssh-pool.js';
import type { ComputerUseProvider } from '../../computer-use/provider-contract.js';
import type { AgentManager } from '../../agent/agent-manager.js';
import type { AppConfig } from '../types.js';
import type { Logger } from 'pino';

export interface ComputerUseServices {
  computerUseHost?: ComputerUseHost;
  /** Mutable ref populated later by createChannelServices (agentManager). */
  agentManagerRef: { current?: AgentManager };
  /** Mutable settings ref — update it on hot-reload; ComputerUseHost reads via getSettings(). */
  cuaSettingsRef: { current: ReturnType<typeof normalizeComputerUseSettings> };
}

export async function createComputerUseServices(
  config: AppConfig,
  logger: Logger,
): Promise<ComputerUseServices> {
  const agentManagerRef: { current?: AgentManager } = {};
  const cuaSettingsRef = { current: normalizeComputerUseSettings(config.computerUse) };
  const cuaSettings = cuaSettingsRef.current;

  // Detect WSL: Linux kernel but can call powershell.exe to control Windows host
  const isWSL = process.platform === 'linux' && existsSync('/proc/sys/fs/binfmt_misc/WSLInterop');
  const isTermux =
    existsSync('/data/data/com.termux') || !!process.env.PREFIX?.includes('/com.termux/');

  if (!cuaSettings.enabled) {
    logger.debug('Computer Use disabled');
    return { computerUseHost: undefined, agentManagerRef, cuaSettingsRef };
  }

  const devices = new ComputerDeviceRegistry();

  // ── Local machine provider (the gateway's own OS) ────────────────────────
  // Registered as the implicit "local" device. On Termux there is no local
  // desktop, so only remote devices apply.
  let localProvider: ComputerUseProvider | undefined;
  let localPlatform: string | undefined;
  const registerLocalDevice = (provider: ComputerUseProvider, platform: string): void => {
    localProvider = provider;
    localPlatform = normalizeComputerUsePlatform(platform);
    devices.register({
      deviceId: 'local',
      platform,
      providerId: provider.providerId,
      label: 'This machine',
      aliases: ['local', 'this machine', '本机'],
      provider,
    });
    logger.info(
      { deviceId: 'local', providerId: provider.providerId, platform },
      'Computer Use: registered local device',
    );
  };

  if (isWSL || process.platform === 'win32') {
    registerLocalDevice(new LocalWindowsProvider({ logger }), 'windows');
  } else if (process.platform === 'darwin' && !isTermux) {
    registerLocalDevice(new LocalDarwinProvider({ logger }), 'darwin');
  } else if (process.platform === 'linux' && !isWSL && !isTermux) {
    registerLocalDevice(new LocalLinuxProvider({ logger }), 'linux');
  } else if (isTermux) {
    logger.info('Computer Use: Termux detected, skipping native local providers');
  }

  // ── Configured devices ───────────────────────────────────────────────────
  for (const device of cuaSettings.devices) {
    try {
      // A configured `local` device reuses the implicit local provider (one
      // UIA/AT-SPI runtime per process) but keeps the operator's device id.
      if (device.provider === 'local') {
        if (!localProvider || normalizeComputerUsePlatform(device.platform) !== localPlatform) {
          logger.warn(
            { deviceId: device.deviceId, platform: device.platform },
            'Computer Use: local device does not match this machine — skipping',
          );
          continue;
        }
        devices.register({
          deviceId: device.deviceId,
          platform: device.platform,
          providerId: localProvider.providerId,
          label: device.label,
          aliases: device.aliases,
          allowedApps: device.allowedApps,
          provider: localProvider,
        });
        continue;
      }

      const provider = createDeviceProvider(device, logger);
      if (!provider) continue;
      devices.register({
        deviceId: device.deviceId,
        platform: device.platform,
        providerId: provider.providerId,
        label: device.label,
        aliases: device.aliases,
        allowedApps: device.allowedApps,
        provider,
      });
      logger.info(
        {
          deviceId: device.deviceId,
          platform: device.platform,
          providerId: provider.providerId,
          label: device.label,
        },
        'Computer Use: registered device',
      );
    } catch (err) {
      logger.warn(
        { err, deviceId: device.deviceId, provider: device.provider },
        'Computer Use: failed to register device',
      );
    }
  }

  const defaultDeviceId = resolveDefaultDeviceId(cuaSettings, devices, logger);

  if (devices.size === 0) {
    logger.warn(
      'Computer Use is enabled but no devices are configured — every computer_use call will fail with DEVICE_REQUIRED. Configure computer_use.devices (or the legacy node/windows_helper/ssh blocks).',
    );
  }

  const leaseRegistry = new ComputerLeaseRegistry();
  const computerUseHost = new ComputerUseHost({
    devices,
    defaultDeviceId,
    leases: leaseRegistry,
    platform: process.platform,
    getSettings: () => cuaSettingsRef.current,
    getAccessMode: () => 'operate',
    getPrimaryAgentId: () => agentManagerRef.current?.list()[0]?.id ?? null,
    logger,
  });

  logger.info({ defaultDeviceId, deviceCount: devices.size }, 'Computer Use initialized');

  return { computerUseHost, agentManagerRef, cuaSettingsRef };
}

// ---------------------------------------------------------------------------
// Device → provider
// ---------------------------------------------------------------------------

function createDeviceProvider(
  device: ComputerUseDeviceSettings,
  logger: Logger,
): ComputerUseProvider | undefined {
  switch (device.provider) {
    case 'windows-helper':
      if (!device.windowsHelper.url) {
        logger.warn(
          { deviceId: device.deviceId },
          'Computer Use: windows-helper device has no url — skipping',
        );
        return undefined;
      }
      return new WindowsHelperProvider({
        url: device.windowsHelper.url,
        token: device.windowsHelper.token,
        logger,
      });

    case 'node':
      if (!device.node.url) {
        logger.warn(
          { deviceId: device.deviceId },
          'Computer Use: node device has no url — skipping',
        );
        return undefined;
      }
      return new NodeComputerUseProvider({ settings: settingsFor(device), logger });

    case 'ssh': {
      const ssh = device.ssh;
      if (!ssh.host || !ssh.user || !ssh.keyPath) {
        logger.warn(
          { deviceId: device.deviceId },
          'Computer Use: ssh device requires host, user and key_path — skipping',
        );
        return undefined;
      }
      const sshPool = new SSHPool({
        host: ssh.host,
        user: ssh.user,
        keyPath: ssh.keyPath,
        port: ssh.port,
        jumpHost: ssh.jumpHost || undefined,
        display: ssh.display,
        hostKeyChecking: ssh.hostKeyChecking,
        knownHostsPath: ssh.knownHostsPath || undefined,
      });
      return new SSHComputerUseProvider({ sshPool, settings: settingsFor(device), logger });
    }

    default:
      logger.warn(
        { deviceId: device.deviceId, provider: device.provider },
        'Computer Use: unknown device provider — skipping',
      );
      return undefined;
  }
}

/** Build a ComputerUseSettings-shaped object for a provider bound to one device. */
function settingsFor(device: ComputerUseDeviceSettings) {
  return {
    enabled: true,
    provider: 'auto' as const,
    ssh: device.ssh,
    node: device.node,
    windowsHelper: device.windowsHelper,
    allowedApps: device.allowedApps ?? [],
    allowedAgents: [],
    approvalWhitelist: [],
    perPlatformProvider: {},
    devices: [device],
    defaultDevice: device.deviceId,
  };
}

function resolveDefaultDeviceId(
  settings: ReturnType<typeof normalizeComputerUseSettings>,
  devices: ComputerDeviceRegistry,
  logger: Logger,
): string | undefined {
  if (settings.defaultDevice) {
    if (devices.has(settings.defaultDevice)) return settings.defaultDevice;
    logger.warn(
      { defaultDevice: settings.defaultDevice },
      'Computer Use: default_device is not a registered device',
    );
  }

  // Legacy `provider:` mode still picks a device, so existing configs keep
  // working after the device refactor.
  if (settings.provider !== 'auto') {
    const wanted =
      settings.provider === 'windows-helper' ? 'windows:helper' : String(settings.provider);
    const match = devices
      .list()
      .find(
        (d) => d.providerId === wanted || (wanted === 'local' && d.providerId.endsWith(':local')),
      );
    if (match) return match.deviceId;
  }

  // Legacy per-platform override, keyed by the gateway platform (not the
  // target): retained for backwards compatibility only.
  const override = settings.perPlatformProvider[process.platform];
  if (override) {
    const match = devices.list().find((d) => d.providerId === override || d.deviceId === override);
    if (match) return match.deviceId;
  }

  if (devices.size === 1) return devices.list()[0].deviceId;

  if (devices.size > 1) {
    logger.warn(
      { devices: devices.list().map((d) => d.deviceId) },
      'Computer Use: multiple devices configured but no default_device — tool calls must pass device (or platform)',
    );
  }
  return undefined;
}
