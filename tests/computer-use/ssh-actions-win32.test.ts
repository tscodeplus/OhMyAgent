import { describe, it, expect, vi } from 'vitest';
import {
  readWin32WindowState,
  performWin32Action,
  parseWin32WindowId,
} from '../../src/computer-use/ssh-actions-win32.js';
import {
  buildWinUiaOnceScript,
  buildWinUiaOnceRunCommand,
  buildWinUiaOnceStdinCommand,
  buildWinUiaOnceWriteCommands,
} from '../../src/computer-use/win-uia/win-uia-scripts.js';
import type { SSHPool } from '../../src/computer-use/transports/ssh-pool.js';
import { createCountingExecRunner } from '../../src/computer-use/ssh-actions-common.js';
import type { UIElement } from '../../src/computer-use/types.js';

// ---------------------------------------------------------------------------
// Helpers (createMockSSHPool pattern, mirror of ssh-actions-linux.test.ts)
// ---------------------------------------------------------------------------

type Response = { stdout: string; stderr: string; exitCode: number };

function createMockSSHPool(responses: Record<string, Response>) {
  const execFn = vi.fn().mockImplementation(async (cmd: string) => {
    for (const [pattern, response] of Object.entries(responses)) {
      if (cmd.includes(pattern)) return response;
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const pool = {
    exec: execFn,
    healthCheck: vi.fn().mockResolvedValue({
      reachable: true,
      deps: { xdotool: true, scrot: true },
    }),
    destroy: vi.fn(),
  };
  return { pool: pool as unknown as SSHPool, execMock: execFn };
}

/** Scripts sent on stdin by the single-round-trip Windows path. */
function sentScripts(calls: ReadonlyArray<readonly unknown[]>): string {
  return calls.map((call) => (call[1] as { stdin?: string } | undefined)?.stdin ?? '').join('');
}

function snapshotElement(overrides: Partial<UIElement> = {}): UIElement {
  return {
    elementId: 'win-12345:1:5',
    role: 'button',
    label: 'OK',
    bounds: { x: 100, y: 200, width: 80, height: 30 },
    enabled: true,
    ...overrides,
  };
}

const STATE_JSON = JSON.stringify({
  ok: true,
  result: {
    hwnd: 12345,
    gen: 1,
    windowTitle: 'Notepad',
    windowRect: { x: 0, y: 0, width: 1024, height: 768 },
    display: { width: 1920, height: 1080 },
    elements: [
      {
        elementId: 'win-12345:1:0',
        role: 'button',
        label: 'OK',
        bounds: { x: 10, y: 20, width: 30, height: 40 },
        enabled: true,
        focused: false,
        sensitive: false,
        actions: ['Invoke'],
      },
      {
        elementId: 'win-12345:1:1',
        role: 'textbox',
        label: 'Name',
        bounds: { x: 1, y: 2, width: 3, height: 4 },
        enabled: false,
        focused: true,
        sensitive: false,
        actions: ['Value'],
      },
    ],
    screenshot: 'iVBORw0KGgo',
    truncated: false,
  },
});

// ---------------------------------------------------------------------------
// One-shot script template
// ---------------------------------------------------------------------------

describe('buildWinUiaOnceScript (stateless UIA)', () => {
  it('is pure ASCII with no handshake marker and no command loop', () => {
    const script = buildWinUiaOnceScript('get-app-state', { screenshot: true });
    expect(script).toMatch(/^[\x00-\x7F]*$/);
    expect(script).not.toContain('CUAREADY');
    expect(script).not.toContain('while ($true)');
    expect(script).toContain('[Console]::OutputEncoding');
    expect(script).toContain("OE 'SERVER_ERROR' $_.Exception.Message");
    expect(script).toContain('public static bool WindowIsIconic(IntPtr hwnd)');
    expect(script).toContain('d["offscreen"]=offscreen;');
    expect(script).toContain('[CuaUia]::WindowIsIconic($HWND)');
    expect(script).toContain('$N::ShowWindow([IntPtr]$HWND,4)');
    expect(script).toContain('RestoreFg $prevFg $HWND');
    expect(script).toContain('windowRestored=$restoreInfo');
  });

  it('emits a single JSON line protocol (OK / OE with error code+message)', () => {
    const script = buildWinUiaOnceScript('click-element', { elementId: 'win-12345:1:5' });
    expect(script).toContain('function OK($r) { OJ @{ok=$true;result=$r} }');
    expect(script).toContain('function OE($code,$msg,$extra)');
    expect(script).toContain('OJ @{ok=$false;error=$e}');
  });

  it('loads raw UIA COM patterns and locates elements by DFS index (ElByIdx)', () => {
    const script = buildWinUiaOnceScript('click-element', { elementId: 'win-12345:1:5' });
    expect(script).not.toContain('Add-Type -AssemblyName UIAutomationClient');
    expect(script).not.toContain('Add-Type -AssemblyName UIAutomationTypes');
    expect(script).toContain('IUiaInvokePattern');
    expect(script).toContain('IUiaValuePattern');
    expect(script).toContain('IUiaScrollPattern');
    expect(script).toContain('CUIAutomation8');
    expect(script).toContain('AutoSetFocus=false');
    expect(script).toContain('ElByIdx');
    // elementId payload embedded verbatim (sanitized digits/colons only)
    expect(script).toContain("elementId='win-12345:1:5'");
  });

  it('applies raw UIA timeouts and emits locator evidence in the one-shot script (B1/B2)', () => {
    const script = buildWinUiaOnceScript('click-element', {
      elementId: 'win-12345:1:5',
      locator: { automationId: 'okBtn', role: 'button', name: 'OK', indexPath: [0, 2] },
    });
    expect(script).toContain('[CuaUia]::SetTimeouts(2000, 5000)');
    expect(script).toContain('PutDword(p, vt, ConnectionTimeoutPutSlot');
    expect(script).toContain('PutDword(p, vt, TransactionTimeoutPutSlot');
    expect(script).toContain('indexPath=$path');
    expect(script).toContain('function FindEl($root,$loc)');
    expect(script).toContain('locatorB64=');
    expect(script).toContain('function LocMatch($d,$path,$loc,$mode)');
    expect(script).toContain('$script:LocHits.Count -eq 1');
    expect(script).toContain("'TARGET_NOT_FOUND'");
    // The locator travels as base64 JSON, never inside a PS literal.
    expect(script).not.toContain("automationId='okBtn'");
  });

  it('semantic branches never inject input (no SetCursorPos/mouse_event/SendKeys/Clipboard)', () => {
    // press-key is excluded: its SendKeys fallback (for apps whose UIA
    // elements have no native hwnd, e.g. Chrome/Edge) is asserted separately.
    for (const cmd of ['get-app-state', 'click-element', 'type-text', 'scroll']) {
      const script = buildWinUiaOnceScript(cmd as never, {
        elementId: 'win-1:1:0',
        key: 'Return',
        text: 'x',
      });
      expect(script, cmd).not.toContain('SetCursorPos');
      expect(script, cmd).not.toContain('mouse_event');
      expect(script, cmd).not.toContain('SendKeys');
      expect(script, cmd).not.toContain('Clipboard');
      expect(script, cmd).not.toContain('SendInput');
    }
  });

  it('click-point uses the PostMessage chain — never SetCursorPos/mouse_event', () => {
    const script = buildWinUiaOnceScript('click-point', { x: 100, y: 200 });
    expect(script).not.toContain('SetCursorPos');
    expect(script).not.toContain('mouse_event');
    expect(script).toContain('ChildWindowFromPointEx');
    expect(script).toContain('0x08000000'); // WS_EX_NOACTIVATE guard
    expect(script).toContain('PostClick $hwnd $R.x $R.y 1');
    expect(script).toContain('x=100');
    expect(script).toContain('y=200');
  });

  it('double-click posts a two-press PostMessage chain (WM_LBUTTONDBLCLK)', () => {
    const script = buildWinUiaOnceScript('double-click', { x: 100, y: 200 });
    expect(script).not.toContain('SetCursorPos');
    expect(script).not.toContain('mouse_event');
    expect(script).toContain('PostClick $hwnd $R.x $R.y 2');
    expect(script).toContain('0x0203'); // WM_LBUTTONDBLCLK
  });

  it('press-key uses PostMessage to the window (no foreground requirement)', () => {
    const script = buildWinUiaOnceScript('press-key', { key: 'Return', hwnd: 4340 });
    expect(script).toContain('PostMessage');
    expect(script).toContain('hwnd=4340');
  });

  it('type-text embeds the text as base64 and sets it through raw ValuePattern', () => {
    const script = buildWinUiaOnceScript('type-text', { elementId: 'win-12345:1:1', text: 'hi' });
    expect(script).toContain('[Convert]::FromBase64String');
    expect(script).toContain('[CuaUia]::SetValue($el,$text)');
    expect(script).not.toContain('GetCurrentPattern($pv)');
    expect(script).toContain(`textB64='${Buffer.from('hi', 'utf8').toString('base64')}'`);
  });

  it('rejects unsafe payload values', () => {
    expect(() => buildWinUiaOnceScript('click-element', { elementId: 'evil' } as never)).toThrow();
    expect(() => buildWinUiaOnceScript('press-key', { key: 'a b' })).toThrow();
    expect(() => buildWinUiaOnceScript('click-point', { x: 'NaN' } as never)).toThrow();
    expect(() => buildWinUiaOnceScript('unknown-cmd' as never, {})).toThrow();
  });

  it('supports keepForeground/restoreTo and the restore-foreground command', () => {
    const keep = buildWinUiaOnceScript('press-key', {
      hwnd: 4340,
      key: 'Enter',
      keepForeground: true,
    });
    expect(keep).toContain('keepForeground=$true');
    expect(keep).toContain('$R.keepForeground');
    expect(keep).toContain('foregroundRetained=$true;foregroundBefore=[int64]$prevFg');

    const restoreTo = buildWinUiaOnceScript('click-point', { x: 1, y: 2, restoreTo: 987 });
    expect(restoreTo).toContain('restoreTo=987');
    expect(restoreTo).toContain('RestoreFg ([IntPtr]$restoreTo) $hwnd');

    const restore = buildWinUiaOnceScript('restore-foreground', { hwnd: 4340 });
    expect(restore).toContain("cmd='restore-foreground'");
    expect(restore).toContain("'restore-foreground' {");
    expect(restore).toContain('OK @{restored=$restored}');
  });
});

describe('one-shot script templates', () => {
  it('stdin command is short and executes the script read from stdin', () => {
    const command = buildWinUiaOnceStdinCommand();
    expect(command).toContain('-ExecutionPolicy Bypass');
    expect(command).toContain('[Console]::In.ReadToEnd()');
    expect(command).toContain('Invoke-Expression');
    // The ~40KB script never appears on the command line.
    expect(command.length).toBeLessThan(500);
  });

  it('two-stage write commands stay chunked and materialize the fixed temp path', () => {
    const script = buildWinUiaOnceScript('get-app-state', { screenshot: true });
    const writes = buildWinUiaOnceWriteCommands(script);
    expect(writes.length).toBeGreaterThanOrEqual(1);
    expect(writes[0]).toContain('WriteAllText');
    expect(writes[0]).toContain('win-uia-once.ps1');
    for (const w of writes) {
      // every command stays far below the cmd.exe 8191-char limit
      expect(w.length).toBeLessThan(8191);
    }
    const run = buildWinUiaOnceRunCommand();
    expect(run).toContain('-ExecutionPolicy Bypass');
    expect(run).toContain('win-uia-once.ps1');
    // round-trip: the written bytes decode back to the exact script
    const b64s = [...writes.join('\n').matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)].map(
      (m) => m[1],
    );
    const decoded = b64s.map((b) => Buffer.from(b, 'base64').toString('utf8')).join('');
    expect(decoded).toBe(script);
  });
});

// ---------------------------------------------------------------------------
// readWin32WindowState
// ---------------------------------------------------------------------------

describe('readWin32WindowState', () => {
  it('parses the UIA tree JSON, window info and screenshot', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': { stdout: STATE_JSON, stderr: '', exitCode: 0 },
    });

    const state = await readWin32WindowState(pool, 'lease-1', '0x3039'); // 0x3039 = 12345

    expect(state.windowTitle).toBe('Notepad');
    expect(state.width).toBe(1024);
    expect(state.height).toBe(768);
    expect(state.screenWidth).toBe(1920);
    expect(state.screenHeight).toBe(1080);
    expect(state.screenshotBase64).toBe('iVBORw0KGgo');
    expect(state.elements).toHaveLength(2);
    expect(state.elements[0]).toEqual({
      elementId: 'win-12345:1:0',
      role: 'button',
      label: 'OK',
      bounds: { x: 10, y: 20, width: 30, height: 40 },
      enabled: true,
      focused: false,
      sensitive: false,
      actions: ['Invoke'],
      locator: { role: 'button', name: 'OK' },
    });
    expect(state.elements[1].role).toBe('textbox');

    // The run command must carry the leased hwnd (parsed from the windowId).
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='get-app-state'");
    expect(written).toContain('hwnd=12345');
  });

  it('falls back to the foreground window when no windowId is given', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': { stdout: STATE_JSON, stderr: '', exitCode: 0 },
    });

    await readWin32WindowState(pool, 'lease-1');
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain('hwnd=0'); // script resolves GetForegroundWindow
  });

  it('degrades to defaults when the UIA script fails', async () => {
    const { pool } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': {
        stdout: '{"ok":false,"error":{"code":"SERVER_ERROR","message":"boom"}}',
        stderr: '',
        exitCode: 0,
      },
    });

    const state = await readWin32WindowState(pool, 'lease-1');
    expect(state.elements).toEqual([]);
    expect(state.windowTitle).toBe('');
  });
});

