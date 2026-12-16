import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  LocalWindowsProvider,
  WINDOWS_STATE_CACHE_MAX_ENTRIES,
  WINDOWS_STATE_CACHE_TTL_MS,
} from '../../src/computer-use/providers/local-windows.js';
import type { Ctx, Lease } from '../../src/computer-use/types.js';

// ---------------------------------------------------------------------------
// Mock the UIA client: record every request so tests can assert that
// click_element never carries coordinates and no input injection occurs.
// ---------------------------------------------------------------------------

const { requests, MOCK_RESPONSES } = vi.hoisted(() => {
  const requests: Array<{ cmd: string; payload: Record<string, unknown> }> = [];
  const MOCK_RESPONSES: Record<
    string,
    {
      ok: boolean;
      result?: unknown;
      error?: {
        code: string;
        message: string;
        focusStolen?: boolean;
        foregroundRestored?: boolean;
        retryAfterMs?: number;
      };
    }
  > = {};
  return { requests, MOCK_RESPONSES };
});

vi.mock('../../src/computer-use/win-uia/uia-client.js', () => {
  return {
    UiaClient: class {
      request(cmd: string, payload: Record<string, unknown> = {}) {
        requests.push({ cmd, payload });
        return Promise.resolve(MOCK_RESPONSES[cmd] ?? { ok: true, result: {} });
      }
    },
  };
});

const DEFAULT_CTX: Ctx = { sessionPath: '/test', agentId: 'test-agent' };

function makeLease(overrides?: Partial<Lease>): Lease {
  return {
    leaseId: 'win-test',
    sessionPath: '/test',
    agentId: 'test-agent',
    providerId: 'windows:local',
    appId: 'notepad',
    windowId: '524318',
    createdAt: new Date().toISOString(),
    status: 'active',
    allowedActions: ['click_element', 'click_point', 'type_text', 'press_key', 'scroll', 'stop'],
    providerState: { hwnd: 524318, windowTitle: 'Notepad', targetApp: 'notepad' },
    ...overrides,
  };
}

