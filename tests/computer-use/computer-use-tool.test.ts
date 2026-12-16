import { describe, it, expect, vi } from 'vitest';
import { createComputerUseTool } from '../../src/tools/builtins/computer-use-tool.js';
import { computerUseError } from '../../src/computer-use/errors.js';

// ---------------------------------------------------------------------------
// Mock host factory
// ---------------------------------------------------------------------------

function createMockHost() {
  return {
    describeDevices: vi
      .fn()
      .mockReturnValue([
        { deviceId: 'test-device', platform: 'linux', providerId: 'ssh', aliases: [] },
      ]),
    listDevices: vi.fn().mockResolvedValue([
      {
        deviceId: 'test-device',
        platform: 'linux',
        providerId: 'ssh',
        aliases: [],
        available: true,
      },
    ]),
    createLease: vi.fn().mockResolvedValue({
      leaseId: 'test-1',
      appId: 'firefox',
      windowId: '0x12345678',
      status: 'active',
    }),
    getAppState: vi.fn().mockResolvedValue({
      mode: 'vision-native',
      screenshot: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
      display: { width: 1024, height: 768 },
      elements: [],
      windowTitle: 'Test Window',
      leaseId: 'test-1',
      providerId: 'ssh',
      deviceId: 'test-device',
      allowedActions: ['click_element', 'type_text', 'press_key', 'scroll', 'stop'],
      snapshotId: 'snap-1',
    }),
    performAction: vi.fn().mockResolvedValue({ ok: true, action: 'click_element' }),
    stop: vi.fn().mockResolvedValue(true),
    releaseLease: vi.fn().mockResolvedValue(true),
  } as any;
}

function createTool(host = createMockHost()) {
  return createComputerUseTool(host, () => ({
    sessionPath: '/test',
    agentId: 'test-agent',
  }));
}

