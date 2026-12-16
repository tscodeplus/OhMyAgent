// src/computer-use/device-registry.ts
//
// Device-centric registry for Computer Use. A device is a machine the agent can
// operate; the provider (node/windows-helper/ssh/local) is an implementation
// detail of that machine. This is what makes multi-target operation possible:
// one protocol can back several devices (two Windows PCs, two Linux boxes) and
// one gateway can reach several platforms at once.

import type { ComputerUseProvider } from './provider-contract.js';
import { computerUseError } from './errors.js';

export interface ComputerUseDevice {
  /** Stable operator-facing id, e.g. "windows-desktop", "phone". */
  deviceId: string;
  /** Target OS: android | windows | darwin | linux | mock (normalized). */
  platform: string;
  /** Provider protocol id, e.g. windows:helper, node, ssh, windows:local. */
  providerId: string;
  /** Human label used by the model when matching a user request. */
  label?: string;
  /** Alternative names the user may say ("台式机", "desktop"). */
  aliases: string[];
  /**
   * Per-device app allowlist. `undefined` inherits `computer_use.allowed_apps`;
   * an entry here replaces the global list (approvals are also device-scoped).
   */
  allowedApps?: string[];
  /**
   * Windows user-activity guard overrides for this device. The host copies them
   * onto every Action so one resident helper per transport can serve devices
   * with different values; undefined keeps the provider/global default.
   */
  userActiveWaitMs?: number;
  /** User-activity threshold (ms); 0 disables the guard. */
  userActiveMs?: number;
  provider: ComputerUseProvider;
}

export interface DeviceSelection {
  deviceId?: string | null;
  platform?: string | null;
}

/** Normalize `win32`/`macos` and trim/case-fold a platform name. */
export function normalizeComputerUsePlatform(platform: string | undefined | null): string {
  const value = (platform ?? '').trim().toLowerCase();
  switch (value) {
    case 'win':
    case 'win32':
    case 'windows':
      return 'windows';
    case 'mac':
    case 'macos':
    case 'osx':
    case 'darwin':
      return 'darwin';
    case 'android':
      return 'android';
    case 'linux':
      return 'linux';
    default:
      return value;
  }
}

export interface DeviceInfo {
  deviceId: string;
  platform: string;
  providerId: string;
  label?: string;
  aliases: string[];
  available: boolean;
  message?: string;
}

export class ComputerDeviceRegistry {
  private _devices = new Map<string, ComputerUseDevice>();

  register(device: ComputerUseDevice): void {
    if (!device.deviceId) {
      throw new Error('Computer Use device requires a non-empty deviceId');
    }
    this._devices.set(device.deviceId, device);
  }

  get(id: string): ComputerUseDevice | undefined {
    return this._devices.get(id);
  }

  require(id: string): ComputerUseDevice {
    const device = this._devices.get(id);
    if (!device) {
      throw computerUseError('DEVICE_NOT_FOUND', `Computer Use device not found: ${id}`, {
        deviceId: id,
        devices: this.list().map((d) => d.deviceId),
      });
    }
    return device;
  }

  has(id: string): boolean {
    return this._devices.has(id);
  }

  list(): ComputerUseDevice[] {
    return Array.from(this._devices.values());
  }

  byPlatform(platform: string): ComputerUseDevice[] {
    const normalized = normalizeComputerUsePlatform(platform);
    return this.list().filter((d) => normalizeComputerUsePlatform(d.platform) === normalized);
  }

  get size(): number {
    return this._devices.size;
  }
}
