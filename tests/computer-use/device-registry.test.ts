import { describe, it, expect } from 'vitest';
import { ComputerDeviceRegistry } from '../../src/computer-use/device-registry';
import { createMockComputerProvider } from '../../src/computer-use/providers/mock-provider';

function device(id: string, platform: string, providerId = 'mock') {
  return {
    deviceId: id,
    platform,
    providerId,
    aliases: [],
    provider: createMockComputerProvider({ providerId }),
  };
}

describe('ComputerDeviceRegistry', () => {
  it('registers devices and lists them by normalized platform', () => {
    const registry = new ComputerDeviceRegistry();
    registry.register(device('desktop', 'windows'));
    registry.register(device('phone', 'android'));
    registry.register(device('mac', 'macos'));

    expect(registry.list().map((d) => d.deviceId)).toEqual(['desktop', 'phone', 'mac']);
    expect(registry.byPlatform('win32').map((d) => d.deviceId)).toEqual(['desktop']);
    expect(registry.byPlatform('WINDOWS').map((d) => d.deviceId)).toEqual(['desktop']);
    expect(registry.byPlatform('darwin').map((d) => d.deviceId)).toEqual(['mac']);
    expect(registry.byPlatform('linux')).toEqual([]);
  });

  it('require() reports the known devices when the id is unknown', () => {
    const registry = new ComputerDeviceRegistry();
    registry.register(device('desktop', 'windows'));

    try {
      registry.require('missing');
      throw new Error('expected require() to throw');
    } catch (err) {
      const typed = err as { code?: string; detail?: { devices?: string[] } };
      expect(typed.code).toBe('DEVICE_NOT_FOUND');
      expect(typed.detail?.devices).toEqual(['desktop']);
    }
  });
});