function extractText(result: any): string {
  const content = result?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((c: any) => c?.type === 'text')
      .map((c: any) => c.text)
      .join('\n');
  }
  return String(content ?? '');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createComputerUseTool', () => {
  it('open_app dispatches to host.createLease with correct target', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'open_app', target: 'firefox' });

    expect(host.createLease).toHaveBeenCalledWith(
      expect.objectContaining({ sessionPath: '/test', agentId: 'test-agent' }),
      { appName: 'firefox' },
    );
    expect(extractText(result)).toContain('firefox');
    expect(extractText(result)).toContain('test-1');
  });

  it('open_app normalizes known localized Windows app names before launching', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    await tool.execute('call-1', { action: 'open_app', target: '记事本' });

    expect(host.createLease).toHaveBeenCalledWith(
      expect.objectContaining({ sessionPath: '/test', agentId: 'test-agent' }),
      { appName: 'notepad' },
    );
  });

  it('view_screen dispatches to host.getAppState', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'view_screen' });

    expect(host.getAppState).toHaveBeenCalled();
    expect(extractText(result)).toContain('1024x768');
    expect(extractText(result)).toContain('Device: test-device');
    expect(extractText(result)).toContain('Test Window');
    expect(extractText(result)).toContain('Snapshot: snap-1');
    expect(extractText(result)).not.toContain('data:image/png;base64');
    // view_screen returns text-only state; screenshots are delivered via the
    // separate send_screenshot action (see refactor 1adbf18).
    expect(result.content.some((c: { type: string }) => c.type === 'image')).toBe(false);
  });

  it('find returns matches with refs and does not suggest a cursor it cannot accept', async () => {
    const host = createMockHost();
    host.getAppState.mockResolvedValueOnce({
      mode: 'vision-native',
      display: { width: 1024, height: 768 },
      elements: [
        {
          elementId: 'btn-1',
          ref: '@snap-1:e1',
          role: 'button',
          label: 'Continue',
          bounds: { x: 1, y: 2, width: 10, height: 10 },
          enabled: true,
        },
      ],
      windowTitle: 'Test Window',
      leaseId: 'test-1',
      providerId: 'ssh',
      deviceId: 'test-device',
      allowedActions: ['click_element'],
      snapshotId: 'snap-1',
      pageInfo: {
        total: 3,
        shown: 1,
        offset: 0,
        page: 1,
        pageSize: 1,
        nextCursor: 'opaque-cursor',
        filtered: true,
      },
    });
    const tool = createTool(host);

    const text = extractText(await tool.execute('call-1', { action: 'find', query: 'button' }));

    expect(text).toContain('@snap-1:e1');
    expect(text).toContain('Matches for "button" (3)');
    // find has no cursor parameter - the hint must not be printed.
    expect(text).not.toContain('cursor=');
  });

  it('view_screen fullscreen asks for the desktop and returns the image', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'view_screen', fullscreen: true });

    expect(host.getAppState).toHaveBeenCalledWith(expect.anything(), null, { fullscreen: true });
    expect(extractText(result)).toContain('Full desktop capture');
    // A desktop capture has no element list, so the image itself must be
    // returned for the model to see what it captured.
    expect(result.content.some((c: { type: string }) => c.type === 'image')).toBe(true);
    expect(result.details).toMatchObject({ fullscreen: true });
  });

  it('view_screen without fullscreen still returns text only', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'view_screen' });

    expect(host.getAppState).toHaveBeenCalledWith(expect.anything(), null, {
      fullscreen: undefined,
    });
    expect(result.content.some((c: { type: string }) => c.type === 'image')).toBe(false);
  });

  it('view_screen creates a desktop lease when no active lease exists', async () => {
    const host = createMockHost();
    host.getAppState = vi
      .fn()
      .mockRejectedValueOnce(computerUseError('LEASE_NOT_FOUND', 'No active lease'))
      .mockResolvedValueOnce({
        mode: 'vision-native',
        screenshot: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        display: { width: 1024, height: 768 },
        elements: [],
        leaseId: 'desktop-1',
        providerId: 'local',
        deviceId: 'test-device',
        allowedActions: [],
        snapshotId: 'snap-desktop',
      });
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'view_screen' });

    expect(host.createLease).toHaveBeenCalledWith(
      expect.objectContaining({ sessionPath: '/test', agentId: 'test-agent' }),
      { appId: 'desktop' },
    );
    expect(extractText(result)).toContain('desktop-1');
  });

  it('send_screenshot uploads the captured image through channel callback', async () => {
    const host = createMockHost();
    const sendImage = vi.fn().mockResolvedValue('sent');
    const tool = createComputerUseTool(
      host,
      () => ({
        sessionPath: '/test',
        agentId: 'test-agent',
      }),
      { sendImage },
    );

    const result = await tool.execute('call-1', { action: 'send_screenshot' });

    expect(sendImage).toHaveBeenCalledWith({
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png',
    });
    expect(extractText(result)).toContain('Screenshot sent. sent');
    expect(result.details).toMatchObject({ sent: true, snapshotId: 'snap-1' });
  });

  it('click dispatches click_element action to host.performAction', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'click', element_id: 'btn-1' });

    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'click_element',
      elementId: 'btn-1',
    });
    expect(extractText(result)).toContain('Clicked element "btn-1"');
  });

  it('type_text dispatches type_text action to host.performAction', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'type_text', text: 'hello world' });

    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'type_text',
      text: 'hello world',
    });
    expect(extractText(result)).toContain('Typed text: "hello world"');
  });

  it('press_key dispatches press_key action to host.performAction', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'press_key', key: 'Return' });

    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'press_key',
      key: 'Return',
    });
    expect(extractText(result)).toContain('Pressed key "Return"');
  });

  it('exposes force and carries it into foreground actions', async () => {
    const host = createMockHost();
    const tool = createTool(host);
    const properties = (tool.parameters as any).properties;
    expect(properties.force).toBeDefined();

    await tool.execute('call-1', { action: 'press_key', key: 'Enter', force: true });
    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'press_key',
      key: 'Enter',
      force: true,
    });

    await tool.execute('call-2', { action: 'click_point', x: 1, y: 2, force: true });
    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'click_point',
      x: 1,
      y: 2,
      force: true,
    });

    // Absent force keeps the existing action shape unchanged.
    await tool.execute('call-3', { action: 'press_key', key: 'Tab' });
    expect(host.performAction).toHaveBeenLastCalledWith(expect.anything(), null, {
      type: 'press_key',
      key: 'Tab',
    });
  });

  it('renders retryAfterMs on a failed action', async () => {
    const host = createMockHost();
    host.performAction = vi.fn().mockResolvedValue({
      ok: false,
      action: 'press_key',
      error: 'USER_ACTIVE',
      retryable: true,
      retryAfterMs: 1000,
      suggestion: 'The user is actively using the computer; wait for input to settle.',
    });
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'press_key', key: 'Enter' });
    const text = extractText(result);

    expect(text).toContain('Retry after 1000 ms');
    expect(text).toContain('Suggestion:');
  });

  it('exposes keep_foreground and carries it into the action', async () => {
    const host = createMockHost();
    const tool = createTool(host);
    const properties = (tool.parameters as any).properties;
    expect(properties.keep_foreground).toBeDefined();

    await tool.execute('call-1', {
      action: 'press_key',
      key: 'Enter',
      keep_foreground: true,
    });
    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'press_key',
      key: 'Enter',
      keepForeground: true,
    });

    await tool.execute('call-2', {
      action: 'click_point',
      x: 10,
      y: 20,
      keep_foreground: true,
    });
    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'click_point',
      x: 10,
      y: 20,
      keepForeground: true,
    });
  });

  it('scroll dispatches scroll action to host.performAction', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'scroll', direction: 'up', amount: 3 });

    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'scroll',
      direction: 'up',
      amount: 3,
    });
    expect(extractText(result)).toContain('Scrolled up');
    expect(extractText(result)).toContain('3');
  });

  it('release_control calls host.stop', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'release_control' });

    expect(host.stop).toHaveBeenCalled();
    expect(extractText(result)).toContain('Control released');
  });

  it('click_point dispatches click_point action to host.performAction', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'click_point', x: 500, y: 300 });

    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'click_point',
      x: 500,
      y: 300,
    });
    expect(extractText(result)).toContain('Clicked at (500, 300)');
  });

  it('click_point missing x returns error', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'click_point', y: 300 } as any);

    expect(extractText(result)).toContain('"x" and "y" coordinates are required');
  });

  it('click_point missing y returns error', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'click_point', x: 500 } as any);

    expect(extractText(result)).toContain('"x" and "y" coordinates are required');
  });

  it('drag is in the action enum and exposes from/to parameters', () => {
    const tool = createTool();
    const properties = (tool.parameters as any).properties;

    expect(JSON.stringify(properties.action)).toContain('"drag"');
    expect(properties.from_x).toBeDefined();
    expect(properties.from_y).toBeDefined();
    expect(properties.to_x).toBeDefined();
    expect(properties.to_y).toBeDefined();
  });

  it('drag maps from_x/from_y and to_x/to_y onto the host action', async () => {
    const host = createMockHost();
    host.performAction = vi.fn().mockResolvedValue({ ok: true, action: 'drag' });
    const tool = createTool(host);

    const result = await tool.execute('call-1', {
      action: 'drag',
      from_x: 10,
      from_y: 20,
      to_x: 110,
      to_y: 220,
    });

    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'drag',
      x: 110,
      y: 220,
      fromX: 10,
      fromY: 20,
    });
    expect(extractText(result)).toContain('Dragged from (10, 20) to (110, 220)');
  });

  it('drag accepts x/y as the end point (nut.js-compatible)', async () => {
    const host = createMockHost();
    host.performAction = vi.fn().mockResolvedValue({ ok: true, action: 'drag' });
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'drag', x: 300, y: 400 });

    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'drag',
      x: 300,
      y: 400,
    });
    expect(extractText(result)).toContain('Dragged to (300, 400)');
  });

  it('drag requires an end point', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', {
      action: 'drag',
      from_x: 10,
      from_y: 20,
    } as any);

    expect(extractText(result)).toContain('"to_x"/"to_y" (or "x"/"y") are required');
    expect(host.performAction).not.toHaveBeenCalled();
  });

  it('drag rejects a half-specified start point', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', {
      action: 'drag',
      from_x: 10,
      x: 300,
      y: 400,
    } as any);

    expect(extractText(result)).toContain('pass both "from_x" and "from_y"');
    expect(host.performAction).not.toHaveBeenCalled();
  });

  it('drag forwards keep_foreground and force like click_point', async () => {
    const host = createMockHost();
    host.performAction = vi.fn().mockResolvedValue({ ok: true, action: 'drag' });
    const tool = createTool(host);

    await tool.execute('call-1', {
      action: 'drag',
      from_x: 1,
      from_y: 2,
      x: 3,
      y: 4,
      keep_foreground: true,
      force: true,
    });

    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'drag',
      x: 3,
      y: 4,
      fromX: 1,
      fromY: 2,
      keepForeground: true,
      force: true,
    });
  });

  it('error handling: computerUseError returns error text with code', async () => {
    const host = createMockHost();
    host.createLease = vi.fn().mockRejectedValue(
      computerUseError('DISABLED', 'Computer Use is globally disabled', {
        reason: 'config',
      }),
    );
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'open_app', target: 'firefox' });

    const text = extractText(result);
    expect(text).toContain('[Computer Use Error]');
    expect(text).toContain('DISABLED');
    expect(text).toContain('Computer Use is globally disabled');
  });
});

