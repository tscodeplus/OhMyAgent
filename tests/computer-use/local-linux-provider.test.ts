import { describe, it, expect, vi } from 'vitest';
import { LocalLinuxProvider } from '../../src/computer-use/providers/local-linux.js';
import {
  LinuxAtspiHelper,
  type AtspiHelperProcess,
  type AtspiHelperSpawner,
} from '../../src/computer-use/linux-atspi-helper.js';
import type { ExecRunner, ExecResult } from '../../src/computer-use/ssh-actions-common.js';
import type { Ctx, Lease } from '../../src/computer-use/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function createMockRunner(
  responses: Record<string, { stdout?: string; stderr?: string; error?: string }> = {},
): { runner: ExecRunner; commands: string[] } {
  // The session probe runs before actions; default it to a full X11 desktop
  // unless a test overrides the 'XDG_SESSION_TYPE' pattern.
  const allResponses: Record<string, { stdout?: string; stderr?: string; error?: string }> = {
    XDG_SESSION_TYPE: { stdout: X11_SESSION_PROBE },
    ...responses,
  };
  const commands: string[] = [];
  const execFn = vi.fn().mockImplementation(async (cmd: string) => {
    commands.push(cmd);
    for (const [pattern, response] of Object.entries(allResponses)) {
      if (cmd.includes(pattern)) {
        if (response.error) throw new Error(response.error);
        const result: ExecResult = {
          stdout: response.stdout ?? '',
          stderr: response.stderr ?? '',
          exitCode: 0,
        };
        return result;
      }
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  return {
    runner: { exec: execFn } as unknown as ExecRunner,
    commands,
  };
}

/** One-shot helper: runs the AT-SPI server through the mocked runner. */
function makeProvider(runner: ExecRunner): LocalLinuxProvider {
  return new LocalLinuxProvider({
    runner,
    helper: new LinuxAtspiHelper({ runner }),
  });
}

const TREE_STDOUT = JSON.stringify({
  ok: true,
  elements: [
    {
      path: '/0',
      role: 'push button',
      label: 'OK',
      actions: ['click'],
      enabled: true,
      bounds: { x: 10, y: 20, width: 40, height: 20 },
    },
  ],
});

const OK_STDOUT = JSON.stringify({ ok: true });

function makeLease(overrides?: Partial<Lease>): Lease {
  return {
    leaseId: 'lease-1',
    sessionPath: '/test',
    agentId: 'test-agent',
    providerId: 'linux:local',
    appId: 'xed',
    createdAt: new Date().toISOString(),
    status: 'active',
    allowedActions: [],
    providerState: { pid: 1234, windowId: '0x04000007' },
    ...overrides,
  };
}

interface FakeProcess extends AtspiHelperProcess {
  written: Array<Record<string, unknown>>;
  killed: boolean;
}

/** Resident helper double: records requests and answers from a fixed table. */
function createFakeHelper(runner: ExecRunner): {
  helper: LinuxAtspiHelper;
  processes: FakeProcess[];
} {
  const processes: FakeProcess[] = [];
  const spawner: AtspiHelperSpawner = () => {
    const lineHandlers = new Set<(line: string) => void>();
    const exitHandlers = new Set<(code: number | null, signal: string | null) => void>();
    const proc: FakeProcess = {
      written: [],
      killed: false,
      write(data: string): void {
        for (const line of data.split('\n').filter(Boolean)) {
          const req = JSON.parse(line) as Record<string, unknown>;
          proc.written.push(req);
          const body =
            req.op === 'state'
              ? {
                  ok: true,
                  elements: [],
                  window: { title: 'Fake', bounds: { x: 0, y: 0, width: 100, height: 100 } },
                }
              : { ok: true };
          const payload = JSON.stringify({ id: req.id, ...body });
          queueMicrotask(() => {
            for (const handler of lineHandlers) handler(payload);
          });
        }
      },
      onLine(handler: (line: string) => void): () => void {
        lineHandlers.add(handler);
        return () => lineHandlers.delete(handler);
      },
      onExit(handler: (code: number | null, signal: string | null) => void): () => void {
        exitHandlers.add(handler);
        return () => exitHandlers.delete(handler);
      },
      kill(): void {
        proc.killed = true;
        for (const handler of exitHandlers) handler(0, 'SIGTERM');
      },
    };
    processes.push(proc);
    return proc;
  };
  return { helper: new LinuxAtspiHelper({ runner, spawner }), processes };
}

// ---------------------------------------------------------------------------

describe('LocalLinuxProvider', () => {
  it('exposes semantic accessibility-first capabilities', () => {
    const provider = makeProvider(createMockRunner().runner);
    expect(provider.capabilities).toMatchObject({
      platform: 'linux',
      elementActions: 'semantic',
      textInput: 'semantic',
      backgroundControl: 'partial',
      requiresForegroundForInput: false,
      accessibilityTree: true,
      screenshot: true,
    });
  });

  it('getStatus is available when the X11 toolchain probe succeeds', async () => {
    const provider = makeProvider(createMockRunner().runner);
    const status = await provider.getStatus(DEFAULT_CTX);
    expect(status.available).toBe(true);
    expect(status.message).toBeUndefined();
  });

  it('getStatus keeps AT-SPI available when xdotool/scrot are missing', async () => {
    const { runner } = createMockRunner({
      XDG_SESSION_TYPE: {
        stdout: ['SESSION=x11', 'DISPLAY=:0', 'python3=/usr/bin/python3'].join('\n'),
      },
    });
    const provider = makeProvider(runner);
    const status = await provider.getStatus(DEFAULT_CTX);
    expect(status.available).toBe(true);
    expect(status.message).toContain('xdotool');
    expect(status.permissions).toEqual([
      { name: 'accessibility', granted: true },
      { name: 'x11-input', granted: false },
    ]);
  });

  it('getStatus reports unavailable when neither AT-SPI nor input works', async () => {
    const { runner } = createMockRunner({
      XDG_SESSION_TYPE: { stdout: ['SESSION=wayland', 'WAYLAND=wayland-0'].join('\n') },
    });
    const provider = makeProvider(runner);
    const status = await provider.getStatus(DEFAULT_CTX);
    expect(status.available).toBe(false);
  });

  it('declares degraded Wayland capabilities after the session probe', async () => {
    const { runner } = createMockRunner({
      XDG_SESSION_TYPE: {
        stdout: [
          'SESSION=wayland',
          'WAYLAND=wayland-0',
          'DISPLAY=:0',
          'xdotool=/usr/bin/xdotool',
          'wmctrl=/usr/bin/wmctrl',
          'scrot=/usr/bin/scrot',
          'python3=/usr/bin/python3',
        ].join('\n'),
      },
    });
    const provider = makeProvider(runner);
    await provider.getStatus(DEFAULT_CTX);
    expect(provider.capabilities).toMatchObject({
      keyboardInput: 'foreground',
      pointClick: 'requiresForeground',
      textInput: 'semantic',
      requiresForegroundForInput: true,
    });
  });

  it('listApps groups wmctrl windows by first title word', async () => {
    const wmctrlOut = [
      '0x04000007  0 host xed - /home/test/doc.txt',
      '0x04000009  0 host Firefox',
      '0x04000007  0 host xed - another file',
    ].join('\n');
    const { runner } = createMockRunner({ 'wmctrl -l': { stdout: wmctrlOut } });
    const provider = makeProvider(runner);
    const apps = await provider.listApps(DEFAULT_CTX);
    expect(apps.map((a) => a.name)).toEqual(['xed', 'Firefox']);
    expect(apps.find((a) => a.name === 'xed')!.windows).toHaveLength(2);
  });

  it('createLease launches via nohup, polls wmctrl and resolves pid via xdotool', async () => {
    const wmctrlOut = '0x04000007  0 host xed - /home/test/doc.txt';
    const { runner, commands } = createMockRunner({
      nohup: { stdout: '' },
      'wmctrl -l': { stdout: wmctrlOut },
      'xdotool getwindowpid': { stdout: '1234' },
    });
    const provider = makeProvider(runner);
    const lease = await provider.createLease(DEFAULT_CTX, { appName: 'xed' });
    expect(lease.providerState).toEqual({
      pid: 1234,
      windowId: '0x04000007',
      display: ':0',
    });
    expect(commands.some((c) => c.startsWith('nohup'))).toBe(true);
  });

  it('createLease rejects unsafe app names', async () => {
    const provider = makeProvider(createMockRunner().runner);
    await expect(provider.createLease(DEFAULT_CTX, { appName: 'bad;rm -rf /' })).rejects.toThrow(
      'Invalid application name',
    );
  });

  it('getAppState reads the AT-SPI tree by windowId (never activates the window)', async () => {
    const { runner, commands } = createMockRunner({
      'scrot -z': { stdout: '' },
      'base64 -w0': { stdout: 'c2NyZWVuc2hvdA==' },
      python3: { stdout: TREE_STDOUT },
    });
    const provider = makeProvider(runner);
    const state = await provider.getAppState(DEFAULT_CTX, makeLease());
    expect(state.mode).toBe('vision-native');
    expect(state.elements).toHaveLength(1);
    expect(state.elements[0].label).toBe('OK');
    // Read-only metadata by id — no windowactivate / activation anywhere.
    const all = commands.join('\n');
    expect(all).not.toContain('windowactivate');
    // wmctrl lease ids are hex; xdotool is addressed with the normalized decimal id.
    expect(all).toContain('xdotool getwindowpid 67108871');
  });

  it('getAppState with screenshot:false skips scrot and base64', async () => {
    const { runner, commands } = createMockRunner({
      python3: { stdout: TREE_STDOUT },
    });
    const provider = makeProvider(runner);
    const state = await provider.getAppState(DEFAULT_CTX, makeLease(), { screenshot: false });
    expect(state.screenshot).toBeUndefined();
    expect(state.elements).toHaveLength(1);
    expect(commands.some((c) => c.includes('scrot -z'))).toBe(false);
    expect(commands.some((c) => c.includes('base64 -w0'))).toBe(false);
  });

  it('click_element runs the AT-SPI python action script (no coordinate injection)', async () => {
    const { runner, commands } = createMockRunner({ python3: { stdout: OK_STDOUT } });
    const provider = makeProvider(runner);
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'click_element',
      snapshotElement: {
        elementId: '/0',
        role: 'push button',
        label: 'OK',
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        enabled: true,
      },
    });
    expect(result.ok).toBe(true);
    const py = commands.find((c) => c.includes('python3 -u -c'))!;
    // The click server invokes the node action by role; its failure marker is
    // DO_ACTION_FAILED (only printed on failure).
    expect(py).toContain('DO_ACTION_FAILED');
    expect(py).toContain('/0');
    expect(py).not.toContain('xdotool');
  });

  it('reuses one resident helper across state/action and closes it on stop', async () => {
    const { runner } = createMockRunner({
      'xdotool getwindowpid': { stdout: '1234' },
    });
    const { helper, processes } = createFakeHelper(runner);
    const provider = new LocalLinuxProvider({ runner, helper });
    const lease = makeLease();

    await provider.getAppState(DEFAULT_CTX, lease);
    await provider.performAction(DEFAULT_CTX, lease, {
      type: 'click_element',
      snapshotElement: {
        elementId: '/0',
        role: 'button',
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        enabled: true,
      },
    });

    expect(processes).toHaveLength(1);
    expect(processes[0].written.map((r) => r.op)).toEqual(['state', 'click']);

    await provider.stop(DEFAULT_CTX, lease);
    expect(processes[0].killed).toBe(true);
  });

  it('type_text targets the element via AT-SPI setTextContents (no xdotool type)', async () => {
    const { runner, commands } = createMockRunner({ python3: { stdout: OK_STDOUT } });
    const provider = makeProvider(runner);
    const result = await provider.performAction(DEFAULT_CTX, makeLease(), {
      type: 'type_text',
      text: '你好',
      snapshotElement: {
        elementId: '/0',
        role: 'textbox',
        label: '',
        bounds: { x: 0, y: 0, width: 10, height: 10 },
        enabled: true,
      },
    });
    expect(result.ok).toBe(true);
    const py = commands.find((c) => c.includes('python3 -u -c'))!;
    expect(py).not.toContain('xdotool type');
  });
});
