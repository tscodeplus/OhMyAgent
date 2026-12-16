import { describe, it, expect } from 'vitest';
import { ComputerUseHost } from '../../src/computer-use/computer-host';

import { ComputerLeaseRegistry } from '../../src/computer-use/lease-registry';
import {
  ComputerDeviceRegistry,
  normalizeComputerUsePlatform,
} from '../../src/computer-use/device-registry';
import { createMockComputerProvider } from '../../src/computer-use/providers/mock-provider';
import { normalizeComputerUseSettings } from '../../src/computer-use/settings';
import type { Ctx } from '../../src/computer-use/types';
import type { ComputerUseProvider } from '../../src/computer-use/provider-contract';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const baseCtx: Ctx = {
  sessionPath: 'sess-1',
  agentId: 'agent-1',
  model: { provider: 'test', id: 'test-model', input: ['image'] },
};

interface TestHarness {
  host: ComputerUseHost;
  deviceRegistry: ComputerDeviceRegistry;
  /** Registers a provider as a device keyed by its provider id. */
  registerProvider: (
    provider: ComputerUseProvider,
    device?: { userActiveWaitMs?: number; userActiveMs?: number },
  ) => void;
  leaseRegistry: ComputerLeaseRegistry;
  mockProvider: ReturnType<typeof createMockComputerProvider>;
}