describe('createComputerUseTool — double_click coordinates', () => {
  it('double_click with x/y dispatches a coordinate action (desktop icons have no element id)', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'double_click', x: 343, y: 660 });

    expect(host.performAction).toHaveBeenCalledWith(expect.anything(), null, {
      type: 'double_click',
      x: 343,
      y: 660,
    });
    expect(extractText(result)).toContain('Double-clicked at (343, 660)');
  });

  it('double_click without element_id and without coordinates returns an error', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'double_click' } as any);

    expect(extractText(result)).toContain('"element_id" or both "x" and "y"');
    expect(host.performAction).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Device selection
// ---------------------------------------------------------------------------

describe('createComputerUseTool — devices', () => {
  it('passes device and platform to createLease', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    await tool.execute('call-1', {
      action: 'open_app',
      target: 'notepad',
      device: 'windows-desktop',
      platform: 'windows',
    });

    expect(host.createLease).toHaveBeenCalledWith(
      expect.objectContaining({ sessionPath: '/test', agentId: 'test-agent' }),
      { appName: 'notepad', deviceId: 'windows-desktop', platform: 'windows' },
    );
  });

  it('passes the device into getAppState options', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    await tool.execute('call-1', { action: 'view_screen', device: 'windows-desktop' });

    expect(host.getAppState).toHaveBeenCalledWith(expect.anything(), null, {
      deviceId: 'windows-desktop',
    });
  });

  it('list_devices returns the host device list', async () => {
    const host = createMockHost();
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'list_devices' });

    expect(host.listDevices).toHaveBeenCalled();
    expect(extractText(result)).toContain('test-device');
    expect(extractText(result)).toContain('platform=linux');
    expect(result.details).toMatchObject({ devices: [{ deviceId: 'test-device' }] });
  });

  it('surfaces DEVICE_AMBIGUOUS with candidates', async () => {
    const host = createMockHost();
    host.createLease.mockRejectedValue(
      computerUseError('DEVICE_AMBIGUOUS', 'Platform "windows" matches 2 devices', {
        devices: ['win-1', 'win-2'],
      }),
    );
    const tool = createTool(host);

    const result = await tool.execute('call-1', {
      action: 'open_app',
      target: 'notepad',
      platform: 'windows',
    });

    expect(extractText(result)).toContain('DEVICE_AMBIGUOUS');
    expect(extractText(result)).toContain('win-1');
  });
});