describe('LocalWindowsProvider', () => {
  beforeEach(() => {
    requests.length = 0;
    for (const k of Object.keys(MOCK_RESPONSES)) delete MOCK_RESPONSES[k];
  });

  it('advertises semantic element actions (no input injection)', () => {
    const provider = new LocalWindowsProvider();
    expect(provider.capabilities.accessibilityTree).toBe(true);
    expect(provider.capabilities.elementActions).toBe('semantic');
    expect(provider.capabilities.textInput).toBe('semantic');
    expect(provider.capabilities.backgroundControl).toBe('full');
    expect(provider.capabilities.requiresForegroundForInput).toBe(false);
    expect(provider.capabilities.elementDoubleClick).toBe(true);
  });

  it('getAppState maps a single get-app-state round trip', async () => {
    MOCK_RESPONSES['get-app-state'] = {
      ok: true,
      result: {
        hwnd: 524318,
        gen: 3,
        windowTitle: 'Untitled - Notepad',
        display: { width: 1920, height: 1080 },
        elements: [
          {
            elementId: 'win-524318:3:7',
            role: 'button',
            label: 'Save',
            bounds: { x: 10, y: 20, width: 80, height: 30 },
            enabled: true,
            actions: ['Invoke'],
          },
          {
            elementId: 'win-524318:3:9',
            role: 'textbox',
            label: 'Editor',
            bounds: { x: 0, y: 60, width: 500, height: 400 },
            enabled: true,
            sensitive: false,
          },
        ],
        screenshot: 'aGVsbG8=',
        truncated: false,
      },
    };
    const provider = new LocalWindowsProvider();
    const state = await provider.getAppState(DEFAULT_CTX, makeLease());

    expect(requests).toHaveLength(1);
    expect(requests[0].cmd).toBe('get-app-state');
    expect(requests[0].payload.hwnd).toBe(524318);

    expect(state.mode).toBe('vision-native');
    expect(state.windowTitle).toBe('Untitled - Notepad');
    expect(state.display).toEqual({ width: 1920, height: 1080 });
    expect(state.elements).toHaveLength(2);
    expect(state.elements[0]).toMatchObject({
      elementId: 'win-524318:3:7',
      role: 'button',
      label: 'Save',
      bounds: { x: 10, y: 20, width: 80, height: 30 },
      enabled: true,
      actions: ['Invoke'],
    });
    expect(state.elements[1].role).toBe('textbox');
    expect(state.screenshot).toBeDefined();
  });

  it('keeps the virtual-desktop origin from the helper display', async () => {
    MOCK_RESPONSES['get-app-state'] = {
      ok: true,
      result: {
        hwnd: 524318,
        display: { x: -1920, y: 0, width: 3840, height: 1080 },
        elements: [],
      },
    };
    const provider = new LocalWindowsProvider();
    const state = await provider.getAppState(DEFAULT_CTX, makeLease());
    expect(state.display).toEqual({ x: -1920, y: 0, width: 3840, height: 1080 });
  });

  it('passes depth and screenshot:false to the helper and maps offscreen', async () => {
    MOCK_RESPONSES['get-app-state'] = {
      ok: true,
      result: {
        hwnd: 524318,
        windowTitle: 'Untitled - Notepad',
        display: { width: 1920, height: 1080 },
        elements: [
          {
            elementId: 'win-524318:1:1',
            role: 'button',
            label: 'Hidden',
            bounds: { x: 0, y: 0, width: 10, height: 10 },
            enabled: true,
            offscreen: true,
            actions: ['Invoke'],
          },
        ],
      },
    };
    const provider = new LocalWindowsProvider();
    const state = await provider.getAppState(DEFAULT_CTX, makeLease(), {
      depth: 5,
      screenshot: false,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].payload).toMatchObject({ depth: 5, screenshot: false });
    expect(state.screenshot).toBeUndefined();
    expect(state.elements[0].offscreen).toBe(true);
  });

  it('fullscreen captures the desktop (no hwnd) and reports the real screen size', async () => {
    // IHDR width/height only: enough for the provider's PNG size probe.
    const png = (() => {
      const buf = Buffer.alloc(24);
      buf.writeUInt32BE(0x49484452, 12);
      buf.writeUInt32BE(2560, 16);
      buf.writeUInt32BE(1440, 20);
      return buf.toString('base64');
    })();
    MOCK_RESPONSES['screenshot'] = { ok: true, result: { screenshot: png } };

    const provider = new LocalWindowsProvider();
    const state = await provider.getAppState(DEFAULT_CTX, makeLease(), { fullscreen: true });

    expect(requests).toEqual([{ cmd: 'screenshot', payload: {} }]);
    expect(state.display).toEqual({ width: 2560, height: 1440 });
    expect(state.elements).toEqual([]);
    expect(state.windowTitle).toBe('Desktop');
    expect(state.screenshot?.data).toBe(png);
  });

  it('click_element sends only the elementId — never coordinates', async () => {
    MOCK_RESPONSES['click-element'] = { ok: true, result: { clicked: true } };
    const provider = new LocalWindowsProvider();
    const lease = makeLease();

    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
      elementId: 'win-524318:3:7',
      snapshotElement: {
        elementId: 'win-524318:3:7',
        role: 'button',
        bounds: { x: 10, y: 20, width: 80, height: 30 },
        enabled: true,
      },
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].cmd).toBe('click-element');
    expect(requests[0].payload).toEqual({ elementId: 'win-524318:3:7' });
    expect(requests[0].payload).not.toHaveProperty('x');
    expect(requests[0].payload).not.toHaveProperty('y');
  });

  it('type_text sends text with the element id (no clipboard involvement)', async () => {
    MOCK_RESPONSES['type-text'] = { ok: true, result: { typed: true } };
    const provider = new LocalWindowsProvider();

    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'type_text',
      elementId: 'win-524318:3:9',
      text: '你好 world',
    });

    expect(result.ok).toBe(true);
    expect(requests[0].cmd).toBe('type-text');
    expect(requests[0].payload).toEqual({ elementId: 'win-524318:3:9', text: '你好 world' });
  });

  it('click_point sends coordinates plus the lease window hwnd (PostMessage chain target)', async () => {
    MOCK_RESPONSES['click-point'] = { ok: true, result: { clicked: true } };
    const provider = new LocalWindowsProvider();

    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_point',
      x: 500,
      y: 300,
    });

    expect(result.ok).toBe(true);
    expect(requests[0].cmd).toBe('click-point');
    expect(requests[0].payload).toEqual({ x: 500, y: 300, hwnd: 524318 });
  });

  it('double_click on an element routes to click-element with clickCount 2', async () => {
    MOCK_RESPONSES['click-element'] = {
      ok: true,
      result: { clicked: true, mechanism: 'postmessage:double-click' },
    };
    const provider = new LocalWindowsProvider();

    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'double_click',
      elementId: 'win-524318:1:3',
    });

    expect(result.ok).toBe(true);
    expect(result.mechanism).toBe('postmessage:double-click');
    expect(requests[0].cmd).toBe('click-element');
    expect(requests[0].payload).toEqual({ elementId: 'win-524318:1:3', clickCount: 2 });
  });

  it('double_click posts a single double-click command with the lease hwnd', async () => {
    MOCK_RESPONSES['double-click'] = { ok: true, result: { clicked: true } };
    const provider = new LocalWindowsProvider();

    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'double_click',
      x: 100,
      y: 200,
    });

    expect(result.ok).toBe(true);
    expect(requests[0].cmd).toBe('double-click');
    expect(requests[0].payload).toEqual({ x: 100, y: 200, hwnd: 524318 });
  });

  it('drag posts the start and end points plus the lease hwnd', async () => {
    MOCK_RESPONSES['drag'] = {
      ok: true,
      result: { dragged: true, mechanism: 'postmessage:drag', focusStolen: false },
    };
    const provider = new LocalWindowsProvider();

    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'drag',
      fromX: 10,
      fromY: 20,
      x: 110,
      y: 220,
    });

    expect(result.ok).toBe(true);
    expect(result.mechanism).toBe('postmessage:drag');
    expect(requests[0].cmd).toBe('drag');
    expect(requests[0].payload).toEqual({
      fromX: 10,
      fromY: 20,
      toX: 110,
      toY: 220,
      hwnd: 524318,
    });
  });

  it('drag without a start point fails with a structured hint', async () => {
    const provider = new LocalWindowsProvider();

    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'drag',
      x: 110,
      y: 220,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('from_x/from_y');
    expect(result.suggestion).toBeTruthy();
    expect(requests).toHaveLength(0);
  });

  it('forwards userActiveWaitMs and force into the helper payload', async () => {
    MOCK_RESPONSES['press-key'] = { ok: true, result: { key: 'Enter' } };
    const provider = new LocalWindowsProvider({ userActiveWaitMs: 500 });

    await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: 'Enter',
      force: true,
    });

    expect(requests[0].cmd).toBe('press-key');
    expect(requests[0].payload).toMatchObject({ userActiveWaitMs: 500, force: true });
  });

  it('prefers the action user-activity values over the constructor option', async () => {
    MOCK_RESPONSES['press-key'] = { ok: true, result: { key: 'Enter' } };
    const provider = new LocalWindowsProvider({ userActiveWaitMs: 500 });

    await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: 'Enter',
      userActiveWaitMs: 750,
      // 0 disables the guard, so it must not be dropped as falsy.
      userActiveMs: 0,
    });

    expect(requests[0].payload).toMatchObject({ userActiveWaitMs: 750, userActiveMs: 0 });
  });

  it('maps a helper retryAfterMs onto the failed action result', async () => {
    MOCK_RESPONSES['press-key'] = {
      ok: false,
      error: {
        code: 'USER_ACTIVE',
        message: 'User is actively using the computer; retry later',
        retryAfterMs: 1000,
      },
    };
    const provider = new LocalWindowsProvider();

    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: 'Enter',
    });

    expect(result.ok).toBe(false);
    expect(result.retryAfterMs).toBe(1000);
    expect(result.retryable).toBe(true);
  });

  it('press_key targets the lease window hwnd', async () => {
    MOCK_RESPONSES['press-key'] = { ok: true, result: { key: 'Enter' } };
    const provider = new LocalWindowsProvider();

    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: 'Enter',
    });

    expect(result.ok).toBe(true);
    expect(requests[0].cmd).toBe('press-key');
    expect(requests[0].payload).toEqual({ hwnd: 524318, key: 'Enter', focusSteal: false });
  });

  it('maps server ELEMENT_STALE_TREE to an action failure', async () => {
    MOCK_RESPONSES['click-element'] = {
      ok: false,
      error: { code: 'ELEMENT_STALE_TREE', message: 'Stale element' },
    };
    const provider = new LocalWindowsProvider();

    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_element',
      elementId: 'win-524318:9:1',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('Stale');
  });

  it('createLease launches without focus and skips the foreground read', async () => {
    MOCK_RESPONSES['launch-app'] = { ok: true, result: { pid: 4242, hwnd: 524318 } };
    const provider = new LocalWindowsProvider();

    const lease = await provider.createLease(DEFAULT_CTX, { appName: 'notepad' });

    // With focus-free launch the foreground after launch is the caller's own
    // window - reading it would store a wrong title/rect on the lease.
    expect(requests.map((r) => r.cmd)).toEqual(['launch-app']);
    expect(requests[0].payload).toEqual({ name: 'notepad' });
    expect(lease.providerState).toMatchObject({ hwnd: 524318, targetApp: 'notepad' });
  });

  it('createLease fails instead of leasing the foreground when launch yields no window', async () => {
    MOCK_RESPONSES['launch-app'] = { ok: true, result: { pid: 4242, hwnd: 0 } };
    MOCK_RESPONSES['get-foreground'] = {
      ok: true,
      result: {
        hwnd: 524318,
        title: 'Notepad',
        windowRect: { x: 0, y: 0, width: 800, height: 600 },
      },
    };
    const provider = new LocalWindowsProvider();

    await expect(provider.createLease(DEFAULT_CTX, { appName: 'notepad' })).rejects.toThrow(
      /no window appeared/,
    );
    // Never bind the lease to whatever happens to be in front.
    expect(requests.map((r) => r.cmd)).toEqual(['launch-app']);
  });

  it('activateOnly uses focus-app and its returned window title', async () => {
    MOCK_RESPONSES['focus-app'] = {
      ok: true,
      result: { pid: 4242, hwnd: 524318, title: 'Notepad' },
    };
    const provider = new LocalWindowsProvider();

    const lease = await provider.createLease(DEFAULT_CTX, {
      appName: 'notepad',
      activateOnly: true,
    });

    expect(requests.map((r) => r.cmd)).toEqual(['focus-app']);
    expect(lease.providerState).toMatchObject({ hwnd: 524318, windowTitle: 'Notepad' });
  });

  it('getStatus reports unavailable when the server is unreachable', async () => {
    MOCK_RESPONSES['ping'] = { ok: false, error: { code: 'SERVER_CRASHED', message: 'no server' } };
    const provider = new LocalWindowsProvider();
    const status = await provider.getStatus(DEFAULT_CTX);
    expect(status.available).toBe(false);
  });

  it('maps AutomationId/NativeWindowHandle into UIElement.locator', async () => {
    MOCK_RESPONSES['get-app-state'] = {
      ok: true,
      result: {
        hwnd: 524318,
        gen: 1,
        display: { width: 1920, height: 1080 },
        elements: [
          {
            elementId: 'win-524318:1:2',
            role: 'button',
            label: 'OK',
            automationId: 'okBtn',
            nativeId: 0,
            bounds: { x: 1, y: 2, width: 3, height: 4 },
            enabled: true,
            actions: ['Invoke'],
          },
          {
            elementId: 'win-524318:1:3',
            role: 'textbox',
            label: 'Editor',
            automationId: '',
            nativeId: 4242,
            bounds: { x: 0, y: 0, width: 10, height: 10 },
            enabled: true,
          },
        ],
      },
    };
    const provider = new LocalWindowsProvider();
    const state = await provider.getAppState(DEFAULT_CTX, makeLease());

    expect(state.elements[0].locator).toMatchObject({
      automationId: 'okBtn',
      role: 'button',
      name: 'OK',
    });
    expect(state.elements[0].locator?.nativeId).toBeUndefined();

    expect(state.elements[1].locator).toMatchObject({
      nativeId: 4242,
      role: 'textbox',
      name: 'Editor',
    });
    expect(state.elements[1].locator?.automationId).toBeUndefined();
  });

  it('passes through coordinate route focus/foreground evidence', async () => {
    MOCK_RESPONSES['click-point'] = {
      ok: true,
      result: {
        clicked: true,
        mechanism: 'postmessage:click',
        focusStolen: true,
        foregroundRestored: true,
      },
    };
    const provider = new LocalWindowsProvider();
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_point',
      x: 500,
      y: 300,
    });

    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      mechanism: 'postmessage:click',
      focusStolen: true,
      foregroundRestored: true,
    });
  });

  it('passes through UIA pattern witness metadata (verified/observedChanges)', async () => {
    MOCK_RESPONSES['click-element'] = {
      ok: true,
      result: {
        clicked: true,
        mechanism: 'uia:TogglePattern',
        focusStolen: false,
        verified: true,
        observedChanges: { toggleState: 1 },
      },
    };
    const provider = new LocalWindowsProvider();
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_element',
      elementId: 'win-524318:3:1',
    });

    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      mechanism: 'uia:TogglePattern',
      focusStolen: false,
      verified: true,
      observedChanges: { toggleState: 1 },
    });
  });

  it('maps ELEMENT_STALE_TREE to a retryable error with a suggestion', async () => {
    MOCK_RESPONSES['click-element'] = {
      ok: false,
      error: { code: 'ELEMENT_STALE_TREE', message: 'Stale element' },
    };
    const provider = new LocalWindowsProvider();
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_element',
      elementId: 'win-524318:9:1',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('Stale');
    expect(result.retryable).toBe(true);
    expect(result.suggestion).toBeTruthy();
  });

  it('maps UIPI_BLOCKED to a non-retryable elevation suggestion', async () => {
    MOCK_RESPONSES['click-point'] = {
      ok: false,
      error: { code: 'UIPI_BLOCKED', message: 'Target window is elevated' },
    };
    const provider = new LocalWindowsProvider();
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_point',
      x: 1,
      y: 2,
    });

    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.suggestion).toContain('elevated');
  });

  it('maps ELEMENT_NO_ACTION to non-retryable type/coordinate guidance', async () => {
    MOCK_RESPONSES['click-element'] = {
      ok: false,
      error: { code: 'ELEMENT_NO_ACTION', message: 'No action' },
    };
    const provider = new LocalWindowsProvider();
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_element',
      elementId: 'win-524318:3:1',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('No action');
    expect(result.retryable).toBe(false);
    expect(result.suggestion).toContain('type_text');
  });

  it('caches within the TTL and invalidates after every write action (B4)', async () => {
    MOCK_RESPONSES['get-app-state'] = {
      ok: true,
      result: {
        hwnd: 524318,
        gen: 1,
        display: { width: 1920, height: 1080 },
        elements: [],
        screenshot: 'aGVsbG8=',
      },
    };
    const provider = new LocalWindowsProvider();
    const lease = makeLease();

    await provider.getAppState(DEFAULT_CTX, lease);
    await provider.getAppState(DEFAULT_CTX, lease);
    expect(requests.filter((r) => r.cmd === 'get-app-state')).toHaveLength(1);

    // Any write-capable action drops the tree, even without a witness: a
    // PostMessage key can close a dialog and an Invoke can change the tree.
    MOCK_RESPONSES['press-key'] = {
      ok: true,
      result: { key: 'Enter', mechanism: 'postmessage:keyboard', focusStolen: false },
    };
    const first = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Enter',
    });
    expect(first.platformCalls).toBe(1);
    expect(typeof first.durationMs).toBe('number');
    await provider.getAppState(DEFAULT_CTX, lease);
    expect(requests.filter((r) => r.cmd === 'get-app-state')).toHaveLength(2);

    // fresh:true is the host witness readback: it must never be served cached.
    await provider.getAppState(DEFAULT_CTX, lease);
    expect(requests.filter((r) => r.cmd === 'get-app-state')).toHaveLength(2);
    await provider.getAppState(DEFAULT_CTX, lease, { fresh: true });
    expect(requests.filter((r) => r.cmd === 'get-app-state')).toHaveLength(3);

    // releaseLease clears the lease's entry.
    await provider.releaseLease(DEFAULT_CTX, lease);
    await provider.getAppState(DEFAULT_CTX, lease);
    expect(requests.filter((r) => r.cmd === 'get-app-state')).toHaveLength(4);
  });

  it('expires a cached tree after the TTL and caps the cache size (B4)', async () => {
    MOCK_RESPONSES['get-app-state'] = {
      ok: true,
      result: {
        hwnd: 524318,
        gen: 1,
        display: { width: 1, height: 1 },
        elements: [],
        screenshot: 'aGVsbG8=',
      },
    };
    const provider = new LocalWindowsProvider();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);

    const lease = makeLease();
    await provider.getAppState(DEFAULT_CTX, lease);
    await provider.getAppState(DEFAULT_CTX, lease);
    expect(requests.filter((r) => r.cmd === 'get-app-state')).toHaveLength(1);

    now.mockReturnValue(1_000 + WINDOWS_STATE_CACHE_TTL_MS + 1);
    await provider.getAppState(DEFAULT_CTX, lease);
    expect(requests.filter((r) => r.cmd === 'get-app-state')).toHaveLength(2);
    now.mockReturnValue(1_000 + WINDOWS_STATE_CACHE_TTL_MS + 1);

    // More leases than the cap evicts the oldest entry.
    for (let i = 0; i <= WINDOWS_STATE_CACHE_MAX_ENTRIES; i++) {
      await provider.getAppState(DEFAULT_CTX, makeLease({ leaseId: `cap-${i}` }));
    }
    const before = requests.filter((r) => r.cmd === 'get-app-state').length;
    await provider.getAppState(DEFAULT_CTX, makeLease({ leaseId: 'cap-0' }));
    expect(requests.filter((r) => r.cmd === 'get-app-state').length).toBe(before + 1);
    now.mockRestore();
  });

  it('forwards maxElements and maps indexPath/value locator evidence (B2/B4)', async () => {
    MOCK_RESPONSES['get-app-state'] = {
      ok: true,
      result: {
        hwnd: 524318,
        gen: 1,
        display: { width: 1920, height: 1080 },
        elements: [
          {
            elementId: 'win-524318:1:4',
            role: 'textbox',
            label: 'Editor',
            value: 'hello',
            automationId: 'editor',
            indexPath: [0, 1, 2],
            bounds: { x: 0, y: 0, width: 10, height: 10 },
            enabled: true,
            actions: ['Value'],
          },
        ],
      },
    };
    const provider = new LocalWindowsProvider();
    const state = await provider.getAppState(DEFAULT_CTX, makeLease(), {
      maxElements: 25,
      depth: 7,
    });
    expect(requests[0].payload).toMatchObject({ maxElements: 25, depth: 7 });
    expect(state.elements[0].value).toBe('hello');
    expect(state.elements[0].locator).toMatchObject({
      automationId: 'editor',
      role: 'textbox',
      name: 'Editor',
      value: 'hello',
      indexPath: [0, 1, 2],
    });
  });

  it('maps focus evidence from a failed foreground fallback and locator recovery (B3)', async () => {
    MOCK_RESPONSES['press-key'] = {
      ok: false,
      error: {
        code: 'SERVER_ERROR',
        message: 'SendKeys failed',
        focusStolen: true,
        foregroundRestored: false,
      },
    };
    const provider = new LocalWindowsProvider();
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: 'Enter',
    });
    expect(result.ok).toBe(false);
    expect(result.focusStolen).toBe(true);
    expect(result.foregroundRestored).toBe(false);

    MOCK_RESPONSES['click-element'] = {
      ok: false,
      error: { code: 'TARGET_NOT_FOUND', message: 'Element not found' },
    };
    const missing = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_element',
      elementId: 'win-524318:9:1',
    });
    expect(missing.retryable).toBe(true);
    expect(missing.suggestion).toContain('locator');
  });

  it('sends locator evidence for rebinding and gates foreground on focus_steal (B2/B3)', async () => {
    MOCK_RESPONSES['click-element'] = { ok: true, result: { clicked: true } };
    MOCK_RESPONSES['press-key'] = { ok: true, result: { key: 'Enter' } };
    const provider = new LocalWindowsProvider();
    const locator = { automationId: 'okBtn', role: 'button', name: 'OK' };

    await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_element',
      elementId: 'win-524318:3:7',
      snapshotElement: {
        elementId: 'win-524318:3:7',
        role: 'button',
        label: 'OK',
        locator,
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        enabled: true,
      },
    });
    expect(requests[0].payload).toMatchObject({ elementId: 'win-524318:3:7', locator });

    await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: 'Enter',
      effects: ['focus_steal', 'physical_input'],
    });
    expect(requests[1].payload).toMatchObject({ key: 'Enter', focusSteal: true });

    await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: 'Enter',
    });
    expect(requests[2].payload).toMatchObject({ key: 'Enter', focusSteal: false });
  });

  it('forwards keep_foreground to physical actions', async () => {
    MOCK_RESPONSES['press-key'] = { ok: true, result: { key: 'Enter' } };
    MOCK_RESPONSES['click-point'] = { ok: true, result: { clicked: true } };
    const provider = new LocalWindowsProvider();

    await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'press_key',
      key: 'Enter',
      effects: ['focus_steal', 'physical_input'],
      keepForeground: true,
    });
    expect(requests[0].payload).toMatchObject({ keepForeground: true });
    expect(requests[0].payload.restoreTo).toBeUndefined();

    await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_point',
      x: 10,
      y: 20,
      keepForeground: true,
    });
    expect(requests[1].payload).toMatchObject({ keepForeground: true });
  });

  it('stores a retained foreground and hands it back on the next action', async () => {
    MOCK_RESPONSES['press-key'] = {
      ok: true,
      result: { key: 'Enter', foregroundRetained: true, foregroundBefore: 111 },
    };
    const lease = makeLease();
    const provider = new LocalWindowsProvider();

    const kept = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Enter',
      effects: ['focus_steal', 'physical_input'],
      keepForeground: true,
    });
    expect(kept.foregroundRetained).toBe(true);
    expect(lease.providerState.foregroundToRestore).toBe(111);

    MOCK_RESPONSES['press-key'] = { ok: true, result: { key: 'a', foregroundRestored: true } };
    await provider.performAction(DEFAULT_CTX, lease, { type: 'press_key', key: 'a' });
    expect(requests[1].payload).toMatchObject({ restoreTo: 111 });
    expect(lease.providerState.foregroundToRestore).toBeUndefined();
  });

  it('hands a retained foreground back on release', async () => {
    MOCK_RESPONSES['click-point'] = {
      ok: true,
      result: { clicked: true, foregroundRetained: true, foregroundBefore: 222 },
    };
    const lease = makeLease();
    const provider = new LocalWindowsProvider();

    await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_point',
      x: 1,
      y: 2,
      keepForeground: true,
    });
    await provider.releaseLease(DEFAULT_CTX, lease);

    expect(requests[requests.length - 1]).toEqual({
      cmd: 'restore-foreground',
      payload: { hwnd: 222 },
    });
    expect(lease.providerState.foregroundToRestore).toBeUndefined();
  });
});
