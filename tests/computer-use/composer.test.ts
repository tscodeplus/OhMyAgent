import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createComputerUseServices } from '../../src/app/composers/computer-use-services.js';
import type { AppConfig } from '../../src/app/types.js';

// ---------------------------------------------------------------------------
// Run in a "Termux" environment: existsSync on any /data/data/com.termux path
// returns true, which makes the composer skip native local providers.
// ---------------------------------------------------------------------------

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: vi.fn((p: string) => p.includes('com.termux')),
  };
});

// The darwin:local provider probes availability by compiling and running the
// embedded Swift AX tool (swiftc). CI runners (ubuntu-latest, macOS) have
// swiftc, so a real probe can take 10s+ and blow the 10s test timeout. This
// is a composer unit test — mock the probe, keep everything else real.
vi.mock('../../src/computer-use/ssh-actions-darwin.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/computer-use/ssh-actions-darwin.js')>();
  return {
    ...actual,
    runSwiftAx: vi.fn(async () => ({ ok: true })),
  };
});

// The windows:local provider probes availability by spawning a real
// powershell.exe UIA helper (Add-Type compilation takes several seconds), so a
// real probe blows the 10s test timeout. Mock the client; this is a composer
// unit test and must not launch a desktop helper.
vi.mock('../../src/computer-use/win-uia/uia-client.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/computer-use/win-uia/uia-client.js')>();
  return {
    ...actual,
    UiaClient: class {
      request() {
        return Promise.resolve({ ok: true, result: {} });
      }
      stop() {
        /* no-op */
      }
    },
  };
});

const noopLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  trace: vi.fn(),
} as never;

function baseConfig(overrides?: Record<string, unknown>): AppConfig {
  return {
    computerUse: {
      enabled: true,
      allowedApps: [],
      allowedAgents: ['*'],
      approvalWhitelist: [],
      devices: {},
      defaultDevice: undefined,
      ...overrides,
    },
  } as unknown as AppConfig;
}

describe('createComputerUseServices (Termux)', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, data: {} }),
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('registers a node device and makes it the default when it is the only one', async () => {
    const services = await createComputerUseServices(
      baseConfig({
        devices: {
          phone: { platform: 'android', provider: 'node', url: 'http://127.0.0.1:8080' },
        },
      }),
      noopLogger,
    );
    expect(services.computerUseHost).toBeDefined();
    const status = await services.computerUseHost!.getStatus({ sessionPath: '', agentId: '' });
    expect(status.devices.map((d) => d.deviceId)).toEqual(['phone']);
    expect(status.providers.map((p) => p.providerId)).toContain('node');
    expect(status.providers.find((p) => p.providerId === 'node')?.available).toBe(true);

    // With one device, a call that names no device resolves to it.
    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock.mockClear();
    await services.computerUseHost!.listApps({ sessionPath: '', agentId: '' });
    expect(fetchMock).toHaveBeenCalled();
  });

  it('registers and selects the Windows Session-1 helper device', async () => {
    const services = await createComputerUseServices(
      baseConfig({
        defaultDevice: 'desktop',
        devices: {
          desktop: {
            platform: 'windows',
            provider: 'windows-helper',
            url: 'http://127.0.0.1:8765',
            token: 'test-token',
          },
          phone: { platform: 'android', provider: 'node', url: 'http://127.0.0.1:8473' },
        },
      }),
      noopLogger,
    );
    expect(services.computerUseHost).toBeDefined();

    const status = await services.computerUseHost!.getStatus({ sessionPath: '', agentId: '' });
    expect(status.providers.map((p) => p.providerId)).toContain('windows:helper');

    const fetchMock = global.fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock.mockClear();
    await services.computerUseHost!.listApps({ sessionPath: '', agentId: '' });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/v1/request'),
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('requires an explicit device when several are configured without a default', async () => {
    const services = await createComputerUseServices(
      baseConfig({
        devices: {
          desktop: {
            platform: 'windows',
            provider: 'windows-helper',
            url: 'http://127.0.0.1:8765',
          },
          phone: { platform: 'android', provider: 'node', url: 'http://127.0.0.1:8473' },
        },
      }),
      noopLogger,
    );
    await expect(
      services.computerUseHost!.listApps({ sessionPath: '', agentId: '' }),
    ).rejects.toMatchObject({ code: 'DEVICE_REQUIRED' });
  });

  it('does not silently fall back to mock when no device is configured', async () => {
    const services = await createComputerUseServices(baseConfig(), noopLogger);
    expect(services.computerUseHost).toBeDefined();
    const status = await services.computerUseHost!.getStatus({ sessionPath: '', agentId: '' });
    const ids = status.providers.map((p) => p.providerId);
    expect(ids).toEqual([]);
    // A missing device must surface as DEVICE_REQUIRED, not a fake desktop.
    await expect(
      services.computerUseHost!.listApps({ sessionPath: '', agentId: '' }),
    ).rejects.toMatchObject({ code: 'DEVICE_REQUIRED' });
  });

  it('returns no host when computer use is disabled', async () => {
    const services = await createComputerUseServices(baseConfig({ enabled: false }), noopLogger);
    expect(services.computerUseHost).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Native local providers (macOS / Linux, non-WSL, non-Termux). The module
// mock above makes existsSync match only com.termux paths; these tests
// re-mock it per-test so neither WSL nor Termux is detected.
// ---------------------------------------------------------------------------

describe('createComputerUseServices (native local providers)', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

  afterEach(() => {
    if (realPlatform) {
      Object.defineProperty(process, 'platform', realPlatform);
    } else {
      delete (process as { platform?: string }).platform;
    }
  });

  async function setExistsSync(impl: (p: string) => boolean) {
    const { existsSync } = await import('node:fs');
    (existsSync as ReturnType<typeof vi.fn>).mockImplementation(impl);
  }

  afterEach(async () => {
    await setExistsSync((p: string) => p.includes('com.termux'));
  });

  async function mockNativeEnv() {
    await setExistsSync(() => false); // neither WSL interop nor Termux
  }

  function localDevice(platform: string) {
    return baseConfig({
      devices: { desktop: { platform, provider: 'local' } },
    });
  }

  it('registers darwin:local (JXA AX) for a darwin device', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    await mockNativeEnv();
    const services = await createComputerUseServices(localDevice('darwin'), noopLogger);
    const status = await services.computerUseHost!.getStatus({ sessionPath: '', agentId: '' });
    expect(status.providers.map((p) => p.providerId)).toContain('darwin:local');
  });

  it('registers linux:local (AT-SPI) for a linux device', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    await mockNativeEnv();
    const services = await createComputerUseServices(localDevice('linux'), noopLogger);
    const status = await services.computerUseHost!.getStatus({ sessionPath: '', agentId: '' });
    expect(status.providers.map((p) => p.providerId)).toContain('linux:local');
  });

  it('registers windows:local (UIA) for a windows device', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    await mockNativeEnv();
    const services = await createComputerUseServices(localDevice('windows'), noopLogger);
    const status = await services.computerUseHost!.getStatus({ sessionPath: '', agentId: '' });
    expect(status.providers.map((p) => p.providerId)).toContain('windows:local');
  });

  it('skips a local device that does not match the gateway platform', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    await mockNativeEnv();
    const services = await createComputerUseServices(localDevice('windows'), noopLogger);
    const status = await services.computerUseHost!.getStatus({ sessionPath: '', agentId: '' });
    expect(status.devices).toEqual([]);
  });
});