// ---------------------------------------------------------------------------
// Phase C: verified/witness results vs fallback re-observation guidance
// ---------------------------------------------------------------------------

describe('createComputerUseTool — Phase C result guidance', () => {
  it('verified result with observed changes does not prompt another screenshot', async () => {
    const host = createMockHost();
    host.performAction = vi.fn().mockResolvedValue({
      ok: true,
      action: 'click_element',
      mechanism: 'uia:InvokePattern',
      verified: true,
      observedChanges: { toggled: true, value: 'on' },
    });
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'click', element_id: 'btn-1' });
    const text = extractText(result);

    expect(text).toContain('Clicked element "btn-1"');
    expect(text).toContain('Verified changes:');
    expect(text).toContain('toggled=true');
    expect(text).toContain('No immediate screenshot');
    expect(text).not.toContain('Re-observe');
  });

  it('physical/focus fallback result advises re-observation', async () => {
    const host = createMockHost();
    host.performAction = vi.fn().mockResolvedValue({
      ok: true,
      action: 'click_point',
      mechanism: 'xdotool:physical',
      focusStolen: true,
    });
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'click_point', x: 10, y: 20 });
    const text = extractText(result);

    expect(text).toContain('Clicked at (10, 20)');
    expect(text).toContain('Re-observe with view_screen');
    expect(text).toContain('focus');
  });

  it('background PostMessage delivery does not claim real pointer/focus movement', async () => {
    const host = createMockHost();
    host.performAction = vi.fn().mockResolvedValue({
      ok: true,
      action: 'click_point',
      mechanism: 'postmessage:click',
      focusStolen: true,
      foregroundRestored: true,
    });
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'click_point', x: 10, y: 20 });
    const text = extractText(result);

    expect(text).toContain('Clicked at (10, 20)');
    expect(text).not.toContain('moved the real pointer');
    expect(text).not.toContain('Re-observe with view_screen');
    expect(text).toContain('foreground window was restored');
  });

  it('reports the delivery route, focus effects and the foreground hand-back caveat', async () => {
    const host = createMockHost();
    host.performAction = vi.fn().mockResolvedValue({
      ok: true,
      action: 'press_key',
      mechanism: 'physical:keyboard',
      focusStolen: true,
      foregroundRestored: true,
    });
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'press_key', key: 'Enter' });
    const text = extractText(result);

    expect(text).toContain(
      'Route: mechanism=physical:keyboard · focusStolen=true · foregroundRestored=true',
    );
    expect(text).toContain('will not reach the target unless it is focused again');
  });

  it('failed result surfaces the structured suggestion and retryability', async () => {
    const host = createMockHost();
    host.performAction = vi.fn().mockResolvedValue({
      ok: false,
      action: 'click_element',
      error: 'NO_ACTION',
      mechanism: 'atspi:action',
      retryable: false,
      suggestion:
        'The element exposes no performable accessibility action; use a coordinate click.',
    });
    const tool = createTool(host);

    const result = await tool.execute('call-1', { action: 'click', element_id: 'btn-1' });
    const text = extractText(result);

    expect(text).toContain('Failed to click element "btn-1"');
    expect(text).toContain('NO_ACTION');
    expect(text).toContain('Suggestion:');
    expect(text).toContain('coordinate click');
    expect(text).toContain('Do not retry unchanged');
  });

  it('description drops the blanket re-screenshot-after-every-action instruction', () => {
    const tool = createTool(createMockHost());
    expect(tool.description).toContain('Do NOT automatically call view_screen');
    expect(tool.description).toContain('verified readback with observed changes');
    expect(tool.description).not.toContain('and after every action that changes the screen');
  });
});
