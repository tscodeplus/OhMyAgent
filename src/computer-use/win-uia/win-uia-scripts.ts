// src/computer-use/win-uia/win-uia-scripts.ts
//
// Protocol constants and PowerShell template generation for the resident
// Windows UIA (UI Automation) helper process.
//
// The helper is a long-lived powershell.exe process that reads one JSON
// command per line on stdin and writes one JSON response per line on stdout.
// It compiles a small raw IUIAutomation2 COM interop assembly with the Windows
// SDK/COM interfaces already present in Windows 10+, so no managed
// UIAutomationClient/UIAutomationTypes automation instance is used. The raw
// CUIAutomation8 instance has AutoSetFocus=false; semantic pattern calls do
// not call SetFocus or SetForegroundWindow. launch-app starts minimized and
// restores without activating; press-key's SendKeys fallback foregrounds only
// at low input activity (frequency-based guard; an idle wireless poke is
// filtered out) and returns the foreground. Explicit physical/foreground routes
// are `click-point`, `double-click`, `press-key` fallback and `focus-app`.
//
// Foreground-route audit (B3):
//   (a) explicit user-requested focus/coordinate/physical actions:
//       focus-app, click-point, double-click. These declare focus_steal (the
//       coordinate route still posts messages and restores the foreground).
//   (b) fallbacks: press-key foreground+SendKeys. The script first tries the
//       no-focus routes (document ValuePattern, PostMessage keydown/WM_CHAR/
//       keyup to the focused child) and only takes the foreground when the
//       request carries focusSteal=true (a policy-approved focus_steal
//       declaration); it keeps the USER_ACTIVE guard and restores the previous
//       foreground afterwards. RestoreFg is a return-to-user path, not an
//       activation. launch-app/state restore minimized windows without
//       activating.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ElementLocator } from '../types.js';

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

/** Marker the server prints on stdout once ready; the client sends no
 *  commands before seeing it (avoids the encoding-setup/first-read race). */
export const UIA_HANDSHAKE_MARKER = 'CUAREADY 1';

/** Element ID prefix: `win-{hwnd}:{gen}:{index}`. */
export const UIA_ELEMENT_ID_PREFIX = 'win-';

/** Absolute path where the generated .ps1 is materialized at runtime. */
export const UIA_SERVER_SCRIPT_PATH = 'C:\\Windows\\Temp\\ohmyagent\\win-uia-server.ps1';

/** Default request timeout (ms). get-app-state uses a shorter one. */
export const UIA_COMMAND_TIMEOUT_MS = 30_000;
export const UIA_GET_STATE_TIMEOUT_MS = 15_000;

/**
 * launch-app budget: the server waits WaitHwnd 20s + AppX cold-start poll
 * 10s = 30s worst case, so the client must not cut it off with the default
 * 30s timeout (observed: killing the server mid-launch and failing the app
 * open on a slow notepad cold start).
 */
export const UIA_LAUNCH_TIMEOUT_MS = 60_000;

/** Idle (no commands) after which the server exits on its own. */
export const UIA_IDLE_EXIT_MS = 10 * 60 * 1000;

/** Element cache cap inside the server. */
export const UIA_MAX_ELEMENTS = 300;
/** Tree walk depth cap inside the server. */
export const UIA_MAX_DEPTH = 20;

/** Default IUIAutomation2.ConnectionTimeout (ms) when the caller passes none. */
export const UIA_CONNECT_TIMEOUT_MS = 2_000;
/** Default IUIAutomation2.TransactionTimeout (ms) when the caller passes none. */
export const UIA_TRANSACTION_TIMEOUT_MS = 5_000;

/** Optional UIA timeouts applied through the raw IUIAutomation2 vtable. */
export interface WinUiaScriptOptions {
  connectTimeoutMs?: number;
  transactionTimeoutMs?: number;
}

