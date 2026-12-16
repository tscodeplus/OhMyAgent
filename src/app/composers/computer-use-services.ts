/**
 * Computer Use services composer.
 *
 * Extracted from bootstrap.ts (Phase 9c). Detects the runtime platform (WSL,
 * Termux, native), builds the device registry — one entry per machine, with
 * its provider protocol — and creates the ComputerUseHost.
 *
 * Devices are the only configuration shape: there is no gateway-wide
 * `provider:` mode anymore, so `local` is a device protocol like any other.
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
  // Constructed only when a configured device uses `provider: local`; it is
  // never registered under an implicit id.
  let localProvider: ComputerUseProvider | undefined;
  let localPlatform: string | undefined;
  if (isWSL || process.platform === 'win32') {
    localProvider = new LocalWindowsProvider({
      logger,
      uiaConnectTimeoutMs: cuaSettings.uiaConnectTimeoutMs,
      uiaTransactionTimeoutMs: cuaSettings.uiaTransactionTimeoutMs,
      userActiveWaitMs: cuaSettings.userActiveWaitMs,
    });
    localPlatform = 'windows';
  } else if (process.platform === 'darwin' && !isTermux) {
    localProvider = new LocalDarwinProvider({ logger });
    localPlatform = 'darwin';
  } else if (process.platform === 'linux' && !isWSL && !isTermux) {
    localProvider = new LocalLinuxProvider({ logger });
    localPlatform = 'linux';
  } else if (isTermux) {
    logger.info('Computer Use: Termux detected, skipping native local providers');
  }

  // ── Configured devices ───────────────────────────────────────────────────
  for (const device of cuaSettings.devices) {
    try {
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
          userActiveWaitMs: device.userActiveWaitMs,
          userActiveMs: device.userActiveMs,
          provider: localProvider,
        });
        logger.info(
          { deviceId: device.deviceId, providerId: localProvider.providerId },
          'Computer Use: registered local device',
        );
        continue;
      }

      const provider = createDeviceProvider(device, logger, cuaSettings);
      if (!provider) continue;
      devices.register({
        deviceId: device.deviceId,
        platform: device.platform,
        providerId: provider.providerId,
        label: device.label,
        aliases: device.aliases,
        allowedApps: device.allowedApps,
        userActiveWaitMs: device.userActiveWaitMs,
        userActiveMs: device.userActiveMs,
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
      'Computer Use is enabled but no devices are configured — every computer_use call will fail with DEVICE_REQUIRED. Configure computer_use.devices.',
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
  cuaSettings: ReturnType<typeof normalizeComputerUseSettings>,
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
        // Global fallback only; the per-device value rides on the Action.
        userActiveWaitMs: cuaSettings.userActiveWaitMs,
      });

    case 'node':
      if (!device.node.url) {
        logger.warn(
          { deviceId: device.deviceId },
          'Computer Use: node device has no url — skipping',
        );
        return undefined;
      }
      return new NodeComputerUseProvider({ node: device.node, logger });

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
      return new SSHComputerUseProvider({
        sshPool,
        ssh,
        logger,
        userActiveWaitMs: cuaSettings.userActiveWaitMs,
      });
    }

    default:
      logger.warn(
        { deviceId: device.deviceId, provider: device.provider },
        'Computer Use: unknown device provider — skipping',
      );
      return undefined;
  }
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

  if (devices.size === 1) return devices.list()[0].deviceId;

  if (devices.size > 1) {
    logger.warn(
      { devices: devices.list().map((d) => d.deviceId) },
      'Computer Use: multiple devices configured but no default_device — tool calls must pass device (or platform)',
    );
  }
  return undefined;
}
