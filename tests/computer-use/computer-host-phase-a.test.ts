import { describe, it, expect } from 'vitest';
import { ComputerUseHost } from '../../src/computer-use/computer-host';
import { ComputerLeaseRegistry } from '../../src/computer-use/lease-registry';
import {
  ComputerDeviceRegistry,
  normalizeComputerUsePlatform,
} from '../../src/computer-use/device-registry';
import { createMockComputerProvider } from '../../src/computer-use/providers/mock-provider';
import { normalizeComputerUseSettings } from '../../src/computer-use/settings';
import type { Ctx, UIElement } from '../../src/computer-use/types';
import type { ComputerUseProvider } from '../../src/computer-use/provider-contract';

const baseCtx: Ctx = { sessionPath: 'sess-a', agentId: 'agent-a' };

function createHost(provider: ComputerUseProvider = createMockComputerProvider()) {
  const devices = new ComputerDeviceRegistry();
  devices.register({
    deviceId: provider.providerId,
    platform: normalizeComputerUsePlatform(provider.capabilities.platform),
    providerId: provider.providerId,
    aliases: [],
    provider,
  });
  const settings = normalizeComputerUseSettings();
  const host = new ComputerUseHost({
    devices,
    defaultDeviceId: provider.providerId,
    leases: new ComputerLeaseRegistry(),
    platform: 'linux',
    getSettings: () => ({
      ...settings,
      enabled: true,
      allowedApps: ['app.notes'],
    }),
  });
  return { host, provider };
}

describe('ComputerUseHost Phase A', () => {
  it('returns refs and a page cursor from view_screen', async () => {
    const { host } = createHost();
    const lease = await host.createLease(baseCtx, { appName: 'app.notes' });

    const first = await host.getAppState(baseCtx, lease.leaseId, { maxElements: 1 });
    expect(first.elements).toHaveLength(1);
    expect(first.elements[0].ref).toMatch(/^@.+:e1$/);
    expect(first.pageInfo).toMatchObject({ total: 2, shown: 1, offset: 0, page: 1 });
    expect(first.pageInfo.nextCursor).toBeDefined();

    const second = await host.getAppState(baseCtx, lease.leaseId, {
      cursor: first.pageInfo.nextCursor,
      maxElements: 1,
    });
    expect(second.elements).toHaveLength(1);
    expect(second.elements[0].ref).toMatch(/^@.+:e2$/);
    expect(second.pageInfo.nextCursor).toBeUndefined();
  });

  it('filters elements by role/name', async () => {
    const { host } = createHost();
    const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
    const state = await host.getAppState(baseCtx, lease.leaseId, { filter: 'textbox' });
    expect(state.elements.map((e) => e.elementId)).toEqual(['mock-input']);
    expect(state.pageInfo.filtered).toBe(true);
  });

  it('dispatches an action addressed by ref and reports effects/telemetry', async () => {
    const { host, provider } = createHost();
    const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
    const state = await host.getAppState(baseCtx, lease.leaseId);
    const ref = state.elements[0].ref!;

    const result = await host.performAction(baseCtx, lease.leaseId, {
      type: 'click_element',
      ref,
    });

    expect(result.ok).toBe(true);
    expect(result.effects).toEqual(['semantic_write']);
    expect(result.durationMs).toBeTypeOf('number');
    expect(result.platformCalls).toBeGreaterThanOrEqual(1);
    expect(
      (provider as ReturnType<typeof createMockComputerProvider>).actions.at(-1)?.action
        .snapshotElement?.elementId,
    ).toBe('mock-button');
  });

  it('rejects a ref from another lease', async () => {
    // The mock provider reuses one lease id; real providers mint a new one per
    // lease, which is what makes the ref scope check meaningful.
    const base = createMockComputerProvider();
    let counter = 0;
    const uniqueLeases: ComputerUseProvider = {
      ...base,
      async createLease(ctx, target) {
        const lease = await base.createLease(ctx, target);
        counter += 1;
        return { ...lease, leaseId: `${lease.leaseId}-${counter}` };
      },
    };
    const { host } = createHost(uniqueLeases);
    const first = await host.createLease(baseCtx, { appName: 'app.notes' });
    const state = await host.getAppState(baseCtx, first.leaseId);
    const ref = state.elements[0].ref!;

    // A new lease takes over the single active lease slot.
    const second = await host.createLease(baseCtx, { appName: 'app.notes' });

    await expect(
      host.performAction(baseCtx, second.leaseId, { type: 'click_element', ref }),
    ).rejects.toMatchObject({ code: 'REF_SCOPE_MISMATCH' });
  });

  it('rejects a disabled element in preflight with a structured result', async () => {
    const mock = createMockComputerProvider();
    const disabled: UIElement = {
      elementId: 'disabled-button',
      role: 'button',
      label: 'Disabled',
      bounds: { x: 10, y: 10, width: 50, height: 20 },
      enabled: false,
      actions: ['Invoke'],
    };
    const provider: ComputerUseProvider = {
      ...mock,
      async getAppState(ctx, lease, options) {
        const state = await mock.getAppState(ctx, lease, options);
        return { ...state, elements: [disabled] };
      },
    };
    const { host } = createHost(provider);
    const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
    await host.getAppState(baseCtx, lease.leaseId);

    const result = await host.performAction(baseCtx, lease.leaseId, {
      type: 'click_element',
      elementId: 'disabled-button',
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^ELEMENT_DISABLED:/);
    expect(result.retryable).toBe(true);
    expect(result.suggestion).toBeTruthy();
  });
});
