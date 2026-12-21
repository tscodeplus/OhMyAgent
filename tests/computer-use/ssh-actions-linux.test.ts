import { describe, it, expect, vi } from 'vitest';
import {
  readLinuxAccessibilityTree,
  readLinuxWindowState,
  performLinuxAction,
  detectLinuxSession,
  linuxProviderCapabilities,
  normalizeWindowId,
} from '../../src/computer-use/ssh-actions-linux.js';
import {
  LinuxAtspiHelper,
  type AtspiHelperProcess,
  type AtspiHelperSpawner,
} from '../../src/computer-use/linux-atspi-helper.js';
import { SECTION_MARKERS } from '../../src/computer-use/ssh-actions-common.js';
import type { ExecRunner } from '../../src/computer-use/ssh-actions-common.js';
import type { UIElement } from '../../src/computer-use/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Response = { stdout: string; stderr: string; exitCode: number };

/** One section of a batched shell command's stdout (marker format). */
function section(id: string, stdout: string, exitCode = 0): string {
  return `${SECTION_MARKERS.begin}${id}\n${stdout}\n${SECTION_MARKERS.end}${id}:${exitCode}`;
}

/** Substring-matched exec mock (same style as ssh-provider.test.ts). */
function createMockRunner(responses: Record<string, Response> = {}) {
  const execFn = vi.fn().mockImplementation(async (cmd: string) => {
    for (const [pattern, response] of Object.entries(responses)) {
      if (cmd.includes(pattern)) return response;
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const runner: ExecRunner = { exec: execFn };
  return { runner, execMock: execFn };
}

/**
 * Exec mock with a real active-window value: activation and restore are
 * verified by reading it back, so a static mock would make them fail.
 */
function createFocusRunner(options?: {
  initialActive?: string;
  idleMs?: string;
  python?: string;
  /** false simulates a window manager that refuses the activation. */
  activationWorks?: boolean;
  /** false simulates a window manager that refuses the hand-back. */
  restoreWorks?: boolean;
  /** true simulates xdotool rejecting the XSendEvent (BadWindow). */
  xsendFails?: boolean;
  /** Window that grabs the focus while the key is injected (user/OS switch). */
  thirdWindowAfterInject?: string;
}): { runner: ExecRunner; commands: string[]; active: () => string } {
  // xdotool reports decimal ids; the initial value may be given as hex.
  let active = normalizeWindowId(options?.initialActive ?? '0x111')!;
  const commands: string[] = [];
  const response = (stdout: string): Response => ({ stdout, stderr: '', exitCode: 0 });
  const execFn = vi.fn().mockImplementation(async (cmd: string) => {
    commands.push(cmd);
    // Restore: conditional on the target still holding the foreground.
    const restore = cmd.match(/= "([^"]+)" \]; then if \( xdotool windowactivate (\S+)/);
    if (restore) {
      if (active === normalizeWindowId(restore[1]) && options?.restoreWorks !== false) {
        active = normalizeWindowId(restore[2])!;
        return response('@@OMA_RESTORED:1');
      }
      return response('@@OMA_RESTORED:0');
    }
    const sync = cmd.match(/xdotool windowactivate --sync (\S+)/);
    if (sync) {
      if (options?.activationWorks !== false) active = normalizeWindowId(sync[1])!;
      return response([section('activate', ''), section('active', active)].join('\n'));
    }
    if (cmd.includes('xdotool key --window') && options?.xsendFails) {
      throw new Error('xdotool: BadWindow');
    }
    if (/^xdotool key "/.test(cmd) && options?.thirdWindowAfterInject) {
      active = normalizeWindowId(options.thirdWindowAfterInject)!;
    }
    if (cmd.includes('xdotool getactivewindow') && cmd.includes('xprintidle')) {
      return response(section('active', active) + section('idle', options?.idleMs ?? '60000'));
    }
    if (cmd.includes('xdotool getactivewindow')) return response(section('active', active));
    if (cmd.includes('xprintidle')) return response(section('idle', options?.idleMs ?? '60000'));
    if (cmd.includes('python3')) {
      return response(options?.python ?? '{"ok":false,"error":"NO_EDITABLE_TEXT"}');
    }
    return response('');
  });
  return { runner: { exec: execFn }, commands, active: () => active };
}

const TREE_JSON = JSON.stringify({
  ok: true,
  truncated: false,
  window: {
    title: 'Editor',
    pid: 42,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
  },
  elements: [
    {
      path: '/0/2',
      role: 'push button',
      label: 'OK',
      description: 'Confirm',
      actions: ['click'],
      bounds: { x: 10, y: 20, width: 30, height: 40 },
      enabled: true,
    },
    {
      path: '/0/3',
      role: 'text entry',
      label: 'Name',
      description: '',
      actions: [],
      bounds: { x: 1, y: 2, width: 3, height: 4 },
      enabled: false,
    },
    {
      path: '/0/4',
      role: 'check box',
      label: 'Accept',
      actions: ['toggle'],
      bounds: { x: 5, y: 6, width: 7, height: 8 },
      enabled: true,
    },
    {
      path: '/0/5',
      role: 'radio button',
      label: 'One',
      actions: [],
      bounds: { x: 1, y: 1, width: 1, height: 1 },
      enabled: true,
    },
    {
      path: '/0/6',
      role: 'page tab',
      label: 'Tab',
      actions: ['activate'],
      bounds: { x: 1, y: 1, width: 1, height: 1 },
      enabled: true,
    },
    {
      path: '/0/7',
      role: 'label',
      label: 'Static',
      actions: [],
      bounds: { x: 1, y: 1, width: 1, height: 1 },
      enabled: true,
    },
    {
      path: '/0/8',
      role: 'tree',
      label: 'Tree',
      actions: [],
      bounds: { x: 1, y: 1, width: 1, height: 1 },
      enabled: true,
    },
  ],
});

function snapshotElement(overrides: Partial<UIElement> = {}): UIElement {
  return {
    elementId: '/0/2/5',
    role: 'button',
    bounds: { x: 100, y: 200, width: 80, height: 30 },
    enabled: true,
    ...overrides,
  };
}

/**
 * In-memory resident helper process. `respond` returns the response body for
 * a request (the id is added automatically) or undefined to stay silent.
 */
class FakeHelperProcess implements AtspiHelperProcess {
  readonly written: Array<Record<string, unknown>> = [];
  killed = false;
  private lineHandlers = new Set<(line: string) => void>();
  private exitHandlers = new Set<(code: number | null, signal: string | null) => void>();
  private stderr = '';

  constructor(
    private readonly respond: (req: Record<string, unknown>) => Record<string, unknown> | undefined,
  ) {}

  write(data: string): void {
    for (const line of data.split('\n').filter(Boolean)) {
      const req = JSON.parse(line) as Record<string, unknown>;
      this.written.push(req);
      const body = this.respond(req);
      if (body === undefined) continue;
      const payload = JSON.stringify({ id: req.id, ...body });
      queueMicrotask(() => {
        for (const handler of this.lineHandlers) handler(payload);
      });
    }
  }

  onLine(handler: (line: string) => void): () => void {
    this.lineHandlers.add(handler);
    return () => this.lineHandlers.delete(handler);
  }

  onExit(handler: (code: number | null, signal: string | null) => void): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  kill(): void {
    this.killed = true;
    for (const handler of this.exitHandlers) handler(0, 'SIGTERM');
  }

  stderrTail(): string {
    return this.stderr;
  }

  crash(message = 'segfault'): void {
    this.stderr = message;
    for (const handler of this.exitHandlers) handler(1, null);
  }
}

function createFakeSpawner(
  respond: (req: Record<string, unknown>) => Record<string, unknown> | undefined,
): { spawner: AtspiHelperSpawner; processes: FakeHelperProcess[] } {
  const processes: FakeHelperProcess[] = [];
  return {
    processes,
    spawner: () => {
      const proc = new FakeHelperProcess(respond);
      processes.push(proc);
      return proc;
    },
  };
}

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

const WAYLAND_SESSION_PROBE = [
  'SESSION=wayland',
  'WAYLAND=wayland-0',
  'DISPLAY=:0',
  'xdotool=/usr/bin/xdotool',
  'wmctrl=/usr/bin/wmctrl',
  'scrot=/usr/bin/scrot',
  'import=/usr/bin/import',
  'python3=/usr/bin/python3',
  'xprintidle=/usr/bin/xprintidle',
].join('\n');

// ---------------------------------------------------------------------------
// readLinuxAccessibilityTree
// ---------------------------------------------------------------------------

describe('readLinuxAccessibilityTree', () => {
  it('parses AT-SPI JSON and maps roles/paths/actions/bounds', async () => {
    const { runner, execMock } = createMockRunner({
      python3: { stdout: TREE_JSON, stderr: '', exitCode: 0 },
    });

    const elements = await readLinuxAccessibilityTree(runner);

    expect(execMock).toHaveBeenCalledTimes(1);
    const cmd = execMock.mock.calls[0][0] as string;
    expect(cmd).toContain('python3 -u -c');
    expect(cmd).toContain('"op":"state"');

    expect(elements).toHaveLength(7);
    expect(elements[0]).toEqual({
      elementId: '/0/2',
      role: 'button', // push button -> button
      label: 'OK',
      description: 'Confirm',
      bounds: { x: 10, y: 20, width: 30, height: 40 },
      enabled: true,
      actions: ['click'],
    });
    // Role mapping table.
    expect(elements[1].role).toBe('textbox'); // text entry -> textbox
    expect(elements[1].enabled).toBe(false);
    expect(elements[1].actions).toBeUndefined(); // empty actions are omitted
    expect(elements[2].role).toBe('checkbox'); // check box -> checkbox
    expect(elements[3].role).toBe('radiobutton'); // radio button -> radiobutton
    expect(elements[4].role).toBe('tabitem'); // page tab -> tabitem
    expect(elements[5].role).toBe('text'); // label -> text
    expect(elements[6].role).toBe('tree'); // unmapped roles pass through
    // DFS path preserved as elementId.
    expect(elements.map((e) => e.elementId)).toEqual([
      '/0/2',
      '/0/3',
      '/0/4',
      '/0/5',
      '/0/6',
      '/0/7',
      '/0/8',
    ]);
  });

  it('returns [] for non-JSON output (legacy pyatspi probe)', async () => {
    const { runner } = createMockRunner({
      python3: { stdout: 'ATSPI_OK', stderr: '', exitCode: 0 },
    });

    expect(await readLinuxAccessibilityTree(runner)).toEqual([]);
  });

  it('returns [] for {"ok":false} output and for missing elements', async () => {
    const { runner } = createMockRunner({
      python3: { stdout: '{"ok":false,"error":"NO_DBUS"}', stderr: '', exitCode: 0 },
    });
    expect(await readLinuxAccessibilityTree(runner)).toEqual([]);

    const { runner: runner2 } = createMockRunner({
      python3: { stdout: 'not json at all', stderr: '', exitCode: 0 },
    });
    expect(await readLinuxAccessibilityTree(runner2)).toEqual([]);
  });

  it('never throws when exec fails', async () => {
    const execFn = vi.fn().mockRejectedValue(new Error('SSH command exited with code 1'));
    const runner: ExecRunner = { exec: execFn };

    expect(await readLinuxAccessibilityTree(runner)).toEqual([]);
  });

  it('passes appNameOrPid through as a JSON target', async () => {
    const { runner, execMock } = createMockRunner({
      python3: { stdout: TREE_JSON, stderr: '', exitCode: 0 },
    });

    await readLinuxAccessibilityTree(runner, 12345);
    expect(execMock.mock.calls[0][0] as string).toContain('"target":12345');

    await readLinuxAccessibilityTree(runner, 'firefox');
    expect(execMock.mock.calls[1][0] as string).toContain('"target":"firefox"');
  });

  it('uses a resident helper when one is provided (no exec per read)', async () => {
    const { runner, execMock } = createMockRunner();
    const { spawner, processes } = createFakeSpawner(() => ({
      ok: true,
      elements: [{ path: '/0', role: 'push button', bounds: {}, enabled: true }],
    }));
    const helper = new LinuxAtspiHelper({ runner, spawner });

    expect(await readLinuxAccessibilityTree(runner, undefined, helper)).toHaveLength(1);
    expect(await readLinuxAccessibilityTree(runner, undefined, helper)).toHaveLength(1);
    expect(processes).toHaveLength(1);
    expect(execMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Window state
// ---------------------------------------------------------------------------

describe('readLinuxWindowState', () => {
  it('uses one AT-SPI state request for tree + window metadata', async () => {
    const { runner, execMock } = createMockRunner({
      'xdotool getwindowpid': { stdout: '42', stderr: '', exitCode: 0 },
      python3: { stdout: TREE_JSON, stderr: '', exitCode: 0 },
    });

    const state = await readLinuxWindowState(runner, 'lease-1', '0x04000007', {
      screenshot: false,
    });

    expect(state.windowTitle).toBe('Editor');
    expect(state.width).toBe(800);
    expect(state.height).toBe(600);
    expect(state.elements).toHaveLength(7);
    const all = execMock.mock.calls.map((c) => c[0] as string).join('\n');
    expect(all).not.toContain('getwindowname');
    expect(all).not.toContain('getwindowgeometry');
    // pid + display geometry share one batched invocation.
    const meta = execMock.mock.calls
      .map((c) => c[0] as string)
      .filter((c) => c.includes('xdotool getwindowpid'));
    expect(meta).toHaveLength(1);
    expect(meta[0]).toContain('xdotool getdisplaygeometry');
  });

  it('captures, encodes and cleans up the screenshot in one round trip', async () => {
    const { runner, execMock } = createMockRunner({
      'scrot -z': {
        stdout: '@@OMA_SHOT:1\niVBORw0KGgo',
        stderr: '',
        exitCode: 0,
      },
    });

    const state = await readLinuxWindowState(runner, 'lease-1');

    expect(state.screenshotBase64).toBe('iVBORw0KGgo');
    const shot = execMock.mock.calls
      .map((c) => c[0] as string)
      .filter((c) => c.includes('scrot -z'));
    expect(shot).toHaveLength(1);
    expect(shot[0]).toContain('base64 -w0');
    expect(shot[0]).toContain('rm -f');
  });

  it('falls back to xdotool metadata when the AT-SPI state fails', async () => {
    const { runner } = createMockRunner({
      python3: { stdout: '{"ok":false,"error":"NO_DBUS"}', stderr: '', exitCode: 0 },
      // pid + display share one batched invocation; title + geometry share the
      // fallback invocation.
      'xdotool getwindowpid': {
        stdout: [section('pid', '42'), section('display', '1920 1080')].join('\n'),
        stderr: '',
        exitCode: 0,
      },
      'xdotool getwindowname': {
        stdout: [section('title', 'Fallback Title'), section('geo', 'WIDTH=640\nHEIGHT=480')].join(
          '\n',
        ),
        stderr: '',
        exitCode: 0,
      },
    });

    const state = await readLinuxWindowState(runner, 'lease-1', '0x04000007', {
      screenshot: false,
    });
    expect(state.windowTitle).toBe('Fallback Title');
    expect(state.width).toBe(640);
    expect(state.height).toBe(480);
    expect(state.warnings?.join(' ')).toContain('NO_DBUS');
  });
});

// ---------------------------------------------------------------------------
// Session detection / capabilities (D3)
// ---------------------------------------------------------------------------

describe('detectLinuxSession', () => {
  it('detects an X11 session with the full toolchain', async () => {
    const { runner } = createMockRunner({
      XDG_SESSION_TYPE: { stdout: X11_SESSION_PROBE, stderr: '', exitCode: 0 },
    });

    const session = await detectLinuxSession(runner);

    expect(session.sessionType).toBe('x11');
    expect(session.xwayland).toBe(false);
    expect(session.physicalInput).toBe('full');
    expect(session.tools.xdotool).toBe(true);
    expect(session.atspi).toBe('expected');
    expect(session.notes).toEqual([]);
  });

  it('detects Wayland with XWayland and degrades input to xwayland-only', async () => {
    const { runner } = createMockRunner({
      XDG_SESSION_TYPE: { stdout: WAYLAND_SESSION_PROBE, stderr: '', exitCode: 0 },
    });

    const session = await detectLinuxSession(runner);

    expect(session.sessionType).toBe('wayland');
    expect(session.xwayland).toBe(true);
    expect(session.physicalInput).toBe('xwayland-only');
    expect(session.notes.join(' ')).toContain('XWayland');
    const caps = linuxProviderCapabilities(session);
    expect(caps.keyboardInput).toBe('foreground');
    expect(caps.pointClick).toBe('requiresForeground');
    expect(caps.textInput).toBe('semantic');
    expect(caps.requiresForegroundForInput).toBe(true);
  });

  it('declares Wayland without XWayland as unavailable input', async () => {
    const { runner } = createMockRunner({
      XDG_SESSION_TYPE: {
        stdout: ['SESSION=wayland', 'WAYLAND=wayland-0', 'DISPLAY='].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });

    const session = await detectLinuxSession(runner);
    expect(session.physicalInput).toBe('unavailable');
    expect(linuxProviderCapabilities(session).keyboardInput).toBe('unsupported');
    expect(linuxProviderCapabilities(session).pointClick).toBe('unsupported');
  });

  it('declares Wayland+XWayland input unavailable when xdotool is missing', async () => {
    const { runner } = createMockRunner({
      XDG_SESSION_TYPE: {
        stdout: [
          'SESSION=wayland',
          'WAYLAND=wayland-0',
          'DISPLAY=:0',
          'python3=/usr/bin/python3',
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });

    const session = await detectLinuxSession(runner);
    expect(session.sessionType).toBe('wayland');
    expect(session.xwayland).toBe(true);
    expect(session.physicalInput).toBe('unavailable');
    expect(linuxProviderCapabilities(session).keyboardInput).toBe('unsupported');
    expect(linuxProviderCapabilities(session).textInput).toBe('semantic');
  });

  it('detects Wayland from the socket even without session environment variables', async () => {
    const { runner } = createMockRunner({
      XDG_SESSION_TYPE: {
        stdout: ['DISPLAY=:0', 'WAYLANDSOCK=/run/user/1000/wayland-1'].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });

    const session = await detectLinuxSession(runner);
    expect(session.sessionType).toBe('wayland');
  });

  it('never throws when the probe fails', async () => {
    const runner: ExecRunner = { exec: vi.fn().mockRejectedValue(new Error('boom')) };
    const session = await detectLinuxSession(runner);
    expect(session.sessionType).toBe('unknown');
    expect(session.physicalInput).toBe('unavailable');
    expect(session.notes.join(' ')).toContain('probe failed');
  });
});

// ---------------------------------------------------------------------------
// performLinuxAction
// ---------------------------------------------------------------------------

describe('performLinuxAction', () => {
  it('click_element with tree path invokes python AT-SPI action (no mouse movement)', async () => {
    const { runner, execMock } = createMockRunner({
      python3: { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
    });

    const result = await performLinuxAction(runner, {
      type: 'click_element',
      elementId: '/0/2/5',
      snapshotElement: snapshotElement(),
    });

    expect(result).toMatchObject({
      ok: true,
      action: 'click_element',
      mechanism: 'atspi:action',
      effects: ['semantic_write'],
    });
    const cmd = execMock.mock.lastCall?.[0] as string;
    expect(cmd).toContain('python3');
    expect(cmd).toContain('"path":"/0/2/5"');
    expect(cmd).not.toContain('xdotool');
  });

  it('click_element returns ok:false with the python error when no action exists', async () => {
    const { runner, execMock } = createMockRunner({
      python3: { stdout: '{"ok":false,"error":"NO_ACTION"}', stderr: '', exitCode: 0 },
    });

    const result = await performLinuxAction(runner, {
      type: 'click_element',
      elementId: '/0/2/5',
      snapshotElement: snapshotElement(),
    });

    expect(result).toMatchObject({
      ok: false,
      action: 'click_element',
      error: 'NO_ACTION',
      mechanism: 'atspi:action',
      retryable: false,
    });
    expect(result.suggestion).toContain('no performable accessibility action');
    expect(execMock.mock.lastCall?.[0] as string).toContain('python3');
  });

  it('click_element reports python failures as readable errors instead of throwing', async () => {
    const { runner } = createMockRunner({
      python3: { stdout: 'boom', stderr: '', exitCode: 0 },
    });

    const result = await performLinuxAction(runner, {
      type: 'click_element',
      elementId: '/0/2/5',
      snapshotElement: snapshotElement(),
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('HELPER_BAD_OUTPUT');

    const runner2: ExecRunner = {
      exec: vi.fn().mockRejectedValue(new Error('SSH command exited with code 1')),
    };
    const result2 = await performLinuxAction(runner2, {
      type: 'click_element',
      elementId: '/0/2/5',
      snapshotElement: snapshotElement(),
    });
    expect(result2.ok).toBe(false);
    expect(result2.error).toContain('HELPER_EXEC_FAILED');
  });

  it('click_element without snapshotElement returns an error', async () => {
    const { runner } = createMockRunner();

    const result = await performLinuxAction(runner, {
      type: 'click_element',
      elementId: '/0/2/5',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('No snapshotElement');
  });

  it('click_element with a non-AT-SPI element id refuses implicit pointer movement', async () => {
    const { runner, execMock } = createMockRunner();

    const result = await performLinuxAction(runner, {
      type: 'click_element',
      elementId: 'btn-1',
      snapshotElement: snapshotElement({ elementId: 'btn-1' }),
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('NO_ATSPI_PATH');
    expect(result.suggestion).toContain('click_point');
    expect(execMock).not.toHaveBeenCalled();
  });

  it('click_point is the explicit coordinate route (cursor_move + physical_input)', async () => {
    const { runner, execMock } = createMockRunner();

    const result = await performLinuxAction(runner, {
      type: 'click_point',
      x: 50,
      y: 60,
    });

    expect(result).toMatchObject({
      ok: true,
      action: 'click_point',
      mechanism: 'xdotool:coordinate',
      focusStolen: true,
      effects: ['cursor_move', 'physical_input'],
    });
    expect(execMock.mock.lastCall?.[0]).toBe('xdotool mousemove 50 60 click 1');
  });

  it('coordinate click refuses while the user is active', async () => {
    const { runner, execMock } = createMockRunner({
      'xdotool getactivewindow': {
        stdout: [section('active', '0x111'), section('idle', '10')].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });

    const result = await performLinuxAction(
      runner,
      { type: 'click_point', x: 5, y: 6 },
      { userActiveWaitMs: 0 },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('USER_ACTIVE');
    expect(result.retryable).toBe(true);
    expect(execMock.mock.calls.some((c) => String(c[0]).includes('mousemove 5 6'))).toBe(false);
  });

  it('coordinate click waits for the user to go idle and then injects', async () => {
    let probes = 0;
    const execFn = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd.includes('xprintidle')) {
        probes++;
        return {
          stdout: [section('active', '0x111'), section('idle', probes === 1 ? '10' : '60000')].join(
            '\n',
          ),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const result = await performLinuxAction(
      { exec: execFn },
      { type: 'click_point', x: 5, y: 6 },
      { userActiveWaitMs: 600 },
    );

    expect(result.ok).toBe(true);
    expect(probes).toBe(2);
    expect(execFn.mock.calls.some((c) => String(c[0]).includes('mousemove 5 6 click 1'))).toBe(
      true,
    );
  });

  it('force bypasses the coordinate click activity gate without probing idle', async () => {
    const { runner, execMock } = createMockRunner({
      'xdotool getactivewindow': {
        stdout: [section('active', '0x111'), section('idle', '10')].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });

    const result = await performLinuxAction(
      runner,
      { type: 'click_point', x: 5, y: 6 },
      { userActiveMs: 3000, force: true },
    );

    expect(result.ok).toBe(true);
    expect(execMock.mock.lastCall?.[0]).toBe('xdotool mousemove 5 6 click 1');
    expect(execMock.mock.calls.some((c) => String(c[0]).includes('xprintidle'))).toBe(false);
  });

  it('semantic click_element never probes user activity', async () => {
    const { runner, execMock } = createMockRunner({
      python3: { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
    });

    const result = await performLinuxAction(runner, {
      type: 'click_element',
      elementId: '/0/2/5',
      snapshotElement: snapshotElement(),
    });

    expect(result.ok).toBe(true);
    expect(execMock.mock.calls.some((c) => String(c[0]).includes('xprintidle'))).toBe(false);
  });

  it('drag runs one xdotool chain: move to start, press, steps, release', async () => {
    const { runner, execMock } = createMockRunner();

    const result = await performLinuxAction(runner, {
      type: 'drag',
      fromX: 10,
      fromY: 20,
      x: 30,
      y: 40,
    });

    expect(result).toMatchObject({
      ok: true,
      action: 'drag',
      mechanism: 'xdotool:drag',
      focusStolen: false,
      effects: ['cursor_move', 'physical_input'],
    });
    const cmd = execMock.mock.lastCall?.[0] as string;
    expect(cmd.startsWith('xdotool mousemove 10 20 mousedown 1')).toBe(true);
    expect(cmd).toContain('mousemove 30 40');
    expect(cmd.trimEnd().endsWith('mouseup 1')).toBe(true);
    // Pointer-only: no window activation / focus command.
    expect(cmd).not.toContain('windowactivate');
    expect(cmd).not.toContain('windowfocus');
  });

  it('drag without a start point is rejected (no pointer jump)', async () => {
    const { runner, execMock } = createMockRunner();

    const result = await performLinuxAction(runner, { type: 'drag', x: 30, y: 40 });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('from_x/from_y');
    expect(execMock).not.toHaveBeenCalled();
  });

  it('drag on Wayland without XWayland is declared unavailable', async () => {
    const { runner, execMock } = createMockRunner();

    const result = await performLinuxAction(
      runner,
      { type: 'drag', fromX: 1, fromY: 2, x: 3, y: 4 },
      {
        session: {
          sessionType: 'wayland',
          xwayland: false,
          tools: {
            xdotool: true,
            wmctrl: true,
            scrot: true,
            importTool: true,
            python3: true,
            xprintidle: true,
          },
          physicalInput: 'unavailable',
          atspi: 'expected',
          notes: [],
        },
      },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('INPUT_UNAVAILABLE');
    expect(execMock).not.toHaveBeenCalled();
  });

  it('type_text with textbox element uses AT-SPI set_text_contents', async () => {
    const { runner, execMock } = createMockRunner({
      python3: { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
    });

    const result = await performLinuxAction(runner, {
      type: 'type_text',
      text: 'hello world',
      snapshotElement: snapshotElement({ role: 'textbox' }),
    });

    expect(result).toMatchObject({
      ok: true,
      action: 'type_text',
      mechanism: 'atspi:action',
      effects: ['semantic_write'],
    });
    const cmd = execMock.mock.lastCall?.[0] as string;
    expect(cmd).toContain('python3');
    expect(cmd).toContain('"path":"/0/2/5"');
    expect(cmd).toContain('set_text_contents');
    expect(cmd).toContain('hello world');
    expect(cmd).not.toContain('xdotool');
  });

  it('type_text without EditableText focuses the target, types and restores', async () => {
    const { runner, commands, active } = createFocusRunner();

    const result = await performLinuxAction(
      runner,
      {
        type: 'type_text',
        text: 'hi',
        snapshotElement: snapshotElement({ role: 'textbox' }),
      },
      { windowId: '0x222' },
    );

    expect(result).toMatchObject({
      ok: true,
      action: 'type_text',
      mechanism: 'xdotool:foreground',
      focusStolen: true,
      foregroundRestored: true,
    });
    expect(commands.some((c) => c.includes('xdotool type --delay 50 "hi"'))).toBe(true);
    // Lease id 0x222 and previous 0x111 are normalized to decimal for xdotool.
    expect(commands.some((c) => c.includes('xdotool windowactivate --sync 546'))).toBe(true);
    expect(commands.some((c) => c.includes('xdotool windowactivate 273'))).toBe(true);
    expect(active()).toBe('273');
  });

  it('focus swap reads active+idle once, verifies activation once and restores once', async () => {
    const { runner, commands } = createFocusRunner();

    await performLinuxAction(
      runner,
      { type: 'type_text', text: 'hi', snapshotElement: snapshotElement({ role: 'textbox' }) },
      { windowId: '0x222' },
    );

    const probes = commands.filter(
      (c) => c.includes('xdotool getactivewindow') && c.includes('xprintidle'),
    );
    expect(probes).toHaveLength(1);
    const activations = commands.filter(
      (c) => c.includes('xdotool windowactivate --sync') && c.includes('xdotool getactivewindow'),
    );
    expect(activations).toHaveLength(1);
    const restores = commands.filter((c) => c.includes('@@OMA_RESTORED'));
    expect(restores).toHaveLength(1);
  });

  it('type_text without an element or window id refuses to type into unknown focus', async () => {
    const { runner } = createMockRunner();

    const result = await performLinuxAction(runner, { type: 'type_text', text: 'a$b' });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('TARGET_REQUIRED');
  });

  it('press_key with the target already focused injects without stealing focus', async () => {
    const { runner, execMock } = createMockRunner({
      'xdotool getactivewindow': {
        stdout: [section('active', '0x222'), section('idle', '60000')].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });

    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      { windowId: '0x222' },
    );

    expect(result).toMatchObject({
      ok: true,
      action: 'press_key',
      mechanism: 'xdotool:key',
      focusStolen: false,
      effects: ['physical_input'],
    });
    expect(execMock.mock.lastCall?.[0]).toBe('xdotool key "Return"');
  });

  it('press_key tries no-focus XSendEvent first and honors a positive witness', async () => {
    let witnessCalls = 0;
    const { runner, execMock } = createMockRunner({
      'xdotool getactivewindow': {
        stdout: [section('active', '0x111'), section('idle', '60000')].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });
    const { spawner } = createFakeSpawner((req) => {
      if (req.op !== 'witness') return { ok: true };
      witnessCalls += 1;
      return {
        ok: true,
        witness: { focusedValue: witnessCalls === 1 ? 'a' : 'ab', focusedPath: '/0/1' },
      };
    });
    const helper = new LinuxAtspiHelper({ runner, spawner });

    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'a' },
      { windowId: '0x222', pid: 1234, helper },
    );

    expect(result).toMatchObject({
      ok: true,
      mechanism: 'xdotool:xsend-event',
      focusStolen: false,
      verified: true,
    });
    expect(result.observedChanges).toEqual({ focusedValue: 'ab' });
    const commands = execMock.mock.calls.map((c) => c[0] as string);
    expect(commands[0]).toContain('xdotool getactivewindow');
    expect(commands[1]).toBe('xdotool key --window 546 "a"');
    expect(commands.some((c) => c.includes('windowactivate'))).toBe(false);
  });

  it('press_key batches the no-focus injection and its witness into one one-shot round trip', async () => {
    let witnessCalls = 0;
    const commands: string[] = [];
    const exec = vi.fn().mockImplementation(async (cmd: string) => {
      commands.push(cmd);
      if (cmd.includes('__OMA_SECTION_BEGIN__witness')) {
        // The batched injection + read-back: the shell runs both commands.
        return {
          stdout: [
            section('xsend', ''),
            section(
              'witness',
              JSON.stringify({ ok: true, witness: { focusedValue: 'ab', focusedPath: '/0/1' } }),
            ),
          ].join('\n'),
          stderr: '',
          exitCode: 0,
        };
      }
      if (cmd.includes('python3')) {
        witnessCalls += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            witness: { focusedValue: 'a', focusedPath: '/0/1' },
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      if (cmd.includes('xdotool getactivewindow')) {
        return {
          stdout: [section('active', '0x111'), section('idle', '60000')].join('\n'),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const runner: ExecRunner = { exec };
    // No spawner: the SSH one-shot transport.
    const helper = new LinuxAtspiHelper({ runner });

    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'a' },
      { windowId: '0x222', pid: 1234, helper },
    );

    expect(result).toMatchObject({
      ok: true,
      mechanism: 'xdotool:xsend-event',
      focusStolen: false,
      verified: true,
    });
    // The key injection and the post-injection witness share one SSH exec.
    const combined = commands.filter((c) => c.includes('xdotool key --window'));
    expect(combined).toHaveLength(1);
    expect(combined[0]).toContain('python3');
    expect(combined[0]).toContain('__OMA_SECTION_BEGIN__witness');
  });

  it('press_key does not re-inject the key when XSendEvent is unverified', async () => {
    const { runner, commands } = createFocusRunner();
    const { spawner } = createFakeSpawner((req) => {
      if (req.op !== 'witness') return { ok: true };
      return { ok: true, witness: { focusedValue: 'unchanged', focusedPath: '/0/1' } };
    });
    const helper = new LinuxAtspiHelper({ runner, spawner });

    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      { windowId: '0x222', pid: 1234, helper },
    );

    expect(result).toMatchObject({
      ok: false,
      mechanism: 'xdotool:xsend-event',
      focusStolen: false,
      verified: false,
      retryable: true,
    });
    const keyCommands = commands.filter((c) => c.includes('xdotool key'));
    expect(keyCommands).toEqual(['xdotool key --window 546 "Return"']);
    expect(commands.some((c) => c.includes('windowactivate'))).toBe(false);
  });

  it('press_key focuses, injects and restores when no witness baseline exists', async () => {
    const { runner, commands, active } = createFocusRunner();
    // No pid: no scoped witness, so XSendEvent is skipped and the guarded
    // focus path runs instead.
    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      { windowId: '0x222' },
    );

    expect(result).toMatchObject({
      ok: true,
      mechanism: 'xdotool:foreground',
      focusStolen: true,
      foregroundRestored: true,
    });
    expect(commands.some((c) => c.includes('xdotool key --window'))).toBe(false);
    expect(commands.some((c) => c.includes('xdotool key "Return"'))).toBe(true);
    expect(active()).toBe('273');
  });

  it('press_key refuses to steal the foreground while the user is active', async () => {
    const { runner } = createMockRunner({
      'xdotool getactivewindow': {
        stdout: [section('active', '0x111'), section('idle', '10')].join('\n'),
        stderr: '',
        exitCode: 0,
      },
    });
    const { spawner } = createFakeSpawner(() => ({
      ok: true,
      witness: { focusedValue: 'unchanged' },
    }));
    const helper = new LinuxAtspiHelper({ runner, spawner });

    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      { windowId: '0x222', helper },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('USER_ACTIVE');
    expect(result.retryable).toBe(true);
  });

  it('press_key on Wayland without XWayland is declared unavailable', async () => {
    const { runner } = createMockRunner();
    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      {
        session: {
          sessionType: 'wayland',
          xwayland: false,
          tools: {
            xdotool: true,
            wmctrl: true,
            scrot: true,
            importTool: true,
            python3: true,
            xprintidle: true,
          },
          physicalInput: 'unavailable',
          atspi: 'expected',
          notes: [],
        },
      },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('INPUT_UNAVAILABLE');
    expect(result.suggestion).toContain('Wayland');
  });

  it('press_key without xdotool is a declared tool gap, not a silent failure', async () => {
    const { runner } = createMockRunner();
    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      {
        session: {
          sessionType: 'x11',
          xwayland: false,
          tools: {
            xdotool: false,
            wmctrl: true,
            scrot: true,
            importTool: true,
            python3: true,
            xprintidle: true,
          },
          physicalInput: 'unavailable',
          atspi: 'expected',
          notes: [],
        },
      },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('INPUT_UNAVAILABLE');
    expect(result.suggestion).toContain('xdotool');
  });

  it('normalizes a hex lease id against decimal xdotool output for focus and restore', async () => {
    // wmctrl leases are hex; xdotool getactivewindow prints decimal.
    expect(normalizeWindowId('0x04000007')).toBe('67108871');
    expect(normalizeWindowId('67108871')).toBe('67108871');
    expect(normalizeWindowId('0xZZ')).toBeUndefined();

    const { runner, commands, active } = createFocusRunner({ initialActive: '0x111' });
    const result = await performLinuxAction(
      runner,
      { type: 'type_text', text: 'ok', snapshotElement: snapshotElement({ role: 'textbox' }) },
      { windowId: '0x222' },
    );

    expect(result).toMatchObject({ ok: true, focusStolen: true, foregroundRestored: true });
    expect(commands.some((c) => c.includes('xdotool windowactivate --sync 546'))).toBe(true);
    expect(commands.some((c) => c.includes('xdotool windowactivate 273'))).toBe(true);
    expect(active()).toBe('273');
  });

  it('scopes the key witness request to the leased pid (never the window id)', async () => {
    const { runner } = createMockRunner({
      'xdotool getactivewindow': { stdout: '0x111', stderr: '', exitCode: 0 },
    });
    const { spawner, processes } = createFakeSpawner(() => ({
      ok: true,
      witness: { focusedValue: 'unchanged' },
    }));
    const helper = new LinuxAtspiHelper({ runner, spawner });

    await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      { windowId: '0x222', pid: 4321, helper },
    );

    const witnessRequests = processes[0].written.filter((r) => r.op === 'witness');
    expect(witnessRequests.length).toBeGreaterThan(0);
    for (const req of witnessRequests) {
      expect((req.args as Record<string, unknown>).target).toBe(4321);
    }
  });

  it('does not attempt a witness or XSendEvent without a leased pid', async () => {
    const { runner, commands } = createFocusRunner();
    const { spawner, processes } = createFakeSpawner(() => ({
      ok: true,
      witness: { focusedValue: 'changed' },
    }));
    const helper = new LinuxAtspiHelper({ runner, spawner });

    await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      { windowId: '0x222', helper },
    );

    expect(processes).toHaveLength(0);
    expect(commands.some((c) => c.includes('xdotool key --window'))).toBe(false);
  });

  it('reports foregroundRestored=false when the window manager refuses the hand-back', async () => {
    const { runner } = createFocusRunner({ restoreWorks: false });
    const result = await performLinuxAction(
      runner,
      { type: 'type_text', text: 'ok', snapshotElement: snapshotElement({ role: 'textbox' }) },
      { windowId: '0x222' },
    );

    expect(result).toMatchObject({ ok: true, focusStolen: true, foregroundRestored: false });
  });

  it('reads the post-injection witness before handing the foreground back', async () => {
    const { runner, active } = createFocusRunner();
    // The target app only exposes a focused descendant while it is active, so
    // a witness read after the hand-back would look like a delivery.
    let witnessCalls = 0;
    const { spawner } = createFakeSpawner((req) => {
      if (req.op !== 'witness') return { ok: true };
      witnessCalls += 1;
      // First read happens before the swap: no baseline, so XSendEvent is skipped.
      if (witnessCalls === 1) return { ok: true, witness: {} };
      return {
        ok: true,
        witness: { focusedValue: active() === '546' ? 'baseline' : 'left-target' },
      };
    });
    const helper = new LinuxAtspiHelper({ runner, spawner });

    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      { windowId: '0x222', pid: 1234, helper },
    );

    expect(result).toMatchObject({
      ok: true,
      mechanism: 'xdotool:foreground',
      focusStolen: true,
      foregroundRestored: true,
      verified: false,
    });
    expect(witnessCalls).toBe(3);
  });

  it('does not yank the foreground back from a third window', async () => {
    const { runner, active } = createFocusRunner({ thirdWindowAfterInject: '0x999' });
    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      { windowId: '0x222' },
    );

    expect(result).toMatchObject({ ok: true, focusStolen: true, foregroundRestored: false });
    // The restore command is guarded on the target still holding the focus, so
    // the user's third window keeps it.
    expect(active()).toBe(normalizeWindowId('0x999'));
  });

  it('returns FOCUS_FAILED without injecting when activation is refused', async () => {
    const { runner, commands, active } = createFocusRunner({ activationWorks: false });
    const result = await performLinuxAction(
      runner,
      { type: 'type_text', text: 'ok', snapshotElement: snapshotElement({ role: 'textbox' }) },
      { windowId: '0x222' },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('FOCUS_FAILED');
    expect(commands.some((c) => c.includes('xdotool type'))).toBe(false);
    expect(active()).toBe('273');
  });

  it('falls through to the focus path when xdotool rejects XSendEvent', async () => {
    const { runner, commands } = createFocusRunner({ xsendFails: true });
    const { spawner } = createFakeSpawner((req) => {
      if (req.op !== 'witness') return { ok: true };
      return { ok: true, witness: { focusedValue: 'baseline', focusedPath: '/0/1' } };
    });
    const helper = new LinuxAtspiHelper({ runner, spawner });

    const result = await performLinuxAction(
      runner,
      { type: 'press_key', key: 'Return' },
      { windowId: '0x222', pid: 1234, helper },
    );

    expect(result).toMatchObject({ ok: true, mechanism: 'xdotool:foreground' });
    expect(commands.some((c) => c.includes('xdotool key --window 546'))).toBe(true);
    expect(commands.some((c) => c.includes('xdotool key "Return"'))).toBe(true);
  });

  it('click_point without coordinates returns an error', async () => {
    const { runner } = createMockRunner();
    const result = await performLinuxAction(runner, { type: 'click_point' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('No coordinates');
  });

  it('scroll without an element keeps the xdotool wheel click (physical input)', async () => {
    const { runner, execMock } = createMockRunner();

    const result = await performLinuxAction(runner, {
      type: 'scroll',
      direction: 'down',
      amount: 2,
    });

    expect(result).toMatchObject({
      ok: true,
      action: 'scroll',
      mechanism: 'xdotool:wheel',
      focusStolen: false,
      effects: ['physical_input'],
    });
    expect(execMock.mock.lastCall?.[0]).toBe('xdotool click 5 --repeat 2');
  });

  it('scroll with a tree element tries AT-SPI first and falls back to xdotool', async () => {
    const { runner, execMock } = createMockRunner({
      python3: { stdout: '{"ok":false,"error":"SCROLL_FAILED"}', stderr: '', exitCode: 0 },
    });

    const result = await performLinuxAction(runner, {
      type: 'scroll',
      direction: 'up',
      amount: 3,
      snapshotElement: snapshotElement({ role: 'list item', elementId: '/0/9' }),
    });

    expect(result).toMatchObject({
      ok: true,
      action: 'scroll',
      mechanism: 'xdotool:wheel',
      focusStolen: false,
    });
    const calls = execMock.mock.calls;
    expect(calls[0][0] as string).toContain('python3');
    expect(calls[0][0] as string).toContain('"path":"/0/9"');
    expect(calls[0][0] as string).toContain('"direction":"up"');
    // The wheel injection is preceded by the activity gate's active+idle probe.
    expect(calls.some((c) => c[0] === 'xdotool click 4 --repeat 3')).toBe(true);
  });

  it('double_click on an AT-SPI element performs two semantic activations', async () => {
    const { runner, execMock } = createMockRunner({
      python3: { stdout: '{"ok":true}', stderr: '', exitCode: 0 },
    });

    const result = await performLinuxAction(runner, {
      type: 'double_click',
      snapshotElement: snapshotElement(),
    });

    expect(result).toMatchObject({
      ok: true,
      action: 'double_click',
      mechanism: 'atspi:action',
    });
    expect(result.verified).toBeUndefined();
    expect(execMock).toHaveBeenCalledTimes(2);
    expect(execMock.mock.calls[0][0] as string).not.toContain('xdotool');
  });

  it('double_click with explicit coordinates is the only pointer double-click', async () => {
    const { runner, execMock } = createMockRunner();

    const result = await performLinuxAction(runner, {
      type: 'double_click',
      x: 10,
      y: 20,
    });

    expect(result).toMatchObject({
      ok: true,
      mechanism: 'xdotool:coordinate',
      effects: ['cursor_move', 'physical_input'],
    });
    expect(execMock.mock.lastCall?.[0]).toBe('xdotool mousemove 10 20 click --repeat 2 1');
  });

  it('double_click without AT-SPI path or coordinates returns a structured error', async () => {
    const { runner } = createMockRunner();
    const result = await performLinuxAction(runner, {
      type: 'double_click',
      snapshotElement: snapshotElement({ elementId: 'legacy-1' }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('COORDINATES_REQUIRED');
  });

  it('maps a stale AT-SPI path error to retryable recovery guidance', async () => {
    const { runner } = createMockRunner({
      python3: { stdout: '{"ok":false,"error":"STALE"}', stderr: '', exitCode: 0 },
    });

    const result = await performLinuxAction(runner, {
      type: 'click_element',
      elementId: '/0/2/99',
      snapshotElement: snapshotElement({ elementId: '/0/2/99' }),
    });

    expect(result.ok).toBe(false);
    expect(result.mechanism).toBe('atspi:action');
    expect(result.retryable).toBe(true);
    expect(result.suggestion).toContain('refresh the snapshot');
  });
});

// ---------------------------------------------------------------------------
// Resident helper lifecycle (D2)
// ---------------------------------------------------------------------------

describe('LinuxAtspiHelper', () => {
  it('reuses one resident process across requests', async () => {
    const { runner } = createMockRunner();
    const { spawner, processes } = createFakeSpawner(() => ({ ok: true }));
    const helper = new LinuxAtspiHelper({ runner, spawner });

    await helper.request('state', { target: 1 });
    await helper.request('witness', {});
    await helper.request('click', { path: '/0' });

    expect(processes).toHaveLength(1);
    expect(processes[0].written.map((r) => r.op)).toEqual(['state', 'witness', 'click']);
    expect(helper.requests).toBe(3);
    await helper.close();
  });

  it('restarts the helper after a crash and rejects pending work', async () => {
    const { runner } = createMockRunner();
    const { spawner, processes } = createFakeSpawner(() => ({ ok: true }));
    const helper = new LinuxAtspiHelper({ runner, spawner });

    await helper.request('state');
    expect(processes).toHaveLength(1);
    processes[0].crash('bus died');
    await expect(helper.request('state')).resolves.toMatchObject({ ok: true });
    expect(processes).toHaveLength(2);
    await helper.close();
  });

  it('times out a stuck request, kills the process and surfaces the op', async () => {
    const { runner } = createMockRunner();
    const { spawner, processes } = createFakeSpawner(() => undefined);
    const helper = new LinuxAtspiHelper({ runner, spawner, timeoutMs: 20 });

    await expect(helper.request('state')).rejects.toThrow(/timed out after 20ms \(op: state\)/);
    expect(processes[0].killed).toBe(true);
  });

  it('returns DBUS diagnostics instead of a bare error', async () => {
    const { runner } = createMockRunner();
    const { spawner } = createFakeSpawner(() => ({
      ok: false,
      error: 'NO_DBUS',
      diagnostic: 'the AT-SPI bus is unreachable',
    }));
    const helper = new LinuxAtspiHelper({ runner, spawner });

    const response = await helper.request('state');
    expect(response.ok).toBe(false);
    expect(response.error).toBe('NO_DBUS');
    expect(response.diagnostic).toContain('AT-SPI bus');
    await helper.close();
  });

  it('resets the crash budget on lease start', async () => {
    const { runner } = createMockRunner();
    let mode: 'ok' | 'crash' = 'ok';
    const { spawner, processes } = createFakeSpawner(() =>
      mode === 'ok' ? { ok: true } : undefined,
    );
    const helper = new LinuxAtspiHelper({ runner, spawner });

    await expect(helper.request('state')).resolves.toMatchObject({ ok: true });
    // Three consecutive crashes exhaust the budget.
    for (let i = 0; i < 3; i++) {
      mode = 'crash';
      const pending = helper.request('state');
      processes[processes.length - 1].crash();
      await expect(pending).rejects.toThrow();
    }
    await expect(helper.request('state')).resolves.toMatchObject({
      ok: false,
      error: 'HELPER_UNAVAILABLE',
    });

    helper.resetRestartBudget();
    mode = 'ok';
    await expect(helper.request('state')).resolves.toMatchObject({ ok: true });
    await helper.close();
  });

  it('close rejects pending work, kills the process and is idempotent', async () => {
    const { runner } = createMockRunner();
    const { spawner, processes } = createFakeSpawner(() => undefined);
    const helper = new LinuxAtspiHelper({ runner, spawner });

    const pending = helper.request('state');
    await helper.close();
    await expect(pending).rejects.toThrow(/closed/);
    expect(processes[0].killed).toBe(true);
    await expect(helper.close()).resolves.toBeUndefined();
  });

  it('one-shot fallback parses multi-line output and ignores trailing noise', async () => {
    const execFn = vi
      .fn()
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 })
      .mockResolvedValueOnce({
        stdout: 'banner line\n{"ok":true,"elements":[]}\ntrailing noise',
        stderr: '',
        exitCode: 0,
      });
    const runner: ExecRunner = { exec: execFn };
    const helper = new LinuxAtspiHelper({ runner });

    await expect(helper.request('state')).resolves.toMatchObject({
      ok: false,
      error: 'HELPER_EMPTY_OUTPUT',
    });
    await expect(helper.request('state')).resolves.toMatchObject({ ok: true });
  });
});