function normalizeTimeout(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid UIA timeout: ${String(value)}`);
  }
  return Math.floor(value);
}

// ---------------------------------------------------------------------------
// Raw IUIAutomation2 COM interop
// ---------------------------------------------------------------------------
//
// This C# block is compiled by the generated PowerShell helper. It creates the
// exact CUIAutomation8 instance used for every raw tree/element/pattern call,
// sets IUIAutomation2.AutoSetFocus=false on that instance, and exposes a small
// facade to PowerShell. IIDs and vtable order come from the Windows 10 SDK
// UIAutomationClient.idl / UIAutomationClient.h (10.0.26100.0). The script must
// stay pure ASCII and must not contain PowerShell single quotes inside this
// single-quoted Add-Type string.
//
// CuaUia.EnableDpi switches the helper process to per-monitor-v2 DPI awareness
// before the first UIA/GDI call. Without it a 150% display looks 1280x720 wide
// and CopyFromScreen (which copies physical pixels) captures only the top-left
// fraction of the real 1920x1080 desktop. Screen bounds come from
// SystemInformation.VirtualScreen (all monitors, negative origin included),
// never from PrimaryScreen, so a capture spans the whole virtual desktop.
const UIA_RAW_INTEROP = String.raw`
[ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaAutomation {
 [return: MarshalAs(UnmanagedType.Bool)] bool CompareElements(IUiaElement el1, IUiaElement el2);
 [return: MarshalAs(UnmanagedType.Bool)] bool CompareRuntimeIds([MarshalAs(UnmanagedType.SafeArray, SafeArraySubType=VarEnum.VT_I4)] int[] runtimeId1, [MarshalAs(UnmanagedType.SafeArray, SafeArraySubType=VarEnum.VT_I4)] int[] runtimeId2);
 IUiaElement GetRootElement();
 IUiaElement ElementFromHandle(IntPtr hwnd);
 IUiaElement ElementFromPoint(UiaPoint pt);
 IUiaElement GetFocusedElement();
 IUiaElement GetRootElementBuildCache(IntPtr cacheRequest);
 IUiaElement ElementFromHandleBuildCache(IntPtr hwnd, IntPtr cacheRequest);
 IUiaElement ElementFromPointBuildCache(UiaPoint pt, IntPtr cacheRequest);
 IUiaElement GetFocusedElementBuildCache(IntPtr cacheRequest);
 IUiaTreeWalker CreateTreeWalker(IntPtr condition);
 IUiaTreeWalker get_ControlViewWalker();
 IUiaTreeWalker get_ContentViewWalker();
 IUiaTreeWalker get_RawViewWalker();
}
[ComImport, Guid("34723aff-0c9d-49d0-9896-7ab52df8cd8a"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaAutomation2 : IUiaAutomation { }
[ComImport, Guid("4042c624-389c-4afc-a630-9df854a541fc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaTreeWalker {
 IUiaElement GetParentElement(IUiaElement element);
 IUiaElement GetFirstChildElement(IUiaElement element);
 IUiaElement GetLastChildElement(IUiaElement element);
 IUiaElement GetNextSiblingElement(IUiaElement element);
}
[ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaElement {
 void SetFocus();
 [return: MarshalAs(UnmanagedType.SafeArray, SafeArraySubType=VarEnum.VT_I4)] int[] GetRuntimeId();
 IUiaElement FindFirst(int scope, IntPtr condition);
 IntPtr FindAll(int scope, IntPtr condition);
 IntPtr FindFirstBuildCache(int scope, IntPtr condition, IntPtr cacheRequest);
 IntPtr FindAllBuildCache(int scope, IntPtr condition, IntPtr cacheRequest);
 IUiaElement BuildUpdatedCache(IntPtr cacheRequest);
 object GetCurrentPropertyValue(int propertyId);
 object GetCurrentPropertyValueEx(int propertyId, [MarshalAs(UnmanagedType.Bool)] bool ignoreDefaultValue);
 object GetCachedPropertyValue(int propertyId);
 object GetCachedPropertyValueEx(int propertyId, [MarshalAs(UnmanagedType.Bool)] bool ignoreDefaultValue);
 [return: MarshalAs(UnmanagedType.IUnknown)] object GetCurrentPatternAs(int patternId, ref Guid riid);
 [return: MarshalAs(UnmanagedType.IUnknown)] object GetCachedPatternAs(int patternId, ref Guid riid);
 [return: MarshalAs(UnmanagedType.IUnknown)] object GetCurrentPattern(int patternId);
 [return: MarshalAs(UnmanagedType.IUnknown)] object GetCachedPattern(int patternId);
 IUiaElement GetCachedParent();
 IntPtr GetCachedChildren();
 int get_CurrentProcessId();
 int get_CurrentControlType();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentLocalizedControlType();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentName();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentAcceleratorKey();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentAccessKey();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentHasKeyboardFocus();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentIsKeyboardFocusable();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentIsEnabled();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentAutomationId();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentClassName();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentHelpText();
 int get_CurrentCulture();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentIsControlElement();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentIsContentElement();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentIsPassword();
 IntPtr get_CurrentNativeWindowHandle();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentItemType();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentIsOffscreen();
 int get_CurrentOrientation();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentFrameworkId();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentIsRequiredForForm();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentItemStatus();
 UiaRect get_CurrentBoundingRectangle();
}
[ComImport, Guid("fb377fbe-8ea6-46d5-9c73-6499642d3059"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaInvokePattern { void Invoke(); }
[ComImport, Guid("a8efa66a-0fda-421a-9194-38021f3578ea"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaSelectionItemPattern {
 void Select();
 void AddToSelection();
 void RemoveFromSelection();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentIsSelected();
}
[ComImport, Guid("94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaTogglePattern {
 void Toggle();
 int get_CurrentToggleState();
}
[ComImport, Guid("619be086-1f4e-4ee4-bafa-210128738730"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaExpandCollapsePattern {
 void Expand();
 void Collapse();
 int get_CurrentExpandCollapseState();
}
[ComImport, Guid("88f4d42a-e881-459d-a77c-73bbbb7e02dc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaScrollPattern {
 void Scroll(int horizontalAmount, int verticalAmount);
 void SetScrollPercent(double horizontalPercent, double verticalPercent);
 double get_CurrentHorizontalScrollPercent();
 double get_CurrentVerticalScrollPercent();
}
[ComImport, Guid("a94cd8b1-0844-4cd6-9d2d-640537ab39e9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaValuePattern {
 void SetValue([MarshalAs(UnmanagedType.BStr)] string value);
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentValue();
}
[ComImport, Guid("59213f4f-7346-49e5-b120-80555987a148"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaRangeValuePattern {
 void SetValue(double value);
 double get_CurrentValue();
 [return: MarshalAs(UnmanagedType.Bool)] bool get_CurrentIsReadOnly();
 double get_CurrentMaximum();
 double get_CurrentMinimum();
 double get_CurrentLargeChange();
 double get_CurrentSmallChange();
}
[ComImport, Guid("828055ad-355b-4435-86d5-3b51c14a9b1b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IUiaLegacyPattern {
 void Select(int flagsSelect);
 void DoDefaultAction();
 void SetValue([MarshalAs(UnmanagedType.BStr)] string value);
 int get_CurrentChildId();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentName();
 [return: MarshalAs(UnmanagedType.BStr)] string get_CurrentValue();
}
[ComImport, Guid("e22ad333-b25f-460c-83d0-0581107395c9"), ClassInterface(ClassInterfaceType.None)]
public class CUIAutomation8 { }
public struct UiaPoint { public int X; public int Y; }
public struct UiaRect { public int L; public int T; public int R; public int B; }
[UnmanagedFunctionPointer(CallingConvention.StdCall)]
internal delegate int PutBoolDelegate(IntPtr self, [MarshalAs(UnmanagedType.Bool)] bool value);
[UnmanagedFunctionPointer(CallingConvention.StdCall)]
internal delegate int PutDwordDelegate(IntPtr self, uint value);
public static class CuaUia {
 private const int InvokeId=10000, ValueId=10002, RangeId=10003, ScrollId=10004, ExpandId=10005, SelectionId=10010, ToggleId=10015, LegacyId=10018;
 private const int DocumentTypeId=50030;
 // IUIAutomation2 vtable slots after IUnknown(3) + IUIAutomation(55):
 // AutoSetFocus get/put = 58/59, ConnectionTimeout get/put = 60/61,
 // TransactionTimeout get/put = 62/63 (UIAutomationClient.idl).
 private const int AutoSetFocusPutSlot=59, ConnectionTimeoutPutSlot=61, TransactionTimeoutPutSlot=63;
 private static IUiaAutomation2 _uia;
 private static IUiaTreeWalker _walker;
 public static void Init() {
  if (_uia != null) return;
  IUiaAutomation2 uia=(IUiaAutomation2)new CUIAutomation8();
  IntPtr p=Marshal.GetComInterfaceForObject(uia, typeof(IUiaAutomation2));
  try {
   IntPtr vt=Marshal.ReadIntPtr(p);
   IntPtr slot=Marshal.ReadIntPtr(vt, AutoSetFocusPutSlot * IntPtr.Size);
   PutBoolDelegate put=(PutBoolDelegate)Marshal.GetDelegateForFunctionPointer(slot, typeof(PutBoolDelegate));
   int hr=put(p, false);
   if (hr < 0) Marshal.ThrowExceptionForHR(hr);
  } finally { Marshal.Release(p); }
  _uia=uia;
  _walker=uia.get_RawViewWalker();
 }
 // B1: IUIAutomation2 connection/transaction timeouts through the raw vtable.
 // A hung provider call then fails with a UIA timeout instead of blocking the
 // resident helper forever. No managed UIAutomationClient instance is used.
 public static void EnableDpi(){try{if(SetProcessDpiAwarenessContext(new IntPtr(-4)))return;}catch{}try{SetProcessDPIAware();}catch{}}
 [DllImport("user32.dll")]static extern bool SetProcessDpiAwarenessContext(IntPtr v);
 [DllImport("user32.dll")]static extern bool SetProcessDPIAware();
 public static void SetTimeouts(int connectionMs, int transactionMs) {
  Init();
  IntPtr p=Marshal.GetComInterfaceForObject(_uia, typeof(IUiaAutomation2));
  try {
   IntPtr vt=Marshal.ReadIntPtr(p);
   if (connectionMs > 0) PutDword(p, vt, ConnectionTimeoutPutSlot, (uint)connectionMs);
   if (transactionMs > 0) PutDword(p, vt, TransactionTimeoutPutSlot, (uint)transactionMs);
  } finally { Marshal.Release(p); }
 }
 private static void PutDword(IntPtr p, IntPtr vt, int slotIndex, uint value) {
  IntPtr slot=Marshal.ReadIntPtr(vt, slotIndex * IntPtr.Size);
  PutDwordDelegate put=(PutDwordDelegate)Marshal.GetDelegateForFunctionPointer(slot, typeof(PutDwordDelegate));
  int hr=put(p, value);
  if (hr < 0) Marshal.ThrowExceptionForHR(hr);
 }
 public static object FromHandle(IntPtr hwnd) { Init(); return _uia.ElementFromHandle(hwnd); }
 public static object Focused(object root) { Init(); return FindFocused(AsElement(root), 0); }
 [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr h);
 public static bool WindowIsIconic(IntPtr hwnd) { try { return IsIconic(hwnd); } catch { return false; } }
 public static object Document(object root) { Init(); int nodes=0; return FindControlType(AsElement(root), DocumentTypeId, 0, ref nodes); }
 public static object Parent(object input) { return ParentElement(AsElement(input)); }
 public static object[] Children(object input, int max, out bool truncated) {
  Init(); truncated=false; var list=new List<object>(); IUiaElement el=AsElement(input);
  if (el==null || max <= 0) return list.ToArray();
  IUiaElement child=null;
  try { child=_walker.GetFirstChildElement(el); } catch { return list.ToArray(); }
  int count=0;
  while (child != null) {
   if (count >= max) { truncated=true; break; }
   list.Add(child); count++;
   IUiaElement next=null;
   try { next=_walker.GetNextSiblingElement(child); } catch { break; }
   child=next;
  }
  return list.ToArray();
 }
 private static IUiaElement ParentElement(IUiaElement el) { Init(); if (el==null) return null; try { return _walker.GetParentElement(el); } catch { return null; } }
 // PowerShell passes IUnknown-only RCWs as System.__ComObject/PSObject. The
 // PS binder does not QI those for custom ComImport interfaces, so public
 // facade methods accept object and perform the RCW/PSObject cast in C#.
 private static IUiaElement AsElement(object o) {
  if (o==null) return null;
  IUiaElement direct=o as IUiaElement;
  if (direct != null) return direct;
  try {
   Type t=o.GetType();
   System.Reflection.PropertyInfo bp=t.GetProperty("BaseObject");
   if (bp != null) {
    object b=bp.GetValue(o, null);
    if (b != null && !object.ReferenceEquals(b,o)) {
     IUiaElement wrapped=b as IUiaElement;
     if (wrapped != null) return wrapped;
     o=b;
    }
   }
  } catch { }
  IntPtr p=IntPtr.Zero;
  try {
   p=Marshal.GetComInterfaceForObject(o, typeof(IUiaElement));
   if (p != IntPtr.Zero) {
    object rcw=Marshal.GetObjectForIUnknown(p);
    IUiaElement via=rcw as IUiaElement;
    if (via != null) return via;
   }
  } catch { } finally {
   if (p != IntPtr.Zero) { try { Marshal.Release(p); } catch { } }
  }
  return null;
 }
 public static string Role(object input) {
  IUiaElement el=AsElement(input); if (el==null) return "";
  int ct=SafeInt(() => el.get_CurrentControlType());
  switch (ct) {
   case 50000: return "button";
   case 50002: return "checkbox";
   case 50003: return "combobox";
   case 50004: return "textbox";
   case 50005: return "hyperlink";
   case 50007: return "listitem";
   case 50029: return "dataitem";
   case 50019: return "tabitem";
   case 50013: return "radiobutton";
   case 50024: return "treeitem";
   case 50015: return "slider";
   case 50014: return "scrollbar";
   case 50009: return "menu";
   case 50010: return "menubar";
   case 50011: return "menuitem";
   case 50030: return "document";
   case 50032: return "window";
   case 50020: return "text";
   default: return "control" + ct.ToString();
  }
 }
 public static Hashtable Describe(object input) {
  IUiaElement el=AsElement(input);
  if (el==null) return null;
  bool offscreen=false;
  try { offscreen=el.get_CurrentIsOffscreen(); } catch { offscreen=false; }
  UiaRect r=SafeRect(() => el.get_CurrentBoundingRectangle());
  int width=r.R-r.L; int height=r.B-r.T;
  if (width < 0 || height < 0) { width=0; height=0; }
  string name=SafeString(() => el.get_CurrentName());
  if (string.IsNullOrEmpty(name)) name=LegacyName(el);
  var d=new Hashtable();
  d["role"]=Role(el); d["label"]=name ?? ""; d["offscreen"]=offscreen;
  d["x"]=r.L; d["y"]=r.T; d["width"]=width; d["height"]=height; d["area"]=width*height;
  d["enabled"]=SafeBool(() => el.get_CurrentIsEnabled());
  d["focused"]=SafeBool(() => el.get_CurrentHasKeyboardFocus());
  d["sensitive"]=SafeBool(() => el.get_CurrentIsPassword());
  d["automationId"]=SafeString(() => el.get_CurrentAutomationId());
  d["nativeId"]=SafeLong(() => el.get_CurrentNativeWindowHandle().ToInt64());
  var actions=Actions(el);
  d["actions"]=actions;
  // Identity evidence for locator rebinding (B2). Values are read only for
  // value-capable elements and never for password fields.
  string val="";
  if (Array.IndexOf(actions, "Value") >= 0 && !SafeBool(() => el.get_CurrentIsPassword())) val=Value(el) ?? "";
  d["value"]=val;
  return d;
 }
 public static string[] Actions(object el) {
  var a=new List<string>();
  if (AsPattern<IUiaInvokePattern>(el, InvokeId) != null) a.Add("Invoke");
  if (AsPattern<IUiaSelectionItemPattern>(el, SelectionId) != null) a.Add("SelectionItem");
  if (AsPattern<IUiaTogglePattern>(el, ToggleId) != null) a.Add("Toggle");
  if (AsPattern<IUiaExpandCollapsePattern>(el, ExpandId) != null) a.Add("ExpandCollapse");
  if (AsPattern<IUiaScrollPattern>(el, ScrollId) != null) a.Add("Scroll");
  if (AsPattern<IUiaRangeValuePattern>(el, RangeId) != null) a.Add("RangeValue");
  if (AsPattern<IUiaValuePattern>(el, ValueId) != null) a.Add("Value");
  return a.ToArray();
 }
 public static bool Invoke(object el) { var p=AsPattern<IUiaInvokePattern>(el, InvokeId); if (p==null) return false; try { p.Invoke(); return true; } catch { return false; } }
 public static bool Select(object el) { var p=AsPattern<IUiaSelectionItemPattern>(el, SelectionId); if (p==null) return false; try { p.Select(); return true; } catch { return false; } }
 public static bool Toggle(object el) { var p=AsPattern<IUiaTogglePattern>(el, ToggleId); if (p==null) return false; try { p.Toggle(); return true; } catch { return false; } }
 public static bool Expand(object el) { var p=AsPattern<IUiaExpandCollapsePattern>(el, ExpandId); if (p==null) return false; try { p.Expand(); return true; } catch { return false; } }
 public static bool Collapse(object el) { var p=AsPattern<IUiaExpandCollapsePattern>(el, ExpandId); if (p==null) return false; try { p.Collapse(); return true; } catch { return false; } }
 public static bool RangeIncrement(object el) {
  var p=AsPattern<IUiaRangeValuePattern>(el, RangeId); if (p==null) return false;
  try { double cur=p.get_CurrentValue(); double step=p.get_CurrentSmallChange(); if (step <= 0 || double.IsNaN(step)) step=1; p.SetValue(cur+step); return true; } catch { return false; }
 }
 public static double RangeValue(object el) {
  var p=AsPattern<IUiaRangeValuePattern>(el, RangeId); if (p==null) return double.NaN;
  try { return p.get_CurrentValue(); } catch { return double.NaN; }
 }
 public static bool LegacyDefault(object el) { var p=AsPattern<IUiaLegacyPattern>(el, LegacyId); if (p==null) return false; try { p.DoDefaultAction(); return true; } catch { return false; } }
 // Enter/Space semantic default action (Invoke / Legacy DoDefaultAction); empty when unavailable.
 public static string KeyDefaultAction(object el, string key) {
  if (el==null) return "";
  if (key=="Enter") { if (Invoke(el)) return "uia:InvokePattern"; }
  else if (key=="Space") { if (LegacyDefault(el)) return "uia:LegacyDefaultAction"; }
  return "";
 }
 public static bool SetValue(object el, string text) {
  if (el==null) return false; text=text ?? "";
  var v=AsPattern<IUiaValuePattern>(el, ValueId);
  if (v!=null) { try { v.SetValue(text); return true; } catch { } }
  var l=AsPattern<IUiaLegacyPattern>(el, LegacyId);
  if (l!=null) {
    try {
      l.SetValue(text);
      string after=null; bool read=false;
      try { after=l.get_CurrentValue(); read=true; } catch { }
      if (!read || after==null || after==text) return true;
      // Scintilla/MSAA can accept put_accValue as S_OK without implementing it.
      // A readable empty/mismatched Legacy value means the edit did not change;
      // report failure so the Win32 WM_SETTEXT fallback can perform the write.
      return false;
    } catch { }
  }
  return false;
 }
 public static string Value(object el) {
  var v=AsPattern<IUiaValuePattern>(el, ValueId);
  if (v!=null) { try { return v.get_CurrentValue(); } catch { } }
  var l=AsPattern<IUiaLegacyPattern>(el, LegacyId);
  if (l!=null) { try { return l.get_CurrentValue(); } catch { } }
  return null;
 }
 [DllImport("kernel32.dll", SetLastError=true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
 [DllImport("kernel32.dll", SetLastError=true)] private static extern bool CloseHandle(IntPtr handle);
 [DllImport("kernel32.dll", SetLastError=true)] private static extern IntPtr VirtualAllocEx(IntPtr process, IntPtr address, UIntPtr size, uint allocationType, uint protect);
 [DllImport("kernel32.dll", SetLastError=true)] private static extern bool VirtualFreeEx(IntPtr process, IntPtr address, UIntPtr size, uint freeType);
 [DllImport("kernel32.dll", SetLastError=true)] private static extern bool WriteProcessMemory(IntPtr process, IntPtr address, byte[] buffer, UIntPtr size, IntPtr bytesWritten);
 [DllImport("user32.dll", EntryPoint="SendMessageW")] private static extern IntPtr SendMessagePtr(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
 [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
 public static bool ScintillaSetText(IntPtr hwnd, string text) {
  if (hwnd==IntPtr.Zero) return false;
  uint pid=0;
  try { GetWindowThreadProcessId(hwnd, out pid); } catch { return false; }
  if (pid==0) return false;
  IntPtr process=OpenProcess(0x28, false, pid); // PROCESS_VM_OPERATION | PROCESS_VM_WRITE
  if (process==IntPtr.Zero) return false;
  try {
   byte[] bytes=System.Text.Encoding.UTF8.GetBytes(text ?? "");
   int length=bytes.Length+1;
   byte[] buffer=new byte[length];
   Array.Copy(bytes, buffer, bytes.Length);
   buffer[bytes.Length]=0;
   IntPtr remote=VirtualAllocEx(process, IntPtr.Zero, (UIntPtr)length, 0x3000, 0x04); // MEM_COMMIT|MEM_RESERVE, PAGE_READWRITE
   if (remote==IntPtr.Zero) return false;
   try {
    if (!WriteProcessMemory(process, remote, buffer, (UIntPtr)length, IntPtr.Zero)) return false;
    try {
     // SCI_SETTEXT = 2181. Scintilla reads a zero-terminated UTF-8 char* valid in its own process.
     SendMessagePtr(hwnd, 2181, IntPtr.Zero, remote);
     return true;
    } catch { return false; }
   } finally { VirtualFreeEx(process, remote, UIntPtr.Zero, 0x8000); } // MEM_RELEASE
  } finally { CloseHandle(process); }
 }
 public static bool IsPassword(object input) { IUiaElement el=AsElement(input); return el != null && SafeBool(() => el.get_CurrentIsPassword()); }
 public static IntPtr NativeHandle(object input) { IUiaElement el=AsElement(input); if (el==null) return IntPtr.Zero; try { return el.get_CurrentNativeWindowHandle(); } catch { return IntPtr.Zero; } }
 public static int SelectionState(object el) { var p=AsPattern<IUiaSelectionItemPattern>(el, SelectionId); if (p==null) return -1; try { return p.get_CurrentIsSelected() ? 1 : 0; } catch { return -1; } }
 public static int ToggleState(object el) { var p=AsPattern<IUiaTogglePattern>(el, ToggleId); if (p==null) return -1; try { return p.get_CurrentToggleState(); } catch { return -1; } }
 public static int ExpandState(object el) { var p=AsPattern<IUiaExpandCollapsePattern>(el, ExpandId); if (p==null) return -1; try { return p.get_CurrentExpandCollapseState(); } catch { return -1; } }
 public static bool Scroll(object start, string direction, int amount, out double verticalPercent, out double horizontalPercent) {
  Init(); verticalPercent=0; horizontalPercent=0; IUiaElement cur=AsElement(start); IUiaScrollPattern sp=null;
  while (cur != null) { sp=AsPattern<IUiaScrollPattern>(cur, ScrollId); if (sp != null) break; cur=ParentElement(cur); }
  if (sp==null) return false;
  int horizontal=2, vertical=2;
  if (direction=="up") vertical=1;
  else if (direction=="down") vertical=4;
  else if (direction=="left") horizontal=1;
  else if (direction=="right") horizontal=4;
  try {
   for (int i=0; i<amount; i++) sp.Scroll(horizontal, vertical);
   try { horizontalPercent=sp.get_CurrentHorizontalScrollPercent(); } catch { }
   try { verticalPercent=sp.get_CurrentVerticalScrollPercent(); } catch { }
   return true;
  } catch { return false; }
 }
 private static string LegacyName(IUiaElement el) { var p=AsPattern<IUiaLegacyPattern>(el, LegacyId); if (p==null) return ""; try { return p.get_CurrentName() ?? ""; } catch { return ""; } }
 private static T AsPattern<T>(object input, int id) where T : class {
  IUiaElement el=AsElement(input);
  if (el==null) return null;
  try { object p=el.GetCurrentPattern(id); return p as T; } catch { return null; }
 }
 private static IUiaElement FindFocused(IUiaElement el, int depth) {
  if (el==null || depth > 20) return null;
  if (SafeBool(() => el.get_CurrentHasKeyboardFocus())) return el;
  IUiaElement child=null;
  try { child=_walker.GetFirstChildElement(el); } catch { return null; }
  while (child != null) {
   IUiaElement found=FindFocused(child, depth+1);
   if (found != null) return found;
   IUiaElement next=null;
   try { next=_walker.GetNextSiblingElement(child); } catch { break; }
   child=next;
  }
  return null;
 }
 private static IUiaElement FindControlType(IUiaElement el, int typeId, int depth, ref int nodes) {
  if (el==null || depth > 32 || nodes > 5000) return null;
  nodes++;
  if (SafeInt(() => el.get_CurrentControlType()) == typeId) return el;
  IUiaElement child=null;
  try { child=_walker.GetFirstChildElement(el); } catch { return null; }
  while (child != null && nodes <= 5000) {
   IUiaElement found=FindControlType(child, typeId, depth+1, ref nodes);
   if (found != null) return found;
   IUiaElement next=null;
   try { next=_walker.GetNextSiblingElement(child); } catch { break; }
   child=next;
  }
  return null;
 }
 private static string SafeString(Func<string> f) { try { return f() ?? ""; } catch { return ""; } }
 private static bool SafeBool(Func<bool> f) { try { return f(); } catch { return false; } }
 private static int SafeInt(Func<int> f) { try { return f(); } catch { return 0; } }
 private static long SafeLong(Func<long> f) { try { return f(); } catch { return 0; } }
 private static UiaRect SafeRect(Func<UiaRect> f) { try { UiaRect r=f(); if (r.R < r.L || r.B < r.T) return new UiaRect(); return r; } catch { return new UiaRect(); } }
}
`;

// ---------------------------------------------------------------------------
// PowerShell server script template
// ---------------------------------------------------------------------------

/**
 * Generate the resident UIA server .ps1 body.
 *
 * Encoding rules (PS 5.1 traps):
 *   - Script body must stay pure ASCII; any literal must be escaped.
 *   - First lines set [Console]::OutputEncoding / InputEncoding to UTF-8
 *     without BOM (default OEM code page is GBK on Chinese systems).
 *   - All protocol output must go through [Console]::Out.WriteLine() —
 *     never plain Write-Output (pipeline re-encodes to the OEM page).
 * The materialized file must be written as UTF-8 **with BOM** so PS 5.1
 * parses it as UTF-8 (BOM-less UTF-8 is read as ANSI by default).
 *
 * Length is budgeted under ~30k chars (the resident script runs via
 * `powershell.exe -File`, so the 32KB cmdline limit does not apply to it).
 */
export function buildWinUiaServerScript(options: WinUiaScriptOptions = {}): string {
  const connectTimeoutMs = normalizeTimeout(options.connectTimeoutMs, UIA_CONNECT_TIMEOUT_MS);
  const transactionTimeoutMs = normalizeTimeout(
    options.transactionTimeoutMs,
    UIA_TRANSACTION_TIMEOUT_MS,
  );
  return (
    String.raw`
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition 'using System;using System.Collections;using System.Collections.Generic;using System.Runtime.InteropServices;using System.Text; ${UIA_RAW_INTEROP}'
[CuaUia]::EnableDpi()
[CuaUia]::SetTimeouts(${connectTimeoutMs}, ${transactionTimeoutMs})
Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;using System.Text;
public struct CuaRect { public int L; public int T; public int R; public int B; }
public struct CuaPoint { public int X; public int Y; }
public class CuaNative {
[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr h,StringBuilder t,int c);
[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out CuaRect r);
[DllImport("user32.dll")]public static extern bool PrintWindow(IntPtr h,IntPtr hdc,uint f);
[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);
[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern IntPtr SendMessage(IntPtr h,uint m,IntPtr w,[MarshalAs(UnmanagedType.LPWStr)]string l);
[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")]public static extern void keybd_event(byte vk,byte scan,uint flags,UIntPtr extra);
[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
[DllImport("kernel32.dll")]public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")]public static extern bool AttachThreadInput(uint a,uint b,bool f);
[DllImport("user32.dll")]public static extern bool EnumWindows(EnumWindowsProc cb,IntPtr l);
[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);
public delegate bool EnumWindowsProc(IntPtr h,IntPtr l);
public static IntPtr FirstWindow(IntPtr pid){IntPtr f=IntPtr.Zero;long best=0;EnumWindows(delegate(IntPtr h,IntPtr l){uint p;GetWindowThreadProcessId(h,out p);if(p==(uint)(int)pid&&IsWindowVisible(h)){CuaRect r=new CuaRect();GetWindowRect(h,out r);long a=(long)(r.R-r.L)*(r.B-r.T);if(a>best){best=a;f=h;}}return true;},IntPtr.Zero);return f;}
[DllImport("user32.dll")]public static extern bool EnableWindow(IntPtr h,bool e);
[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetClassName(IntPtr h,StringBuilder c,int n);
[DllImport("user32.dll")]public static extern IntPtr GetAncestor(IntPtr h,uint f);
[DllImport("user32.dll",EntryPoint="GetWindowLongPtrW")]public static extern int GetWindowLongPtr(IntPtr h,int i);
[DllImport("user32.dll",EntryPoint="SetWindowLongPtrW")]public static extern int SetWindowLongPtr(IntPtr h,int i,int v);
[DllImport("user32.dll",EntryPoint="GetClassLongPtrW")]public static extern int GetClassLongPtr(IntPtr h,int i);
[DllImport("user32.dll")]public static extern IntPtr ChildWindowFromPointEx(IntPtr h,CuaPoint p,uint f);
[DllImport("user32.dll")]public static extern bool ClientToScreen(IntPtr h,ref CuaPoint p);
[DllImport("user32.dll")]public static extern bool ScreenToClient(IntPtr h,ref CuaPoint p);
[DllImport("user32.dll")]public static extern bool IsChild(IntPtr p,IntPtr c);
[DllImport("kernel32.dll")]public static extern IntPtr OpenProcess(uint a,bool i,uint p);
[DllImport("kernel32.dll")]public static extern bool CloseHandle(IntPtr h);
[DllImport("advapi32.dll")]public static extern bool OpenProcessToken(IntPtr h,uint a,out IntPtr t);
[DllImport("advapi32.dll")]public static extern bool GetTokenInformation(IntPtr t,uint c,byte[] b,uint n,out uint r);
public static int GetIntegrityLevel(int pid){IntPtr h=OpenProcess(0x1000,false,(uint)pid);if(h==IntPtr.Zero){return 0;}IntPtr t;if(!OpenProcessToken(h,0x0008,out t)){CloseHandle(h);return 0;}byte[] b=new byte[64];uint n=0;bool ok=GetTokenInformation(t,25,b,(uint)b.Length,out n);CloseHandle(t);CloseHandle(h);if(!ok||n<12){return 0;}int sidOff=(IntPtr.Size==8)?16:8;int c=b[sidOff+1];if(c<1){return 0;}int off=sidOff+8+(c-1)*4;if(off+4>b.Length){return 0;}return System.BitConverter.ToInt32(b,off);}
[DllImport("user32.dll")]public static extern IntPtr OpenInputDesktop(uint f,bool i,uint a);
[DllImport("user32.dll")]public static extern bool CloseDesktop(IntPtr h);
[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern bool GetUserObjectInformation(IntPtr h,int i,System.Text.StringBuilder p,int n,out int need);
public static bool SessionLocked(){try{foreach(var p in System.Diagnostics.Process.GetProcessesByName("LogonUI")){try{if(p.SessionId==System.Diagnostics.Process.GetCurrentProcess().SessionId){return true;}}finally{p.Dispose();}}}catch{}IntPtr h=OpenInputDesktop(0,false,0x0001);if(h==IntPtr.Zero){return false;}try{var sb=new System.Text.StringBuilder(256);int need=0;if(!GetUserObjectInformation(h,2,sb,256,out need)){return false;}return !string.Equals(sb.ToString(),"Default",System.StringComparison.OrdinalIgnoreCase);}finally{CloseDesktop(h);}}
public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")]public static extern bool GetLastInputInfo(ref LASTINPUTINFO li);
[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);
}'
$z=[IntPtr]::Zero
$N=[CuaNative]
$C=[Console]
function FH($h) { [CuaUia]::FromHandle($h) }
$png=[System.Drawing.Imaging.ImageFormat]::Png
$rx='\.exe$'
$cm=@{button='INV';hyperlink='INV';textbox='FOC';listitem='SEL';dataitem='SEL';tabitem='SEL';radiobutton='SEL';checkbox='TOG';combobox='EXP';treeitem='EXP';slider='RNG';scrollbar='RNG';document='FOC';menuitem='EXP';menubar='EXP'}
function OJ($o) { $C::Out.WriteLine(($o|ConvertTo-Json -Compress -Depth 5)) }
# All active UIA tree, element and pattern operations go through CuaUia's raw
# IUIAutomation2 instance. Init creates CUIAutomation8, QIs IUIAutomation2, and
# sets AutoSetFocus=false on that same instance before ElementFromHandle or any
# pattern call. Physical PostMessage/SendKeys/coordinate fallbacks remain
# separate and report their own foreground effects.
function OE($id,$code,$msg,$extra) { $e=@{code=$code;message=$msg}; if ($null -ne $extra) { foreach ($k in $extra.Keys) { $e[$k]=$extra[$k] } }; OJ @{id=$id;ok=$false;error=$e} }
function OK($id,$r) { OJ @{id=$id;ok=$true;result=$r} }
function Ttl($h) { $sb=[System.Text.StringBuilder]::new(512); $N::GetWindowText($h,$sb,512) > $null; $sb.ToString() }
function Rct($h) { $r=New-Object CuaRect; $N::GetWindowRect($h,[ref]$r) > $null; @{x=[int]$r.L;y=[int]$r.T;width=[int]($r.R-$r.L);height=[int]($r.B-$r.T)} }
function Scr { [System.Windows.Forms.SystemInformation]::VirtualScreen }
function Dsp { $b=Scr; @{x=[int]$b.X;y=[int]$b.Y;width=[int]$b.Width;height=[int]$b.Height} }
function Gr($b) { [System.Drawing.Graphics]::FromImage($b) }
function SM($h,$t) {
  $c=ClassName $h
  if ($c -like 'Scintilla*') { return [CuaUia]::ScintillaSetText($h,$t) }
  $N::SendMessage($h,0x000C,$z,$t) -ne $z
}
function HW($h) { if ($h -and [int64]$h -ne 0) { return [IntPtr][int64]$h }; $z }
function ClassName($h) { $sb=[System.Text.StringBuilder]::new(256); $n=$N::GetClassName($h,$sb,256); if ($n -gt 0) { $sb.ToString() } else { '' } }
function SelfActHost($h) {
  if ([int64]$h -eq 0) { return $false }
  $c=ClassName $h
  switch ($c) {
    'ApplicationFrameWindow' { return $true }
    'WinUIDesktopWin32WindowClass' { return $true }
    'Windows.UI.Core.CoreWindow' { return $true }
    'Microsoft.UI.Content.DesktopChildSiteBridge' { return $true }
  }
  if ($c.StartsWith('Chrome_WidgetWin_') -or $c.StartsWith('CefBrowser')) { return $true }
  $pt=0; $N::GetWindowThreadProcessId($h,[ref]$pt) > $null
  if ($pt -ne 0) {
    $pn=(Get-Process -Id $pt -EA SilentlyContinue).ProcessName
    if ($pn) { $l=$pn.ToLowerInvariant(); if ($l -in @('notepad','calculatorapp','calc','applicationframehost','photos','systemsettings')) { return $true } }
  }
  return $false
}
# Foreground-steal bypass: UWP/XAML/WinUI and Chromium/Electron hosts call
# SetForegroundWindow(self) while handling UIA pattern calls. Disabling the
# top-level window for the duration suppresses the steal (UIA delivery uses
# the kernel accessibility channel, not the input queue EnableWindow gates).
function Shield($h,$body) {
  if (-not (SelfActHost $h)) { return (& $body) }
  $root=$N::GetAncestor($h,2); if ([int64]$root -eq 0) { $root=$h }
  $N::EnableWindow($root,$false) > $null
  try { return (& $body) } finally { $N::EnableWindow($root,$true) > $null }
}
# UIPI: PostMessage/SendMessage of input-class messages from a lower-
# integrity process to a higher-integrity window is silently dropped while
# the call still returns TRUE. Detect it before posting.
function UipiBlocked($h) {
  if ([int64]$h -eq 0) { return $false }
  $pt=0; $N::GetWindowThreadProcessId($h,[ref]$pt) > $null
  if ($pt -eq 0) { return $false }
  $m=[CuaNative]::GetIntegrityLevel([int]$PID); $t=[CuaNative]::GetIntegrityLevel([int]$pt)
  return ($m -gt 0 -and $t -gt $m)
}
# Tick count of the last input this script injected. Injected key events
# refresh GetLastInputInfo exactly like the user's input, so the activity
# guard excludes that window instead of making a chain block on itself.
$script:LastInjectTick=0
function MarkInject { $script:LastInjectTick=[Environment]::TickCount }
# Count input events over $ms - a wireless idle poke (~1 per 2s) resets
# recency with no human at the keys; frequency, not recency, decides.
# An event whose age matches the time since our own injection (within 500ms)
# is not user activity.
function InputEventsIn($ms,$injectTick) {
  # LASTINPUTINFO nests in the Add-Type class; PS 5.1 needs the 'CuaNative+...' string form and cbSize fixed at 8 (two uint).
  $li=New-Object 'CuaNative+LASTINPUTINFO'; $li.cbSize=8
  $N::GetLastInputInfo([ref]$li) > $null; $last=$li.dwTime; $inputCount=0
  $sw=[Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $ms) {
    Start-Sleep -m 50
    $N::GetLastInputInfo([ref]$li) > $null
    if ($li.dwTime -ne $last) {
      $last=$li.dwTime
      if ($injectTick -le 0) { $inputCount++ }
      else {
        $now=[Environment]::TickCount
        $age=($now - $last) -band 0xFFFFFFFF
        $since=($now - $injectTick) -band 0xFFFFFFFF
        if ([Math]::Abs([int64]$age - [int64]$since) -gt 500) { $inputCount++ }
      }
    }
  }
  return $inputCount
}
# Bounded wait for the user to stop typing before a foreground/physical input:
# transient activity (a key just pressed) should not fail an otherwise valid
# action, but a busy user must still be respected. Returns $true when idle.
function WaitUserIdle($maxWaitMs) {
  if ((InputEventsIn 1000 $script:LastInjectTick) -le 2) { return $true }
  $waited=0
  while ($waited -lt $maxWaitMs) {
    Start-Sleep -m 200; $waited+=200
    if ((InputEventsIn 1000 $script:LastInjectTick) -le 2) { return $true }
  }
  return $false
}
# Return the foreground to the window that held it before an agent-initiated
# activation. Only restores when the current foreground is exactly the window
# we activated - a third window means the user/OS switched, never yank it.
function RestoreFg($prev,$tgt) {
  if ([int64]$prev -eq 0 -or $prev -eq $tgt) { return }
  if ($N::GetForegroundWindow() -ne $tgt) { return }
  $fgPid=0; $fgTid=$N::GetWindowThreadProcessId($prev,[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
  if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($prev) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
}
# Foreground a target for an explicit keep-foreground chain: the same guarded
# SetForegroundWindow + AttachThreadInput sequence as the press-key fallback.
# Returns OK, USER_ACTIVE or BLOCKED so the caller can report the right error.
function Activate($hwnd,$th,$force,$waitMs) {
  if ([CuaNative]::SessionLocked()) { return 'LOCKED' }
  if ($N::GetForegroundWindow() -eq $hwnd) { return 'OK' }
  if ($null -eq $waitMs -or $waitMs -lt 0) { $waitMs=2000 }
  if ($th -gt 0 -and $force -ne $true -and -not (WaitUserIdle $waitMs)) { return 'USER_ACTIVE' }
  $N::SetForegroundWindow($hwnd) > $null
  $fg=$N::GetForegroundWindow()
  if ($fg -ne $hwnd) {
    $fgPid=0; $fgTid=$N::GetWindowThreadProcessId($fg,[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
    if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($hwnd) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
  }
  if ($N::GetForegroundWindow() -ne $hwnd) {
    # Foreground lock: a synthetic ALT tap makes the system treat this process
    # as the last input source, which allows the next SetForegroundWindow.
    MarkInject; $N::keybd_event(0x12,0,0,[UIntPtr]::Zero); $N::keybd_event(0x12,0,2,[UIntPtr]::Zero)
    Start-Sleep -m 50
    $N::SetForegroundWindow($hwnd) > $null
  }
  if ($N::GetForegroundWindow() -ne $hwnd) { return 'BLOCKED' }
  return 'OK'
}
# User-activity gate for an injecting path that needs no foreground swap
# (PostMessage coordinate bursts): same threshold/wait/force semantics as
# Activate's guard, but it never touches the foreground. userActiveMs 0
# disables it and force skips the wait. PostMessage does not refresh
# GetLastInputInfo (measured: only real or queued-input injection does), so
# gating a PostMessage burst can never trip over that burst itself.
function GuardInput($th,$force,$waitMs) {
  if ($force -eq $true) { return 'OK' }
  if ($null -eq $th -or $th -lt 0) { $th=3000 }
  if ($th -le 0) { return 'OK' }
  if ($null -eq $waitMs -or $waitMs -lt 0) { $waitMs=2000 }
  if (WaitUserIdle $waitMs) { return 'OK' }
  return 'USER_ACTIVE'
}
# Screen point -> lParam (client coordinates of $h) for WM_MOUSE messages.
function MakeLParam($h,$x,$y) {
  $p=New-Object CuaPoint; $p.X=[int]$x; $p.Y=[int]$y
  $N::ScreenToClient($h,[ref]$p) > $null
  return [IntPtr][int64](((($p.Y -band 0xffff) -shl 16) -bor ($p.X -band 0xffff)))
}
# Deepest child window under a screen point, so a PostMessage burst targets
# the control instead of the top-level frame (which would activate itself).
function DeepChild($hwnd,$x,$y) {
  $cur=$hwnd
  for ($i=0; $i -lt 16; $i++) {
    $p=New-Object CuaPoint; $p.X=[int]$x; $p.Y=[int]$y
    $N::ScreenToClient($cur,[ref]$p) > $null
    $child=$N::ChildWindowFromPointEx($cur,$p,7)
    if ([int64]$child -eq 0 -or $child -eq $cur) { break }
    if (-not $N::IsChild($hwnd,$child)) { break }
    $cur=$child
  }
  return $cur
}
# Background coordinate click via PostMessage: walk to the deepest child at
# the point (so the top-level frame does not activate itself), hold
# WS_EX_NOACTIVATE on the root for the burst, then restore the previous
# foreground window if the target stole it anyway.
function PostClick($hwnd,$x,$y,$count,$noRestore) {
  $cur=DeepChild $hwnd $x $y
  $root=$N::GetAncestor($hwnd,2); if ([int64]$root -eq 0) { $root=$hwnd }
  $exStyle=[int]$N::GetWindowLongPtr($root,-20)
  $noAct=0x08000000
  $armed=(($exStyle -band $noAct) -eq 0)
  if ($armed) { $N::SetWindowLongPtr($root,-20,($exStyle -bor $noAct)) > $null }
  $prevFg=$N::GetForegroundWindow()
  $lparam=MakeLParam $cur $x $y
  $dbl=((($N::GetClassLongPtr($cur,-26) -band 0x8) -ne 0))
  for ($i=0; $i -lt $count; $i++) {
    $down=0x0201; $up=0x0202
    if ($i -ge 1 -and $dbl) { $down=0x0203 }
    $N::PostMessage($cur,0x0200,[IntPtr]::Zero,$lparam) > $null
    $N::PostMessage($cur,$down,[IntPtr]1,$lparam) > $null
    Start-Sleep -m 30
    $N::PostMessage($cur,$up,[IntPtr]::Zero,$lparam) > $null
    Start-Sleep -m 30
  }
  if ($armed) { $N::SetWindowLongPtr($root,-20,$exStyle) > $null }
  if (-not $noRestore) { RestoreFg $prevFg $root }
  return $true
}
# Background drag via PostMessage: same deepest-child targeting and
# WS_EX_NOACTIVATE hold as PostClick, but the burst is WM_LBUTTONDOWN at the
# start, interpolated WM_MOUSEMOVE steps (MK_LBUTTON held) and WM_LBUTTONUP at
# the end. No window is activated; a host that self-activates is handed back.
function PostDrag($hwnd,$fx,$fy,$tx,$ty,$noRestore) {
  $cur=DeepChild $hwnd $fx $fy
  $root=$N::GetAncestor($hwnd,2); if ([int64]$root -eq 0) { $root=$hwnd }
  $exStyle=[int]$N::GetWindowLongPtr($root,-20)
  $noAct=0x08000000
  $armed=(($exStyle -band $noAct) -eq 0)
  if ($armed) { $N::SetWindowLongPtr($root,-20,($exStyle -bor $noAct)) > $null }
  $prevFg=$N::GetForegroundWindow()
  $N::PostMessage($cur,0x0201,[IntPtr]1,(MakeLParam $cur $fx $fy)) > $null
  $steps=12
  for ($i=1; $i -le $steps; $i++) {
    $mx=[int]($fx + ($tx-$fx)*$i/$steps); $my=[int]($fy + ($ty-$fy)*$i/$steps)
    Start-Sleep -m 15
    $N::PostMessage($cur,0x0200,[IntPtr]1,(MakeLParam $cur $mx $my)) > $null
  }
  Start-Sleep -m 30
  $N::PostMessage($cur,0x0202,[IntPtr]::Zero,(MakeLParam $cur $tx $ty)) > $null
  if ($armed) { $N::SetWindowLongPtr($root,-20,$exStyle) > $null }
  if (-not $noRestore) { RestoreFg $prevFg $root }
  return $true
}
function GE($req) {
  if (-not $req.elementId) { return $null }
  if ($req.elementId -match '^win-(-?\d+):(\d+):\d+$') { if ([int64]$matches[2] -ne $S.Gen) { return $null } }
  $S.Cache[$req.elementId]
}
# B2 identity re-resolution: when the cached element id is stale (tree gen
# changed / DFS index shifted), rebind through the recorded locator evidence
# (automationId -> nativeId -> role+name+value -> indexPath) instead of failing.
function RootFor($req) {
  if ($req.elementId -and $req.elementId -match '^win-(-?\d+):') { return [IntPtr][int64]$matches[1] }
  return $S.Hwnd
}
function LocMatch($d,$path,$loc,$mode) {
  switch ($mode) {
    1 { return ([string]$loc.automationId -ne '' -and [string]$d.automationId -eq [string]$loc.automationId) }
    2 { $m=([int64]$loc.nativeId -ne 0 -and [int64]$d.nativeId -eq [int64]$loc.nativeId); if ($m -and $loc.role) { $m=([string]$d.role -eq [string]$loc.role) }; return $m }
    3 { if (-not $loc.name -and -not $loc.value) { return $false }; $m=$true; if ($loc.role) { $m=([string]$d.role -eq [string]$loc.role) }; if ($m -and $loc.name) { $m=([string]$d.label -eq [string]$loc.name) }; if ($m -and $loc.value) { $m=([string]$d.value -eq [string]$loc.value) }; return $m }
    4 { $m=((@($loc.indexPath) -join '/') -eq ($path -join '/')); if ($m -and $loc.role) { $m=([string]$d.role -eq [string]$loc.role) }; return $m }
  }
  return $false
}
function LocCollect($el,$depth,$path,$loc,$mode) {
  if ($null -eq $el -or $depth -gt $S.MaxD) { return }
  $d=[CuaUia]::Describe($el)
  if ($null -eq $d) { return }
  $actions=@($d.actions); $area=[int]$d.area
  if (-not (-not $actions -and -not $d.label -and $area -eq 0)) {
    if (LocMatch $d $path $loc $mode) { $script:LocHits.Add(@{el=$el;path=$path}) | Out-Null }
  }
  $childTrunc=$false
  $children=[CuaUia]::Children($el,20,[ref]$childTrunc)
  $ci=0
  foreach ($child in $children) {
    LocCollect $child ($depth+1) ($path+$ci) $loc $mode
    $ci++
  }
}
# A locator evidence class is usable only when it resolves to exactly one
# element; duplicates are ambiguous and never silently take the first DFS hit.
function LocUniq($root,$loc,$mode) {
  $script:LocHits=New-Object System.Collections.ArrayList
  LocCollect (FH $root) 0 @() $loc $mode
  if ($script:LocHits.Count -eq 1) { return $script:LocHits[0].el }
  if ($script:LocHits.Count -gt 1 -and $loc.indexPath) {
    $byPath=@($script:LocHits | Where-Object { (@($_.path) -join '/') -eq (@($loc.indexPath) -join '/') })
    if ($byPath.Count -eq 1) { return $byPath[0].el }
  }
  return $null
}
function FindEl($root,$loc) {
  if ($null -eq $loc -or [int64]$root -eq 0) { return $null }
  # indexPath is the most discriminating evidence: try it first when present.
  if ($loc.indexPath) { $r=LocUniq $root $loc 4; if ($r) { return $r } }
  if ($loc.automationId) { $r=LocUniq $root $loc 1; if ($r) { return $r } }
  if ($loc.nativeId) { $r=LocUniq $root $loc 2; if ($r) { return $r } }
  if ($loc.name -or $loc.value) { $r=LocUniq $root $loc 3; if ($r) { return $r } }
  return $null
}
function GE2($req) {
  $el=GE $req
  if ($el) { return $el }
  if ($req.locator) { return (FindEl (RootFor $req) $req.locator) }
  return $null
}
# PS 5.1 trap: MainWindowHandle is $null for a main-window-less process
# (AppX activator) - keep $z, else $null -eq $z is false, the AppX poll is
# skipped and ShowWindow($null) throws.
function WaitHwnd($p,$ms) { $sw=[System.Diagnostics.Stopwatch]::StartNew(); $hwnd=$z; while ($sw.ElapsedMilliseconds -lt $ms -and $hwnd -eq $z -and -not $p.HasExited) { Start-Sleep -m 200; $p.Refresh(); $h=$p.MainWindowHandle; if ($h) { $hwnd=$h } }; $hwnd }
function Shot($h) {
  $r=New-Object CuaRect; $N::GetWindowRect($h,[ref]$r) > $null
  $w=$r.R-$r.L; $hh=$r.B-$r.T
  if ($w -le 0 -or $hh -le 0) { return '' }
  $bmp=[System.Drawing.Bitmap]::new($w,$hh); $g=Gr $bmp
  $hdc=$g.GetHdc(); $ok=$N::PrintWindow($h,$hdc,2); $g.ReleaseHdc($hdc)
  if (-not $ok) { $g2=Gr $bmp; $g2.CopyFromScreen($r.L,$r.T,0,0,[System.Drawing.Size]::new($w,$hh)); $g2.Dispose() }
  $ms=[System.IO.MemoryStream]::new(); $bmp.Save($ms,$png)
  $b64=[Convert]::ToBase64String($ms.ToArray()); $ms.Dispose(); $g.Dispose(); $bmp.Dispose()
  $b64
}
function Role($el) { [CuaUia]::Role($el) }
function KeyParts($k) {
  $p=@(([string]$k) -split '\+')
  $mods=@(); for ($i=0; $i -lt ($p.Count-1); $i++) { $mods += $p[$i] }
  return @{mods=$mods; key=$p[$p.Count-1]}
}
function SendKeySeq($kp) {
  $seq=''
  foreach ($m in $kp.mods) {
    switch ($m) { 'Alt' { $seq+='%' } 'Ctrl' { $seq+='^' } 'Control' { $seq+='^' } 'Shift' { $seq+='+' } default { return $null } }
  }
  $sk=SK $kp.key
  if (-not $sk) { return $null }
  return $seq + $sk
}
function Vk($k) {
  $m=@{Enter=0x0D;Tab=0x09;Escape=0x1B;BackSpace=0x08;Delete=0x2E;Home=0x24;End=0x23;Page_Up=0x21;Page_Down=0x22;Up=0x26;Down=0x28;Left=0x25;Right=0x27;Space=0x20;Alt=0x12;Shift=0x10;Ctrl=0x11;Control=0x11;Win=0x5B;Meta=0x5B}
  if ($m.ContainsKey($k)) { return $m[$k] }
  if ($k -match '^F([1-9]|1[0-2])$') { return 0x70+[int]$matches[1]-1 }
  if ($k) { return [int][char][char]::ToUpper($k[0]) }
  return 0
}
function SK($k) {
  $m=@{Enter='{ENTER}';Tab='{TAB}';Escape='{ESC}';BackSpace='{BACKSPACE}';Delete='{DELETE}';Home='{HOME}';End='{END}';Page_Up='{PGUP}';Page_Down='{PGDN}';Up='{UP}';Down='{DOWN}';Left='{LEFT}';Right='{RIGHT}';Space='{SPACE}'}
  if ($m.ContainsKey($k)) { return $m[$k] }
  if ($k -match '^F([1-9]|1[0-2])$') { return ('{'+$k+'}') }
  if ($k -match '^[A-Za-z0-9]$') { return $k }
  return $null
}
function Walk($el,$depth,[ref]$idx,$path) {
  if ($null -eq $el) { return }
  if ($depth -gt $S.MaxD -or $S.N -ge $S.MaxE) { $S.Trunc=$true; return }
  $d=[CuaUia]::Describe($el)
  if ($null -eq $d) { return }
  $bx=[int]$d.x;$by=[int]$d.y;$bw=[int]$d.width;$bh=[int]$d.height;$area=[int]$d.area
  $actions=@($d.actions)
  if (-not (-not $actions -and -not $d.label -and $area -eq 0)) {
    $eid="win-$($S.Hwnd):$($S.Gen):$($idx.Value)"; $idx.Value++
    if ($S.Cache.Count -lt $S.MaxE) { $S.Cache[$eid]=$el }
    $S.N++; $S.List += @{elementId=$eid;role=$d.role;label=$d.label;value=$d.value;bounds=@{x=$bx;y=$by;width=$bw;height=$bh};enabled=$d.enabled;focused=$d.focused;sensitive=$d.sensitive;offscreen=$d.offscreen;automationId=$d.automationId;nativeId=$d.nativeId;indexPath=$path;actions=$actions}
  }
  $childTrunc=$false
  $children=[CuaUia]::Children($el,20,[ref]$childTrunc)
  if ($childTrunc) { $S.Trunc=$true }
  $ci=0
  foreach ($child in $children) {
    Walk $child ($depth+1) $idx ($path + $ci)
    $ci++
    if ($S.N -ge $S.MaxE) { $S.Trunc=$true; break }
  }
}
$S=@{Cache=@{};Hwnd=$z;Gen=0;N=0;Trunc=$false;List=@();MaxD=20;MaxE=300}

$C::Out.WriteLine('${UIA_HANDSHAKE_MARKER}')

# Blocking-read main loop. WSL interop trap: [Console]::In.Peek() returns -1
# forever once the pipe has been read empty (a false EOF), so a polling loop
# silently stops consuming commands after the first one. ReadLine() blocks
# reliably and returns $null only on a real EOF (client exit), which exits
# the server. Idle self-exit is driven by the client (kill after
# UIA_IDLE_EXIT_MS without requests).
while ($true) {
$line=$C::In.ReadLine()
if ($null -eq $line) { break }
$req=$null; try { $req=$line | ConvertFrom-Json } catch { continue }
$id=$req.id
try {
switch ($req.cmd) {
'ping' { OK $id @{pong=$true} }
'get-app-state' {
$hwnd=HW $req.hwnd
if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
$S.Hwnd=$hwnd; $S.Gen++; $S.Cache=@{}; $S.N=0; $S.Trunc=$false; $S.List=@(); $S.MaxD=20; $S.MaxE=300
if ($req.depth) { $S.MaxD=$req.depth }; if ($req.maxElements) { $S.MaxE=$req.maxElements }
$restoreInfo=@{attempted=$false;restored=$false;iconic=$false}
if ([CuaUia]::WindowIsIconic($hwnd)) {
  $prevFg=$N::GetForegroundWindow()
  $restoreInfo.iconic=$true; $restoreInfo.attempted=$true; $restoreInfo.foregroundBefore=[int64]$prevFg
  $N::ShowWindow([IntPtr]$hwnd,4) > $null; $N::ShowWindow([IntPtr]$hwnd,4) > $null
  Start-Sleep -m 180
  $stillIconic=[CuaUia]::WindowIsIconic($hwnd)
  $restoreInfo.restored=(-not $stillIconic)
  RestoreFg $prevFg $hwnd
  $nowFg=$N::GetForegroundWindow()
  $restoreInfo.foregroundAfter=[int64]$nowFg
  $restoreInfo.foregroundStolen=($nowFg -eq $hwnd -and $prevFg -ne $hwnd)
}
Walk (FH $hwnd) 0 ([ref]0) @()
$locked=[CuaNative]::SessionLocked()
$shot=''
if ($req.screenshot -ne $false -and -not $locked) { $shot=Shot $hwnd }
$gs=@{hwnd=[int64]$hwnd;gen=$S.Gen;windowTitle=(Ttl $hwnd);windowRect=(Rct $hwnd);display=(Dsp);elements=$S.List;screenshot=$shot;truncated=$S.Trunc;windowRestored=$restoreInfo}
if ($locked) { $gs.notice='screen locked' }
OK $id $gs
}
'click-element' {
$el=GE2 $req
if (-not $el) {
  if ($req.locator) { OE $id 'TARGET_NOT_FOUND' 'Element not found by id or locator; refresh the snapshot and retry' }
  else { OE $id 'ELEMENT_STALE_TREE' 'Stale element; refresh the snapshot and retry' }
}
else {
$cc=1; if ($req.clickCount -and [int]$req.clickCount -gt 1) { $cc=[int]$req.clickCount }
$d=[CuaUia]::Describe($el)
$hasBox=($null -ne $d -and [int]$d.width -gt 0 -and [int]$d.height -gt 0)
$cx=0; $cy=0
if ($hasBox) { $cx=[int]($d.x + [math]::Floor([int]$d.width/2)); $cy=[int]($d.y + [math]::Floor([int]$d.height/2)) }
if ($cc -ge 2) {
if (-not $hasBox) { OE $id 'ELEMENT_NO_BOUNDS' 'Element has no clickable bounds; use click with coordinates' }
else {
$prevFg=$N::GetForegroundWindow()
PostClick $S.Hwnd $cx $cy $cc $false > $null
$nowFg=$N::GetForegroundWindow()
OK $id @{clicked=$true;mechanism='postmessage:double-click';focusStolen=($nowFg -ne $prevFg);foregroundRestored=($nowFg -eq $prevFg)}
}
break
}
# AutoSetFocus=false is set on the raw IUIAutomation2 instance. Do not call
# SetFocus/Legacy Select here: placing caret focus is an explicit physical/
# foreground fallback, not a no-focus semantic pattern action.
$ok=Shield $S.Hwnd {
$r=$false
switch ($cm[(Role $el)]) {
'FOC' { $r=$false }
'INV' { $r=[CuaUia]::Invoke($el); if (-not $r) { $r=[CuaUia]::LegacyDefault($el) } }
'SEL' { $r=[CuaUia]::Select($el); if (-not $r) { $r=[CuaUia]::Invoke($el) } }
'TOG' { $r=[CuaUia]::Toggle($el) }
'EXP' { $es=[CuaUia]::ExpandState($el); if ($es -eq 1) { $r=[CuaUia]::Collapse($el) } else { $r=[CuaUia]::Expand($el) }; if (-not $r) { $r=[CuaUia]::LegacyDefault($el) }; if (-not $r) { $r=[CuaUia]::Invoke($el) } }
'RNG' { $r=[CuaUia]::RangeIncrement($el) }
'DD' { $r=[CuaUia]::LegacyDefault($el) }
}
$r
}
if ($ok) {
$mech=$null; $v=$null; $ch=$null
switch ($cm[(Role $el)]) {
'INV' { $mech='uia:InvokePattern' }
'SEL' { $mech='uia:SelectionItemPattern'; $st=[CuaUia]::SelectionState($el); if ($st -ge 0) { $v=($st -eq 1); $ch=@{selected=$v} } }
'TOG' { $mech='uia:TogglePattern'; $ts=[CuaUia]::ToggleState($el); $v=$true; $ch=@{toggleState=$ts} }
'EXP' { $mech='uia:ExpandCollapsePattern'; $es=[CuaUia]::ExpandState($el); $v=$true; $ch=@{expandCollapseState=$es} }
'RNG' { $mech='uia:RangeValuePattern'; $rv=[CuaUia]::RangeValue($el); $v=$true; $ch=@{value=$rv} }
default { $mech='uia:pattern' }
}
OK $id @{clicked=$true;mechanism=$mech;focusStolen=$false;foregroundRestored=$false;verified=$v;observedChanges=$ch}
} elseif ($hasBox -and (@('menuitem','menubar','menu') -contains (Role $el))) {
# Pattern action unavailable on a menu: background PostMessage click at the
# element center (menus often react only to the mouse).
$prevFg=$N::GetForegroundWindow()
PostClick $S.Hwnd $cx $cy 1 $false > $null
$nowFg=$N::GetForegroundWindow()
OK $id @{clicked=$true;mechanism='postmessage:click';focusStolen=($nowFg -ne $prevFg);foregroundRestored=($nowFg -eq $prevFg)}
} else { OE $id 'ELEMENT_NO_ACTION' 'No action' }
}
}
'type-text' {
$text=$req.text; $el=GE2 $req
if ($req.elementId -and -not $el) {
  if ($req.locator) { OE $id 'TARGET_NOT_FOUND' 'Element not found by id or locator; refresh the snapshot and retry' }
  else { OE $id 'ELEMENT_STALE_TREE' 'Stale element; refresh the snapshot and retry' }
}
else {
$script:messageFallback=$false
$ok=Shield $S.Hwnd {
$r=$false
if ($el) {
$r=[CuaUia]::SetValue($el,$text)
if (-not $r) { $w=[CuaUia]::NativeHandle($el); if ($w -ne $z -and -not (UipiBlocked $w)) { $r=SM $w $text; if ($r) { $script:messageFallback=$true } } }
} else {
# No elementId: use the raw focused element in the target window. Never
# WM_SETTEXT the top-level window itself: that only rewrites its title.
$root=$S.Hwnd; if ($root -eq $z) { $root=$N::GetForegroundWindow() }
$fe=$null; if ($root -ne $z) { $fe=[CuaUia]::Focused((FH $root)) }
if ($fe) {
$r=[CuaUia]::SetValue($fe,$text)
if (-not $r) { $w=[CuaUia]::NativeHandle($fe); if ($w -ne $z -and -not (UipiBlocked $w)) { $r=SM $w $text; if ($r) { $script:messageFallback=$true } } }
}
}
$r
}
if ($ok) {
# Never echo password/secret values: verified stays a boolean and the
# readback change object omits the raw text for sensitive elements.
$mech='uia:ValuePattern'; if ($script:messageFallback) { $mech='sendmessage:settext' }
$fs=$false; $v=$null; $ch=$null
if ($el) { $after=[CuaUia]::Value($el); if ($null -ne $after) { $nl=[string][char]10; $cr=[string][char]13; $crlf=$cr+$nl; $afterNorm=([string]$after).Replace($crlf,$nl).Replace($cr,$nl); $textNorm=([string]$text).Replace($crlf,$nl).Replace($cr,$nl); $v=($afterNorm -eq $textNorm); if (-not [CuaUia]::IsPassword($el)) { $ch=@{value=$after} } } }
OK $id @{typed=$true;mechanism=$mech;focusStolen=$fs;verified=$v;observedChanges=$ch}
} else { OE $id 'ELEMENT_NO_ACTION' 'No text target' }
}
}
'press-key' {
$hwnd=HW $req.hwnd
if ($hwnd -eq $z) { OE $id 'SERVER_ERROR' 'hwnd required' }
else {
$kp=KeyParts $req.key
$vk=Vk $kp.key
$modVks=@(); $modOk=$true
foreach ($m in $kp.mods) { $mv=Vk $m; if ($mv -eq 0) { $modOk=$false } else { $modVks += $mv } }
$altHeld=($kp.mods -contains 'Alt')
if (-not $modOk) { OE $id 'SERVER_ERROR' "Unknown modifier: $($req.key)" }
elseif ($vk -eq 0) { OE $id 'SERVER_ERROR' "Unknown key: $($req.key)" }
else {
# Editable-document detection: Win11 Notepad focuses an inner Pane whose
# native window is a XAML child (a real handle, but PostMessage to it is
# silently ignored - false success). Walk the focused element's subtree
# for the document child and apply Enter/Tab/BackSpace via ValuePattern
# append instead: no keyboard, no IME, no window structure assumptions.
$rootEl=FH $hwnd
$fe=[CuaUia]::Focused($rootEl)
$w=$z
if ($fe) { $w=[CuaUia]::NativeHandle($fe) }
$doc=[CuaUia]::Document($rootEl)
if ($null -ne $doc -and $kp.mods.Count -eq 0) {
$vpOk=Shield $hwnd {
$r=$false
try {
$cur2=[CuaUia]::Value($doc)
if ($null -ne $cur2) {
$nextVal=$null
switch ($kp.key) {
'Enter' { $nextVal=$cur2 + [char]10 }
'Tab' { $nextVal=$cur2 + [char]9 }
'BackSpace' { if ($cur2.Length -gt 0) { $nextVal=$cur2.Substring(0,$cur2.Length-1) } }
}
if ($null -ne $nextVal) { [CuaUia]::SetValue($doc,$nextVal) | Out-Null; try { $rb=[string][CuaUia]::Value($doc); $r=($rb -eq $nextVal) } catch { $r=$false } }
}
} catch {}
$r
}
if ($vpOk) {
# Document ValuePattern append (Win11 Notepad): semantic, no foreground.
# Read back the post-append length as a compact witness (no content echo).
$dv=$null; $dch=$null
try { $dval=[string][CuaUia]::Value($doc); $dv=$true; $dch=@{ length=$dval.Length } } catch {}
OK $id @{key=$req.key;mechanism='uia:ValuePattern';focusStolen=$false;verified=$dv;observedChanges=$dch}
}
else {
# 2) Modern apps (Chrome/Edge - UIA elements have no native hwnd) or
#    keys without text semantics: foreground the target and inject a
#    real key (same trade-off as Linux xdotool).
$semMech=$null
if ($kp.mods.Count -eq 0) { $semMech=[CuaUia]::KeyDefaultAction($fe,$req.key) }
if ($semMech) { OK $id @{key=$req.key;mechanism=$semMech;focusStolen=$false}; break }
$sk=SendKeySeq $kp
$altTap=($kp.key -eq 'Alt' -and $kp.mods.Count -eq 0)
if (-not $sk -and -not $altTap) { OE $id 'SERVER_ERROR' "Unsupported key: $($req.key)" }
else {
# Foreground fallback is explicit: only when the declared effects include
# focus_steal (policy-approved). Otherwise fail with a no-focus suggestion.
if ($req.focusSteal -ne $true) { OE $id 'FOCUS_REQUIRED' 'No background key route for this target; retry only with an approved focus fallback'; break }
if ([CuaNative]::SessionLocked()) { OE $id 'FOCUS_BLOCKED' 'Screen is locked; foreground input is not possible'; break }
# Real key injection needs the foreground - but only when the target is not
# already there: SendKeys/keybd_event refresh GetLastInputInfo (measured), so
# guarding the already-foreground case would block a key chain on its own
# previous key. Refuse at >2 input events/s (userActiveMs 0 disables).
$prevFg=$N::GetForegroundWindow()
if ($prevFg -ne $hwnd) {
$th=$req.userActiveMs; if ($null -eq $th -or $th -lt 0) { $th=3000 }
$waitMs=$req.userActiveWaitMs; if ($null -eq $waitMs -or $waitMs -lt 0) { $waitMs=2000 }
if ($th -gt 0 -and $req.force -ne $true -and -not (WaitUserIdle $waitMs)) { OE $id 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
}
$N::SetForegroundWindow($hwnd) > $null
$fg=$N::GetForegroundWindow()
if ($fg -ne $hwnd) {
$fgPid=0; $fgTid=$N::GetWindowThreadProcessId($fg,[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($hwnd) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
}
$fg=$N::GetForegroundWindow()
if ($fg -ne $hwnd) { OE $id 'FOCUS_BLOCKED' 'Could not foreground target window' }
else {
$sent=$false
try {
if ($altTap) { MarkInject; $N::keybd_event(0x12,0,0,[UIntPtr]::Zero); Start-Sleep -m 60; $N::keybd_event(0x12,0,2,[UIntPtr]::Zero); $sent=$true }
else { MarkInject; $wshell=New-Object -ComObject WScript.Shell; $wshell.SendKeys($sk); $sent=$true }
}
finally {
# SendKeys is async (SendInput enqueues and returns): let the key reach
# the target before handing the foreground back to the user's window. The
# restore runs on both success and failure.
if ($sent) { Start-Sleep -m 200 }
if ($req.keepForeground -ne $true) {
if ([int64]$req.restoreTo -ne 0) { RestoreFg ([IntPtr][int64]$req.restoreTo) $hwnd } else { RestoreFg $prevFg $hwnd }
}
}
if (-not $sent) { OE $id 'SERVER_ERROR' 'SendKeys failed' @{focusStolen=$true;foregroundRestored=$false} }
elseif ($req.keepForeground -eq $true) {
OK $id @{key=$req.key;mechanism='physical:keyboard';focusStolen=$true;foregroundRetained=$true;foregroundBefore=[int64]$prevFg}
}
else {
$fr=($prevFg -ne $z -and $prevFg -ne $hwnd -and $N::GetForegroundWindow() -eq $prevFg)
if ([int64]$req.restoreTo -ne 0) { $fr=($N::GetForegroundWindow() -eq [IntPtr][int64]$req.restoreTo) }
OK $id @{key=$req.key;mechanism='physical:keyboard';focusStolen=$true;foregroundRestored=$fr}
}
}
}
}
}
elseif ([int64]$w -ne 0 -and [int64]$w -ne [int64]$hwnd) {
# 1) Non-intrusive: PostMessage to the focused element's native window
#    (Win32 controls like legacy Notepad's edit) - works without
#    foreground. Skip when the element reports the top-level window's own
#    hwnd (UWP/XAML Islands like Win11 Notepad): posting to the top-level
#    window is a no-op there, so fall through to real key injection.
if (UipiBlocked $w) { OE $id 'UIPI_BLOCKED' 'Target window is elevated; input injection blocked by UIPI from this process' }
else {
$down=0x0100; $up=0x0101; $chm=0x0102
if ($altHeld) { $down=0x0104; $up=0x0105; $chm=0x0106 }
foreach ($mv in $modVks) { $N::PostMessage($w,$down,[IntPtr]$mv,$z) > $null }
$N::PostMessage($w,$down,[IntPtr]$vk,$z) > $null
$ch=0; if ($kp.key -eq 'Space') { $ch=0x20 } elseif ($kp.key.Length -eq 1) { $ch=[int][char]$kp.key[0] }; if ($ch -ne 0) { $N::PostMessage($w,$chm,[IntPtr]$ch,$z) > $null }
$N::PostMessage($w,$up,[IntPtr]$vk,$z) > $null
for ($mi=$modVks.Count-1; $mi -ge 0; $mi--) { $N::PostMessage($w,$up,[IntPtr]$modVks[$mi],$z) > $null }
OK $id @{key=$req.key;mechanism='postmessage:keyboard';focusStolen=$false}
}
}
else {
# 2) Modern apps (Chrome/Edge - UIA elements have no native hwnd) or
#    keys without text semantics: foreground the target and inject a
#    real key (same trade-off as Linux xdotool).
$semMech=$null
if ($kp.mods.Count -eq 0) { $semMech=[CuaUia]::KeyDefaultAction($fe,$req.key) }
if ($semMech) { OK $id @{key=$req.key;mechanism=$semMech;focusStolen=$false}; break }
$sk=SendKeySeq $kp
$altTap=($kp.key -eq 'Alt' -and $kp.mods.Count -eq 0)
if (-not $sk -and -not $altTap) { OE $id 'SERVER_ERROR' "Unsupported key: $($req.key)" }
else {
# Foreground fallback is explicit: only when the declared effects include
# focus_steal (policy-approved). Otherwise fail with a no-focus suggestion.
if ($req.focusSteal -ne $true) { OE $id 'FOCUS_REQUIRED' 'No background key route for this target; retry only with an approved focus fallback'; break }
if ([CuaNative]::SessionLocked()) { OE $id 'FOCUS_BLOCKED' 'Screen is locked; foreground input is not possible'; break }
# Real key injection needs the foreground - but only when the target is not
# already there: SendKeys/keybd_event refresh GetLastInputInfo (measured), so
# guarding the already-foreground case would block a key chain on its own
# previous key. Refuse at >2 input events/s (userActiveMs 0 disables).
$prevFg=$N::GetForegroundWindow()
if ($prevFg -ne $hwnd) {
$th=$req.userActiveMs; if ($null -eq $th -or $th -lt 0) { $th=3000 }
$waitMs=$req.userActiveWaitMs; if ($null -eq $waitMs -or $waitMs -lt 0) { $waitMs=2000 }
if ($th -gt 0 -and $req.force -ne $true -and -not (WaitUserIdle $waitMs)) { OE $id 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
}
$N::SetForegroundWindow($hwnd) > $null
$fg=$N::GetForegroundWindow()
if ($fg -ne $hwnd) {
$fgPid=0; $fgTid=$N::GetWindowThreadProcessId($fg,[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($hwnd) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
}
$fg=$N::GetForegroundWindow()
if ($fg -ne $hwnd) { OE $id 'FOCUS_BLOCKED' 'Could not foreground target window' }
else {
$sent=$false
try {
if ($altTap) { MarkInject; $N::keybd_event(0x12,0,0,[UIntPtr]::Zero); Start-Sleep -m 60; $N::keybd_event(0x12,0,2,[UIntPtr]::Zero); $sent=$true }
else { MarkInject; $wshell=New-Object -ComObject WScript.Shell; $wshell.SendKeys($sk); $sent=$true }
}
finally {
# SendKeys is async (SendInput enqueues and returns): let the key reach
# the target before handing the foreground back to the user's window. The
# restore runs on both success and failure.
if ($sent) { Start-Sleep -m 200 }
if ($req.keepForeground -ne $true) {
if ([int64]$req.restoreTo -ne 0) { RestoreFg ([IntPtr][int64]$req.restoreTo) $hwnd } else { RestoreFg $prevFg $hwnd }
}
}
if (-not $sent) { OE $id 'SERVER_ERROR' 'SendKeys failed' @{focusStolen=$true;foregroundRestored=$false} }
elseif ($req.keepForeground -eq $true) {
OK $id @{key=$req.key;mechanism='physical:keyboard';focusStolen=$true;foregroundRetained=$true;foregroundBefore=[int64]$prevFg}
}
else {
$fr=($prevFg -ne $z -and $prevFg -ne $hwnd -and $N::GetForegroundWindow() -eq $prevFg)
if ([int64]$req.restoreTo -ne 0) { $fr=($N::GetForegroundWindow() -eq [IntPtr][int64]$req.restoreTo) }
OK $id @{key=$req.key;mechanism='physical:keyboard';focusStolen=$true;foregroundRestored=$fr}
}
}
}
}
}
}
}
'scroll' {
$el=GE2 $req
if ($req.elementId -and -not $el) {
  if ($req.locator) { OE $id 'TARGET_NOT_FOUND' 'Element not found by id or locator; refresh the snapshot and retry' }
  else { OE $id 'ELEMENT_STALE_TREE' 'Stale element; refresh the snapshot and retry' }
}
else {
if (-not $el) { $hwnd=$S.Hwnd; if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }; try { $el=FH $hwnd } catch {} }
$rep=$req.amount; if (-not $rep -or $rep -lt 1) { $rep=1 }
$vp=0.0; $hp=0.0
$scrollOk=[CuaUia]::Scroll($el,[string]$req.direction,[int]$rep,[ref]$vp,[ref]$hp)
if (-not $scrollOk) { OE $id 'ELEMENT_NO_ACTION' 'No scrollable' }
else {
$sch=@{ verticalScrollPercent=$vp; horizontalScrollPercent=$hp }
OK $id @{scrolled=$true;mechanism='uia:ScrollPattern';focusStolen=$false;verified=$true;observedChanges=$sch}
}
}
}
'screenshot' {
if ([CuaNative]::SessionLocked()) { OE $id 'SESSION_LOCKED' 'Screen is locked; the secure desktop cannot be captured' }
elseif ($req.hwnd -and [int64]$req.hwnd -ne 0) { OK $id @{screenshot=(Shot (HW $req.hwnd))} }
else {
$b=Scr
$bmp=[System.Drawing.Bitmap]::new($b.Width,$b.Height); $g=Gr $bmp; $g.CopyFromScreen($b.X,$b.Y,0,0,$b.Size)
$ms=[System.IO.MemoryStream]::new(); $bmp.Save($ms,$png); $b64=[Convert]::ToBase64String($ms.ToArray()); $ms.Dispose(); $g.Dispose(); $bmp.Dispose()
OK $id @{screenshot=$b64}
}
}
'get-foreground' {
$hwnd=$N::GetForegroundWindow()
OK $id @{hwnd=[int64]$hwnd;title=(Ttl $hwnd);windowRect=(Rct $hwnd)}
}
'list-apps' {
$lines=@(Get-Process | ? { $_.MainWindowTitle -ne '' } | % { "APP|$($_.ProcessName)|$($_.Id)|$($_.MainWindowHandle)|$($_.MainWindowTitle)" })
OK $id @{apps=$lines}
}
'launch-app' {
$name=$req.name
$appExe=$null
# Two accepted forms: an absolute path to an .exe/.lnk (the caller may know
# the install location) or a friendly process name (resolved below).
if ($name -match '[\\/]') {
if ($name -match '^[A-Za-z]:\\' -and $name -match '\.(exe|lnk)$') {
if (Test-Path -LiteralPath $name -PathType Leaf) { $appExe=$name } else { OE $id 'TARGET_NOT_FOUND' "Not found: $name" }
}
else { OE $id 'SERVER_ERROR' 'Bad app path' }
}
elseif ($name -notmatch '^[A-Za-z0-9._+-]+(?: [A-Za-z0-9._+-]+)*$') { OE $id 'SERVER_ERROR' 'Bad app name' }
else {
$appExe=$name; if ($appExe -notmatch $rx) { $appExe="$name.exe" }
# Friendly names are not on PATH for most desktop apps. Resolve through the
# Start Menu / Desktop shortcuts before launching: open_app "Clash Verge"
# then works without knowing the install directory.
$cmd=Get-Command $appExe -EA SilentlyContinue
if ($cmd -and $cmd.Source) { $appExe=$cmd.Source }
else {
$stem=[System.IO.Path]::GetFileNameWithoutExtension($name)
$alt=$stem -replace '[-_]+',' '
$hit=$null
foreach ($root in @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs","$env:ProgramData\Microsoft\Windows\Start Menu\Programs","$env:USERPROFILE\Desktop","$env:PUBLIC\Desktop")) {
if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
$hit=Get-ChildItem -LiteralPath $root -Recurse -Filter "$stem.lnk" -EA SilentlyContinue | Select-Object -First 1
if (-not $hit) { $hit=Get-ChildItem -LiteralPath $root -Recurse -Filter "*$stem*.lnk" -EA SilentlyContinue | Select-Object -First 1 }
if (-not $hit -and $alt -ne $stem) { $hit=Get-ChildItem -LiteralPath $root -Recurse -Filter "*$alt*.lnk" -EA SilentlyContinue | Select-Object -First 1 }
if ($hit) { $hit=$hit.FullName; break }
}
if ($hit) { $appExe=$hit }
}
}
if ($appExe) {
# A shortcut's stem is a display name, not the process name: resolve the
# target so a running instance is reused instead of launched twice.
$targetPath=$appExe
if ($appExe -match '\.lnk$') {
try { $ws=New-Object -ComObject WScript.Shell; $tp=$ws.CreateShortcut($appExe).TargetPath; if ($tp) { $targetPath=$tp } } catch {}
}
$procName=[System.IO.Path]::GetFileNameWithoutExtension($targetPath)
# Visible instance: reuse it WITHOUT Start-Process - Start-Process on an
# already-running app activates its window and steals the foreground, so a
# visible instance is NEVER launched again.
# Win11 notepad is single-process/multi-window: MainWindowHandle is
# unreliable there (often 0 or an arbitrary window), and the OS
# background-preloads extra windowless notepad.exe processes. Iterate all
# processes and keep one that actually has a visible window (EnumWindows by
# PID). If NONE does - not even one - those are preloaded windowless
# instances (never "running apps"): launch a fresh one, or the caller gets
# hwnd=0 and reads the wrong (foreground) window forever.
$all=@(Get-Process -Name $procName -EA SilentlyContinue)
$p=$null; $hwnd=$z
foreach ($pr in $all) { $h=$N::FirstWindow([IntPtr]$pr.Id); if ($h -ne $z) { $p=$pr; $hwnd=[int64]$h } }
if (-not $p) { $p=@($all | select -Last 1)[0]; if ($p) { $h=$p.MainWindowHandle; if ($h) { $hwnd=[int64]$h } } }
if ($hwnd -eq $z) {
# Fresh launch: start minimized so the new window can never become the
# foreground (a minimized window cannot take the foreground), then restore
# it to normal size without activating (SW_SHOWNOACTIVATE) once the handle
# is known. AppX hosts ignore the minimized startup state and activate
# anyway - RestoreFg hands the foreground back in that case.
$prevFg=$N::GetForegroundWindow()
$p=Start-Process $appExe -WindowStyle Minimized -PassThru
$hwnd=WaitHwnd $p 20000
if ($hwnd -eq $z) {
  # AppX: Start-Process returns an activator that exits; poll for the real window.
  $sw=[System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt 10000 -and $hwnd -eq $z) {
    Start-Sleep -m 500
    $fp=Get-Process -Name $procName -EA SilentlyContinue | select -Last 1
    if ($fp) { $h=$N::FirstWindow([IntPtr]$fp.Id); if ($h -ne $z) { $hwnd=[int64]$h } }
  }
}
if ($hwnd -ne $z) {
  # SW_SHOWNOACTIVATE=4: restore from minimized without activating. Call
  # twice - the first ShowWindow on a window launched with
  # STARTF_USESHOWWINDOW is overridden by the startup show state.
  $N::ShowWindow([IntPtr]$hwnd,4) > $null
  $N::ShowWindow([IntPtr]$hwnd,4) > $null
  Start-Sleep -m 250
  RestoreFg $prevFg $hwnd
}
}
OK $id @{pid=$p.Id;hwnd=[int64]$hwnd}
}
}
'focus-app' {
$name=$req.name
if ($name -notmatch '^[A-Za-z0-9._+-]+(?: [A-Za-z0-9._+-]+)*$') { OE $id 'SERVER_ERROR' 'Bad app name' }
else {
$procName=$name -replace $rx,''
$procs=@(Get-Process -Name $procName -EA SilentlyContinue)
if ($procs.Count -eq 0) {
# Friendly name (same resolution as launch-app): a shortcut's stem is a
# display name, the process is named after its target.
$stem=[System.IO.Path]::GetFileNameWithoutExtension($name)
foreach ($root in @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs","$env:ProgramData\Microsoft\Windows\Start Menu\Programs","$env:USERPROFILE\Desktop","$env:PUBLIC\Desktop")) {
if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
$hit=Get-ChildItem -LiteralPath $root -Recurse -Filter "$stem.lnk" -EA SilentlyContinue | Select-Object -First 1
if ($hit) {
try { $ws=New-Object -ComObject WScript.Shell; $tp=$ws.CreateShortcut($hit.FullName).TargetPath; if ($tp) { $procName=[System.IO.Path]::GetFileNameWithoutExtension($tp) } } catch {}
break
}
}
$procs=@(Get-Process -Name $procName -EA SilentlyContinue)
}
if ($procs.Count -eq 0) { OE $id 'TARGET_NOT_FOUND' "Not found: $name" }
else {
$p=$procs[0]; $hwnd=WaitHwnd $p 10000
if ($hwnd -ne $z) {
$N::SetForegroundWindow($hwnd) > $null
$fg=$N::GetForegroundWindow()
if ($fg -ne $hwnd) {
$fgPid=0; $fgTid=$N::GetWindowThreadProcessId($fg,[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($hwnd) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
}
}
# Explicit user-requested focus: no restore is attempted, so report the
# steal honestly instead of leaving the aggregate metrics blind.
OK $id @{hwnd=[int64]$hwnd;title=(Ttl $hwnd);focusStolen=$true;foregroundRestored=$false}
}
}
}
'close-app' {
$procName=$req.name -replace $rx,''
taskkill /f /im "$procName.exe" >$null 2>$null
OK $id @{closed=$true}
}
'click-point' {
if ($null -eq $req.x -or $null -eq $req.y) { OE $id 'SERVER_ERROR' 'x and y required' }
else {
$hwnd=HW $req.hwnd
if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
if ($hwnd -eq $z) { OE $id 'SERVER_ERROR' 'No target window for click-point' }
elseif (UipiBlocked $hwnd) { OE $id 'UIPI_BLOCKED' 'Target window is elevated; input injection blocked by UIPI from this process' }
else {
# Coordinate input is a declared focus/physical-fallback route (focus
# policy v1), even though PostClick delivers it background via PostMessage
# with WS_EX_NOACTIVATE and hands the foreground back if a host self-activates.
$pcPrev=$N::GetForegroundWindow()
$keepFg=($req.keepForeground -eq $true)
$restoreTo=[int64]$req.restoreTo
$th=$req.userActiveMs; if ($null -eq $th -or $th -lt 0) { $th=3000 }
if ($keepFg) {
$act=Activate $hwnd $th $req.force $req.userActiveWaitMs
if ($act -eq 'USER_ACTIVE') { OE $id 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
if ($act -ne 'OK') { OE $id 'FOCUS_BLOCKED' 'Could not foreground target window'; break }
}
elseif ((GuardInput $th $req.force $req.userActiveWaitMs) -eq 'USER_ACTIVE') { OE $id 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
PostClick $hwnd $req.x $req.y 1 ($keepFg -or $restoreTo -ne 0) > $null
$pcRes=@{clicked=$true;mechanism='postmessage:click';focusStolen=$true}
if ($keepFg) { $pcRes.foregroundRetained=$true; $pcRes.foregroundBefore=[int64]$pcPrev }
else {
if ($restoreTo -ne 0) { RestoreFg ([IntPtr]$restoreTo) $hwnd; $pcRestored=($N::GetForegroundWindow() -eq [IntPtr]$restoreTo) }
else { $pcRestored=($pcPrev -ne $z -and $pcPrev -ne $hwnd -and $N::GetForegroundWindow() -eq $pcPrev) }
$pcRes.foregroundRestored=$pcRestored
}
OK $id $pcRes
}
}
}
'double-click' {
if ($null -eq $req.x -or $null -eq $req.y) { OE $id 'SERVER_ERROR' 'x and y required' }
else {
$hwnd=HW $req.hwnd
if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
if ($hwnd -eq $z) { OE $id 'SERVER_ERROR' 'No target window for double-click' }
elseif (UipiBlocked $hwnd) { OE $id 'UIPI_BLOCKED' 'Target window is elevated; input injection blocked by UIPI from this process' }
else {
# Coordinate double-click: same PostMessage/NOACTIVATE + restore evidence as click-point.
$pcPrev=$N::GetForegroundWindow()
$keepFg=($req.keepForeground -eq $true)
$restoreTo=[int64]$req.restoreTo
$th=$req.userActiveMs; if ($null -eq $th -or $th -lt 0) { $th=3000 }
if ($keepFg) {
$act=Activate $hwnd $th $req.force $req.userActiveWaitMs
if ($act -eq 'USER_ACTIVE') { OE $id 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
if ($act -ne 'OK') { OE $id 'FOCUS_BLOCKED' 'Could not foreground target window'; break }
}
elseif ((GuardInput $th $req.force $req.userActiveWaitMs) -eq 'USER_ACTIVE') { OE $id 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
PostClick $hwnd $req.x $req.y 2 ($keepFg -or $restoreTo -ne 0) > $null
$pcRes=@{clicked=$true;mechanism='postmessage:click';focusStolen=$true}
if ($keepFg) { $pcRes.foregroundRetained=$true; $pcRes.foregroundBefore=[int64]$pcPrev }
else {
if ($restoreTo -ne 0) { RestoreFg ([IntPtr]$restoreTo) $hwnd; $pcRestored=($N::GetForegroundWindow() -eq [IntPtr]$restoreTo) }
else { $pcRestored=($pcPrev -ne $z -and $pcPrev -ne $hwnd -and $N::GetForegroundWindow() -eq $pcPrev) }
$pcRes.foregroundRestored=$pcRestored
}
OK $id $pcRes
}
}
}
'drag' {
if ($null -eq $req.fromX -or $null -eq $req.fromY -or $null -eq $req.toX -or $null -eq $req.toY) { OE $id 'SERVER_ERROR' 'fromX, fromY, toX and toY required' }
else {
$hwnd=HW $req.hwnd
if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
if ($hwnd -eq $z) { OE $id 'SERVER_ERROR' 'No target window for drag' }
elseif (UipiBlocked $hwnd) { OE $id 'UIPI_BLOCKED' 'Target window is elevated; input injection blocked by UIPI from this process' }
else {
# Coordinate input is a declared focus/physical-fallback route, but the
# PostMessage drag itself never activates the window (WS_EX_NOACTIVATE hold)
# and hands the foreground back if a host self-activates anyway.
$pcPrev=$N::GetForegroundWindow()
$keepFg=($req.keepForeground -eq $true)
$restoreTo=[int64]$req.restoreTo
$th=$req.userActiveMs; if ($null -eq $th -or $th -lt 0) { $th=3000 }
if ($keepFg) {
$act=Activate $hwnd $th $req.force $req.userActiveWaitMs
if ($act -eq 'USER_ACTIVE') { OE $id 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
if ($act -ne 'OK') { OE $id 'FOCUS_BLOCKED' 'Could not foreground target window'; break }
}
elseif ((GuardInput $th $req.force $req.userActiveWaitMs) -eq 'USER_ACTIVE') { OE $id 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
PostDrag $hwnd $req.fromX $req.fromY $req.toX $req.toY ($keepFg -or $restoreTo -ne 0) > $null
$drRes=@{dragged=$true;mechanism='postmessage:drag';focusStolen=$false}
if ($keepFg) { $drRes.foregroundRetained=$true; $drRes.foregroundBefore=[int64]$pcPrev }
else {
if ($restoreTo -ne 0) { RestoreFg ([IntPtr]$restoreTo) $hwnd; $drRes.foregroundRestored=($N::GetForegroundWindow() -eq [IntPtr]$restoreTo) }
else { $drRes.foregroundRestored=($pcPrev -ne $z -and $pcPrev -ne $hwnd -and $N::GetForegroundWindow() -eq $pcPrev) }
}
OK $id $drRes
}
}
}
'restore-foreground' {
$hwnd=HW $req.hwnd
if ($hwnd -eq $z -or $N::GetAncestor($hwnd,2) -eq $z) { OK $id @{restored=$false} }
else {
$N::SetForegroundWindow($hwnd) > $null
if ($N::GetForegroundWindow() -ne $hwnd) {
$fgPid=0; $fgTid=$N::GetWindowThreadProcessId($N::GetForegroundWindow(),[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($hwnd) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
}
OK $id @{restored=($N::GetForegroundWindow() -eq $hwnd)}
}
}
'quit' { OK $id @{bye=$true}; exit 0 }
default { OE $id 'UNKNOWN_COMMAND' "Unknown cmd: $($req.cmd)" }
}
} catch { OE $id 'SERVER_ERROR' $_.Exception.Message }
}
`.trim() + '\n'
  );
}

/**
 * Materialize the server script as UTF-8 **with BOM**. PS 5.1 reads
 * BOM-less UTF-8 as the ANSI code page, which garbles non-ASCII content on
 * CJK systems; the BOM forces UTF-8 parsing.
 *
 * `filePath` must be writable by the current process — WSL callers should
 * pass the /mnt/... equivalent of the Windows path.
 */
export function writeUiaServerScript(
  filePath: string,
  script: string = buildWinUiaServerScript(),
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(script, 'utf8')]),
  );
}

// ---------------------------------------------------------------------------
// Stateless one-shot script (SSH win32 branch)
// ---------------------------------------------------------------------------
//
// The SSH win32 branch cannot keep a resident helper process on the remote
// host, so it reuses the same UIA template body in *stateless* form: every
// action spawns powershell.exe once (after a small file-materialization
// step), executes exactly ONE command and prints a single JSON line
// `{"ok":true,"result":...}` / `{"ok":false,"error":{"code","message"}}`
// before exiting. There is no handshake marker, no command loop and no
// element cache — elementIds (`win-{hwnd}:{gen}:{index}`) are resolved by
// re-walking the tree from the root element by DFS index (same semantics as
// the Linux AT-SPI path), returning ELEMENT_STALE_TREE when the index no
// longer resolves.
//
// Execution has two shapes:
//   1. stdin (the SSH path, one round trip): `buildWinUiaOnceStdinCommand()`
//      starts powershell.exe and feeds the script through stdin, so the
//      ~40KB script never has to fit on a command line. This is what
//      ssh-actions-win32 uses; its actions are tagged `ssh:win32:oneshot`.
//   2. two-stage file materialization (kept for diagnostics and for
//      transports without stdin support):
//      a. `buildWinUiaOnceWriteCommands()` — materialize the (pure ASCII)
//         script at `$env:TEMP\ohmyagent\win-uia-once.ps1`. The body is
//         base64-encoded and written in chunks, because the remote OpenSSH
//         shell (cmd.exe) truncates command lines at ~8191 chars and a
//         `-EncodedCommand` base64 (UTF-16LE, 2x) of an 8-12KB script would
//         blow that limit.
//      b. `buildWinUiaOnceRunCommand()` — execute the file via `-File`.
//      The fixed path makes repeated actions cheap (no discovery needed).

/** Commands supported by the one-shot script. */
export const WIN_UIA_ONCE_COMMANDS = [
  'get-app-state',
  'click-element',
  'type-text',
  'press-key',
  'scroll',
  'click-point',
  'double-click',
  'drag',
  'restore-foreground',
] as const;
export type WinUiaOnceCommand = (typeof WIN_UIA_ONCE_COMMANDS)[number];

/** Payload for a one-shot UIA command. */
export interface WinUiaOncePayload {
  /** Decimal window handle (may be negative on 64-bit); 0/absent = foreground window. */
  hwnd?: number | string;
  /** `win-{hwnd}:{gen}:{index}` element id (DFS index into the kept tree). */
  elementId?: string;
  /** Mouse clicks for click-element (2 = double-click at the element center). */
  clickCount?: number;
  /** Identity evidence used to rebind a stale element id (B2). */
  locator?: ElementLocator;
  /** Text to set on the target element (type-text). */
  text?: string;
  /** Key name for press-key (see the Vk() table). */
  key?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  /** 0 = never reject the SendKeys fallback; >0 enables the guard (it counts
   *  input events over a 1s window and rejects at >2/s - a human at the keys,
   *  not a wireless idle poke). */
  userActiveMs?: number;
  /** Bounded wait (ms) for the user to go idle before a foreground input;
   *  0 = check once and refuse when active. Default 2000. */
  userActiveWaitMs?: number;
  /** Approval-gated override: skip the user-activity refusal (never the
   *  focus_steal declaration or the foreground restore). */
  force?: boolean;
  /** Foreground fallback is policy-approved (declared focus_steal effect). */
  focusSteal?: boolean;
  /** Keep the target in front for the next action instead of handing it back. */
  keepForeground?: boolean;
  /** Window to hand the foreground back to (a previous keepForeground action). */
  restoreTo?: number;
  x?: number;
  y?: number;
  /** Drag start point (screen coordinates); required by the drag command. */
  fromX?: number;
  fromY?: number;
  /** Drag end point (screen coordinates); required by the drag command. */
  toX?: number;
  toY?: number;
  depth?: number;
  maxElements?: number;
  screenshot?: boolean;
}

/** Fixed path (PS expression, expanded on the remote host) of the one-shot script. */
export const UIA_ONCE_SCRIPT_PATH = '$env:TEMP\\ohmyagent\\win-uia-once.ps1';

/** Base64 chunk size per write command — leaves ample headroom under the
 *  cmd.exe ~8191-char command-line limit. */
const UIA_ONCE_WRITE_CHUNK = 6000;

/**
 * Stage-1 commands that materialize `script` on the remote Windows host at
 * `$env:TEMP\ohmyagent\win-uia-once.ps1`. The (pure ASCII) body is
 * base64-encoded so it survives the cmd.exe → powershell.exe boundary, and
 * written in chunks: the first command overwrites with a UTF-8 BOM, later
 * chunks append (the BOM stays in place). Each command line stays far below
 * the cmd.exe limit regardless of the script size.
 */
export function buildWinUiaOnceWriteCommands(script: string): string[] {
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  const commands: string[] = [];
  for (let i = 0; i < b64.length; i += UIA_ONCE_WRITE_CHUNK) {
    const chunk = b64.slice(i, i + UIA_ONCE_WRITE_CHUNK);
    if (i === 0) {
      commands.push(
        `powershell.exe -NoProfile -NonInteractive -Command "New-Item -ItemType Directory -Force (($env:TEMP)+'\\ohmyagent') | Out-Null; [System.IO.File]::WriteAllText(($env:TEMP)+'\\ohmyagent\\win-uia-once.ps1',[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${chunk}')),[System.Text.UTF8Encoding]::new($true))"`,
      );
    } else {
      commands.push(
        `powershell.exe -NoProfile -NonInteractive -Command "[System.IO.File]::AppendAllText(($env:TEMP)+'\\ohmyagent\\win-uia-once.ps1',[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${chunk}')))"`,
      );
    }
  }
  return commands;
}

/** Stage-2 command: run the materialized one-shot script and print its single JSON line. */
export function buildWinUiaOnceRunCommand(): string {
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& (($env:TEMP)+'\\ohmyagent\\win-uia-once.ps1')"`;
}

/**
 * Single-round-trip command: read the whole script from stdin and execute
 * it. The command line stays short, so the script size is unbounded by the
 * remote shell's line limit. The script is generated by this module (ASCII,
 * payload sanitized), so Invoke-Expression adds no injection surface.
 */
export function buildWinUiaOnceStdinCommand(): string {
  return (
    `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command ` +
    `"$s=[Console]::In.ReadToEnd(); Invoke-Expression $s"`
  );
}

/**
 * Generate the stateless one-shot PowerShell script for a single UIA
 * command. Same encoding rules as the resident server template (pure ASCII,
 * UTF-8 console encodings, protocol output only via [Console]::Out).
 *
 * The payload is embedded as a hashtable literal — every value is
 * validated/sanitized by this function (numbers only for hwnd/coords,
 * base64 for text), so the script is injection-safe.
 */
export function buildWinUiaOnceScript(
  cmd: WinUiaOnceCommand,
  payload: WinUiaOncePayload = {},
  options: WinUiaScriptOptions = {},
): string {
  if (!(WIN_UIA_ONCE_COMMANDS as readonly string[]).includes(cmd)) {
    throw new Error(`Unsupported win-uia once command: '${cmd}'`);
  }
  const connectTimeoutMs = normalizeTimeout(options.connectTimeoutMs, UIA_CONNECT_TIMEOUT_MS);
  const transactionTimeoutMs = normalizeTimeout(
    options.transactionTimeoutMs,
    UIA_TRANSACTION_TIMEOUT_MS,
  );
  const reqLiteral = buildOnceRequestLiteral(cmd, payload);
  return `${WIN_UIA_ONCE_CORE}
[CuaUia]::EnableDpi()
[CuaUia]::SetTimeouts(${connectTimeoutMs}, ${transactionTimeoutMs})
$MaxD=20; $MaxE=300
$R=${reqLiteral}
try {
switch ($R.cmd) {
${WIN_UIA_ONCE_BRANCHES[cmd]}
default { OE 'UNKNOWN_COMMAND' ("Unknown cmd: " + $R.cmd) }
}
} catch { OE 'SERVER_ERROR' $_.Exception.Message }
`;
}

/** Build the `$R=@{...}` payload literal (all values sanitized). */
function buildOnceRequestLiteral(cmd: WinUiaOnceCommand, payload: WinUiaOncePayload): string {
  const num = (name: string, value: unknown): string => {
    if (value === undefined) return `${name}=0`;
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      throw new Error(`Invalid win-uia once payload ${name}: '${String(value)}'`);
    }
    return `${name}=${n}`;
  };
  const word = (name: string, value: unknown, re: RegExp): string => {
    if (value === undefined) return `${name}=''`;
    const s = String(value);
    if (!re.test(s)) throw new Error(`Invalid win-uia once payload ${name}: '${s}'`);
    return `${name}='${s}'`;
  };
  const parts: string[] = [`cmd='${cmd}'`];
  const hwnd = payload.hwnd ?? 0;
  parts.push(num('hwnd', hwnd));
  if (payload.elementId !== undefined) {
    if (!/^win--?\d+:\d+:\d+$/.test(payload.elementId)) {
      throw new Error(`Invalid win-uia elementId: '${payload.elementId}'`);
    }
    parts.push(`elementId='${payload.elementId}'`);
  }
  if (payload.locator !== undefined) {
    // JSON is safe by construction; base64 keeps it out of the PowerShell
    // single-quoted literal grammar entirely.
    parts.push(
      `locatorB64='${Buffer.from(JSON.stringify(payload.locator), 'utf8').toString('base64')}'`,
    );
  }
  if (payload.text !== undefined) {
    parts.push(`textB64='${Buffer.from(payload.text, 'utf8').toString('base64')}'`);
  }
  if (payload.key !== undefined) {
    parts.push(word('key', payload.key, /^[A-Za-z0-9_.]+$/));
  }
  if (payload.direction !== undefined) {
    if (!['up', 'down', 'left', 'right'].includes(payload.direction)) {
      throw new Error(`Invalid win-uia direction: '${payload.direction}'`);
    }
    parts.push(`direction='${payload.direction}'`);
  }
  if (payload.amount !== undefined) parts.push(num('amount', payload.amount));
  // Only emitted when explicitly provided - num() would force `=0` on
  // undefined and silently disable the user-activity guard.
  if (payload.userActiveMs !== undefined) parts.push(num('userActiveMs', payload.userActiveMs));
  if (payload.userActiveWaitMs !== undefined)
    parts.push(num('userActiveWaitMs', payload.userActiveWaitMs));
  if (payload.force !== undefined) parts.push(`force=${payload.force ? '$true' : '$false'}`);
  if (payload.focusSteal !== undefined)
    parts.push(`focusSteal=${payload.focusSteal ? '$true' : '$false'}`);
  if (payload.keepForeground !== undefined)
    parts.push(`keepForeground=${payload.keepForeground ? '$true' : '$false'}`);
  if (payload.restoreTo !== undefined) parts.push(num('restoreTo', payload.restoreTo));
  if (payload.x !== undefined) parts.push(num('x', payload.x));
  if (payload.y !== undefined) parts.push(num('y', payload.y));
  if (payload.fromX !== undefined) parts.push(num('fromX', payload.fromX));
  if (payload.fromY !== undefined) parts.push(num('fromY', payload.fromY));
  if (payload.toX !== undefined) parts.push(num('toX', payload.toX));
  if (payload.toY !== undefined) parts.push(num('toY', payload.toY));
  if (payload.depth !== undefined) parts.push(num('depth', payload.depth));
  if (payload.maxElements !== undefined) parts.push(num('maxElements', payload.maxElements));
  parts.push(`screenshot=${payload.screenshot ? '$true' : '$false'}`);
  return `@{${parts.join(';')}}`;
}

// ---------------------------------------------------------------------------
// One-shot template body
// ---------------------------------------------------------------------------

/**
 * Common preamble + helpers for the one-shot script: console encodings,
 * Add-Type (UIA + native Win32), pattern variables, element walking /
 * DFS-index location and the small OJ/OE/OK protocol helpers. Mirrors the
 * resident server template's helpers (no handshake, no loop, no cache).
 */
const WIN_UIA_ONCE_CORE = String.raw`
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition 'using System;using System.Collections;using System.Collections.Generic;using System.Runtime.InteropServices;using System.Text; ${UIA_RAW_INTEROP}'
Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;using System.Text;
public struct CuaRect { public int L; public int T; public int R; public int B; }
public struct CuaPoint { public int X; public int Y; }
public class CuaNative {
[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr h,StringBuilder t,int c);
[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out CuaRect r);
[DllImport("user32.dll")]public static extern bool PrintWindow(IntPtr h,IntPtr hdc,uint f);
[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);
[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern IntPtr SendMessage(IntPtr h,uint m,IntPtr w,[MarshalAs(UnmanagedType.LPWStr)]string l);
[DllImport("user32.dll")]public static extern bool EnumWindows(EnumWindowsProc cb,IntPtr l);
[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")]public static extern void keybd_event(byte vk,byte scan,uint flags,UIntPtr extra);
[DllImport("kernel32.dll")]public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")]public static extern bool AttachThreadInput(uint a,uint b,bool f);
[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);
public delegate bool EnumWindowsProc(IntPtr h,IntPtr l);
public static IntPtr FirstWindow(IntPtr pid){IntPtr f=IntPtr.Zero;long best=0;EnumWindows(delegate(IntPtr h,IntPtr l){uint p;GetWindowThreadProcessId(h,out p);if(p==(uint)(int)pid&&IsWindowVisible(h)){CuaRect r=new CuaRect();GetWindowRect(h,out r);long a=(long)(r.R-r.L)*(r.B-r.T);if(a>best){best=a;f=h;}}return true;},IntPtr.Zero);return f;}
[DllImport("user32.dll")]public static extern bool EnableWindow(IntPtr h,bool e);
[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetClassName(IntPtr h,StringBuilder c,int n);
[DllImport("user32.dll")]public static extern IntPtr GetAncestor(IntPtr h,uint f);
[DllImport("user32.dll",EntryPoint="GetWindowLongPtrW")]public static extern int GetWindowLongPtr(IntPtr h,int i);
[DllImport("user32.dll",EntryPoint="SetWindowLongPtrW")]public static extern int SetWindowLongPtr(IntPtr h,int i,int v);
[DllImport("user32.dll",EntryPoint="GetClassLongPtrW")]public static extern int GetClassLongPtr(IntPtr h,int i);
[DllImport("user32.dll")]public static extern IntPtr ChildWindowFromPointEx(IntPtr h,CuaPoint p,uint f);
[DllImport("user32.dll")]public static extern bool ClientToScreen(IntPtr h,ref CuaPoint p);
[DllImport("user32.dll")]public static extern bool ScreenToClient(IntPtr h,ref CuaPoint p);
[DllImport("user32.dll")]public static extern bool IsChild(IntPtr p,IntPtr c);
[DllImport("kernel32.dll")]public static extern IntPtr OpenProcess(uint a,bool i,uint p);
[DllImport("kernel32.dll")]public static extern bool CloseHandle(IntPtr h);
[DllImport("advapi32.dll")]public static extern bool OpenProcessToken(IntPtr h,uint a,out IntPtr t);
[DllImport("advapi32.dll")]public static extern bool GetTokenInformation(IntPtr t,uint c,byte[] b,uint n,out uint r);
public static int GetIntegrityLevel(int pid){IntPtr h=OpenProcess(0x1000,false,(uint)pid);if(h==IntPtr.Zero){return 0;}IntPtr t;if(!OpenProcessToken(h,0x0008,out t)){CloseHandle(h);return 0;}byte[] b=new byte[64];uint n=0;bool ok=GetTokenInformation(t,25,b,(uint)b.Length,out n);CloseHandle(t);CloseHandle(h);if(!ok||n<12){return 0;}int c=b[1];if(c<1){return 0;}int off=8+(c-1)*4;if(off+4>b.Length){return 0;}return System.BitConverter.ToInt32(b,off);}
[DllImport("user32.dll")]public static extern IntPtr OpenInputDesktop(uint f,bool i,uint a);
[DllImport("user32.dll")]public static extern bool CloseDesktop(IntPtr h);
[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern bool GetUserObjectInformation(IntPtr h,int i,System.Text.StringBuilder p,int n,out int need);
public static bool SessionLocked(){try{foreach(var p in System.Diagnostics.Process.GetProcessesByName("LogonUI")){try{if(p.SessionId==System.Diagnostics.Process.GetCurrentProcess().SessionId){return true;}}finally{p.Dispose();}}}catch{}IntPtr h=OpenInputDesktop(0,false,0x0001);if(h==IntPtr.Zero){return false;}try{var sb=new System.Text.StringBuilder(256);int need=0;if(!GetUserObjectInformation(h,2,sb,256,out need)){return false;}return !string.Equals(sb.ToString(),"Default",System.StringComparison.OrdinalIgnoreCase);}finally{CloseDesktop(h);}}
public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")]public static extern bool GetLastInputInfo(ref LASTINPUTINFO li);
[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);
}'
$z=[IntPtr]::Zero
$N=[CuaNative]
$C=[Console]
function FH($h) { [CuaUia]::FromHandle($h) }
$png=[System.Drawing.Imaging.ImageFormat]::Png
$cm=@{button='INV';hyperlink='INV';textbox='FOC';listitem='SEL';dataitem='SEL';tabitem='SEL';radiobutton='SEL';checkbox='TOG';combobox='EXP';treeitem='EXP';slider='RNG';scrollbar='RNG';document='FOC';menuitem='EXP';menubar='EXP'}
function OJ($o) { $C::Out.WriteLine(($o|ConvertTo-Json -Compress -Depth 5)) }
function OE($code,$msg,$extra) { $e=@{code=$code;message=$msg}; if ($null -ne $extra) { foreach ($k in $extra.Keys) { $e[$k]=$extra[$k] } }; OJ @{ok=$false;error=$e} }
function OK($r) { OJ @{ok=$true;result=$r} }
function Ttl($h) { $sb=[System.Text.StringBuilder]::new(512); $N::GetWindowText($h,$sb,512) > $null; $sb.ToString() }
function Rct($h) { $r=New-Object CuaRect; $N::GetWindowRect($h,[ref]$r) > $null; @{x=[int]$r.L;y=[int]$r.T;width=[int]($r.R-$r.L);height=[int]($r.B-$r.T)} }
function Scr { [System.Windows.Forms.SystemInformation]::VirtualScreen }
function Dsp { $b=Scr; @{x=[int]$b.X;y=[int]$b.Y;width=[int]$b.Width;height=[int]$b.Height} }
function Gr($b) { [System.Drawing.Graphics]::FromImage($b) }
function SM($h,$t) {
  $c=ClassName $h
  if ($c -like 'Scintilla*') { return [CuaUia]::ScintillaSetText($h,$t) }
  $N::SendMessage($h,0x000C,$z,$t) -ne $z
}
function HW($h) { if ($h -and [int64]$h -ne 0) { return [IntPtr][int64]$h }; $z }
function ClassName($h) { $sb=[System.Text.StringBuilder]::new(256); $n=$N::GetClassName($h,$sb,256); if ($n -gt 0) { $sb.ToString() } else { '' } }
function SelfActHost($h) {
  if ([int64]$h -eq 0) { return $false }
  $c=ClassName $h
  switch ($c) {
    'ApplicationFrameWindow' { return $true }
    'WinUIDesktopWin32WindowClass' { return $true }
    'Windows.UI.Core.CoreWindow' { return $true }
    'Microsoft.UI.Content.DesktopChildSiteBridge' { return $true }
  }
  if ($c.StartsWith('Chrome_WidgetWin_') -or $c.StartsWith('CefBrowser')) { return $true }
  $pt=0; $N::GetWindowThreadProcessId($h,[ref]$pt) > $null
  if ($pt -ne 0) {
    $pn=(Get-Process -Id $pt -EA SilentlyContinue).ProcessName
    if ($pn) { $l=$pn.ToLowerInvariant(); if ($l -in @('notepad','calculatorapp','calc','applicationframehost','photos','systemsettings')) { return $true } }
  }
  return $false
}
# Foreground-steal bypass: UWP/XAML/WinUI and Chromium/Electron hosts call
# SetForegroundWindow(self) while handling UIA pattern calls. Disabling the
# top-level window for the duration suppresses the steal (UIA delivery uses
# the kernel accessibility channel, not the input queue EnableWindow gates).
function Shield($h,$body) {
  if (-not (SelfActHost $h)) { return (& $body) }
  $root=$N::GetAncestor($h,2); if ([int64]$root -eq 0) { $root=$h }
  $N::EnableWindow($root,$false) > $null
  try { return (& $body) } finally { $N::EnableWindow($root,$true) > $null }
}
# UIPI: PostMessage/SendMessage of input-class messages from a lower-
# integrity process to a higher-integrity window is silently dropped while
# the call still returns TRUE. Detect it before posting.
function UipiBlocked($h) {
  if ([int64]$h -eq 0) { return $false }
  $pt=0; $N::GetWindowThreadProcessId($h,[ref]$pt) > $null
  if ($pt -eq 0) { return $false }
  $m=[CuaNative]::GetIntegrityLevel([int]$PID); $t=[CuaNative]::GetIntegrityLevel([int]$pt)
  return ($m -gt 0 -and $t -gt $m)
}
# Tick count of the last input this script injected. Injected key events
# refresh GetLastInputInfo exactly like the user's input, so the activity
# guard excludes that window instead of making a chain block on itself.
$script:LastInjectTick=0
function MarkInject { $script:LastInjectTick=[Environment]::TickCount }
# Count input events over $ms - a wireless idle poke (~1 per 2s) resets
# recency with no human at the keys; frequency, not recency, decides.
# An event whose age matches the time since our own injection (within 500ms)
# is not user activity.
function InputEventsIn($ms,$injectTick) {
  # LASTINPUTINFO nests in the Add-Type class; PS 5.1 needs the 'CuaNative+...' string form and cbSize fixed at 8 (two uint).
  $li=New-Object 'CuaNative+LASTINPUTINFO'; $li.cbSize=8
  $N::GetLastInputInfo([ref]$li) > $null; $last=$li.dwTime; $inputCount=0
  $sw=[Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $ms) {
    Start-Sleep -m 50
    $N::GetLastInputInfo([ref]$li) > $null
    if ($li.dwTime -ne $last) {
      $last=$li.dwTime
      if ($injectTick -le 0) { $inputCount++ }
      else {
        $now=[Environment]::TickCount
        $age=($now - $last) -band 0xFFFFFFFF
        $since=($now - $injectTick) -band 0xFFFFFFFF
        if ([Math]::Abs([int64]$age - [int64]$since) -gt 500) { $inputCount++ }
      }
    }
  }
  return $inputCount
}
# Bounded wait for the user to stop typing before a foreground/physical input:
# transient activity (a key just pressed) should not fail an otherwise valid
# action, but a busy user must still be respected. Returns $true when idle.
function WaitUserIdle($maxWaitMs) {
  if ((InputEventsIn 1000 $script:LastInjectTick) -le 2) { return $true }
  $waited=0
  while ($waited -lt $maxWaitMs) {
    Start-Sleep -m 200; $waited+=200
    if ((InputEventsIn 1000 $script:LastInjectTick) -le 2) { return $true }
  }
  return $false
}
# Return the foreground to the window that held it before an agent-initiated
# activation. Only restores when the current foreground is exactly the window
# we activated - a third window means the user/OS switched, never yank it.
function RestoreFg($prev,$tgt) {
  if ([int64]$prev -eq 0 -or $prev -eq $tgt) { return }
  if ($N::GetForegroundWindow() -ne $tgt) { return }
  $fgPid=0; $fgTid=$N::GetWindowThreadProcessId($prev,[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
  if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($prev) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
}
# Foreground a target for an explicit keep-foreground chain: the same guarded
# SetForegroundWindow + AttachThreadInput sequence as the press-key fallback.
# Returns OK, USER_ACTIVE or BLOCKED so the caller can report the right error.
function Activate($hwnd,$th,$force,$waitMs) {
  if ([CuaNative]::SessionLocked()) { return 'LOCKED' }
  if ($N::GetForegroundWindow() -eq $hwnd) { return 'OK' }
  if ($null -eq $waitMs -or $waitMs -lt 0) { $waitMs=2000 }
  if ($th -gt 0 -and $force -ne $true -and -not (WaitUserIdle $waitMs)) { return 'USER_ACTIVE' }
  $N::SetForegroundWindow($hwnd) > $null
  $fg=$N::GetForegroundWindow()
  if ($fg -ne $hwnd) {
    $fgPid=0; $fgTid=$N::GetWindowThreadProcessId($fg,[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
    if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($hwnd) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
  }
  if ($N::GetForegroundWindow() -ne $hwnd) {
    # Foreground lock: a synthetic ALT tap makes the system treat this process
    # as the last input source, which allows the next SetForegroundWindow.
    MarkInject; $N::keybd_event(0x12,0,0,[UIntPtr]::Zero); $N::keybd_event(0x12,0,2,[UIntPtr]::Zero)
    Start-Sleep -m 50
    $N::SetForegroundWindow($hwnd) > $null
  }
  if ($N::GetForegroundWindow() -ne $hwnd) { return 'BLOCKED' }
  return 'OK'
}
# User-activity gate for an injecting path that needs no foreground swap
# (PostMessage coordinate bursts): same threshold/wait/force semantics as
# Activate's guard, but it never touches the foreground. userActiveMs 0
# disables it and force skips the wait. PostMessage does not refresh
# GetLastInputInfo (measured: only real or queued-input injection does), so
# gating a PostMessage burst can never trip over that burst itself.
function GuardInput($th,$force,$waitMs) {
  if ($force -eq $true) { return 'OK' }
  if ($null -eq $th -or $th -lt 0) { $th=3000 }
  if ($th -le 0) { return 'OK' }
  if ($null -eq $waitMs -or $waitMs -lt 0) { $waitMs=2000 }
  if (WaitUserIdle $waitMs) { return 'OK' }
  return 'USER_ACTIVE'
}
# Screen point -> lParam (client coordinates of $h) for WM_MOUSE messages.
function MakeLParam($h,$x,$y) {
  $p=New-Object CuaPoint; $p.X=[int]$x; $p.Y=[int]$y
  $N::ScreenToClient($h,[ref]$p) > $null
  return [IntPtr][int64](((($p.Y -band 0xffff) -shl 16) -bor ($p.X -band 0xffff)))
}
# Deepest child window under a screen point, so a PostMessage burst targets
# the control instead of the top-level frame (which would activate itself).
function DeepChild($hwnd,$x,$y) {
  $cur=$hwnd
  for ($i=0; $i -lt 16; $i++) {
    $p=New-Object CuaPoint; $p.X=[int]$x; $p.Y=[int]$y
    $N::ScreenToClient($cur,[ref]$p) > $null
    $child=$N::ChildWindowFromPointEx($cur,$p,7)
    if ([int64]$child -eq 0 -or $child -eq $cur) { break }
    if (-not $N::IsChild($hwnd,$child)) { break }
    $cur=$child
  }
  return $cur
}
# Background coordinate click via PostMessage: walk to the deepest child at
# the point (so the top-level frame does not activate itself), hold
# WS_EX_NOACTIVATE on the root for the burst, then restore the previous
# foreground window if the target stole it anyway.
function PostClick($hwnd,$x,$y,$count,$noRestore) {
  $cur=DeepChild $hwnd $x $y
  $root=$N::GetAncestor($hwnd,2); if ([int64]$root -eq 0) { $root=$hwnd }
  $exStyle=[int]$N::GetWindowLongPtr($root,-20)
  $noAct=0x08000000
  $armed=(($exStyle -band $noAct) -eq 0)
  if ($armed) { $N::SetWindowLongPtr($root,-20,($exStyle -bor $noAct)) > $null }
  $prevFg=$N::GetForegroundWindow()
  $lparam=MakeLParam $cur $x $y
  $dbl=((($N::GetClassLongPtr($cur,-26) -band 0x8) -ne 0))
  for ($i=0; $i -lt $count; $i++) {
    $down=0x0201; $up=0x0202
    if ($i -ge 1 -and $dbl) { $down=0x0203 }
    $N::PostMessage($cur,0x0200,[IntPtr]::Zero,$lparam) > $null
    $N::PostMessage($cur,$down,[IntPtr]1,$lparam) > $null
    Start-Sleep -m 30
    $N::PostMessage($cur,$up,[IntPtr]::Zero,$lparam) > $null
    Start-Sleep -m 30
  }
  if ($armed) { $N::SetWindowLongPtr($root,-20,$exStyle) > $null }
  if (-not $noRestore) { RestoreFg $prevFg $root }
  return $true
}
# Background drag via PostMessage: same deepest-child targeting and
# WS_EX_NOACTIVATE hold as PostClick, but the burst is WM_LBUTTONDOWN at the
# start, interpolated WM_MOUSEMOVE steps (MK_LBUTTON held) and WM_LBUTTONUP at
# the end. No window is activated; a host that self-activates is handed back.
function PostDrag($hwnd,$fx,$fy,$tx,$ty,$noRestore) {
  $cur=DeepChild $hwnd $fx $fy
  $root=$N::GetAncestor($hwnd,2); if ([int64]$root -eq 0) { $root=$hwnd }
  $exStyle=[int]$N::GetWindowLongPtr($root,-20)
  $noAct=0x08000000
  $armed=(($exStyle -band $noAct) -eq 0)
  if ($armed) { $N::SetWindowLongPtr($root,-20,($exStyle -bor $noAct)) > $null }
  $prevFg=$N::GetForegroundWindow()
  $N::PostMessage($cur,0x0201,[IntPtr]1,(MakeLParam $cur $fx $fy)) > $null
  $steps=12
  for ($i=1; $i -le $steps; $i++) {
    $mx=[int]($fx + ($tx-$fx)*$i/$steps); $my=[int]($fy + ($ty-$fy)*$i/$steps)
    Start-Sleep -m 15
    $N::PostMessage($cur,0x0200,[IntPtr]1,(MakeLParam $cur $mx $my)) > $null
  }
  Start-Sleep -m 30
  $N::PostMessage($cur,0x0202,[IntPtr]::Zero,(MakeLParam $cur $tx $ty)) > $null
  if ($armed) { $N::SetWindowLongPtr($root,-20,$exStyle) > $null }
  if (-not $noRestore) { RestoreFg $prevFg $root }
  return $true
}
function Shot($h) {
  $r=New-Object CuaRect; $N::GetWindowRect($h,[ref]$r) > $null
  $w=$r.R-$r.L; $hh=$r.B-$r.T
  if ($w -le 0 -or $hh -le 0) { return '' }
  $bmp=[System.Drawing.Bitmap]::new($w,$hh); $g=Gr $bmp
  $hdc=$g.GetHdc(); $ok=$N::PrintWindow($h,$hdc,2); $g.ReleaseHdc($hdc)
  if (-not $ok) { $g2=Gr $bmp; $g2.CopyFromScreen($r.L,$r.T,0,0,[System.Drawing.Size]::new($w,$hh)); $g2.Dispose() }
  $ms=[System.IO.MemoryStream]::new(); $bmp.Save($ms,$png)
  $b64=[Convert]::ToBase64String($ms.ToArray()); $ms.Dispose(); $g.Dispose(); $bmp.Dispose()
  $b64
}
function Role($el) { [CuaUia]::Role($el) }
function KeyParts($k) {
  $p=@(([string]$k) -split '\+')
  $mods=@(); for ($i=0; $i -lt ($p.Count-1); $i++) { $mods += $p[$i] }
  return @{mods=$mods; key=$p[$p.Count-1]}
}
function SendKeySeq($kp) {
  $seq=''
  foreach ($m in $kp.mods) {
    switch ($m) { 'Alt' { $seq+='%' } 'Ctrl' { $seq+='^' } 'Control' { $seq+='^' } 'Shift' { $seq+='+' } default { return $null } }
  }
  $sk=SK $kp.key
  if (-not $sk) { return $null }
  return $seq + $sk
}
function Vk($k) {
  $m=@{Enter=0x0D;Tab=0x09;Escape=0x1B;BackSpace=0x08;Delete=0x2E;Home=0x24;End=0x23;Page_Up=0x21;Page_Down=0x22;Up=0x26;Down=0x28;Left=0x25;Right=0x27;Space=0x20;Alt=0x12;Shift=0x10;Ctrl=0x11;Control=0x11;Win=0x5B;Meta=0x5B}
  if ($m.ContainsKey($k)) { return $m[$k] }
  if ($k -match '^F([1-9]|1[0-2])$') { return 0x70+[int]$matches[1]-1 }
  if ($k) { return [int][char][char]::ToUpper($k[0]) }
  return 0
}
function SK($k) {
  $m=@{Enter='{ENTER}';Tab='{TAB}';Escape='{ESC}';BackSpace='{BACKSPACE}';Delete='{DELETE}';Home='{HOME}';End='{END}';Page_Up='{PGUP}';Page_Down='{PGDN}';Up='{UP}';Down='{DOWN}';Left='{LEFT}';Right='{RIGHT}';Space='{SPACE}'}
  if ($m.ContainsKey($k)) { return $m[$k] }
  if ($k -match '^F([1-9]|1[0-2])$') { return ('{'+$k+'}') }
  if ($k -match '^[A-Za-z0-9]$') { return $k }
  return $null
}
function Walk($el,$depth,[ref]$n,$path) {
  if ($null -eq $el) { return }
  if ($n.Value -ge $MaxE) { $script:Trunc=$true; return }
  if ($depth -gt $MaxD) { return }
  $d=[CuaUia]::Describe($el)
  if ($null -eq $d) { return }
  $bx=[int]$d.x;$by=[int]$d.y;$bw=[int]$d.width;$bh=[int]$d.height;$area=[int]$d.area
  $actions=@($d.actions)
  if (-not (-not $actions -and -not $d.label -and $area -eq 0)) {
    $eid="win-$($HWND):1:$($n.Value)"
    $script:List += @{elementId=$eid;role=$d.role;label=$d.label;value=$d.value;bounds=@{x=$bx;y=$by;width=$bw;height=$bh};enabled=$d.enabled;focused=$d.focused;sensitive=$d.sensitive;offscreen=$d.offscreen;automationId=$d.automationId;nativeId=$d.nativeId;indexPath=$path;actions=$actions}
    $n.Value++
  }
  $childTrunc=$false
  $children=[CuaUia]::Children($el,20,[ref]$childTrunc)
  if ($childTrunc) { $script:Trunc=$true }
  $ci=0
  foreach ($child in $children) {
    Walk $child ($depth+1) $n ($path + $ci)
    $ci++
    if ($n.Value -ge $MaxE) { $script:Trunc=$true; return }
  }
}
function ElByIdx($el,$depth,$want,[ref]$n) {
  if ($null -eq $el) { return $null }
  if ($depth -gt $MaxD) { return $null }
  $d=[CuaUia]::Describe($el)
  if ($null -eq $d) { return $null }
  $actions=@($d.actions); $area=[int]$d.area
  if (-not (-not $actions -and -not $d.label -and $area -eq 0)) {
    if ($n.Value -eq $want) { return $el }
    $n.Value++
  }
  $childTrunc=$false
  $children=[CuaUia]::Children($el,20,[ref]$childTrunc)
  foreach ($child in $children) {
    $r=ElByIdx $child ($depth+1) $want $n
    if ($null -ne $r) { return $r }
  }
  if ($childTrunc) { return $null }
  return $null
}
function FocEl($root,$depth) { [CuaUia]::Focused($root) }
# B2: rebind a stale DFS index through locator evidence
# (automationId -> nativeId -> role+name+value -> indexPath).
function LocMatch($d,$path,$loc,$mode) {
  switch ($mode) {
    1 { return ([string]$loc.automationId -ne '' -and [string]$d.automationId -eq [string]$loc.automationId) }
    2 { $m=([int64]$loc.nativeId -ne 0 -and [int64]$d.nativeId -eq [int64]$loc.nativeId); if ($m -and $loc.role) { $m=([string]$d.role -eq [string]$loc.role) }; return $m }
    3 { if (-not $loc.name -and -not $loc.value) { return $false }; $m=$true; if ($loc.role) { $m=([string]$d.role -eq [string]$loc.role) }; if ($m -and $loc.name) { $m=([string]$d.label -eq [string]$loc.name) }; if ($m -and $loc.value) { $m=([string]$d.value -eq [string]$loc.value) }; return $m }
    4 { $m=((@($loc.indexPath) -join '/') -eq ($path -join '/')); if ($m -and $loc.role) { $m=([string]$d.role -eq [string]$loc.role) }; return $m }
  }
  return $false
}
function LocCollect($el,$depth,$path,$loc,$mode) {
  if ($null -eq $el -or $depth -gt $MaxD) { return }
  $d=[CuaUia]::Describe($el)
  if ($null -eq $d) { return }
  $actions=@($d.actions); $area=[int]$d.area
  if (-not (-not $actions -and -not $d.label -and $area -eq 0)) {
    if (LocMatch $d $path $loc $mode) { $script:LocHits.Add(@{el=$el;path=$path}) | Out-Null }
  }
  $childTrunc=$false
  $children=[CuaUia]::Children($el,20,[ref]$childTrunc)
  $ci=0
  foreach ($child in $children) {
    LocCollect $child ($depth+1) ($path+$ci) $loc $mode
    $ci++
  }
}
# A locator evidence class is usable only when it resolves to exactly one
# element; duplicates are ambiguous and never silently take the first DFS hit.
function LocUniq($root,$loc,$mode) {
  $script:LocHits=New-Object System.Collections.ArrayList
  LocCollect (FH $root) 0 @() $loc $mode
  if ($script:LocHits.Count -eq 1) { return $script:LocHits[0].el }
  if ($script:LocHits.Count -gt 1 -and $loc.indexPath) {
    $byPath=@($script:LocHits | Where-Object { (@($_.path) -join '/') -eq (@($loc.indexPath) -join '/') })
    if ($byPath.Count -eq 1) { return $byPath[0].el }
  }
  return $null
}
function FindEl($root,$loc) {
  if ($null -eq $loc -or [int64]$root -eq 0) { return $null }
  # indexPath is the most discriminating evidence: try it first when present.
  if ($loc.indexPath) { $r=LocUniq $root $loc 4; if ($r) { return $r } }
  if ($loc.automationId) { $r=LocUniq $root $loc 1; if ($r) { return $r } }
  if ($loc.nativeId) { $r=LocUniq $root $loc 2; if ($r) { return $r } }
  if ($loc.name -or $loc.value) { $r=LocUniq $root $loc 3; if ($r) { return $r } }
  return $null
}
function LocFrom($req) {
  if (-not $req.locatorB64) { return $null }
  try { return ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($req.locatorB64)) | ConvertFrom-Json) } catch { return $null }
}
`;

/** One branch per command — emitted into the switch only for the requested
 *  cmd, so e.g. click-element scripts never contain the coordinate-injection
 *  code (keeps the no-intrusion static assertions meaningful). */
const WIN_UIA_ONCE_BRANCHES: Record<WinUiaOnceCommand, string> = {
  'get-app-state': `'get-app-state' {
  $HWND=HW $R.hwnd
  if ($HWND -eq $z) { $HWND=$N::GetForegroundWindow() }
  if ($HWND -eq $z) { OE 'SERVER_ERROR' 'No window to read'; break }
  $MaxD=20; $MaxE=300
  if ($R.depth) { $MaxD=$R.depth }; if ($R.maxElements) { $MaxE=$R.maxElements }
  $script:List=@(); $script:Trunc=$false
  $restoreInfo=@{attempted=$false;restored=$false;iconic=$false}
if ([CuaUia]::WindowIsIconic($HWND)) {
  $prevFg=$N::GetForegroundWindow()
  $restoreInfo.iconic=$true; $restoreInfo.attempted=$true; $restoreInfo.foregroundBefore=[int64]$prevFg
  $N::ShowWindow([IntPtr]$HWND,4) > $null; $N::ShowWindow([IntPtr]$HWND,4) > $null
  Start-Sleep -m 180
  $stillIconic=[CuaUia]::WindowIsIconic($HWND)
  $restoreInfo.restored=(-not $stillIconic)
  RestoreFg $prevFg $HWND
  $nowFg=$N::GetForegroundWindow()
  $restoreInfo.foregroundAfter=[int64]$nowFg
  $restoreInfo.foregroundStolen=($nowFg -eq $HWND -and $prevFg -ne $HWND)
}
Walk (FH $HWND) 0 ([ref]0) @()
  $locked=[CuaNative]::SessionLocked()
  $shot=''
  if ($R.screenshot -and -not $locked) { $shot=Shot $HWND }
  $gs=@{hwnd=[int64]$HWND;gen=1;windowTitle=(Ttl $HWND);windowRect=(Rct $HWND);display=(Dsp);elements=$script:List;screenshot=$shot;truncated=$script:Trunc;windowRestored=$restoreInfo}
  if ($locked) { $gs.notice='screen locked' }
  OK $gs
}`,
  'click-element': `'click-element' {
  if (-not $R.elementId) { OE 'SERVER_ERROR' 'elementId required'; break }
  if ($R.elementId -notmatch '^win-(-?\\d+):\\d+:(\\d+)$') { OE 'ELEMENT_STALE_TREE' 'Invalid element id'; break }
  $HWND=[IntPtr][int64]$matches[1]
  $el=ElByIdx (FH $HWND) 0 ([int]$matches[2]) ([ref]0)
  if (-not $el) { $loc=LocFrom $R; if ($loc) { $el=FindEl $HWND $loc } }
  if (-not $el) { if ($R.locatorB64) { OE 'TARGET_NOT_FOUND' 'Element not found by id or locator; refresh the snapshot and retry' } else { OE 'ELEMENT_STALE_TREE' 'Stale element; refresh the snapshot and retry' }; break }
  # AutoSetFocus=false is set on the raw IUIAutomation2 instance. Do not call
  # SetFocus/Legacy Select for FOC; caret focus needs an explicit physical route.
  $cc=1; if ($R.clickCount -and [int]$R.clickCount -gt 1) { $cc=[int]$R.clickCount }
  $d=[CuaUia]::Describe($el)
  $hasBox=($null -ne $d -and [int]$d.width -gt 0 -and [int]$d.height -gt 0)
  $cx=0; $cy=0
  if ($hasBox) { $cx=[int]($d.x + [math]::Floor([int]$d.width/2)); $cy=[int]($d.y + [math]::Floor([int]$d.height/2)) }
  if ($cc -ge 2) {
    if (-not $hasBox) { OE 'ELEMENT_NO_BOUNDS' 'Element has no clickable bounds; use click with coordinates'; break }
    PostClick $HWND $cx $cy $cc $false > $null
    OK @{clicked=$true;mechanism='postmessage:double-click';focusStolen=$false;foregroundRestored=$false}
    break
  }
  $ok=Shield $HWND {
  $r=$false
  switch ($cm[(Role $el)]) {
  'FOC' { $r=$false }
  'INV' { $r=[CuaUia]::Invoke($el); if (-not $r) { $r=[CuaUia]::LegacyDefault($el) } }
  'SEL' { $r=[CuaUia]::Select($el); if (-not $r) { $r=[CuaUia]::Invoke($el) } }
  'TOG' { $r=[CuaUia]::Toggle($el) }
  'EXP' { $es=[CuaUia]::ExpandState($el); if ($es -eq 1) { $r=[CuaUia]::Collapse($el) } else { $r=[CuaUia]::Expand($el) }; if (-not $r) { $r=[CuaUia]::LegacyDefault($el) }; if (-not $r) { $r=[CuaUia]::Invoke($el) } }
  'RNG' { $r=[CuaUia]::RangeIncrement($el) }
  'DD' { $r=[CuaUia]::LegacyDefault($el) }
  }
  $r
  }
  if ($ok) {
    $mech=switch ($cm[(Role $el)]) {
      'INV' { 'uia:InvokePattern' }
      'SEL' { 'uia:SelectionItemPattern' }
      'TOG' { 'uia:TogglePattern' }
      'EXP' { 'uia:ExpandCollapsePattern' }
      'RNG' { 'uia:RangeValuePattern' }
      default { 'uia:pattern' }
    }
    OK @{clicked=$true;mechanism=$mech;focusStolen=$false;foregroundRestored=$false}
  } elseif ($hasBox -and (@('menuitem','menubar','menu') -contains (Role $el))) {
    # Pattern action unavailable on a menu: background PostMessage click at the
    # element center (menus often react only to the mouse).
    PostClick $HWND $cx $cy 1 $false > $null
    OK @{clicked=$true;mechanism='postmessage:click';focusStolen=$false;foregroundRestored=$false}
  } else { OE 'ELEMENT_NO_ACTION' 'No action' }
}`,
  'type-text': `'type-text' {
  $text=''
  if ($R.textB64) { $text=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($R.textB64)) }
  $el=$null
  $HWND=$z
  if ($R.elementId) {
    if ($R.elementId -notmatch '^win-(-?\\d+):\\d+:(\\d+)$') { OE 'ELEMENT_STALE_TREE' 'Invalid element id'; break }
    $HWND=[IntPtr][int64]$matches[1]
    $el=ElByIdx (FH $HWND) 0 ([int]$matches[2]) ([ref]0)
    if (-not $el) { $loc=LocFrom $R; if ($loc) { $el=FindEl $HWND $loc } }
    if (-not $el) { if ($R.locatorB64) { OE 'TARGET_NOT_FOUND' 'Element not found by id or locator; refresh the snapshot and retry' } else { OE 'ELEMENT_STALE_TREE' 'Stale element; refresh the snapshot and retry' }; break }
  }
  $ok=$false
  if ($el) {
    $ok=Shield $HWND {
    $r=[CuaUia]::SetValue($el,$text)
    if (-not $r) { $w=[CuaUia]::NativeHandle($el); if ($w -ne $z -and -not (UipiBlocked $w)) { $r=SM $w $text } }
    $r
    }
  } else {
    # No elementId: set the raw focused element in the target window. Never
    # WM_SETTEXT the top-level window itself: that only rewrites its title.
    $hwnd=HW $R.hwnd
    if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
    if ($hwnd -ne $z) {
      $ok=Shield $hwnd {
      $fe=[CuaUia]::Focused((FH $hwnd))
      $r=$false
      if ($fe) {
        $r=[CuaUia]::SetValue($fe,$text)
        if (-not $r) { $w=[CuaUia]::NativeHandle($fe); if ($w -ne $z -and -not (UipiBlocked $w)) { $r=SM $w $text } }
      }
      $r
      }
    }
  }
  if ($ok) { OK @{typed=$true} } else { OE 'ELEMENT_NO_ACTION' 'No text target' }
}`,
  'press-key': `'press-key' {
  $hwnd=HW $R.hwnd
  if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
  if ($hwnd -eq $z) { OE 'SERVER_ERROR' 'hwnd required'; break }
  $kp=KeyParts $R.key
  $vk=Vk $kp.key
  $modVks=@(); $modOk=$true
  foreach ($m in $kp.mods) { $mv=Vk $m; if ($mv -eq 0) { $modOk=$false } else { $modVks += $mv } }
  $altHeld=($kp.mods -contains 'Alt')
  if (-not $modOk) { OE 'SERVER_ERROR' ("Unknown modifier: " + $R.key); break }
  if ($vk -eq 0) { OE 'SERVER_ERROR' ("Unknown key: " + $R.key); break }
  $rootEl=FH $hwnd
  $fe=[CuaUia]::Focused($rootEl)
  $w=$z
  if ($fe) { $w=[CuaUia]::NativeHandle($fe) }
  # Editable-document detection uses the same raw IUIAutomation2 tree. Find the
  # editor document and apply Enter/Tab/BackSpace via ValuePattern append.
  $doc=[CuaUia]::Document($rootEl)
  if ($null -ne $doc -and $kp.mods.Count -eq 0) {
    $vpOk=Shield $hwnd {
    $r=$false
    try {
      $cur2=[CuaUia]::Value($doc)
      if ($null -ne $cur2) {
        $nextVal=$null
        switch ($kp.key) {
          'Enter' { $nextVal=$cur2 + [char]10 }
          'Tab' { $nextVal=$cur2 + [char]9 }
          'BackSpace' { if ($cur2.Length -gt 0) { $nextVal=$cur2.Substring(0,$cur2.Length-1) } }
        }
        if ($null -ne $nextVal) { [CuaUia]::SetValue($doc,$nextVal) | Out-Null; try { $rb=[string][CuaUia]::Value($doc); $r=($rb -eq $nextVal) } catch { $r=$false } }
      }
    } catch {}
    $r
    }
    if ($vpOk) { OK @{key=$R.key}; break }
    # append failed (document without ValuePattern): fall through to the
    # non-intrusive PostMessage path below.
  }
  # 1) Non-intrusive: PostMessage to the focused element's native window
  #    (Win32 controls like legacy Notepad's edit) - works without
  #    foreground. Skip when the element reports the top-level window's own
  #    hwnd (UWP/XAML Islands like Win11 Notepad): posting to the top-level
  #    window is a no-op there, so fall through to real key injection.
  if ($null -eq $doc -and [int64]$w -ne 0 -and [int64]$w -ne [int64]$hwnd) {
    if (UipiBlocked $w) { OE 'UIPI_BLOCKED' 'Target window is elevated; input injection blocked by UIPI from this process'; break }
    $down=0x0100; $up=0x0101; $chm=0x0102
    if ($altHeld) { $down=0x0104; $up=0x0105; $chm=0x0106 }
    foreach ($mv in $modVks) { $N::PostMessage($w,$down,[IntPtr]$mv,$z) > $null }
    $N::PostMessage($w,$down,[IntPtr]$vk,$z) > $null
    $ch=0; if ($kp.key -eq 'Space') { $ch=0x20 } elseif ($kp.key.Length -eq 1) { $ch=[int][char]$kp.key[0] }; if ($ch -ne 0) { $N::PostMessage($w,$chm,[IntPtr]$ch,$z) > $null }
    $N::PostMessage($w,$up,[IntPtr]$vk,$z) > $null
    for ($mi=$modVks.Count-1; $mi -ge 0; $mi--) { $N::PostMessage($w,$up,[IntPtr]$modVks[$mi],$z) > $null }
    OK @{key=$R.key}
  } else {
    # 2) Modern apps (Chrome/Edge - UIA elements have no native hwnd) or
    #    keys without text semantics: foreground the target and inject a
    #    real key (same trade-off as Linux xdotool).
    $semMech=$null
    if ($kp.mods.Count -eq 0) { $semMech=[CuaUia]::KeyDefaultAction($fe,$R.key) }
    if ($semMech) { OK @{key=$R.key;mechanism=$semMech;focusStolen=$false}; break }
    $sk=SendKeySeq $kp
    $altTap=($kp.key -eq 'Alt' -and $kp.mods.Count -eq 0)
    if (-not $sk -and -not $altTap) { OE 'SERVER_ERROR' ("Unsupported key: " + $R.key); break }
    else {
      # Foreground fallback is explicit: only when the declared effects include
      # focus_steal (policy-approved). Otherwise fail with a no-focus suggestion.
      if ($R.focusSteal -ne $true) { OE 'FOCUS_REQUIRED' 'No background key route for this target; retry only with an approved focus fallback'; break }
  if ([CuaNative]::SessionLocked()) { OE 'FOCUS_BLOCKED' 'Screen is locked; foreground input is not possible'; break }
      # Real key injection needs the foreground - but only when the target is
      # not already there: SendKeys/keybd_event refresh GetLastInputInfo
      # (measured), so guarding the already-foreground case would block a key
      # chain on its own previous key. Refuse at >2 input events/s (human at
      # the keys; an idle wireless poke is filtered; userActiveMs 0 disables).
      $prevFg=$N::GetForegroundWindow()
      if ($prevFg -ne $hwnd) {
        $th=$R.userActiveMs; if ($null -eq $th -or $th -lt 0) { $th=3000 }
        $waitMs=$R.userActiveWaitMs; if ($null -eq $waitMs -or $waitMs -lt 0) { $waitMs=2000 }
        if ($th -gt 0 -and $R.force -ne $true -and -not (WaitUserIdle $waitMs)) { OE 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
      }
      $N::SetForegroundWindow($hwnd) > $null
      $fg=$N::GetForegroundWindow()
      if ($fg -ne $hwnd) {
        $fgPid=0; $fgTid=$N::GetWindowThreadProcessId($fg,[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
        if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($hwnd) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
      }
      $fg=$N::GetForegroundWindow()
      if ($fg -ne $hwnd) { OE 'FOCUS_BLOCKED' 'Could not foreground target window'; break }
      $sent=$false
      try {
        if ($altTap) { MarkInject; $N::keybd_event(0x12,0,0,[UIntPtr]::Zero); Start-Sleep -m 60; $N::keybd_event(0x12,0,2,[UIntPtr]::Zero); $sent=$true }
        else { MarkInject; $wshell=New-Object -ComObject WScript.Shell; $wshell.SendKeys($sk); $sent=$true }
      }
      finally {
        # SendKeys is async (SendInput enqueues and returns): let the key reach
        # the target before handing the foreground back. Restore on failure too.
        if ($sent) { Start-Sleep -m 200 }
        if ($R.keepForeground -ne $true) {
          if ([int64]$R.restoreTo -ne 0) { RestoreFg ([IntPtr][int64]$R.restoreTo) $hwnd } else { RestoreFg $prevFg $hwnd }
        }
      }
      if (-not $sent) { OE 'SERVER_ERROR' 'SendKeys failed' @{focusStolen=$true;foregroundRestored=$false} }
      elseif ($R.keepForeground -eq $true) { OK @{key=$R.key;mechanism='physical:keyboard';focusStolen=$true;foregroundRetained=$true;foregroundBefore=[int64]$prevFg} }
      else {
        $fr=($N::GetForegroundWindow() -eq $prevFg)
        if ([int64]$R.restoreTo -ne 0) { $fr=($N::GetForegroundWindow() -eq [IntPtr][int64]$R.restoreTo) }
        OK @{key=$R.key;mechanism='physical:keyboard';focusStolen=$true;foregroundRestored=$fr}
      }
    }
  }
}`,
  scroll: `'scroll' {
  $el=$null
  if ($R.elementId) {
    if ($R.elementId -notmatch '^win-(-?\\d+):\\d+:(\\d+)$') { OE 'ELEMENT_STALE_TREE' 'Invalid element id'; break }
    $root=[IntPtr][int64]$matches[1]
    $el=ElByIdx (FH $root) 0 ([int]$matches[2]) ([ref]0)
    if (-not $el) { $loc=LocFrom $R; if ($loc) { $el=FindEl $root $loc } }
    if (-not $el) { if ($R.locatorB64) { OE 'TARGET_NOT_FOUND' 'Element not found by id or locator; refresh the snapshot and retry' } else { OE 'ELEMENT_STALE_TREE' 'Stale element; refresh the snapshot and retry' }; break }
  }
  if (-not $el) {
    $hwnd=HW $R.hwnd
    if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
    try { $el=FH $hwnd } catch { $el=$null }
  }
  $rep=$R.amount; if (-not $rep -or $rep -lt 1) { $rep=1 }
  $vp=0.0; $hp=0.0
  $scrollOk=[CuaUia]::Scroll($el,[string]$R.direction,[int]$rep,[ref]$vp,[ref]$hp)
  if (-not $scrollOk) { OE 'ELEMENT_NO_ACTION' 'No scrollable'; break }
  OK @{scrolled=$true;mechanism='uia:ScrollPattern';focusStolen=$false}
}`,
  'click-point': `'click-point' {
  if ($null -eq $R.x -or $null -eq $R.y) { OE 'SERVER_ERROR' 'x and y required'; break }
  $hwnd=HW $R.hwnd
  if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
  if ($hwnd -eq $z) { OE 'SERVER_ERROR' 'No target window for click-point'; break }
  if (UipiBlocked $hwnd) { OE 'UIPI_BLOCKED' 'Target window is elevated; input injection blocked by UIPI from this process'; break }
  $pcPrev=$N::GetForegroundWindow()
  $keepFg=($R.keepForeground -eq $true)
  $restoreTo=[int64]$R.restoreTo
  $th=$R.userActiveMs; if ($null -eq $th -or $th -lt 0) { $th=3000 }
  if ($keepFg) {
    $act=Activate $hwnd $th $R.force $R.userActiveWaitMs
    if ($act -eq 'USER_ACTIVE') { OE 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
    if ($act -ne 'OK') { OE 'FOCUS_BLOCKED' 'Could not foreground target window'; break }
  }
  elseif ((GuardInput $th $R.force $R.userActiveWaitMs) -eq 'USER_ACTIVE') { OE 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
  PostClick $hwnd $R.x $R.y 1 ($keepFg -or $restoreTo -ne 0) > $null
  $pcRes=@{clicked=$true}
  if ($keepFg) { $pcRes.foregroundRetained=$true; $pcRes.foregroundBefore=[int64]$pcPrev }
  elseif ($restoreTo -ne 0) { RestoreFg ([IntPtr]$restoreTo) $hwnd; $pcRes.foregroundRestored=($N::GetForegroundWindow() -eq [IntPtr]$restoreTo) }
  OK $pcRes
}`,
  'double-click': `'double-click' {
  if ($null -eq $R.x -or $null -eq $R.y) { OE 'SERVER_ERROR' 'x and y required'; break }
  $hwnd=HW $R.hwnd
  if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
  if ($hwnd -eq $z) { OE 'SERVER_ERROR' 'No target window for double-click'; break }
  if (UipiBlocked $hwnd) { OE 'UIPI_BLOCKED' 'Target window is elevated; input injection blocked by UIPI from this process'; break }
  $pcPrev=$N::GetForegroundWindow()
  $keepFg=($R.keepForeground -eq $true)
  $restoreTo=[int64]$R.restoreTo
  $th=$R.userActiveMs; if ($null -eq $th -or $th -lt 0) { $th=3000 }
  if ($keepFg) {
    $act=Activate $hwnd $th $R.force $R.userActiveWaitMs
    if ($act -eq 'USER_ACTIVE') { OE 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
    if ($act -ne 'OK') { OE 'FOCUS_BLOCKED' 'Could not foreground target window'; break }
  }
  elseif ((GuardInput $th $R.force $R.userActiveWaitMs) -eq 'USER_ACTIVE') { OE 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
  PostClick $hwnd $R.x $R.y 2 ($keepFg -or $restoreTo -ne 0) > $null
  $pcRes=@{clicked=$true}
  if ($keepFg) { $pcRes.foregroundRetained=$true; $pcRes.foregroundBefore=[int64]$pcPrev }
  elseif ($restoreTo -ne 0) { RestoreFg ([IntPtr]$restoreTo) $hwnd; $pcRes.foregroundRestored=($N::GetForegroundWindow() -eq [IntPtr]$restoreTo) }
  OK $pcRes
}`,
  drag: `'drag' {
  if ($null -eq $R.fromX -or $null -eq $R.fromY -or $null -eq $R.toX -or $null -eq $R.toY) { OE 'SERVER_ERROR' 'fromX, fromY, toX and toY required'; break }
  $hwnd=HW $R.hwnd
  if ($hwnd -eq $z) { $hwnd=$N::GetForegroundWindow() }
  if ($hwnd -eq $z) { OE 'SERVER_ERROR' 'No target window for drag'; break }
  if (UipiBlocked $hwnd) { OE 'UIPI_BLOCKED' 'Target window is elevated; input injection blocked by UIPI from this process'; break }
  $pcPrev=$N::GetForegroundWindow()
  $keepFg=($R.keepForeground -eq $true)
  $restoreTo=[int64]$R.restoreTo
  $th=$R.userActiveMs; if ($null -eq $th -or $th -lt 0) { $th=3000 }
  if ($keepFg) {
    $act=Activate $hwnd $th $R.force $R.userActiveWaitMs
    if ($act -eq 'USER_ACTIVE') { OE 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
    if ($act -ne 'OK') { OE 'FOCUS_BLOCKED' 'Could not foreground target window'; break }
  }
  elseif ((GuardInput $th $R.force $R.userActiveWaitMs) -eq 'USER_ACTIVE') { OE 'USER_ACTIVE' 'User is actively using the computer; retry later' @{retryAfterMs=1000}; break }
  PostDrag $hwnd $R.fromX $R.fromY $R.toX $R.toY ($keepFg -or $restoreTo -ne 0) > $null
  $drRes=@{dragged=$true;mechanism='postmessage:drag';focusStolen=$false}
  if ($keepFg) { $drRes.foregroundRetained=$true; $drRes.foregroundBefore=[int64]$pcPrev }
  elseif ($restoreTo -ne 0) { RestoreFg ([IntPtr]$restoreTo) $hwnd; $drRes.foregroundRestored=($N::GetForegroundWindow() -eq [IntPtr]$restoreTo) }
  OK $drRes
}`,
  'restore-foreground': `'restore-foreground' {
  $hwnd=HW $R.hwnd
  $restored=$false
  if ($hwnd -ne $z -and $N::GetAncestor($hwnd,2) -ne $z) {
    $N::SetForegroundWindow($hwnd) > $null
    if ($N::GetForegroundWindow() -ne $hwnd) {
      $fgPid=0; $fgTid=$N::GetWindowThreadProcessId($N::GetForegroundWindow(),[ref]$fgPid); $myTid=$N::GetCurrentThreadId()
      if ($fgTid -ne 0) { $N::AttachThreadInput($myTid,$fgTid,$true) > $null; $N::SetForegroundWindow($hwnd) > $null; $N::AttachThreadInput($myTid,$fgTid,$false) > $null }
    }
    $restored=($N::GetForegroundWindow() -eq $hwnd)
  }
  OK @{restored=$restored}
}`,
};
