import { describe, it, expect } from 'vitest';
import { ComputerUseHost } from '../../src/computer-use/computer-host';
import { ComputerLeaseRegistry } from '../../src/computer-use/lease-registry';
import {
  ComputerDeviceRegistry,
  normalizeComputerUsePlatform,
} from '../../src/computer-use/device-registry';
import { createMockComputerProvider } from '../../src/computer-use/providers/mock-provider';
import { normalizeComputerUseSettings } from '../../src/computer-use/settings';
import { ComputerRefStore } from '../../src/computer-use/ref-store';
import type { Ctx, UIElement } from '../../src/computer-use/types';
import type { ComputerUseProvider } from '../../src/computer-use/provider-contract';

const baseCtx: Ctx = { sessionPath: 'sess-a', agentId: 'agent-a' };

function createHost(
  provider: ComputerUseProvider = createMockComputerProvider(),
  options?: { refStore?: ComputerRefStore },
) {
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
    refStore: options?.refStore,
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

  it('preserves notice and truncation when paging from a stored snapshot', async () => {
    const mock = createMockComputerProvider();
    const provider: ComputerUseProvider = {
      ...mock,
      async getAppState(ctx, lease, options) {
        const state = await mock.getAppState(ctx, lease, options);
        return { ...state, notice: 'screen locked', truncated: true };
      },
    };
    const { host } = createHost(provider);
    const lease = await host.createLease(baseCtx, { appName: 'app.notes' });

    const first = await host.getAppState(baseCtx, lease.leaseId, { maxElements: 1 });
    expect(first.notice).toBe('screen locked');
    expect(first.pageInfo.truncated).toBe(true);

    const second = await host.getAppState(baseCtx, lease.leaseId, {
      cursor: first.pageInfo.nextCursor,
      maxElements: 1,
    });
    expect(second.notice).toBe('screen locked');
    expect(second.pageInfo.truncated).toBe(true);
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
    // One provider action + one witness readback.
    expect(result.platformCalls).toBe(2);
    expect(
      (provider as ReturnType<typeof createMockComputerProvider>).actions.at(-1)?.action
        .snapshotElement?.elementId,
    ).toBe('mock-button');
  });

  it('witness readback asks for the tree only (screenshot:false)', async () => {
    const mock = createMockComputerProvider();
    const seen: Array<{ screenshot?: boolean } | undefined> = [];
    const recording: ComputerUseProvider = {
      ...mock,
      async getAppState(ctx, lease, options) {
        seen.push(options);
        return mock.getAppState(ctx, lease, options);
      },
    };
    const { host } = createHost(recording);
    const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
    const state = await host.getAppState(baseCtx, lease.leaseId);

    await host.performAction(baseCtx, lease.leaseId, {
      type: 'click_element',
      ref: state.elements[0].ref!,
    });

    expect(seen.at(-1)).toMatchObject({ screenshot: false });
  });

  it('rejects a ref from another session that shares the ref store', async () => {
    // Two hosts sharing one RefStore: the same device/lease id but a different
    // session, which is what the scope check must reject.
    const refs = new ComputerRefStore();
    const provider = createMockComputerProvider();
    const { host: hostA } = createHost(provider, { refStore: refs });
    const leaseA = await hostA.createLease(baseCtx, { appName: 'app.notes' });
    const state = await hostA.getAppState(baseCtx, leaseA.leaseId);
    const ref = state.elements[0].ref!;

    const ctxB: Ctx = { sessionPath: 'sess-b', agentId: 'agent-b' };
    const { host: hostB } = createHost(provider, { refStore: refs });
    const leaseB = await hostB.createLease(ctxB, { appName: 'app.notes' });

    await expect(
      hostB.performAction(ctxB, leaseB.leaseId, { type: 'click_element', ref }),
    ).rejects.toMatchObject({ code: 'REF_SCOPE_MISMATCH' });
  });

  it('purges refs when a new lease takes over', async () => {
    const { host } = createHost();
    const first = await host.createLease(baseCtx, { appName: 'app.notes' });
    const state = await host.getAppState(baseCtx, first.leaseId);
    const ref = state.elements[0].ref!;

    await host.createLease(baseCtx, { appName: 'app.notes' });

    await expect(
      host.performAction(baseCtx, null, { type: 'click_element', ref }),
    ).rejects.toMatchObject({ code: 'REF_INVALID' });
  });

  it('resolves a stale ref against the current tree instead of throwing STALE_SNAPSHOT', async () => {
    const mock = createMockComputerProvider();
    let reads = 0;
    const shrinking: ComputerUseProvider = {
      ...mock,
      async getAppState(ctx, lease, options) {
        reads += 1;
        const state = await mock.getAppState(ctx, lease, options);
        // First read has the button; every later read has only the input, so
        // the retained ref cannot rebind and stays on the old snapshot.
        const elements =
          reads === 1
            ? state.elements
            : state.elements.filter((element: UIElement) => element.elementId !== 'mock-button');
        return { ...state, elements };
      },
    };
    const { host } = createHost(shrinking);
    const lease = await host.createLease(baseCtx, { appName: 'app.notes' });
    const first = await host.getAppState(baseCtx, lease.leaseId);
    const ref = first.elements.find((e) => e.elementId === 'mock-button')!.ref!;

    // New snapshot without the element: the ref keeps its old snapshot id.
    await host.getAppState(baseCtx, lease.leaseId);

    await expect(
      host.performAction(baseCtx, lease.leaseId, { type: 'click_element', ref }),
    ).rejects.toMatchObject({ code: 'TARGET_NOT_FOUND', detail: { retryable: true } });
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
