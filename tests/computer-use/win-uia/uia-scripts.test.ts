import { describe, expect, it } from 'vitest';
import {
  buildWinUiaServerScript,
  buildWinUiaOnceScript,
  writeUiaServerScript,
  UIA_HANDSHAKE_MARKER,
  UIA_SERVER_SCRIPT_PATH,
} from '../../../src/computer-use/win-uia/win-uia-scripts.js';
import { winToWslPath } from '../../../src/computer-use/win-uia/uia-client.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('win-uia server script (PowerShell template)', () => {
  const script = buildWinUiaServerScript();

  it('is written in ASCII and contains the handshake marker', () => {
    expect(script).toMatch(/^[\x00-\x7F]*$/);
    expect(script).toContain(UIA_HANDSHAKE_MARKER);
  });

  it('enables DPI awareness before the first helper access and captures the virtual desktop', () => {
    const once = buildWinUiaOnceScript('get-app-state');
    for (const s of [script, once]) {
      expect(s).toContain('[CuaUia]::EnableDpi()');
      expect(s.indexOf('[CuaUia]::EnableDpi()')).toBeLessThan(s.indexOf('[CuaUia]::SetTimeouts('));
      expect(s).toContain('[System.Windows.Forms.SystemInformation]::VirtualScreen');
      expect(s).not.toContain('[System.Windows.Forms.Screen]::PrimaryScreen.Bounds');
    }
    // The desktop capture spans every monitor, origin included (negative for
    // a monitor left of / above the primary one).
    expect(script).toContain('$b=Scr');
    expect(script).toContain('$g.CopyFromScreen($b.X,$b.Y,0,0,$b.Size)');
  });

  it('refuses screen capture while the session is locked', () => {
    for (const s of [script, buildWinUiaOnceScript('get-app-state')]) {
      expect(s).toContain('$locked=[CuaNative]::SessionLocked()');
      expect(s).toContain('-and -not $locked) { $shot=Shot');
    }
    // Both the window and the full-desktop paths of the screenshot command are
    // guarded before any capture work.
    const branch = script.slice(
      script.indexOf("'screenshot' {"),
      script.indexOf("'get-foreground' {"),
    );
    expect(branch).toContain("OE $id 'SESSION_LOCKED'");
    expect(branch.indexOf('SessionLocked')).toBeLessThan(branch.indexOf('Shot (HW $req.hwnd)'));
    expect(branch.indexOf('SessionLocked')).toBeLessThan(branch.indexOf('CopyFromScreen'));
  });

  it('uses raw IUIAutomation2 COM interop and does not load managed UIA assemblies', () => {
    expect(script).not.toContain('Add-Type -AssemblyName UIAutomationClient');
    expect(script).not.toContain('Add-Type -AssemblyName UIAutomationTypes');
    expect(script).toContain('CUIAutomation8');
    expect(script).toContain('e22ad333-b25f-460c-83d0-0581107395c9');
    expect(script).toContain('34723aff-0c9d-49d0-9896-7ab52df8cd8a');
    expect(script).toContain('Marshal.GetComInterfaceForObject');
    expect(script).toContain('AutoSetFocusPutSlot * IntPtr.Size');
    expect(script).toContain(
      'AutoSetFocusPutSlot=59, ConnectionTimeoutPutSlot=61, TransactionTimeoutPutSlot=63',
    );
    expect(script).toContain('put(p, false)');
    expect(script).toContain('[CuaUia]::FromHandle');
    expect(script).toContain('IUiaInvokePattern');
    expect(script).toContain('IUiaValuePattern');
    expect(script).toContain('IUiaScrollPattern');
    expect(script).toContain('PrintWindow');

    // PowerShell's IUnknown COM binder can hand back System.__ComObject and
    // fail converting it to a custom ComImport interface. The facade must
    // accept object at the PS boundary and QI/unwrap inside C#.
    expect(script).toContain('private static IUiaElement AsElement(object o)');
    expect(script).toContain('public static Hashtable Describe(object input)');
    expect(script).toContain('GetProperty("BaseObject")');
    expect(script).toContain('Marshal.GetComInterfaceForObject(o, typeof(IUiaElement))');
    const facade = script.slice(
      script.indexOf('public static class CuaUia'),
      script.indexOf('private static string SafeString'),
    );
    expect(facade).not.toMatch(/public static [^\n]*\(IUiaElement /);
  });

  it('sets IUIAutomation2 connection/transaction timeouts through the raw vtable (B1)', () => {
    expect(script).toContain('PutDword(p, vt, ConnectionTimeoutPutSlot');
    expect(script).toContain('PutDword(p, vt, TransactionTimeoutPutSlot');
    expect(script).toContain('[CuaUia]::SetTimeouts(2000, 5000)');
    // Timeouts are applied before the first helper/element access.
    expect(script.indexOf('[CuaUia]::SetTimeouts')).toBeLessThan(script.indexOf('function FH'));
    // No managed UIAutomationClient instance is loaded to set them.
    expect(script).not.toContain('Add-Type -AssemblyName UIAutomationClient');

    const custom = buildWinUiaServerScript({
      connectTimeoutMs: 1234,
      transactionTimeoutMs: 5678,
    });
    expect(custom).toContain('[CuaUia]::SetTimeouts(1234, 5678)');
  });

  it('emits indexPath/value locator evidence and rebinds stale elements (B2)', () => {
    expect(script).toContain('indexPath=$path');
    expect(script).toContain('value=$d.value');
    expect(script).toContain('function FindEl($root,$loc)');
    expect(script).toContain('function GE2($req)');
    expect(script).toContain("'TARGET_NOT_FOUND'");
    // Rebinding collects every match and fails on ambiguity instead of
    // taking the first DFS hit; strong identity can disambiguate by path.
    expect(script).toContain('function LocMatch($d,$path,$loc,$mode)');
    expect(script).toContain('if (-not $loc.name -and -not $loc.value) { return $false }');
    expect(script).toContain(
      'if ($m -and $loc.role) { $m=([string]$d.role -eq [string]$loc.role) }',
    );
    expect(script).toContain('$script:LocHits.Count -eq 1');
    expect(script).toContain('if ($script:LocHits.Count -gt 1 -and $loc.indexPath)');
    // indexPath is tried first when present.
    const find = script.slice(
      script.indexOf('function FindEl($root,$loc)'),
      script.indexOf('function GE2($req)'),
    );
    expect(find.indexOf('if ($loc.indexPath)')).toBeLessThan(
      find.indexOf('if ($loc.automationId)'),
    );
  });

  it('sets UTF-8 console encodings first (CJK-safe protocol)', () => {
    expect(script.indexOf('[Console]::OutputEncoding')).toBeLessThan(script.indexOf('CUAREADY'));
    expect(script).toContain('[System.Text.UTF8Encoding]::new($false)');
  });

  it('click-element/type-text branches (click-element..press-key) never inject input', () => {
    const start = script.indexOf("'click-element'");
    const end = script.indexOf("'press-key'");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const semantic = script.slice(start, end);
    expect(semantic).not.toContain('SetCursorPos');
    expect(semantic).not.toContain('mouse_event');
    expect(semantic).not.toContain('SendKeys');
    expect(semantic).not.toContain('Clipboard');
    expect(semantic).not.toContain('SendInput');
  });

  it('click-element never calls SetFocus for semantic raw UIA actions', () => {
    // AutoSetFocus=false is the no-focus contract. Explicit caret/keyboard
    // focus remains a physical/fallback route, not part of Invoke/Value/etc.
    expect(script).toContain("textbox='FOC'");
    expect(script).not.toContain('$el.SetFocus()');
    expect(script).not.toContain("FTRY $el $pl 'Select'");
    expect(script).toContain("'FOC' { $r=$false }");
    expect(script).toContain('[CuaUia]::Invoke($el)');
    expect(script).toContain('[CuaUia]::Toggle($el)');
  });

  it('type-text uses raw ValuePattern/focused element and never the top-level title', () => {
    // The SM() helper posts SendMessage(hwnd, 0x000C=WM_SETTEXT, ...) only as
    // a non-UIA fallback to the focused/native child window.
    expect(script).toContain('SendMessage');
    expect(script).toContain('0x000C');
    const start = script.indexOf("'type-text'");
    const end = script.indexOf("'press-key'");
    const type = script.slice(start, end);
    expect(type).not.toContain('SendKeys');
    expect(type).not.toContain('Clipboard');
    expect(type).not.toContain('SM $S.Hwnd $text');
    expect(type).toContain('[CuaUia]::SetValue(');
    expect(type).toContain('[CuaUia]::Focused(');
    expect(type).toContain('[CuaUia]::NativeHandle(');
  });

  it('launch-app branch does not steal focus or maximize', () => {
    const start = script.indexOf("'launch-app'");
    const end = script.indexOf("'focus-app'");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const launch = script.slice(start, end);
    // RestoreFg's SetForegroundWindow lives in the shared preamble - the
    // branch itself must only reference it by name, never foreground.
    expect(launch).not.toContain('SetForegroundWindow');
    expect(launch).not.toContain('AttachThreadInput');
    expect(launch).not.toContain('SW_MAXIMIZE');
    expect(launch).toContain('MainWindowHandle');
    // Focus-free launch: start minimized (a minimized window cannot take the
    // foreground), then restore without activating; hand the foreground back
    // if an AppX host activated anyway.
    expect(launch).toContain('-WindowStyle Minimized');
    expect(launch).toContain('ShowWindow([IntPtr]$hwnd,4)');
    expect(launch).toContain('RestoreFg $prevFg $hwnd');
  });

  it('launch-app accepts an absolute path and resolves Start Menu / Desktop shortcuts', () => {
    const start = script.indexOf("'launch-app'");
    const end = script.indexOf("'focus-app'");
    const launch = script.slice(start, end);

    // The agent often knows the install path but not the process name.
    expect(launch).toContain('Test-Path -LiteralPath $name -PathType Leaf');
    expect(launch).toContain("$name -match '^[A-Za-z]:\\\\'");
    // Friendly names ("Clash Verge") are not on PATH: resolve the shortcut.
    expect(launch).toContain('Start Menu');
    expect(launch).toContain('-Filter "$stem.lnk"');
    // Process lookups must use the shortcut target's stem, not the raw path
    // (a .lnk is a display name; the running process is named after the target).
    expect(launch).toContain('CreateShortcut($appExe).TargetPath');
    expect(launch).toContain(
      '$procName=[System.IO.Path]::GetFileNameWithoutExtension($targetPath)',
    );
    expect(launch).toContain('Get-Process -Name $procName');
  });

  it('InputEventsIn does not shadow the CuaNative alias with its counter', () => {
    // PowerShell variable names are case-insensitive: a local `$n` counter and
    // the `$N` type alias are the SAME variable, so `$n=0` made every later
    // `$N::GetLastInputInfo` fail with "[System.Int32] does not contain a
    // method named GetLastInputInfo" and disabled real key injection.
    const start = script.indexOf('function InputEventsIn($ms,$injectTick)');
    const end = script.indexOf('# Return the foreground');
    expect(start).toBeGreaterThan(-1);
    const fn = script.slice(start, end);
    expect(fn).toContain('$inputCount=0');
    expect(fn).toContain('$inputCount++');
    expect(fn).toContain('return $inputCount');
    expect(fn).not.toContain('$n=');
    expect(fn).not.toContain('$n++');
  });

  it('click-point uses the PostMessage chain — never SetCursorPos/mouse_event', () => {
    const start = script.indexOf("'click-point'");
    const end = script.indexOf("'quit'");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const click = script.slice(start, end);
    expect(click).not.toContain('SetCursorPos');
    expect(click).not.toContain('mouse_event');
    expect(click).toContain('PostClick $hwnd');
    expect(click).toContain('UipiBlocked');
    // Chain machinery lives in the shared preamble.
    expect(script).toContain('ChildWindowFromPointEx');
    expect(script).toContain('0x08000000'); // WS_EX_NOACTIVATE
    expect(script).toContain('0x0201'); // WM_LBUTTONDOWN
    expect(script).toContain('0x0203'); // WM_LBUTTONDBLCLK
  });

  it('drag posts WM_LBUTTONDOWN, interpolated WM_MOUSEMOVE and WM_LBUTTONUP', () => {
    const start = script.indexOf("'drag'");
    const end = script.indexOf("'restore-foreground'", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const drag = script.slice(start, end);
    expect(drag).not.toContain('SetCursorPos');
    expect(drag).not.toContain('mouse_event');
    expect(drag).toContain('UipiBlocked');
    expect(drag).toContain('PostDrag $hwnd $req.fromX $req.fromY $req.toX $req.toY');
    expect(drag).toContain("mechanism='postmessage:drag'");
    expect(drag).toContain('focusStolen=$false');
    // Burst helper: button down at the start, MK_LBUTTON moves, button up at
    // the end. Deepest-child targeting is shared with PostClick.
    expect(script).toContain('function PostDrag($hwnd,$fx,$fy,$tx,$ty,$noRestore)');
    expect(script).toContain('PostMessage($cur,0x0201,[IntPtr]1');
    expect(script).toContain('PostMessage($cur,0x0200,[IntPtr]1');
    expect(script).toContain('PostMessage($cur,0x0202,[IntPtr]::Zero');
    expect(script).toContain('$steps=12');
    expect(script).toContain('function DeepChild($hwnd,$x,$y)');
    expect(script).toContain('$cur=DeepChild $hwnd $x $y');
  });

  it('one-shot drag emits the down/move/up burst for the requested points', () => {
    const drag = buildWinUiaOnceScript('drag', {
      hwnd: 4340,
      fromX: 10,
      fromY: 20,
      toX: 110,
      toY: 220,
    });
    expect(drag).toContain("cmd='drag'");
    expect(drag).toContain('fromX=10');
    expect(drag).toContain('fromY=20');
    expect(drag).toContain('toX=110');
    expect(drag).toContain('toY=220');
    expect(drag).toContain('PostDrag $hwnd $R.fromX $R.fromY $R.toX $R.toY');
    expect(drag).toContain('PostMessage($cur,0x0201,[IntPtr]1');
    expect(drag).toContain('PostMessage($cur,0x0202,[IntPtr]::Zero');
    // The drag branch is only emitted for the requested command.
    expect(buildWinUiaOnceScript('click-point', { x: 1, y: 2 })).not.toContain('PostDrag $hwnd $R');
    expect(() => buildWinUiaOnceScript('drag', { fromX: 'NaN' } as never)).toThrow();
  });

  it('UIA pattern calls are shielded from foreground-stealing hosts (EnableWindow bypass)', () => {
    expect(script).toContain('function Shield($h,$body)');
    expect(script).toContain('Chrome_WidgetWin_');
    expect(script).toContain('WinUIDesktopWin32WindowClass');
    expect(script).toContain('Shield $S.Hwnd');
    // UIPI integrity check prevents silent false-success against elevated
    // targets (PostMessage returns TRUE but the message is dropped).
    expect(script).toContain('GetIntegrityLevel');
    expect(script).toContain('UIPI_BLOCKED');
  });

  it('declares every extern used by GetIntegrityLevel (Add-Type compiles)', () => {
    // Real-machine trap: GetIntegrityLevel calls CloseHandle but the
    // [DllImport] declaration was missing, so Add-Type failed at server
    // startup with "当前上下文中不存在名称CloseHandle" and the whole
    // handshake timed out. PowerShell Parser::ParseFile can't catch this -
    // only the C# compiler can.
    expect(script).toContain(
      '[DllImport("kernel32.dll")]public static extern bool CloseHandle(IntPtr h);',
    );
    expect(script).toContain('extern IntPtr OpenProcess(uint a,bool i,uint p);');
    expect(script).toContain('extern bool OpenProcessToken(IntPtr h,uint a,out IntPtr t);');
    expect(script).toContain(
      'extern bool GetTokenInformation(IntPtr t,uint c,byte[] b,uint n,out uint r);',
    );
    // User-activity guard + focus-free launch (same Add-Type trap: a missing
    // [DllImport] compiles fine until Add-Type runs on the real machine).
    expect(script).toContain(
      'public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
    );
    expect(script).toContain(
      '[DllImport("user32.dll")]public static extern bool GetLastInputInfo(ref LASTINPUTINFO li);',
    );
    expect(script).toContain(
      '[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);',
    );
  });

  it('WaitHwnd never assigns a null MainWindowHandle (PS 5.1 AppX trap)', () => {
    // A process with no main window (the AppX activator that exits right
    // after Start-Process) reports MainWindowHandle as $null in PS 5.1.
    // Unconditional assignment made WaitHwnd return $null: `$null -eq $z`
    // was false, so the AppX poll was skipped and ShowWindow($null) threw
    // SERVER_ERROR on every launch-app of the Win11 notepad.
    expect(script).toContain('$h=$p.MainWindowHandle; if ($h) { $hwnd=$h }');
    expect(script).toContain('$h=$p.MainWindowHandle; if ($h) { $hwnd=[int64]$h }');
    expect(script).toContain('[IntPtr]$hwnd,4');
  });

  it('provides the user-activity guard and foreground-restore helpers', () => {
    // Frequency, not recency: a wireless mouse's idle poke (~1 per 2s)
    // resets GetLastInputInfo with no human at the keys, so the guard counts
    // distinct events over a 1s window and rejects only at >2/s.
    expect(script).toContain('function InputEventsIn');
    // LASTINPUTINFO nests in the Add-Type class: PS 5.1 has no [X+Y] type
    // literal, so New-Object must use the 'CuaNative+...' string form and
    // cbSize is fixed at 8 (two uint). The old top-level reference threw
    // "找不到类型 [LASTINPUTINFO]" at runtime and the guard never worked.
    expect(script).toContain("New-Object 'CuaNative+LASTINPUTINFO'; $li.cbSize=8");

    // Never name a helper after a built-in alias (LP -> Out-Printer wins
    // over a function of the same name and breaks every lParam construction).
    // Modifier keys, menu expansion and element double-click.
    expect(script).toContain('function KeyParts($k)');
    expect(script).toContain('Alt=0x12;Shift=0x10;Ctrl=0x11');
    expect(script).toContain('0x0104');
    expect(script).toContain("menuitem='EXP';menubar='EXP'");
    // TOKEN_MANDATORY_LABEL: the SID follows the PSID+DWORD header, never at
    // offset 0 (a wrong offset silently disables the whole UIPI guard).
    expect(script).toContain('int sidOff=(IntPtr.Size==8)?16:8;');
    // Locked session: a notice on the state and a refusal for foreground keys.
    // GetLastInputInfo returns bool: its uncaptured return value would leak into
    // InputEventsIn's output and make the user-active guard always report idle.
    expect(script).toContain('$N::GetLastInputInfo([ref]$li) > $null');
    expect(script).toContain('public static bool SessionLocked()');
    expect(script).toContain("$gs.notice='screen locked'");
    expect(script).toContain("'Screen is locked; foreground input is not possible'");
    expect(script).toContain('public static bool Collapse(object el)');
    expect(script).toContain('if ($es -eq 1) { $r=[CuaUia]::Collapse($el) }');
    expect(script).toContain('clickCount');
    expect(script).toContain('postmessage:double-click');
    expect(script).toContain('function MakeLParam(');
    expect(script).not.toMatch(/function LP\(/);
    expect(script).toContain('function WaitUserIdle($maxWaitMs)');
    expect(script).toContain('(InputEventsIn 1000 $script:LastInjectTick) -le 2');
    expect(script).toContain('-not (WaitUserIdle $waitMs)');
    expect(script).toContain('function RestoreFg($prev,$tgt)');
    expect(script).toContain('$N::GetForegroundWindow() -ne $tgt');
    // PostClick reuses the helper for its own foreground restore.
    expect(script).toContain('RestoreFg $prevFg $root');
    // Semantic raw UIA click must not itself foreground or restore foreground.
    const clickStart = script.indexOf("'click-element'");
    const clickEnd = script.indexOf("'type-text'");
    const semanticClick = script.slice(clickStart, clickEnd);
    expect(semanticClick).not.toContain('RestoreFg');
    expect(semanticClick).not.toContain('SetForegroundWindow');
  });

  it('restores minimized windows without activation and keeps offscreen UIA nodes', () => {
    expect(script).toContain('public static bool WindowIsIconic(IntPtr hwnd)');
    expect(script).toContain('private static extern bool IsIconic(IntPtr h);');
    expect(script).toContain('d["offscreen"]=offscreen;');
    expect(script).not.toContain('if (el.get_CurrentIsOffscreen()) return null;');

    const stateStart = script.indexOf("'get-app-state'");
    const stateEnd = script.indexOf("'click-element'", stateStart);
    expect(stateStart).toBeGreaterThan(-1);
    expect(stateEnd).toBeGreaterThan(stateStart);
    const state = script.slice(stateStart, stateEnd);
    expect(state).toContain('[CuaUia]::WindowIsIconic($hwnd)');
    expect(state).toContain('$N::ShowWindow([IntPtr]$hwnd,4)');
    expect(state).toContain('RestoreFg $prevFg $hwnd');
    expect(state).toContain('Walk (FH $hwnd) 0 ([ref]0)');
    expect(state).toContain('windowRestored=$restoreInfo');
  });

  it('focus-app and press-key SendKeys fallback may foreground the target', () => {
    const start = script.indexOf("'focus-app'");
    const end = script.indexOf("'close-app'");
    const focus = script.slice(start, end);
    expect(focus).toContain('SetForegroundWindow');
    expect(focus).toContain('focusStolen=$true;foregroundRestored=$false');
    // press-key's SendKeys fallback (for apps whose UIA elements have no
    // native hwnd, e.g. Chrome/Edge) foregrounds the target first, guarded
    // by a foreground check so keys never land in a wrong window.
    const pkStart = script.indexOf("'press-key'");
    const pkEnd = script.indexOf("'scroll'");
    const pressKey = script.slice(pkStart, pkEnd);
    expect(pressKey).toContain('SendKeys');
    expect(pressKey).toContain('SetForegroundWindow');
    expect(pressKey).toContain('Could not foreground target window');
    // The SendKeys fallback refuses while the user is actively typing and
    // hands the foreground back once the key has been delivered.
    expect(pressKey).toContain("'USER_ACTIVE'");
    expect(pressKey).toContain('RestoreFg $prevFg $hwnd');
    expect(pressKey).toContain('Start-Sleep -m 200');
    // B3: foreground is only allowed when policy declared focus_steal; the
    // no-focus PostMessage route (keydown/WM_CHAR/keyup) runs first.
    expect(pressKey).toContain('if ($req.focusSteal -ne $true)');
    expect(pressKey).toContain("'FOCUS_REQUIRED'");
    // WM_CHAR carries the character, never the virtual key ('a' -> 0x61, not
    // the uppercased VK 0x41); Enter/Tab stay WM_KEYDOWN/UP only.
    expect(pressKey).toContain(
      "$ch=0; if ($kp.key -eq 'Space') { $ch=0x20 } elseif ($kp.key.Length -eq 1) { $ch=[int][char]$kp.key[0] }",
    );
    expect(pressKey).toContain('PostMessage($w,$chm,[IntPtr]$ch,$z)');
    expect(pressKey).not.toContain('0x0102,[IntPtr]$vk');
    // The foreground is restored in a finally block and a failed SendKeys
    // reports focus evidence instead of silently leaving the target in front.
    expect(pressKey).toContain('finally {');
    expect(pressKey).toContain("'SendKeys failed' @{focusStolen=$true;foregroundRestored=$false}");
  });

  it('supports keep_foreground chains and an explicit foreground hand-back', () => {
    // keep_foreground leaves the target in front; the next action without it
    // restores to the window recorded before the chain started.
    expect(script).toContain('$req.keepForeground');
    expect(script).toContain('foregroundRetained=$true;foregroundBefore=[int64]$prevFg');
    expect(script).toContain('$req.restoreTo');
    expect(script).toContain('RestoreFg ([IntPtr][int64]$req.restoreTo) $hwnd');
    // Coordinate routes activate first (guarded) and skip PostClick's restore.
    expect(script).toContain('function Activate($hwnd,$th,$force,$waitMs)');
    // Foreground lock: an ALT tap unlocks the next SetForegroundWindow.
    expect(script).toContain('keybd_event(0x12,0,0');
    // Transient user activity is waited out (bounded) before refusing.
    expect(script).toContain('function WaitUserIdle($maxWaitMs)');
    expect(script).toContain('-not (WaitUserIdle $waitMs)');
    expect(script).toContain("'USER_ACTIVE' 'User is actively using the computer; retry later'");
    expect(script).toContain("'FOCUS_BLOCKED' 'Could not foreground target window'");
    expect(script).toContain('PostClick $hwnd $req.x $req.y 1 ($keepFg -or $restoreTo -ne 0)');
    expect(script).toContain('PostClick $hwnd $req.x $req.y 2 ($keepFg -or $restoreTo -ne 0)');
    // Explicit hand-back command in the resident command loop.
    expect(script).toContain("'restore-foreground' {");
    expect(script).toContain('OK $id @{restored=($N::GetForegroundWindow() -eq $hwnd)}');
  });

  it('one-shot template supports keep_foreground, restoreTo and restore-foreground', () => {
    const press = buildWinUiaOnceScript('press-key', {
      hwnd: 4340,
      key: 'Enter',
      keepForeground: true,
    });
    expect(press).toContain('keepForeground=$true');
    expect(press).toContain('$R.keepForeground');
    expect(press).toContain('foregroundRetained=$true;foregroundBefore=[int64]$prevFg');

    const withRestore = buildWinUiaOnceScript('press-key', { hwnd: 4340, key: 'Enter' });
    expect(withRestore).toContain('$R.restoreTo');
    expect(withRestore).toContain('RestoreFg ([IntPtr][int64]$R.restoreTo) $hwnd');

    const click = buildWinUiaOnceScript('click-point', {
      x: 10,
      y: 20,
      keepForeground: true,
    });
    expect(click).toContain('PostClick $hwnd $R.x $R.y 1 ($keepFg -or $restoreTo -ne 0)');

    const restore = buildWinUiaOnceScript('restore-foreground', { hwnd: 4340 });
    expect(restore).toContain("'restore-foreground' {");
    expect(restore).toContain('OK @{restored=$restored}');
  });

  // The script runs via `powershell.exe -File`, so there is no 32KB cmdline
  // limit on its content; the cap is a safety margin for PS parsing speed.
  // The raw IUIAutomation2 COM interface/facade block is larger than the old
  // managed pattern variables; locator rebinding, raw timeout slots, the
  // keep_foreground activation/restore branches and the drag burst grew it
  // further, so the budget was raised from 68KB to 72KB, and to 76KB for
  // modifier keys, menu expansion and element double-click. DPI awareness and
  // the locked-session capture guards raised it to 78KB; the self-injection
  // exclusion in the activity guard raised it to 79KB.
  it('stays under the 79KB length budget', () => {
    expect(script.length).toBeLessThan(79_000);
  });

  it('guards invalid/empty raw bounding rectangles before conversion', () => {
    // Raw RECT has no managed Rect.IsEmpty; SafeRect normalizes inverted or
    // empty bounds before PowerShell converts the coordinates to [int].
    expect(script).toContain('if (r.R < r.L || r.B < r.T) return new UiaRect();');
    const walk = script.slice(script.indexOf('function Walk'), script.indexOf('while ($true)'));
    expect(walk).toContain('$d=[CuaUia]::Describe($el)');
    expect(walk).toContain('$bx=[int]$d.x;$by=[int]$d.y;$bw=[int]$d.width;$bh=[int]$d.height');
  });

  it('uses a blocking ReadLine main loop, not a Peek() poll', () => {
    // WSL interop trap: [Console]::In.Peek() false-EOFs (returns -1) once the
    // pipe has been read empty, so a Peek() poll silently stops consuming
    // commands after the first one. The loop must block on ReadLine and exit
    // only on a real EOF; idle self-exit is driven client-side.
    expect(script).toContain('$C::In.ReadLine()');
    expect(script).toContain('if ($null -eq $line) { break }');
    expect(script).not.toContain('$C::In.Peek()');
    expect(script).not.toContain("'EXIT'");
    expect(script).not.toContain('600000');
  });

  it('emits AutomationId and NativeWindowHandle in element JSON (locator evidence)', () => {
    expect(script).toContain('automationId=$d.automationId');
    expect(script).toContain('nativeId=$d.nativeId');
    expect(script).toContain('d["automationId"]=SafeString(() => el.get_CurrentAutomationId())');
    expect(script).toContain(
      'd["nativeId"]=SafeLong(() => el.get_CurrentNativeWindowHandle().ToInt64())',
    );
    // Existing win-{hwnd}:{gen}:{index} id, cache and DFS contract is preserved.
    expect(script).toContain('win-$($S.Hwnd):$($S.Gen):$($idx.Value)');
    expect(script).toContain('$S.Cache[$eid]=$el');
  });

  it('returns stable mechanism names plus focus/foreground/witness fields', () => {
    for (const mech of [
      'uia:InvokePattern',
      'uia:ValuePattern',
      'uia:SelectionItemPattern',
      'uia:TogglePattern',
      'uia:ExpandCollapsePattern',
      'uia:ScrollPattern',
      'uia:RangeValuePattern',
      'postmessage:click',
      'postmessage:keyboard',
      'physical:keyboard',
    ]) {
      expect(script).toContain(`'${mech}'`);
    }
    // WM_SETTEXT fallback runs inside a Shield child scope; the flag must be
    // script-scoped or the mechanism label stays uia:ValuePattern.
    expect(script).toContain('$script:messageFallback=$false');
    expect(script).toContain('$script:messageFallback=$true');
    expect(script).toContain("if ($script:messageFallback) { $mech='sendmessage:settext' }");
    expect(script).toContain('ScintillaSetText');
    expect(script).toContain('VirtualAllocEx');
    // A document ValuePattern append is only verified when the readback equals
    // the intended value: SetValue returning silently must not be reported as a
    // successful key press (it used to emit "length=0" as a change).
    expect(script).toMatch(/\$rb=\[string\]\[CuaUia\]::Value\(\$doc\); \$r=\(\$rb -eq \$nextVal\)/);
    expect(script).toContain('WriteProcessMemory');
    expect(script).toContain('SendMessagePtr');
    expect(script).toContain('2181');
    expect(script).toContain(
      "if ($c -like 'Scintilla*') { return [CuaUia]::ScintillaSetText($h,$t) }",
    );
    expect(script).not.toContain("if ($c -like 'Scintilla*') { return $false }");
    // Declared/observed focus effect and foreground hand-back evidence.
    expect(script).toContain('focusStolen=$true');
    expect(script).toContain('focusStolen=$false');
    expect(script).toContain('foregroundRestored=$fr');
    expect(script).toContain('foregroundRestored=$pcRestored');
    // Post-action readback witnesses.
    expect(script).toContain('verified=');
    expect(script).toContain('observedChanges=');
    // Coordinate routes keep the PostMessage delivery + restore chain.
    expect(script).toContain('PostClick $hwnd $req.x $req.y 1');
    expect(script).toContain('PostClick $hwnd $req.x $req.y 2');
  });

  it('sets AutoSetFocus=false on the exact raw CUIAutomation8 instance used by UIA', () => {
    expect(script).toContain('IUIAutomation2');
    expect(script).toContain('CUIAutomation8');
    expect(script).toContain('AutoSetFocus=false');
    expect(script).toContain('Marshal.GetComInterfaceForObject(uia, typeof(IUiaAutomation2))');
    expect(script).toContain('int hr=put(p, false)');
    // The same static instance feeds FromHandle, tree walking and patterns.
    expect(script).toContain('return _uia.ElementFromHandle(hwnd)');
    expect(script).toContain('_walker=uia.get_RawViewWalker()');
    expect(script).not.toContain('Add-Type -AssemblyName UIAutomationClient');
    expect(script).not.toContain('Add-Type -AssemblyName UIAutomationTypes');
  });
});

describe('Computer Use hardening (user-active wait, force, semantic keys, retryAfterMs)', () => {
  const script = buildWinUiaServerScript();
  const once = buildWinUiaOnceScript('press-key', { hwnd: 4340, key: 'Enter' });

  it('ITEM 1: uses the configured user-active wait with a 2000ms default', () => {
    expect(script).toContain(
      '$waitMs=$req.userActiveWaitMs; if ($null -eq $waitMs -or $waitMs -lt 0) { $waitMs=2000 }',
    );
    expect(once).toContain(
      '$waitMs=$R.userActiveWaitMs; if ($null -eq $waitMs -or $waitMs -lt 0) { $waitMs=2000 }',
    );
    for (const s of [script, once]) {
      expect(s).toContain('WaitUserIdle $waitMs');
      // Bounded: the wait is a 200ms-step loop capped by the caller value.
      expect(s).toContain('while ($waited -lt $maxWaitMs)');
      expect(s).toContain('Start-Sleep -m 200; $waited+=200');
    }
    // 0 waits for nothing: the first activity check decides before the loop.
    const wait = script.slice(
      script.indexOf('function WaitUserIdle($maxWaitMs)'),
      script.indexOf('# Return the foreground'),
    );
    expect(wait.indexOf('(InputEventsIn 1000) -le 2')).toBeLessThan(wait.indexOf('while ('));
    // The payload field is emitted only when explicitly provided.
    const withWait = buildWinUiaOnceScript('press-key', {
      hwnd: 4340,
      key: 'Enter',
      userActiveWaitMs: 500,
    });
    expect(withWait).toContain('userActiveWaitMs=500');
    expect(once).not.toContain('userActiveWaitMs=');
  });

  it('ITEM 2: Enter/Space try the semantic default action before physical keys', () => {
    // Raw COM patterns only: Invoke/InvokePattern and LegacyIAccessible.
    expect(script).toContain('public static string KeyDefaultAction(object el, string key)');
    expect(script).toContain('if (key=="Enter") { if (Invoke(el)) return "uia:InvokePattern"; }');
    expect(script).toContain(
      'else if (key=="Space") { if (LegacyDefault(el)) return "uia:LegacyDefaultAction"; }',
    );
    expect(script).not.toContain('Add-Type -AssemblyName UIAutomationClient');
    // Both templates call it right before the foreground/SendKeys fallback and
    // report the mechanism without claiming focus or a witness.
    for (const s of [script, once]) {
      expect(s).toContain('[CuaUia]::KeyDefaultAction(');
      expect(s).toContain('mechanism=$semMech;focusStolen=$false}');
    }
    expect(script).toContain('[CuaUia]::KeyDefaultAction($fe,$req.key)');
    expect(once).toContain('[CuaUia]::KeyDefaultAction($fe,$R.key)');
    // No fake witness: the semantic OK line has no verified/observedChanges.
    const semantic = script.slice(
      script.indexOf('[CuaUia]::KeyDefaultAction($fe,$req.key)'),
      script.indexOf('$sk=SendKeySeq $kp'),
    );
    expect(semantic).not.toContain('verified=');
    expect(semantic).not.toContain('observedChanges=');
  });

  it('ITEM 3: force skips the user-activity refusal but keeps focus/restore logic', () => {
    expect(script).toContain('$req.force -ne $true');
    expect(once).toContain('$R.force -ne $true');
    // focus_steal declaration and foreground hand-back are not bypassed.
    expect(script).toContain('if ($req.focusSteal -ne $true)');
    expect(script).toContain('RestoreFg $prevFg $hwnd');
    // Coordinate activation receives force and the wait.
    expect(script).toContain('Activate $hwnd $th $req.force $req.userActiveWaitMs');
    expect(buildWinUiaOnceScript('click-point', { x: 10, y: 20 })).toContain(
      'Activate $hwnd $th $R.force $R.userActiveWaitMs',
    );
    const forced = buildWinUiaOnceScript('press-key', { hwnd: 4340, key: 'Enter', force: true });
    expect(forced).toContain('force=$true');
    expect(once).not.toContain('force=');
  });

  it('ITEM 4: USER_ACTIVE errors carry retryAfterMs metadata', () => {
    expect(script).toContain(
      "'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}",
    );
    expect(script.match(/retryAfterMs=1000/g)?.length).toBeGreaterThanOrEqual(4);
    expect(once).toContain(
      "'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}",
    );
  });

  it('ITEM 5: coordinate injection takes the activity gate without keep_foreground', () => {
    // PostMessage bursts cannot refresh GetLastInputInfo, so the gate can run
    // unconditionally (unlike the SendKeys fallback, which skips it when the
    // target is already foreground).
    expect(script.match(/\(GuardInput \$th \$req\.force \$req\.userActiveWaitMs\)/g)).toHaveLength(
      3,
    );
    expect(
      buildWinUiaOnceScript('click-point', { x: 1, y: 2 }).match(/\(GuardInput \$th /g),
    ).toHaveLength(1);
    expect(
      buildWinUiaOnceScript('double-click', { x: 1, y: 2 }).match(/\(GuardInput \$th /g),
    ).toHaveLength(1);
    expect(
      buildWinUiaOnceScript('drag', { fromX: 1, fromY: 2, toX: 3, toY: 4 }).match(
        /\(GuardInput \$th /g,
      ),
    ).toHaveLength(1);
    // force and userActiveMs ride the same payload as the foreground path.
    expect(buildWinUiaOnceScript('click-point', { x: 1, y: 2, force: true })).toContain(
      'force=$true',
    );
    expect(buildWinUiaOnceScript('click-point', { x: 1, y: 2, userActiveMs: 0 })).toContain(
      'userActiveMs=0',
    );
    // Semantic branches (and ScrollPattern) never call the gate.
    for (const cmd of ['get-app-state', 'click-element', 'type-text', 'scroll'] as const) {
      const s = buildWinUiaOnceScript(cmd, { elementId: 'win-1:1:0', text: 'x' });
      expect(s, cmd).not.toContain('(GuardInput $th');
    }
  });
});

describe('writeUiaServerScript', () => {
  it('writes UTF-8 with BOM so PS 5.1 parses it as UTF-8', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uia-script-'));
    const target = join(dir, 'win-uia-server.ps1');
    try {
      writeUiaServerScript(target);
      const bytes = readFileSync(target);
      // BOM = EF BB BF
      expect(bytes[0]).toBe(0xef);
      expect(bytes[1]).toBe(0xbb);
      expect(bytes[2]).toBe(0xbf);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('winToWslPath', () => {
  it('converts C:\\ paths to /mnt/c/ for WSL callers', () => {
    expect(winToWslPath('C:\\Windows\\Temp\\ohmyagent\\win-uia-server.ps1', true)).toBe(
      '/mnt/c/Windows/Temp/ohmyagent/win-uia-server.ps1',
    );
    expect(winToWslPath(UIA_SERVER_SCRIPT_PATH, true)).toMatch(/^\/mnt\/c\//);
  });

  it('passes Windows paths through unchanged on native Windows', () => {
    expect(winToWslPath(UIA_SERVER_SCRIPT_PATH, false)).toBe(UIA_SERVER_SCRIPT_PATH);
  });

  it('passes non-Windows paths through unchanged', () => {
    expect(winToWslPath('/tmp/x.ps1', true)).toBe('/tmp/x.ps1');
    expect(winToWslPath('/tmp/x.ps1', false)).toBe('/tmp/x.ps1');
  });
});