// ---------------------------------------------------------------------------
// performWin32Action
// ---------------------------------------------------------------------------

describe('performWin32Action (UIA stateless)', () => {
  const okRun: Response = { stdout: '{"ok":true,"result":{}}', stderr: '', exitCode: 0 };

  it('click_element with a UIA element id runs the click-element branch (no coordinates)', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(pool, {
      type: 'click_element',
      snapshotElement: snapshotElement(),
    });

    expect(result).toEqual({ ok: true, action: 'click_element', mechanism: 'ssh:win32:oneshot' });
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='click-element'");
    expect(written).toContain("elementId='win-12345:1:5'"); // located by DFS index
    expect(written).toContain('ElByIdx');
    // The executed command lines (writes + run) never mention input injection.
    const raw = execMock.mock.calls.map((call) => call[0] as string).join('\n');
    expect(raw).not.toContain('SetCursorPos');
    expect(raw).not.toContain('mouse_event');
    expect(raw).not.toContain('Clipboard');
    expect(raw).not.toContain('SendKeys');
  });

  it('runs one action in a single SSH round trip', async () => {
    const { pool } = createMockSSHPool({
      'Invoke-Expression': { stdout: '{"ok":true,"result":{}}', stderr: '', exitCode: 0 },
    });
    const counted = createCountingExecRunner(pool);

    const result = await performWin32Action(counted.runner, {
      type: 'click_element',
      snapshotElement: snapshotElement(),
    });

    expect(result.ok).toBe(true);
    // One exec == one SSH round trip: the script travels on stdin.
    expect(counted.calls()).toBe(1);
  });

  it('click_element maps ELEMENT_STALE_TREE to a readable error', async () => {
    const { pool } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': {
        stdout: '{"ok":false,"error":{"code":"ELEMENT_STALE_TREE","message":"Stale element"}}',
        stderr: '',
        exitCode: 0,
      },
    });

    const result = await performWin32Action(pool, {
      type: 'click_element',
      snapshotElement: snapshotElement(),
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('stale accessibility tree');
    expect(result.mechanism).toBe('ssh:win32:oneshot');
    expect(result.retryable).toBe(true);
    expect(result.suggestion).toContain('refresh the snapshot');
  });

  it('passes through script-reported mechanism/focus/verified/observedChanges meta', async () => {
    const { pool } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': {
        stdout:
          '{"ok":true,"result":{"mechanism":"postmessage:click","focusStolen":true,"foregroundRestored":true,"verified":true,"observedChanges":{"clicked":true}}}',
        stderr: '',
        exitCode: 0,
      },
    });

    const result = await performWin32Action(pool, {
      type: 'click_element',
      snapshotElement: snapshotElement(),
    });

    expect(result.ok).toBe(true);
    expect(result.mechanism).toBe('postmessage:click'); // script meta overrides the ssh:win32 default
    expect(result.focusStolen).toBe(true);
    expect(result.foregroundRestored).toBe(true);
    expect(result.verified).toBe(true);
    expect(result.observedChanges).toEqual({ clicked: true });
  });

  it('click_element with a non-UIA element id falls back to coordinate click', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(pool, {
      type: 'click_element',
      snapshotElement: snapshotElement({ elementId: 'el-1' }),
    });

    expect(result.ok).toBe(true);
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='click-point'");
    expect(written).toContain('x=140'); // bounds center
    expect(written).toContain('y=215');
  });

  it('type_text targets the snapshot element via ValuePattern (no clipboard)', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(pool, {
      type: 'type_text',
      text: 'hello',
      snapshotElement: snapshotElement({ role: 'textbox' }),
    });

    expect(result).toEqual({ ok: true, action: 'type_text', mechanism: 'ssh:win32:oneshot' });
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='type-text'");
    expect(written).toContain('[CuaUia]::SetValue($el,$text)');
    expect(written).toContain('ScintillaSetText');
    expect(written).toContain('VirtualAllocEx');
    expect(written).toContain('WriteProcessMemory');
    expect(written).toContain('2181');
    expect(written).not.toContain('GetCurrentPattern($pv)');
    expect(written).not.toContain('Clipboard');
    expect(written).not.toContain('SendKeys');
  });

  it("type_text without an element targets the window's focused element (no top-level WM_SETTEXT)", async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(pool, { type: 'type_text', text: 'hi' }, '0x10f4');

    expect(result.ok).toBe(true);
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='type-text'");
    expect(written).toContain('hwnd=4340');
    expect(written).toContain('FocEl');
    expect(written).toContain('HasKeyboardFocus');
    // WM_SETTEXT is only allowed on the focused element's native window,
    // never on the top-level window (that would just rewrite the title).
    expect(written).toContain('SendMessage');
    expect(written).not.toContain('$ok=SM $hwnd $text');
  });

  it('press_key posts to the focused element, with a foreground-guarded SendKeys fallback', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(pool, { type: 'press_key', key: 'Return' }, '0x10f4');

    expect(result).toEqual({ ok: true, action: 'press_key', mechanism: 'ssh:win32:oneshot' });
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='press-key'");
    expect(written).toContain('hwnd=4340');
    expect(written).toContain('PostMessage');
    expect(written).toContain(
      "$ch=0; if ($kp.key -eq 'Space') { $ch=0x20 } elseif ($kp.key.Length -eq 1) { $ch=[int][char]$kp.key[0] }",
    );
    expect(written).toContain('$chm,[IntPtr]$ch');
    // SendKeys fallback is foreground-guarded so keys never land elsewhere,
    // refuses while the user is active, and restores the foreground after.
    expect(written).toContain('SendKeys');
    expect(written).toContain('SetForegroundWindow');
    expect(written).toContain('Could not foreground target window');
    expect(written).toContain("'USER_ACTIVE'");
    expect(written).toContain('RestoreFg $prevFg $hwnd');
  });

  it('emits userActiveMs only when explicitly provided (default lives in the script)', () => {
    const with0 = buildWinUiaOnceScript('press-key', { hwnd: 4340, key: 'Enter', userActiveMs: 0 });
    expect(with0).toContain('userActiveMs=0');
    const defaulted = buildWinUiaOnceScript('press-key', { hwnd: 4340, key: 'Enter' });
    expect(defaulted).not.toContain('userActiveMs=');
  });

  it('forwards force and userActiveWaitMs on foreground-capable actions', async () => {
    const { pool, execMock } = createMockSSHPool({
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(
      pool,
      { type: 'press_key', key: 'Enter', force: true },
      '0x10f4',
      { userActiveWaitMs: 500 },
    );

    expect(result.ok).toBe(true);
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain('force=$true');
    expect(written).toContain('userActiveWaitMs=500');
    // Absent options keep the payload unchanged.
    expect(written).not.toContain('force=$false');
  });

  it('forwards userActiveMs, including 0 (guard disabled)', async () => {
    const { pool, execMock } = createMockSSHPool({
      'Invoke-Expression': okRun,
    });

    await performWin32Action(pool, { type: 'press_key', key: 'Enter' }, '0x10f4', {
      userActiveMs: 0,
    });

    expect(sentScripts(execMock.mock.calls)).toContain('userActiveMs=0');
  });

  it('maps USER_ACTIVE retryAfterMs from the one-shot error payload', async () => {
    const { pool } = createMockSSHPool({
      'Invoke-Expression': {
        stdout:
          '{"ok":false,"error":{"code":"USER_ACTIVE","message":"User is actively using the computer","retryAfterMs":1500}}',
        stderr: '',
        exitCode: 0,
      },
    });

    const result = await performWin32Action(pool, { type: 'press_key', key: 'Enter' }, '0x10f4');

    expect(result.ok).toBe(false);
    expect(result.retryAfterMs).toBe(1500);
    expect(result.retryable).toBe(true);
  });

  it('press_key rejects invalid keys', async () => {
    const { pool } = createMockSSHPool({});
    const result = await performWin32Action(pool, { type: 'press_key', key: 'Shift+X' });
    expect(result.ok).toBe(false);
  });

  it('forwards keep_foreground on physical actions and reports the retention', async () => {
    const { pool, execMock } = createMockSSHPool({
      'Invoke-Expression': {
        stdout:
          '{"ok":true,"result":{"key":"Enter","foregroundRetained":true,"foregroundBefore":111}}',
        stderr: '',
        exitCode: 0,
      },
    });

    const result = await performWin32Action(
      pool,
      { type: 'press_key', key: 'Enter', keepForeground: true },
      '0x10f4',
    );

    expect(result.ok).toBe(true);
    expect(result.foregroundRetained).toBe(true);
    expect(result.suggestion).toContain('cannot hand the foreground back automatically');
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain('keepForeground=$true');
  });

  it('scroll uses ScrollPattern with element + direction/amount payload', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(pool, {
      type: 'scroll',
      direction: 'down',
      amount: 2,
      snapshotElement: snapshotElement({ elementId: 'win-12345:1:9' }),
    });

    expect(result).toEqual({ ok: true, action: 'scroll', mechanism: 'ssh:win32:oneshot' });
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='scroll'");
    expect(written).toContain("elementId='win-12345:1:9'");
    expect(written).toContain("direction='down'");
    expect(written).toContain('amount=2');
    expect(written).toContain('ScrollPattern');
  });

  it('double_click maps to the UIA element click when an element is present', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(pool, {
      type: 'double_click',
      snapshotElement: snapshotElement(),
    });

    expect(result.ok).toBe(true);
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='click-element'");
  });

  it('double_click without an element posts a single double-click chain command', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(pool, {
      type: 'double_click',
      x: 300,
      y: 400,
    });

    expect(result.ok).toBe(true);
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='double-click'");
    expect(written).toContain('x=300');
    expect(written).toContain('y=400');
    expect(written).toContain('PostClick $hwnd $R.x $R.y 2');
  });

  it('drag maps to the one-shot drag command with start and end points', async () => {
    const { pool, execMock } = createMockSSHPool({
      AppendAllText: { stdout: '', stderr: '', exitCode: 0 },
      WriteAllText: { stdout: '', stderr: '', exitCode: 0 },
      'Invoke-Expression': okRun,
    });

    const result = await performWin32Action(
      pool,
      { type: 'drag', fromX: 10, fromY: 20, x: 30, y: 40 },
      '12345',
    );

    expect(result.ok).toBe(true);
    const written = sentScripts(execMock.mock.calls);
    expect(written).toContain("cmd='drag'");
    expect(written).toContain('hwnd=12345');
    expect(written).toContain('fromX=10');
    expect(written).toContain('fromY=20');
    expect(written).toContain('toX=30');
    expect(written).toContain('toY=40');
    expect(written).toContain('PostDrag $hwnd $R.fromX $R.fromY $R.toX $R.toY');
  });

  it('drag without a start point fails without running a script', async () => {
    const { pool, execMock } = createMockSSHPool({});

    const result = await performWin32Action(pool, { type: 'drag', x: 30, y: 40 });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('from_x/from_y');
    expect(execMock).not.toHaveBeenCalled();
  });

  it('returns an error for click_element without a snapshotElement', async () => {
    const { pool } = createMockSSHPool({});
    const result = await performWin32Action(pool, { type: 'click_element' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('No snapshotElement');
  });

  it('returns an error for type_text without text', async () => {
    const { pool } = createMockSSHPool({});
    const result = await performWin32Action(pool, { type: 'type_text' });
    expect(result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// parseWin32WindowId
// ---------------------------------------------------------------------------

describe('parseWin32WindowId', () => {
  it('parses hex (0x…), decimal and negative 64-bit handles', () => {
    expect(parseWin32WindowId('0x3039')).toBe(12345);
    expect(parseWin32WindowId('12345')).toBe(12345);
    expect(parseWin32WindowId('-1404003184')).toBe(-1404003184);
  });

  it('returns 0 for unknown / pid-… / empty window ids', () => {
    expect(parseWin32WindowId(undefined)).toBe(0);
    expect(parseWin32WindowId('')).toBe(0);
    expect(parseWin32WindowId('pid-12345')).toBe(0);
    expect(parseWin32WindowId('0x0')).toBe(0);
    expect(parseWin32WindowId('not-a-handle')).toBe(0);
  });
});
