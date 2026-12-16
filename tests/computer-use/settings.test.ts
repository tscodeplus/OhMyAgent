import { describe, it, expect } from 'vitest';
import { normalizeComputerUseSettings } from '../../src/computer-use/settings';
import type { ComputerUseConfig } from '../../src/app/types';

function base(overrides?: Partial<ComputerUseConfig>): ComputerUseConfig {
  return {
    enabled: true,
    allowedApps: [],
    allowedAgents: [],
    approvalWhitelist: [],
    ...overrides,
  };
}

describe('normalizeComputerUseSettings — devices', () => {
  it('returns no devices when Computer Use is disabled', () => {
    const settings = normalizeComputerUseSettings({ ...base(), enabled: false });
    expect(settings.devices).toEqual([]);
    expect(settings.defaultDevice).toBeUndefined();
    expect(settings.focusFallbackPolicy).toBe('allow');
  });

  it('defaults focus fallback policy to allow', () => {
    const settings = normalizeComputerUseSettings(base());
    expect(settings.focusFallbackPolicy).toBe('allow');
  });

  it('parses allow focus fallback policy and the explicit no-approval alias', () => {
    expect(
      normalizeComputerUseSettings(base({ focusFallbackPolicy: 'allow' })).focusFallbackPolicy,
    ).toBe('allow');
    expect(
      normalizeComputerUseSettings(
        base({ focusFallbackPolicy: 'allow_without_approval' as 'allow' }),
      ).focusFallbackPolicy,
    ).toBe('allow');
  });

  it('rejects an invalid focus fallback policy', () => {
    expect(() =>
      normalizeComputerUseSettings(base({ focusFallbackPolicy: 'nope' as 'allow' })),
    ).toThrow(/focus_fallback_policy/);
  });

  it('normalizes the user-active wait with a 2000ms default and allows 0', () => {
    expect(normalizeComputerUseSettings(base()).userActiveWaitMs).toBe(2000);
    expect(normalizeComputerUseSettings(base({ userActiveWaitMs: 750 })).userActiveWaitMs).toBe(
      750,
    );
    // 0 is meaningful: check activity once and refuse immediately.
    expect(normalizeComputerUseSettings(base({ userActiveWaitMs: 0 })).userActiveWaitMs).toBe(0);
    expect(normalizeComputerUseSettings({ ...base(), enabled: false }).userActiveWaitMs).toBe(2000);
    expect(() => normalizeComputerUseSettings(base({ userActiveWaitMs: -1 }))).toThrow(
      /non-negative/,
    );
  });

  it('parses explicit devices with flat connection fields', () => {
    const settings = normalizeComputerUseSettings(
      base({
        defaultDevice: 'desktop',
        devices: {
          desktop: {
            platform: 'win32',
            provider: 'windows-helper',
            label: '主力台式机',
            aliases: ['pc'],
            allowed_apps: ['notepad'],
            url: 'http://192.168.1.10:8765',
            token: 'secret',
          },
          phone: {
            platform: 'android',
            provider: 'node',
            url: 'http://127.0.0.1:8473',
          },
          mac: {
            platform: 'darwin',
            provider: 'ssh',
            ssh: {
              host: '192.168.1.30',
              user: 'me',
              keyPath: '~/.ssh/id_ed25519',
              port: 22,
              jumpHost: '',
              display: ':0',
            },
          },
        },
      }),
    );

    expect(settings.defaultDevice).toBe('desktop');
    const byId = new Map(settings.devices.map((d) => [d.deviceId, d]));
    expect(byId.get('desktop')).toMatchObject({
      platform: 'windows',
      provider: 'windows-helper',
      label: '主力台式机',
      aliases: ['pc'],
      allowedApps: ['notepad'],
      windowsHelper: { url: 'http://192.168.1.10:8765', token: 'secret' },
    });
    expect(byId.get('phone')).toMatchObject({ platform: 'android', provider: 'node' });
    expect(byId.get('mac')).toMatchObject({ platform: 'darwin', provider: 'ssh' });
    expect(byId.get('mac')?.ssh.host).toBe('192.168.1.30');
  });

  it('skips disabled devices', () => {
    const settings = normalizeComputerUseSettings(
      base({
        devices: {
          off: { platform: 'windows', provider: 'windows-helper', enabled: false },
          on: { platform: 'android', provider: 'node', url: 'http://127.0.0.1:8473' },
        },
      }),
    );
    expect(settings.devices.map((d) => d.deviceId)).toEqual(['on']);
  });

  it('rejects a device without a provider or inferable transport', () => {
    expect(() =>
      normalizeComputerUseSettings(base({ devices: { broken: { platform: 'linux' } } })),
    ).toThrow(/provider/);
  });

  it('normalizes the per-device Windows user-activity overrides', () => {
    const settings = normalizeComputerUseSettings(
      base({
        devices: {
          desktop: {
            platform: 'windows',
            provider: 'windows-helper',
            url: 'http://127.0.0.1:8765',
            user_active_wait_ms: 500,
            user_active_ms: 0,
          },
          snake: {
            platform: 'windows',
            provider: 'windows-helper',
            url: 'http://127.0.0.1:8766',
            userActiveWaitMs: 750,
            userActiveMs: 4000,
          },
          plain: { platform: 'windows', provider: 'windows-helper', url: 'http://x' },
        },
      }),
    );
    const byId = new Map(settings.devices.map((d) => [d.deviceId, d]));
    // 0 is meaningful for the threshold: the guard is disabled.
    expect(byId.get('desktop')).toMatchObject({ userActiveWaitMs: 500, userActiveMs: 0 });
    expect(byId.get('snake')).toMatchObject({ userActiveWaitMs: 750, userActiveMs: 4000 });
    // Absent keys stay undefined so the global fallback still applies.
    expect(byId.get('plain')?.userActiveWaitMs).toBeUndefined();
    expect(byId.get('plain')?.userActiveMs).toBeUndefined();
  });

  it('rejects a negative per-device user-activity value', () => {
    expect(() =>
      normalizeComputerUseSettings(
        base({
          devices: { desktop: { platform: 'windows', provider: 'local', userActiveMs: -1 } },
        }),
      ),
    ).toThrow(/user_active_ms/);
  });
});