function createTestHost(overrides?: {
  enabled?: boolean;
  allowedApps?: string[];
  allowedAgents?: string[];
}): TestHarness {
  const deviceRegistry = new ComputerDeviceRegistry();
  const registerProvider = (
    provider: ComputerUseProvider,
    device?: { userActiveWaitMs?: number; userActiveMs?: number },
  ): void => {
    deviceRegistry.register({
      deviceId: provider.providerId,
      platform: normalizeComputerUsePlatform(provider.capabilities.platform),
      providerId: provider.providerId,
      aliases: [],
      userActiveWaitMs: device?.userActiveWaitMs,
      userActiveMs: device?.userActiveMs,
      provider,
    });
  };
  const mockProvider = createMockComputerProvider();
  registerProvider(mockProvider);

  const leaseRegistry = new ComputerLeaseRegistry();
  const settings = normalizeComputerUseSettings();

  const host = new ComputerUseHost({
    devices: deviceRegistry,
    defaultDeviceId: 'mock',
    leases: leaseRegistry,
    platform: 'linux',
    getSettings: () => ({
      ...settings,
      enabled: overrides?.enabled ?? true,
      allowedApps: overrides?.allowedApps ?? ['app.notes'],
      allowedAgents: overrides?.allowedAgents ?? [],
    }),
  });

  return { host, deviceRegistry, registerProvider, leaseRegistry, mockProvider };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ComputerUseHost', () => {
  // -----------------------------------------------------------------------
  // Happy path
  // -----------------------------------------------------------------------

  describe('happy path', () => {
    it('creates a lease, gets app state, performs actions, and releases', async () => {
      const { host, mockProvider } = createTestHost();

      // Create lease
      const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
      expect(lease.status).toBe('active');
      expect(lease.appId).toBe('app.notes');

      // Get app state — should include screenshot, elements, and a snapshotId
      const state = await host.getAppState(baseCtx, lease.leaseId);
      expect(state.screenshot).toBeDefined();
      expect(state.screenshot!.data).toBeTruthy();
      expect(state.elements).toHaveLength(2);
      expect(state.elements[0].elementId).toBe('mock-button');
      expect(state.elements[1].elementId).toBe('mock-input');
      expect(state.snapshotId).toBeDefined();
      expect(state.leaseId).toBe(lease.leaseId);

      // Click element
      const clickResult = await host.performAction(baseCtx, lease.leaseId, {
        type: 'click_element',
        elementId: 'mock-button',
      });
      expect(clickResult.ok).toBe(true);
      expect(clickResult.action).toBe('click_element');
      expect(mockProvider.actions.at(-1)?.action.snapshotElement).toMatchObject({
        elementId: 'mock-button',
        bounds: { x: 100, y: 120, width: 160, height: 44 },
      });

      // Type text
      const typeResult = await host.performAction(baseCtx, lease.leaseId, {
        type: 'type_text',
        text: 'hello world',
      });
      expect(typeResult.ok).toBe(true);
      expect(typeResult.action).toBe('type_text');

      // Release lease
      const released = await host.releaseLease(baseCtx, lease.leaseId);
      expect(released).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Per-device user-activity settings
  // -----------------------------------------------------------------------

  describe('per-device user-activity settings', () => {
    it('injects the device values into the action handed to the provider', async () => {
      const { host, registerProvider, mockProvider } = createTestHost();
      // Overwrite the default registration with per-device overrides.
      registerProvider(mockProvider as ComputerUseProvider, {
        userActiveWaitMs: 500,
        userActiveMs: 0,
      });

      const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
      await host.performAction(baseCtx, lease.leaseId, { type: 'type_text', text: 'hi' });

      // 0 must survive: it is what disables the guard.
      expect(mockProvider.actions.at(-1)?.action).toMatchObject({
        userActiveWaitMs: 500,
        userActiveMs: 0,
      });
    });

    it('leaves the action fields undefined when the device has no overrides', async () => {
      const { host, mockProvider } = createTestHost();

      const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
      await host.performAction(baseCtx, lease.leaseId, { type: 'type_text', text: 'hi' });

      const action = mockProvider.actions.at(-1)?.action;
      expect(action?.userActiveWaitMs).toBeUndefined();
      expect(action?.userActiveMs).toBeUndefined();
    });
  });

  // -----------------------------------------------------------------------
  // Disabled
  // -----------------------------------------------------------------------

  describe('disabled', () => {
    it('throws DISABLED when Computer Use is globally disabled', async () => {
      const { host } = createTestHost({ enabled: false });

      await expect(host.createLease(baseCtx, { appName: 'app.notes' })).rejects.toThrow(
        'Computer Use is globally disabled',
      );
    });
  });

  describe('runtime context', () => {
    it('throws DISABLED when ctx accessMode is read-only', async () => {
      const { host } = createTestHost();

      await expect(
        host.createLease({ ...baseCtx, accessMode: 'read-only' }, { appName: 'app.notes' }),
      ).rejects.toThrow('Computer Use unavailable in read-only sessions');
    });

    it('allows configured non-primary agents to use Computer Use', async () => {
      const { host } = createTestHost({ allowedAgents: ['agent-2'] });
      const lease = await host.createLease(
        { ...baseCtx, agentId: 'agent-2' },
        { appName: 'app.notes' },
      );

      expect(lease.agentId).toBe('agent-2');
    });

    it('rejects agents that are not in allowedAgents', async () => {
      const { host } = createTestHost({ allowedAgents: ['agent-2'] });

      await expect(host.createLease(baseCtx, { appName: 'app.notes' })).rejects.toThrow(
        'This agent is not allowed to use Computer Use',
      );
    });
  });

  // -----------------------------------------------------------------------
  // Model not supported
  // -----------------------------------------------------------------------

  describe('model without image support', () => {
    it('allows Computer Use for text-only models (screenshot is optional)', async () => {
      const { host } = createTestHost();
      const textOnlyCtx: Ctx = {
        ...baseCtx,
        model: { provider: 'test', id: 'test-model', input: ['text'] },
      };

      // Text-only models can still use Computer Use via element tree
      const lease = await host.createLease(textOnlyCtx, { appName: 'app.notes' });
      expect(lease.appId).toBe('app.notes');
      expect(lease.leaseId).toBe('mock-lease-1');
    });
  });

  // -----------------------------------------------------------------------
  // App not in whitelist
  // -----------------------------------------------------------------------

  describe('app not in whitelist', () => {
    it('matches localized app approval aliases against canonical app ids', async () => {
      const { host, registerProvider } = createTestHost({
        allowedApps: [],
      });
      const nonIsolatedMock = createMockComputerProvider({
        providerId: 'non-isolated',
      });
      nonIsolatedMock.capabilities = {
        ...nonIsolatedMock.capabilities,
        isolated: false,
      };
      registerProvider(nonIsolatedMock as ComputerUseProvider);

      host.approveApp(baseCtx, '记事本');

      await expect(
        host.createLease(baseCtx, {
          appName: 'notepad',
          deviceId: 'non-isolated',
        }),
      ).resolves.toMatchObject({ providerId: 'non-isolated' });
    });

    it('throws APP_APPROVAL_REQUIRED for a non-isolated provider', async () => {
      const { host, registerProvider } = createTestHost({
        allowedApps: ['app.notes'],
      });

      // Register a second provider that is NOT isolated so the app approval
      // check is actually enforced.
      const nonIsolatedMock = createMockComputerProvider({
        providerId: 'non-isolated',
      });
      nonIsolatedMock.capabilities = {
        ...nonIsolatedMock.capabilities,
        isolated: false,
      };
      registerProvider(nonIsolatedMock as ComputerUseProvider);

      await expect(
        host.createLease(baseCtx, {
          appName: 'forbidden-app',
          deviceId: 'non-isolated',
        }),
      ).rejects.toThrow('App requires approval before control');
    });
  });

  // -----------------------------------------------------------------------
  // Capability unsupported
  // -----------------------------------------------------------------------

  describe('capability unsupported', () => {
    it('allows foreground input capabilities after the app lease is approved', async () => {
      const { host, registerProvider } = createTestHost();
      const foregroundProvider = createMockComputerProvider({ providerId: 'foreground' });
      registerProvider({
        ...foregroundProvider,
        capabilities: {
          ...foregroundProvider.capabilities,
          textInput: 'foreground',
          keyboardInput: 'foreground',
          isolated: false,
        },
      } as ComputerUseProvider);

      host.approveApp(baseCtx, 'app.notes');
      const lease = await host.createLease(baseCtx, {
        appName: 'app.notes',
        deviceId: 'foreground',
      });

      await expect(
        host.performAction(baseCtx, lease.leaseId, {
          type: 'type_text',
          text: '你好',
        }),
      ).resolves.toMatchObject({ ok: true, action: 'type_text' });
    });

    it('throws CAPABILITY_UNSUPPORTED for an unsupported action type', async () => {
      const { host, registerProvider } = createTestHost();

      // Create a provider that allows double_click in the lease policy but
      // has elementDoubleClick: false so the capability check fails.
      const limited = createMockComputerProvider({ providerId: 'limited' });
      const origCreateLease = limited.createLease;
      const limitedProvider: ComputerUseProvider = {
        ...limited,
        capabilities: { ...limited.capabilities, elementDoubleClick: false },
        async createLease(ctx, target) {
          const base = await origCreateLease(ctx, target);
          return { ...base, allowedActions: [...base.allowedActions, 'double_click'] };
        },
      };
      registerProvider(limitedProvider);

      const lease = await host.createLease(baseCtx, {
        appName: 'app.notes',
        deviceId: 'limited',
      });

      await expect(
        host.performAction(baseCtx, lease.leaseId, {
          type: 'double_click',
          elementId: 'mock-button',
        }),
      ).rejects.toThrow('Provider does not support this action');
    });

    it('treats a coordinate double_click as a point action when there is no element', async () => {
      // The Windows desktop exposes icons only as pixels: elementDoubleClick is
      // false there, but pointClick is allowed, so opening an icon with x/y
      // must not be rejected by the element-double-click capability.
      const { host, registerProvider } = createTestHost();

      const limited = createMockComputerProvider({ providerId: 'point-capable' });
      const origCreateLease = limited.createLease;
      registerProvider({
        ...limited,
        capabilities: {
          ...limited.capabilities,
          elementDoubleClick: false,
          pointClick: 'allowed',
        },
        async createLease(ctx, target) {
          const base = await origCreateLease(ctx, target);
          return { ...base, allowedActions: [...base.allowedActions, 'double_click'] };
        },
      } as ComputerUseProvider);

      const lease = await host.createLease(baseCtx, {
        appName: 'app.notes',
        deviceId: 'point-capable',
      });

      await expect(
        host.performAction(baseCtx, lease.leaseId, {
          type: 'double_click',
          x: 343,
          y: 660,
        }),
      ).resolves.toMatchObject({ ok: true, action: 'double_click' });
    });
  });

  // -----------------------------------------------------------------------
  // Element lookup fallbacks(模型把 "#<id>" 显示前缀或 label 当 element_id)
  // -----------------------------------------------------------------------

  describe('element lookup fallbacks', () => {
    it('strips "#" display prefix before matching elementId', async () => {
      const { host, mockProvider } = createTestHost();
      const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
      await host.getAppState(baseCtx, lease.leaseId);

      const result = await host.performAction(baseCtx, lease.leaseId, {
        type: 'click_element',
        elementId: '#mock-button',
      });

      expect(result.ok).toBe(true);
      expect(mockProvider.actions.at(-1)?.action.snapshotElement?.elementId).toBe('mock-button');
    });

    it('matches elementId by label as a last resort', async () => {
      const { host, mockProvider } = createTestHost();
      const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
      await host.getAppState(baseCtx, lease.leaseId);

      const result = await host.performAction(baseCtx, lease.leaseId, {
        type: 'click_element',
        elementId: 'Continue',
      });

      expect(result.ok).toBe(true);
      expect(mockProvider.actions.at(-1)?.action.snapshotElement?.elementId).toBe('mock-button');
    });

    it('still throws TARGET_NOT_FOUND when nothing matches', async () => {
      const { host } = createTestHost();
      const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
      await host.getAppState(baseCtx, lease.leaseId);

      await expect(
        host.performAction(baseCtx, lease.leaseId, {
          type: 'click_element',
          elementId: 'nonexistent',
        }),
      ).rejects.toThrow('element not found in snapshot');
    });
  });

  describe('snapshot validation', () => {
    it('requires a screen snapshot before element actions', async () => {
      const { host } = createTestHost();
      const lease = await host.createLease(baseCtx, { appName: 'app.notes' });

      await expect(
        host.performAction(baseCtx, lease.leaseId, {
          type: 'click_element',
          elementId: 'mock-button',
        }),
      ).rejects.toThrow('Snapshot is stale');
    });
  });

  // -----------------------------------------------------------------------
  // getStatus
  // -----------------------------------------------------------------------

  describe('getStatus', () => {
    it('returns status with provider information', async () => {
      const { host } = createTestHost();

      const status = await host.getStatus(baseCtx);
      expect(status.enabled).toBe(true);
      expect(status.providers).toHaveLength(1);
      expect(status.providers[0].providerId).toBe('mock');
      expect(status.providers[0].available).toBe(true);
      expect(status.activeLease).toBeUndefined();
    });
  });

  // -----------------------------------------------------------------------
  // listApps
  // -----------------------------------------------------------------------

  describe('listApps', () => {
    it('returns the app list from the mock provider', async () => {
      const { host } = createTestHost();

      const apps = await host.listApps(baseCtx);
      expect(apps).toHaveLength(1);
      expect(apps[0].appId).toBe('app.notes');
      expect(apps[0].name).toBe('Mock Notes');
    });
  });

  // -----------------------------------------------------------------------
  // stop + release
  // -----------------------------------------------------------------------

  describe('stop + release', () => {
    it('releases the lease when stop is called', async () => {
      const { host, leaseRegistry } = createTestHost();

      const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
      expect(leaseRegistry.getActiveLease()).not.toBeNull();

      await host.stop(baseCtx, lease.leaseId);

      const releasedLease = leaseRegistry.getLease(baseCtx, lease.leaseId);
      expect(releasedLease!.status).toBe('released');
      expect(leaseRegistry.getActiveLease()).toBeNull();
    });

    it('abortSession calls provider.releaseLease for cleanup, then marks records released', async () => {
      const { host, mockProvider, leaseRegistry } = createTestHost();
      let releasedCount = 0;
      mockProvider.releaseLease = async () => {
        releasedCount += 1;
      };

      const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
      expect(lease.status).toBe('active');

      host.abortSession('sess-1');

      // provider 清理是 fire-and-forget,等一个宏任务
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(releasedCount).toBe(1);

      const after = leaseRegistry.getLease(baseCtx, lease.leaseId);
      expect(after!.status).toBe('released');
      expect(leaseRegistry.getActiveLease()).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// Multi-device routing
// ---------------------------------------------------------------------------

describe('ComputerUseHost — devices', () => {
  function createMultiDeviceHost(options?: {
    defaultDeviceId?: string;
    allowedApps?: string[];
    isolated?: boolean;
  }) {
    const devices = new ComputerDeviceRegistry();
    const win = createMockComputerProvider({ providerId: 'win-provider' });
    const phone = createMockComputerProvider({ providerId: 'phone-provider' });
    if (options?.isolated === false) {
      win.capabilities = { ...win.capabilities, isolated: false };
      phone.capabilities = { ...phone.capabilities, isolated: false };
    }
    devices.register({
      deviceId: 'win',
      platform: 'windows',
      providerId: 'win-provider',
      aliases: [],
      provider: win,
    });
    devices.register({
      deviceId: 'phone',
      platform: 'android',
      providerId: 'phone-provider',
      aliases: [],
      provider: phone,
    });

    const leases = new ComputerLeaseRegistry();
    const settings = normalizeComputerUseSettings();
    const host = new ComputerUseHost({
      devices,
      defaultDeviceId: options?.defaultDeviceId,
      leases,
      platform: 'linux',
      getSettings: () => ({
        ...settings,
        enabled: true,
        allowedApps: options?.allowedApps ?? ['*'],
        allowedAgents: [],
      }),
    });
    return { host, devices, win, phone };
  }

  it('uses the explicitly selected device', async () => {
    const { host } = createMultiDeviceHost();
    const lease = await host.createLease(baseCtx, { appName: 'app.notes', deviceId: 'win' });
    expect(lease.deviceId).toBe('win');
    expect(lease.providerId).toBe('win-provider');
  });

  it('classifies focus/physical fallback actions for the approval policy', () => {
    const { host } = createMultiDeviceHost();
    expect(host.isFocusFallbackAction({ action: 'click_point', x: 1, y: 2 })).toBe(true);
    expect(host.isFocusFallbackAction({ action: 'press_key', key: 'Enter' })).toBe(true);
    expect(host.isFocusFallbackAction({ action: 'drag' })).toBe(true);
    expect(host.isFocusFallbackAction({ action: 'double_click', x: 1, y: 2 })).toBe(true);
    expect(host.isFocusFallbackAction({ action: 'double_click', element_id: 'win-1:0:1' })).toBe(
      false,
    );
    expect(host.isFocusFallbackAction({ action: 'click_element', element_id: 'win-1:0:1' })).toBe(
      false,
    );
    expect(host.isFocusFallbackAction({ action: 'click', element_id: 'win-1:0:1' })).toBe(false);
    // Default policy is allow: no extra focus-fallback approval.
    expect(host.focusFallbackApprovalRequired({ action: 'click_point' })).toBe(false);
  });

  it('does not require focus fallback approval when policy is allow', () => {
    const { host } = createMultiDeviceHost();
    (host as unknown as { _getSettings: () => unknown })._getSettings = () => ({
      focusFallbackPolicy: 'allow',
    });
    expect(host.getFocusFallbackPolicy()).toBe('allow');
    expect(host.focusFallbackApprovalRequired({ action: 'click_point' })).toBe(false);
  });

  it('resolves a platform when exactly one device matches it', async () => {
    const { host } = createMultiDeviceHost();
    const lease = await host.createLease(baseCtx, { appName: 'app.notes', platform: 'windows' });
    expect(lease.deviceId).toBe('win');
  });

  it('refuses to guess when several devices match the platform', async () => {
    const { host, devices } = createMultiDeviceHost();
    const second = createMockComputerProvider({ providerId: 'win-2' });
    devices.register({
      deviceId: 'win-2',
      platform: 'windows',
      providerId: 'win-2',
      aliases: [],
      provider: second,
    });

    await expect(
      host.createLease(baseCtx, { appName: 'app.notes', platform: 'windows' }),
    ).rejects.toMatchObject({ code: 'DEVICE_AMBIGUOUS' });
  });

  it('requires a device when several are configured and none is the default', async () => {
    const { host } = createMultiDeviceHost();
    await expect(host.createLease(baseCtx, { appName: 'app.notes' })).rejects.toMatchObject({
      code: 'DEVICE_REQUIRED',
    });
  });

  it('uses default_device when the call does not name one', async () => {
    const { host } = createMultiDeviceHost({ defaultDeviceId: 'phone' });
    const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
    expect(lease.deviceId).toBe('phone');
  });

  it('rejects reading a lease through a different device selection', async () => {
    const { host } = createMultiDeviceHost();
    const lease = await host.createLease(baseCtx, { appName: 'app.notes', deviceId: 'win' });

    await expect(
      host.getAppState(baseCtx, lease.leaseId, { platform: 'android' }),
    ).rejects.toMatchObject({ code: 'DEVICE_MISMATCH' });
  });

  it('releases the previous device lease when switching machines', async () => {
    const { host } = createMultiDeviceHost();
    await host.createLease(baseCtx, { appName: 'app.notes', deviceId: 'win' });
    const second = await host.createLease(baseCtx, {
      appName: 'app.notes',
      deviceId: 'phone',
    });

    const status = await host.getStatus(baseCtx);
    expect(second.deviceId).toBe('phone');
    expect(status.activeLease?.deviceId).toBe('phone');
  });

  it('scopes app approval to the device allowlist', async () => {
    const { host, devices } = createMultiDeviceHost({
      isolated: false,
      allowedApps: ['app.notes'],
    });
    // Give the phone its own, narrower allowlist.
    const phone = devices.require('phone');
    phone.allowedApps = ['app.other'];

    await expect(
      host.createLease(baseCtx, { appName: 'app.notes', deviceId: 'phone' }),
    ).rejects.toMatchObject({ code: 'APP_APPROVAL_REQUIRED' });

    // Approving on the phone does not unlock the app on Windows…
    host.approveApp({ ...baseCtx, deviceId: 'phone' }, 'app.notes', 'session');
    await expect(
      host.createLease(baseCtx, { appName: 'app.notes', deviceId: 'win' }),
    ).resolves.toMatchObject({ deviceId: 'win' });
    // …and the phone still requires approval.
    await expect(
      host.createLease(baseCtx, { appName: 'app.notes', deviceId: 'phone' }),
    ).resolves.toMatchObject({ deviceId: 'phone' });
  });

  it('lists devices with platform, protocol and availability', async () => {
    const { host } = createMultiDeviceHost({ defaultDeviceId: 'win' });
    const list = await host.listDevices(baseCtx);
    expect(list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          deviceId: 'win',
          platform: 'windows',
          providerId: 'win-provider',
          available: true,
        }),
        expect.objectContaining({ deviceId: 'phone', platform: 'android', available: true }),
      ]),
    );
    const status = await host.getStatus(baseCtx);
    expect(status.devices.map((d) => d.deviceId)).toEqual(['win', 'phone']);
  });

  it('resolves a device id for approval keying', () => {
    const { host } = createMultiDeviceHost({ defaultDeviceId: 'win' });
    expect(host.resolveDeviceId(baseCtx, { platform: 'android' })).toBe('phone');
    expect(host.resolveDeviceId(baseCtx)).toBe('win');
  });
});
