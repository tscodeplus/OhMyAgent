import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SSHComputerUseProvider } from '../../src/computer-use/providers/ssh-provider.js';
import type { ComputerUseSSHSettings } from '../../src/computer-use/settings.js';
import type { Ctx, Lease } from '../../src/computer-use/types.js';
import { SECTION_MARKERS } from '../../src/computer-use/ssh-actions-common.js';

/** One section of a batched shell command's stdout (marker format). */
function section(id: string, stdout: string, exitCode = 0): string {
  return `${SECTION_MARKERS.begin}${id}\n${stdout}\n${SECTION_MARKERS.end}${id}:${exitCode}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BASE_SSH: ComputerUseSSHSettings = {
  host: 'test-host',
  user: 'test-user',
  keyPath: '/tmp/test-key',
  port: 22,
  jumpHost: '',
  display: ':0',
  hostKeyChecking: 'accept-new',
  knownHostsPath: '',
};

const DEFAULT_CTX: Ctx = { sessionPath: '/test', agentId: 'test-agent' };

const X11_SESSION_PROBE = [
  'SESSION=x11',
  'WAYLAND=',
  'DISPLAY=:0',
  'xdotool=/usr/bin/xdotool',
  'wmctrl=/usr/bin/wmctrl',
  'scrot=/usr/bin/scrot',
  'import=/usr/bin/import',
  'python3=/usr/bin/python3',
  'xprintidle=/usr/bin/xprintidle',
].join('\n');

function createMockSSHPool(
  responses: Record<string, { stdout: string; stderr: string; exitCode: number }>,
) {
  // The Linux session probe runs before actions; default it to a full X11
  // desktop and pretend the leased window is focused.
  const allResponses: Record<string, { stdout: string; stderr: string; exitCode: number }> = {
    XDG_SESSION_TYPE: { stdout: X11_SESSION_PROBE, stderr: '', exitCode: 0 },
    // The focus probe batches the active window and the idle time.
    'xdotool getactivewindow': {
      stdout: [section('active', '0x12345678'), section('idle', '60000')].join('\n'),
      stderr: '',
      exitCode: 0,
    },
    ...responses,
  };
  const execFn = vi.fn().mockImplementation(async (cmd: string) => {
    for (const [pattern, response] of Object.entries(allResponses)) {
      if (cmd.includes(pattern)) return response;
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });

  return {
    exec: execFn,
    healthCheck: vi.fn().mockResolvedValue({
      reachable: true,
      deps: { xdotool: true, scrot: true },
    }),
    destroy: vi.fn(),
  };
}

function createProvider(options?: {
  responses?: Record<string, { stdout: string; stderr: string; exitCode: number }>;
  ssh?: ComputerUseSSHSettings;
}) {
  const mockPool = createMockSSHPool(options?.responses ?? {});
  const provider = new SSHComputerUseProvider({
    sshPool: mockPool as any,
    ssh: options?.ssh ?? BASE_SSH,
  });

  return { provider, mockPool };
}

function makeLease(overrides?: Partial<Lease>): Lease {
  return {
    leaseId: 'test-lease-1',
    sessionPath: '/test',
    agentId: 'test-agent',
    providerId: 'ssh',
    appId: 'firefox',
    windowId: '0x12345678',
    createdAt: new Date().toISOString(),
    status: 'active',
    allowedActions: ['click_element', 'type_text', 'press_key', 'scroll', 'click_point', 'stop'],
    providerState: { pid: 12345, windowId: '0x12345678', display: ':0' },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SSHComputerUseProvider', () => {
  it('getStatus returns available when healthCheck passes', async () => {
    const { provider } = createProvider();

    const status = await provider.getStatus(DEFAULT_CTX);

    expect(status.providerId).toBe('ssh');
    expect(status.available).toBe(true);
  });

  it('listApps parses wmctrl output into AppInfo array', async () => {
    const wmctrlOut = [
      '0x01000001  0 12345 firefox Firefox - Mozilla',
      '0x01000002  0 12346 gnome-terminal',
      '0x01000003  0 12347 code Visual Studio Code',
    ].join('\n');

    const { provider } = createProvider({
      responses: {
        'wmctrl -l': { stdout: wmctrlOut, stderr: '', exitCode: 0 },
      },
    });

    const apps = await provider.listApps(DEFAULT_CTX);

    expect(apps).toHaveLength(3);
    expect(apps[0].name).toBe('firefox');
    expect(apps[1].name).toBe('gnome-terminal');
    expect(apps[2].name).toBe('code');
    // appId derived from lowercase name
    expect(apps[0].appId).toBe('app.firefox');
    expect(apps[0].running).toBe(true);
    expect(apps[0].windows).toHaveLength(1);
    expect(apps[0].windows[0].windowId).toBe('0x01000001');
  });

  it('createLease with appName returns a Lease with pid and windowId', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        "command -v -- 'firefox'": { stdout: '/usr/bin/firefox', stderr: '', exitCode: 0 },
        "nohup 'firefox'": { stdout: '', stderr: '', exitCode: 0 },
        'wmctrl -l': {
          stdout: '0x12345678  12345 firefox Firefox - Mozilla',
          stderr: '',
          exitCode: 0,
        },
        'xdotool getwindowpid 0x12345678': { stdout: '12345', stderr: '', exitCode: 0 },
      },
    });

    const lease = await provider.createLease(DEFAULT_CTX, { appName: 'firefox' });

    expect(lease.appId).toBe('firefox');
    expect(lease.windowId).toBe('0x12345678');
    expect(lease.providerState).toEqual({
      pid: 12345,
      windowId: '0x12345678',
      display: ':0',
    });

    // Verify the commands were issued in the expected order
    const calls = mockPool.exec.mock.calls;
    // The OS is detected once up front so the launch/verify steps can be
    // platform-specific (open -g -a on macOS, command -v + nohup elsewhere).
    expect(calls[0][0]).toContain('uname -s');
    expect(calls[1][0]).toContain("command -v -- 'firefox'");
    expect(calls[2][0]).toContain("nohup 'firefox'");
  });

  it('createLease rejects unsafe appName values before executing SSH commands', async () => {
    const { provider, mockPool } = createProvider();

    await expect(
      provider.createLease(DEFAULT_CTX, { appName: 'firefox;rm -rf /' }),
    ).rejects.toThrow('Invalid application name');

    expect(mockPool.exec).not.toHaveBeenCalled();
  });

  it('getAppState returns AppState with screenshot, display info, and window title', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        // Capture + base64 + cleanup share one invocation.
        'scrot -z': {
          stdout: '@@OMA_SHOT:1\niVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk',
          stderr: '',
          exitCode: 0,
        },
        'xdotool getdisplaygeometry': {
          stdout: [section('pid', '12345'), section('display', '1920 1080')].join('\n'),
          stderr: '',
          exitCode: 0,
        },
        python3: {
          stdout: JSON.stringify({
            ok: true,
            elements: [],
            window: {
              title: 'Firefox - Mozilla',
              pid: 12345,
              bounds: { x: 0, y: 0, width: 1024, height: 768 },
            },
          }),
          stderr: '',
          exitCode: 0,
        },
      },
    });

    const lease = makeLease({ leaseId: 'test-lease-1' });
    const state = await provider.getAppState(DEFAULT_CTX, lease);

    expect(state.mode).toBe('vision-native');
    expect(state.screenshot).toBeDefined();
    expect(state.screenshot!.type).toBe('image');
    expect(state.screenshot!.mimeType).toBe('image/png');
    expect(state.screenshot!.data).toContain('iVBORw0KGgo');
    expect(state.display.width).toBe(1024);
    expect(state.display.height).toBe(768);
    expect(state.display.originalWidth).toBe(1920);
    expect(state.display.originalHeight).toBe(1080);
    expect(state.windowTitle).toBe('Firefox - Mozilla');

    // The leased window's metadata must be read *by id* — never via
    // xdotool windowactivate (focus stealing) nor getactivewindow.
    const allCmds = mockPool.exec.mock.calls.map((call) => call[0]).join('\n');
    expect(allCmds).not.toContain('windowactivate');
    // AT-SPI metadata is authoritative: no separate xdotool title/geometry.
    expect(allCmds).not.toContain('xdotool getwindowname');
    expect(allCmds).not.toContain('xdotool getwindowgeometry');
  });

  it('performAction click_element with tree element uses AT-SPI doAction (no mouse movement)', async () => {
    const { provider, mockPool } = createProvider({
      responses: {
        python3: { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
      },
    });
    const lease = makeLease();

    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
      elementId: '/0/2/5',
      snapshotElement: {
        elementId: '/0/2/5',
        role: 'button',
        bounds: { x: 100, y: 200, width: 80, height: 30 },
        enabled: true,
      },
    });

    expect(result.ok).toBe(true);
    expect(result.action).toBe('click_element');

    const cmd = mockPool.exec.mock.lastCall?.[0];
    expect(cmd).toContain('python3');
    expect(cmd).toContain('/0/2/5');
    expect(cmd).not.toContain('xdotool mousemove');
  });

  it('performAction type_text escapes special characters', async () => {
    const { provider, mockPool } = createProvider();
    const lease = makeLease();

    // Text containing: $, ", \, and `
    const text = 'echo $HOME && say "hello" from back\\tick`';

    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'type_text',
      text,
    });

    expect(result.ok).toBe(true);
    expect(result.action).toBe('type_text');

    const cmd = mockPool.exec.mock.lastCall?.[0];
    // Expect all special chars to be escaped
    expect(cmd).toContain('\\$HOME');
    expect(cmd).toContain('\\"hello\\"');
    expect(cmd).toContain('back\\\\tick');
    expect(cmd).toContain('\\`');
    // Should start with xdotool type
    expect(cmd).toMatch(/^xdotool type --delay 50 "/);
  });

  it('performAction press_key with valid key uses xdotool key', async () => {
    const { provider, mockPool } = createProvider();
    const lease = makeLease();

    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'press_key',
      key: 'Return',
    });

    expect(result.ok).toBe(true);
    expect(result.action).toBe('press_key');

    const cmd = mockPool.exec.mock.lastCall?.[0];
    expect(cmd).toBe('xdotool key "Return"');
  });

  it('performAction scroll constructs correct xdotool click command', async () => {
    const { provider, mockPool } = createProvider();
    const lease = makeLease();

    const result = await provider.performAction(DEFAULT_CTX, lease, {
      type: 'scroll',
      direction: 'up',
      amount: 3,
    });

    expect(result.ok).toBe(true);
    expect(result.action).toBe('scroll');

    const cmd = mockPool.exec.mock.lastCall?.[0];
    expect(cmd).toBe('xdotool click 4 --repeat 3');
  });

  it('releaseLease removes the remote screenshot file', async () => {
    const { provider, mockPool } = createProvider();
    const lease = makeLease({ leaseId: 'test-lease-1' });

    await provider.releaseLease(DEFAULT_CTX, lease);

    const cmd = mockPool.exec.mock.lastCall?.[0];
    expect(cmd).toContain('rm -f /tmp/cua_test-lease-1.png');
  });
});
