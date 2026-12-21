// src/computer-use/ssh-actions-darwin.ts
//
// macOS window-state reading and action execution over SSH.
// Primary path (accessibility-first): the AX (accessibility) tree via a
// native Swift tool (SWIFT_AX_TOOL_SOURCE, compiled with swiftc on first
// use) driving AXUIElement attributes and AXPress-style actions — no mouse
// movement, and the target app does not need to be foreground. Swift is
// used instead of JXA because macOS 15.7's JXA ObjC bridge fails on C
// functions with 2+ out-params (AXUIElementCopyAttributeValue and friends
// throw "incorrect number of arguments"), which broke every JXA AX script.
// Keyboard events (press_key, and the scroll arrow-key degradation) post
// straight into the leased app's event queue via CGEventPostToPid —
// background delivery, the same technique Peekaboo / mac-cua use: the app
// never becomes frontmost and the real keyboard stream is never touched.
// Only the final fallbacks use osascript synthesized input (keystroke /
// key code / coordinate `click at`), and only when no target pid is
// available or the background path fails.
//
// TCC note: AX calls (and CGEventPostToPid, which shares the bucket on most
// versions) require the process to hold Accessibility permission. When the
// OS rejects the AX API (kAXErrorAPIDisabled, -25211) the Swift tool
// returns {"ok":false,"error":"API_DISABLED"} and the platform layer
// surfaces a readable message: grant Accessibility in System Settings >
// Privacy & Security > Accessibility on the Mac and re-launch the app.
// Note CGEventPostToPid itself returns void and fails silently without
// permission — the tool probes the AX API first so the common
// no-permission case is still reported.

import type { ExecRunner } from './ssh-actions-common.js';
import type { Logger } from 'pino';
import { DarwinAxClient, darwinAxPaths } from './darwin-ax-client.js';
import type { Action, ActionResult, ActionType, AppInfo, UIElement } from './types.js';
import {
  quoteShellArg,
  truncateStdout,
  extractActionMeta,
  errorRecoveryForCode,
  waitForUserIdle,
} from './ssh-actions-common.js';
import type { InjectionClock, UserActivityOptions } from './ssh-actions-common.js';

/** macOS key name -> key code mapping for osascript(1) key code commands. */
export const MAC_KEY_CODES: Record<string, number> = {
  Return: 36,
  Enter: 36,
  Escape: 53,
  Esc: 53,
  Tab: 48,
  BackSpace: 51,
  Delete: 117,
  Home: 115,
  End: 119,
  Page_Up: 116,
  Page_Down: 121,
  Up: 126,
  Down: 125,
  Left: 123,
  Right: 124,
  F1: 122,
  F2: 120,
  F3: 99,
  F4: 118,
  F5: 96,
  F6: 97,
  F7: 98,
  F8: 100,
  F9: 101,
  F10: 109,
  F11: 103,
  F12: 111,
  space: 49,
  Space: 49,
};

/** Timeout for JXA AX commands (tree walks can be slow over SSH). */
// Timeout for the Swift AX tool: the first invocation also compiles the
// tool with swiftc (~5-15s), subsequent ones just run the cached binary.
const AX_TOOL_TIMEOUT_MS = 60_000;

/**
 * Return/Enter virtual key code. Background-posted (CGEventPostToPid)
 * Return does not commit Safari's smart search field, so press_key prefers
 * the focused element's AXConfirm action for this key (see press_key).
 */
const MAC_KEYCODE_RETURN = 36;

/**
 * Native Swift AX tool source, embedded here and compiled with swiftc on
 * first use; the compiled binary is cached under the user's app-support
 * dir, keyed by the source hash (see runSwiftAx). Replaces the JXA ObjC
 * bridge, which macOS 15.7 breaks for C functions with 2+ out-params
 * (AXUIElementCopyAttributeValue etc. throw "incorrect number of
 * arguments"). Subcommands: tree / press / setvalue / postkey / hitpress /
 * confirmfocused / confirmpath / scroll / windowid / probe — each emits one
 * JSON object on stdout.
 * The script must not contain backticks or "${" (template-string rules).
 */
export const SWIFT_AX_TOOL_SOURCE = `import ApplicationServices
import Foundation
import CoreGraphics
import AppKit
import IOKit

// ================= helpers =================

func ax(_ el: AXUIElement, _ name: CFString) -> CFTypeRef? {
    var v: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, name, &v)
    return err == AXError.success ? v : nil
}

func axErr(_ el: AXUIElement, _ name: CFString) -> AXError {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, name, &v)
}

// App element with a bounded AX messaging timeout: one unresponsive app must
// not block the resident helper (and every queued request) indefinitely.
func appElement(_ pid: pid_t) -> AXUIElement {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 5.0)
    return app
}

// macOS 15.x regression: the "AXActions" ATTRIBUTE returns
// kAXErrorAttributeUnsupported (-25205) on every element, even Finder's.
// The equivalent C function AXUIElementCopyActionNames still works — use it
// everywhere actions are read, or every element would fail the tree filter
// and come back as an empty tree.
func actionsOf(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    let err = AXUIElementCopyActionNames(el, &names)
    guard err == AXError.success, let arr = names as? [String] else { return [] }
    return arr
}

func pointAttr(_ el: AXUIElement, _ name: CFString) -> CGPoint? {
    guard let v = ax(el, name) else { return nil }
    var p = CGPoint.zero
    return AXValueGetValue(v as! AXValue, .cgPoint, &p) ? p : nil
}

func sizeAttr(_ el: AXUIElement, _ name: CFString) -> CGSize? {
    guard let v = ax(el, name) else { return nil }
    var s = CGSize.zero
    return AXValueGetValue(v as! AXValue, .cgSize, &s) ? s : nil
}

func json(_ obj: Any) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return "{}" }
    return String(data: data, encoding: .utf8) ?? "{}"
}

func fail(_ error: String) -> Never {
    print(json(["ok": false, "error" as CFString: error]))
    exit(1)
}

// Strict: a malformed or negative segment would otherwise shrink the path
// and silently retarget press/setvalue/scroll at a different element.
func parsePath(_ s: String) -> [Int]? {
    var out: [Int] = []
    for part in s.split(separator: "/") {
        guard let v = Int(part), v >= 0 else { return nil }
        out.append(v)
    }
    return out
}

func apiDisabled(_ app: AXUIElement) -> Bool {
    axErr(app, "AXRole" as CFString).rawValue == -25211
}

// Root-level children of an app element. Most apps expose their windows
// under AXChildren, but Safari (and some others) keep AXChildren empty and
// expose windows only via AXWindows — with no fallback the tree comes back
// empty and every element action degrades to blind coordinates.
func rootChildren(_ app: AXUIElement) -> [AXUIElement] {
    let kids = (ax(app, "AXChildren" as CFString) as? [AXUIElement]) ?? []
    let windows = (ax(app, "AXWindows" as CFString) as? [AXUIElement]) ?? []
    // Windows first: a deep menu-bar subtree can exhaust the walk's element
    // budget before the window is ever reached, leaving an empty-looking tree.
    // AXChildren often repeats the windows, so only its non-window entries
    // are appended after them.
    var out = windows
    out.append(contentsOf: kids.filter { k in !windows.contains { CFEqual($0, k) } })
    return out.isEmpty ? kids : out
}

func elByPath(_ app: AXUIElement, _ path: [Int]) -> AXUIElement? {
    var el = app
    for (i, idx) in path.enumerated() {
        let kids = i == 0 ? rootChildren(el) : ((ax(el, "AXChildren" as CFString) as? [AXUIElement]) ?? [])
        guard idx >= 0 && idx < kids.count else { return nil }
        el = kids[idx]
    }
    return el
}

// ================= tree =================

func walk(_ el: AXUIElement, _ path: [Int], _ depth: Int, _ out: inout [[String: Any]]) {
    if out.count >= 300 || depth >= 12 { return }
    guard let role = ax(el, "AXRole" as CFString) as? String, !role.isEmpty else { return }
    let actions = actionsOf(el)
    if !actions.isEmpty, let p = pointAttr(el, "AXPosition" as CFString),
       let s = sizeAttr(el, "AXSize" as CFString), s.width > 0, s.height > 0 {
        let enabled = (ax(el, "AXEnabled" as CFString) as? Bool) ?? true
        out.append([
            "path": path.map(String.init).joined(separator: "/"),
            "role": role,
            "label": (ax(el, "AXTitle" as CFString) as? String) ?? "",
            "description": (ax(el, "AXDescription" as CFString) as? String) ?? "",
            "actions": actions,
            "enabled": enabled,
            "bounds": ["x": p.x, "y": p.y, "width": s.width, "height": s.height],
        ])
    }
    guard let kids = ax(el, "AXChildren" as CFString) as? [AXUIElement] else { return }
    for (i, k) in kids.enumerated() {
        walk(k, path + [i], depth + 1, &out)
    }
}

func cmdTree(_ pid: pid_t) {
    let app = appElement(pid)
    if apiDisabled(app) {
        print(json(["ok": false, "error" as CFString: "API_DISABLED"]))
        return
    }
    var out: [[String: Any]] = []
    for (i, w) in rootChildren(app).enumerated() {
        walk(w, [i], 0, &out)
    }
    print(json(["ok": true, "elements" as CFString: out, "truncated": out.count >= 300]))
}

// ================= press =================

func cmdPress(_ pid: pid_t, _ path: [Int]) {
    let app = appElement(pid)
    if apiDisabled(app) { fail("API_DISABLED") }
    guard let target = elByPath(app, path) else { fail("ELEMENT_NOT_FOUND") }
    let actions = actionsOf(target)
    if actions.isEmpty { fail("NO_ACTION") }
    var action = "AXPress"
    if !actions.contains(action) { action = actions[0] }
    let err = AXUIElementPerformAction(target, action as CFString)
    if err.rawValue == -25211 { fail("API_DISABLED") }
    if err != AXError.success { fail("PERFORM_FAILED") }
    print(json(["ok": true]))
}

// ================= setvalue =================

func cmdSetValue(_ pid: pid_t, _ path: [Int], _ b64: String) {
    let app = appElement(pid)
    if apiDisabled(app) { fail("API_DISABLED") }
    guard let target = elByPath(app, path) else { fail("ELEMENT_NOT_FOUND") }
    guard let data = Data(base64Encoded: b64), let text = String(data: data, encoding: .utf8), !text.isEmpty else {
        fail("EMPTY_TEXT")
    }
    let err = AXUIElementSetAttributeValue(target, "AXValue" as CFString, text as CFString)
    if err.rawValue == -25211 { fail("API_DISABLED") }
    if err != AXError.success { fail("SET_VALUE_FAILED") }
    // Read back the value: a successful AXSetValue is not proof the field
    // accepted it (read-only fields, formatters, secure fields). Only a real
    // change is reported in observedChanges; a mismatch is just unverified.
    var out: [String: Any] = ["ok": true]
    if let readback = ax(target, "AXValue" as CFString) as? String {
        out["verified"] = readback == text
        if readback == text {
            out["observedChanges"] = ["value": "updated"]
        }
    }
    print(json(out))
}

// ================= confirmfocused =================

// Background-posted Enter (CGEventPostToPid) does not commit Safari's smart
// search field — verified live: URL unchanged after postkey Return, while
// the field's AXConfirm action navigates. Perform the focused element's
// AXConfirm when it offers one; fail with NO_FOCUS / NO_CONFIRM so the
// caller can fall back to the CGEvent path.
func cmdConfirmFocused(_ pid: pid_t) {
    let app = appElement(pid)
    if apiDisabled(app) { fail("API_DISABLED") }
    guard let focused = ax(app, "AXFocusedUIElement" as CFString) else { fail("NO_FOCUS") }
    let target = focused as! AXUIElement
    let actions = actionsOf(target)
    guard actions.contains("AXConfirm") else { fail("NO_CONFIRM") }
    let err = AXUIElementPerformAction(target, "AXConfirm" as CFString)
    if err.rawValue == -25211 { fail("API_DISABLED") }
    if err != AXError.success { fail("PERFORM_FAILED") }
    print(json(["ok": true]))
}

// ================= confirmpath =================

// Same commit semantics as confirmfocused, addressed to an explicit element
// path instead of the app's focused element. A background-launched app keeps
// the AXWindow as its focused element (actions: AXRaise only) — verified
// live on macOS 15: after AXPress + AXValue set on Safari's address bar,
// AXFocusedUIElement still reports the window, so confirmfocused fails with
// NO_CONFIRM while the field itself offers AXConfirm. The caller tracks the
// element it last set text into (providerState.lastTextTargetPath) and
// confirms that element here.
func cmdConfirmPath(_ pid: pid_t, _ path: [Int]) {
    let app = appElement(pid)
    if apiDisabled(app) { fail("API_DISABLED") }
    guard let target = elByPath(app, path) else { fail("ELEMENT_NOT_FOUND") }
    let actions = actionsOf(target)
    guard actions.contains("AXConfirm") else { fail("NO_CONFIRM") }
    let err = AXUIElementPerformAction(target, "AXConfirm" as CFString)
    if err.rawValue == -25211 { fail("API_DISABLED") }
    if err != AXError.success { fail("PERFORM_FAILED") }
    print(json(["ok": true]))
}

// ================= postkey =================

// Value of the app's focused element, for post-action readback. Returns nil
// when no focused element or no readable value exists.
func focusedValue(_ app: AXUIElement) -> String? {
    guard let focused = ax(app, "AXFocusedUIElement" as CFString) else { return nil }
    let el = focused as! AXUIElement
    if let s = ax(el, "AXValue" as CFString) as? String { return s }
    if let n = ax(el, "AXValue" as CFString) as? NSNumber { return n.stringValue }
    return nil
}

func cmdPostKey(_ pid: pid_t, _ code: CGKeyCode, _ flags: UInt64, _ repeatCount: Int) {
    let app = appElement(pid)
    if apiDisabled(app) { fail("API_DISABLED") }
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
        fail("EVENT_CREATE_FAILED")
    }
    if flags != 0 {
        down.flags = CGEventFlags(rawValue: flags)
        up.flags = CGEventFlags(rawValue: flags)
    }
    let before = focusedValue(app)
    for _ in 0..<repeatCount {
        down.postToPid(pid)
        up.postToPid(pid)
    }
    let after = focusedValue(app)
    // Verified only when a readback exists on both sides: a background app
    // usually has no focused value, and that is "not provable", not failure.
    var out: [String: Any] = ["ok": true]
    if let b = before, let a = after {
        out["verified"] = a != b
        if a != b { out["observedChanges"] = ["focusedValue": "changed"] }
    }
    print(json(out))
}

// Background unicode text posting: keys with no US keycode (CJK, emoji) cannot
// be expressed as a virtual key code, so the text is attached to the event
// itself (CGEventKeyboardSetUnicodeString) and still posted into the leased
// app's queue with CGEventPostToPid — no foreground, no global key stream.
func cmdPostUnicode(_ pid: pid_t, _ b64: String) {
    let app = appElement(pid)
    if apiDisabled(app) { fail("API_DISABLED") }
    guard let data = Data(base64Encoded: b64), let text = String(data: data, encoding: .utf8), !text.isEmpty else {
        fail("EMPTY_TEXT")
    }
    // CGEventKeyboardSetUnicodeString takes at most 20 UTF-16 units per event
    // pair, so long text is chunked, never split across a surrogate pair.
    let units = Array(text.utf16)
    var start = 0
    while start < units.count {
        var end = min(start + 20, units.count)
        if end < units.count && UTF16.isTrailSurrogate(units[end]) { end -= 1 }
        var chunk = Array(units[start..<end])
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
            fail("EVENT_CREATE_FAILED")
        }
        down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
        up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
        down.postToPid(pid)
        up.postToPid(pid)
        start = end
    }
    print(json(["ok": true]))
}

// ================= hitpress =================

func cmdHitPress(_ pid: pid_t, _ x: Float, _ y: Float) {
    let sys = AXUIElementCreateSystemWide()
    var elRef: AXUIElement?
    let hr = AXUIElementCopyElementAtPosition(sys, x, y, &elRef)
    if hr.rawValue == -25211 { fail("API_DISABLED") }
    guard hr == AXError.success, let element = elRef else { fail("HIT_TEST_FAILED") }
    var hitPid: pid_t = 0
    let pidr = AXUIElementGetPid(element, &hitPid)
    if pidr != AXError.success || hitPid != pid { fail("FOREIGN_ELEMENT") }
    var cur: AXUIElement? = element
    var found: AXUIElement?
    var d = 0
    while let c = cur, d < 8 {
        if actionsOf(c).contains("AXPress") {
            found = c
            break
        }
        if let parent = ax(c, "AXParent" as CFString) { cur = parent as! AXUIElement }
        d += 1
    }
    guard let target = found else { fail("NO_ACTION") }
    let err = AXUIElementPerformAction(target, "AXPress" as CFString as CFString)
    if err.rawValue == -25211 { fail("API_DISABLED") }
    if err != AXError.success { fail("PERFORM_FAILED") }
    print(json(["ok": true]))
}

// ================= drag =================

// Real-pointer drag (down, interpolated dragged events, up) at screen
// coordinates in points. AX has no generic drag action, so this is the same
// synthesized-input route Windows/Linux use; the caller owns the foreground
// and user-active guards.
func cmdDrag(_ x1: Float, _ y1: Float, _ x2: Float, _ y2: Float, _ steps: Int) {
    let start = CGPoint(x: Double(x1), y: Double(y1))
    let end = CGPoint(x: Double(x2), y: Double(y2))
    let src = CGEventSource(stateID: .hidSystemState)
    func post(_ type: CGEventType, _ p: CGPoint) {
        if let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: .left) {
            e.post(tap: .cghidEventTap)
        }
    }
    post(.mouseMoved, start)
    usleep(80_000)
    post(.leftMouseDown, start)
    usleep(80_000)
    let n = max(steps, 2)
    var last = start
    for i in 1...n {
        let t = Double(i) / Double(n)
        let p = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
        // Dragged events need the per-step delta, or apps treat the sequence
        // as a click at the release point (no selection).
        if let e = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left) {
            e.setIntegerValueField(.mouseEventDeltaX, value: Int64(p.x - last.x))
            e.setIntegerValueField(.mouseEventDeltaY, value: Int64(p.y - last.y))
            e.post(tap: .cghidEventTap)
        }
        last = p
        usleep(30_000)
    }
    usleep(80_000)
    post(.leftMouseUp, end)
    print(json(["ok": true]))
}

// ================= scroll =================

// Wheel-event fallback: move the pointer over the element (no click) and post
// a line-unit scroll wheel event, which the window server routes to the window
// under the pointer. Returns false when the element has no usable bounds.
func wheelScroll(_ target: AXUIElement, _ direction: String, _ amount: Int) -> CGPoint? {
    guard let p = pointAttr(target, "AXPosition" as CFString),
          let s = sizeAttr(target, "AXSize" as CFString), s.width > 0, s.height > 0 else { return nil }
    // The element can extend far beyond what is actually visible (a long
    // document text area reports its full content height): aim at the part
    // inside the surrounding window and the screen.
    let screenSize = NSScreen.main?.frame.size ?? CGSize(width: 1440, height: 900)
    var limit = CGRect(x: 0, y: 0, width: screenSize.width, height: screenSize.height)
    var cur: AXUIElement? = target
    var d = 0
    while let c = cur, d < 10 {
        if (ax(c, "AXRole" as CFString) as? String) == "AXWindow",
           let wp = pointAttr(c, "AXPosition" as CFString),
           let ws = sizeAttr(c, "AXSize" as CFString) {
            limit = CGRect(x: wp.x, y: wp.y, width: ws.width, height: ws.height).intersection(limit)
            break
        }
        cur = ax(c, "AXParent" as CFString) as! AXUIElement?
        d += 1
    }
    let frame = CGRect(x: p.x, y: p.y, width: s.width, height: s.height).intersection(limit)
    let center = frame.isNull || frame.isEmpty
        ? CGPoint(x: p.x + 20, y: p.y + 20)
        : CGPoint(x: frame.midX, y: frame.midY)
    if let mv = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: center, mouseButton: .left) {
        mv.post(tap: .cghidEventTap)
    }
    usleep(30_000)
    let horizontal = direction == "left" || direction == "right"
    let sign: Int32 = (direction == "up" || direction == "left") ? 1 : -1
    let steps = Int32(max(amount, 1)) * 3
    let src = CGEventSource(stateID: .hidSystemState)
    guard let e = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: horizontal ? 2 : 1, wheel1: horizontal ? 0 : sign * steps, wheel2: horizontal ? sign * steps : 0, wheel3: 0) else { return nil }
    e.post(tap: .cghidEventTap)
    return center
}

func cmdScroll(_ pid: pid_t, _ path: [Int], _ direction: String, _ amount: Int) {
    let app = appElement(pid)
    if apiDisabled(app) { fail("API_DISABLED") }
    guard let target = elByPath(app, path) else { fail("ELEMENT_NOT_FOUND") }
    let actionName: String
    switch direction {
    case "up": actionName = "AXScrollUpByLine"
    case "down": actionName = "AXScrollDownByLine"
    case "left": actionName = "AXScrollLeftByLine"
    default: actionName = "AXScrollRightByLine"
    }
    var sc: AXUIElement?
    var cur: AXUIElement? = target
    for _ in 0..<10 {
        guard let c = cur else { break }
        let role = (ax(c, "AXRole" as CFString) as? String) ?? ""
        if role == "AXScrollArea" || role == "AXScrollBar" {
            sc = c
            break
        }
        if let parent = ax(c, "AXParent" as CFString) { cur = parent as! AXUIElement }
    }
    guard let scrollEl = sc else { fail("NO_SCROLLABLE") }
    let role = (ax(scrollEl, "AXRole" as CFString) as? String) ?? ""
    if role == "AXScrollArea" {
        // Most apps expose only the *ByPage variants on their scroll area
        // (Finder, text views); performing the exact *ByLine action blindly
        // failed with PERFORM_FAILED. Prefer the requested action, then the
        // page variant, then whatever scroll action the element supports.
        let supported = actionsOf(scrollEl)
        let byPage = actionName.replacingOccurrences(of: "ByLine", with: "ByPage")
        let chosen = supported.contains(actionName)
            ? actionName
            : (supported.contains(byPage) ? byPage : supported.first { $0.hasPrefix("AXScroll") })
        if let act = chosen {
            var performed = true
            for _ in 0..<amount {
                let r = AXUIElementPerformAction(scrollEl, act as CFString)
                if r.rawValue == -25211 { fail("API_DISABLED") }
                if r != AXError.success { performed = false; break }
            }
            if performed { print(json(["ok": true, "mechanism": "ax:scroll"])); return }
        }
        // The AX action is advertised but refused (TextEdit answers
        // kAXErrorActionUnsupported for every scroll action): synthesize a
        // wheel event over the element instead.
        if wheelScroll(target, direction, amount) != nil {
            print(json(["ok": true, "mechanism": "cgevent:wheel"]))
            return
        }
        fail("PERFORM_FAILED")
    }
    let val = (ax(scrollEl, "AXValue" as CFString) as? NSNumber)?.doubleValue ?? Double.nan
    let mn = (ax(scrollEl, "AXMinValue" as CFString) as? NSNumber)?.doubleValue ?? Double.nan
    let mx = (ax(scrollEl, "AXMaxValue" as CFString) as? NSNumber)?.doubleValue ?? Double.nan
    guard !val.isNaN, !mn.isNaN, !mx.isNaN else { fail("VALUE_UNREADABLE") }
    let step = 0.1
    let nv = (direction == "up" || direction == "left") ? val - step : val + step
    let clamped = min(max(nv, mn), mx)
    let err = AXUIElementSetAttributeValue(scrollEl, "AXValue" as CFString, NSNumber(value: clamped))
    if err.rawValue == -25211 { fail("API_DISABLED") }
    if err != AXError.success { fail("SET_VALUE_FAILED") }
    // Read back the scrollbar position: the set can be clamped or ignored.
    // Only a real change is an observed change.
    let after = (ax(scrollEl, "AXValue" as CFString) as? NSNumber)?.doubleValue ?? Double.nan
    var out: [String: Any] = ["ok": true]
    if !after.isNaN {
        out["verified"] = after != val
        if after != val { out["observedChanges"] = ["scrollValue": after] }
    }
    print(json(out))
}

// ================= frontmost / idle / name =================

// The frontmost app's pid, read through the AX system-wide element instead of
// spawning an osascript process. nil when the AX API is unavailable.
// Callers may pass 0 for "the focused app" (readDarwinWindowState documents
// that default): resolve it to the frontmost pid instead of operating on pid 0,
// whose AX element exposes nothing and silently yields an empty tree.
func resolvedPid(_ s: String) -> pid_t? {
    guard let raw = pid_t(s) else { return nil }
    return raw > 0 ? raw : frontmostPid()
}

func frontmostPid() -> pid_t? {
    let sys = AXUIElementCreateSystemWide()
    if let appRef = ax(sys, "AXFocusedApplication" as CFString) {
        var fgPid: pid_t = 0
        if AXUIElementGetPid(appRef as! AXUIElement, &fgPid) == AXError.success && fgPid > 0 {
            return fgPid
        }
    }
    // SSH sessions (and some macOS builds) reject AXFocusedApplication with
    // kAXErrorCannotComplete (-25204) even with Accessibility granted. The
    // frontmost normal window's owner is the next best answer and needs no AX.
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    for w in list {
        if let layer = w[kCGWindowLayer as String] as? Int, layer == 0,
           let owner = w[kCGWindowOwnerPID as String] as? pid_t, owner > 0 {
            return owner
        }
    }
    return nil
}

// True when the screen is locked or the login UI covers it.
func lockScreenUp() -> Bool {
    // Canonical answer from the session dictionary (what IOConsoleLocked
    // mirrors). frontmost is NOT reliable for this: while locked it keeps
    // answering with the last active app, and the lock window is not always
    // the first window in z-order.
    if let session = CGSessionCopyCurrentDictionary() as? [String: Any],
       let locked = session["CGSSessionScreenIsLocked"] as? Bool {
        return locked
    }
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
          let first = list.first else { return false }
    return (first[kCGWindowOwnerName as String] as? String) == "loginwindow"
}

func appName(_ pid: pid_t) -> String {
    if let name = NSRunningApplication(processIdentifier: pid)?.localizedName, !name.isEmpty {
        return name
    }
    return (ax(appElement(pid), "AXTitle" as CFString) as? String) ?? ""
}

// Seconds since the user's last HID input, straight from IOKit (the number
// ioreg prints as HIDIdleTime) instead of an ioreg | awk pipeline. -1 when
// the property cannot be read.
func userIdleSeconds() -> Double {
    var iterator: io_iterator_t = 0
    guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"), &iterator) == KERN_SUCCESS else {
        return -1
    }
    defer { IOObjectRelease(iterator) }
    let service = IOIteratorNext(iterator)
    guard service != 0 else { return -1 }
    defer { IOObjectRelease(service) }
    guard let prop = IORegistryEntryCreateCFProperty(service, "HIDIdleTime" as CFString, kCFAllocatorDefault, 0) else {
        return -1
    }
    guard let num = prop.takeRetainedValue() as? NSNumber else { return -1 }
    return num.doubleValue / 1_000_000_000.0
}

// ================= windowid =================

func cmdWindowId(_ pid: pid_t) {
    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        print(json([:]))
        return
    }
    var bestID = 0
    var bestArea = 0.0
    for w in list {
        guard let ownerPid = w[kCGWindowOwnerPID as String] as? Int, ownerPid == pid else { continue }
        guard let layer = w[kCGWindowLayer as String] as? Int, layer == 0 else { continue }
        guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
        let width = (b["Width"] as? Double) ?? 0
        let height = (b["Height"] as? Double) ?? 0
        let area = width * height
        if area > bestArea {
            bestArea = area
            bestID = w[kCGWindowNumber as String] as? Int ?? 0
        }
    }
    if bestID > 0 {
        print(json(["id": bestID]))
    } else {
        print(json([:]))
    }
}

// ================= dispatch =================

func dispatch(_ args: [String]) {
    guard args.count >= 2 else { fail("USAGE") }
    switch args[1] {
    case "probe":
        let sysProbe = AXUIElementCreateSystemWide()
        let errProbe = axErr(sysProbe, "AXRole" as CFString)
        print(json(["ok": errProbe == AXError.success]))
    case "trusted":
        // AXIsProcessTrusted only reads; the prompt option makes macOS show
        // the "X would like to control this computer" dialog, which names the
        // identity TCC attributes the call to (the reason this tool exists
        // for diagnosing empty trees).
        let wantPrompt = args.count >= 3 && args[2] == "prompt"
        let trustOpts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: wantPrompt] as CFDictionary
        print(json(["ok": true, "trusted": AXIsProcessTrustedWithOptions(trustOpts)]))
    case "tree":
        guard args.count >= 3, let pid = resolvedPid(args[2]) else { fail("ARGS") }
        cmdTree(pid)
    case "press":
        guard args.count >= 4, let pid = resolvedPid(args[2]), let path = parsePath(args[3]) else { fail("ARGS") }
        cmdPress(pid, path)
    case "setvalue":
        guard args.count >= 5, let pid = resolvedPid(args[2]), let path = parsePath(args[3]) else { fail("ARGS") }
        cmdSetValue(pid, path, args[4])
    case "postkey":
        guard args.count >= 6, let pid = resolvedPid(args[2]), let code = CGKeyCode(args[3]),
              let flags = UInt64(args[4]), let rep = Int(args[5]) else { fail("ARGS") }
        cmdPostKey(pid, code, flags, rep)
    case "postunicode":
        guard args.count >= 4, let pid = resolvedPid(args[2]) else { fail("ARGS") }
        cmdPostUnicode(pid, args[3])
    case "confirmfocused":
        guard args.count >= 3, let pid = resolvedPid(args[2]) else { fail("ARGS") }
        cmdConfirmFocused(pid)
    case "confirmpath":
        guard args.count >= 4, let pid = resolvedPid(args[2]), let path = parsePath(args[3]) else { fail("ARGS") }
        cmdConfirmPath(pid, path)
    case "hitpress":
        guard args.count >= 5, let pid = resolvedPid(args[2]), let x = Float(args[3]), let y = Float(args[4]) else { fail("ARGS") }
        cmdHitPress(pid, x, y)
    case "scroll":
        guard args.count >= 6, let pid = resolvedPid(args[2]), let path = parsePath(args[3]), let rep = Int(args[5]) else { fail("ARGS") }
        cmdScroll(pid, path, args[4], rep)
    case "drag":
        guard args.count >= 6, let x1 = Float(args[2]), let y1 = Float(args[3]),
              let x2 = Float(args[4]), let y2 = Float(args[5]) else { fail("ARGS") }
        cmdDrag(x1, y1, x2, y2, args.count >= 7 ? (Int(args[6]) ?? 10) : 10)
    case "setfocused":
        // Text entry into whatever element the target app has focused, without
        // an input method: osascript keystroke goes through the IME and mangles
        // CJK text, and CGEvent unicode injection is silently dropped by
        // NSTextInputClient apps.
        guard args.count >= 4, let pid = resolvedPid(args[2]),
              let data = Data(base64Encoded: args[3]),
              let text = String(data: data, encoding: .utf8) else { fail("ARGS") }
        let app = appElement(pid)
        if apiDisabled(app) { fail("API_DISABLED") }
        guard let focused = ax(app, "AXFocusedUIElement" as CFString) as! AXUIElement? else { fail("NO_FOCUSED") }
        // Insert at the caret/selection like typing, instead of replacing the
        // whole value: the range is in UTF-16 units, same as NSString.
        let current = (ax(focused, "AXValue" as CFString) as? String) ?? ""
        let ns = current as NSString
        var loc = ns.length
        var len = 0
        if let raw = ax(focused, "AXSelectedTextRange" as CFString), CFGetTypeID(raw as CFTypeRef) == AXValueGetTypeID() {
            var r = CFRange()
            if AXValueGetValue(raw as! AXValue, .cfRange, &r), r.location >= 0, r.location <= ns.length {
                loc = r.location
                len = max(0, min(r.length, ns.length - loc))
            }
        }
        let next = ns.replacingCharacters(in: NSRange(location: loc, length: len), with: text)
        let err = AXUIElementSetAttributeValue(focused, "AXValue" as CFString, next as CFString)
        if err.rawValue == -25211 { fail("API_DISABLED") }
        if err == AXError.attributeUnsupported || err == AXError.notImplemented { fail("NO_VALUE_ATTRIBUTE") }
        if err != AXError.success { fail("SET_VALUE_FAILED") }
        // Keep the caret after the inserted text so a following type_text appends.
        var caret = CFRange(location: loc + (text as NSString).length, length: 0)
        if let cv = AXValueCreate(.cfRange, &caret) {
            _ = AXUIElementSetAttributeValue(focused, "AXSelectedTextRange" as CFString, cv)
        }
        print(json(["ok": true]))
    case "windowid":
        guard args.count >= 3, let pid = resolvedPid(args[2]) else { fail("ARGS") }
        cmdWindowId(pid)
    case "frontmost":
        let fg = frontmostPid() ?? 0
        let out: [String: Any] = ["ok": fg > 0, "pid": Int(fg), "name": fg > 0 ? appName(fg) : "", "lockScreen": lockScreenUp()]
        print(json(out))
    case "idle":
        print(json(["ok": true, "idleSeconds": userIdleSeconds()]))
    case "screen":
        // Screen geometry in points (what AX bounds and CGEvent coordinates
        // use) plus the backing scale: screencapture on a Retina display
        // produces scale*x pixels, so callers resize the capture to points.
        if let scr = NSScreen.main {
            print(json(["ok": true, "width": Int(scr.frame.width), "height": Int(scr.frame.height), "scale": Double(scr.backingScaleFactor)]))
        } else {
            print(json(["ok": false]))
        }
    case "name":
        guard args.count >= 3, let pid = resolvedPid(args[2]) else { fail("ARGS") }
        print(json(["ok": true, "name": appName(pid)]))
    default:
        fail("UNKNOWN_CMD")
    }
}

// ================= server (resident helper) =================

// One request is handled in a forked child so the command implementations
// keep their exact one-shot semantics (they print one JSON object and may
// exit on failure) without ever killing the resident server. The parent
// forwards the child's stdout as the response line tagged with the request
// id. No exec, no swiftc, no process startup — the expensive part is gone.
// Swift 6 marks fork() unavailable on Darwin, but the resident server still
// needs one forked child per request so a crashing command cannot kill it.
// Declare the libc symbol under another Swift name to bypass availability.
@_silgen_name("fork") private func c_fork() -> pid_t

func runChild(_ argv: [String]) -> String {
    var fds: [Int32] = [0, 0]
    guard pipe(&fds) == 0 else { return "" }
    let pid = c_fork()
    if pid < 0 {
        close(fds[0])
        close(fds[1])
        return ""
    }
    if pid == 0 {
        close(fds[0])
        dup2(fds[1], STDOUT_FILENO)
        close(fds[1])
        setbuf(stdout, nil)
        dispatch(["oma-ax"] + argv)
        exit(0)
    }
    close(fds[1])
    let handle = FileHandle(fileDescriptor: fds[0], closeOnDealloc: true)
    let data = handle.readDataToEndOfFile()
    var status: Int32 = 0
    waitpid(pid, &status, 0)
    return String(data: data, encoding: .utf8) ?? ""
}

func handleRequest(_ line: String) {
    guard !line.isEmpty, let data = line.data(using: .utf8),
          let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
    let reqId = (obj["id"] as? Int) ?? 0
    let ops = (obj["ops"] as? [[String: Any]]) ?? []
    var results: [Any] = []
    for op in ops {
        var argv: [String] = []
        if let arr = op["argv"] as? [String] {
            argv = arr
        } else if let text = op["line"] as? String {
            argv = text.split(separator: " ").map(String.init)
        }
        let out = runChild(argv).trimmingCharacters(in: .whitespacesAndNewlines)
        if let d = out.data(using: .utf8),
           let parsed = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] {
            results.append(parsed)
        } else {
            results.append(["ok": false, "error": "NO_OUTPUT"])
        }
    }
    if results.count == 1, var single = results[0] as? [String: Any] {
        single["id"] = reqId
        print(json(single))
    } else {
        print(json(["id": reqId, "results": results]))
    }
    fflush(stdout)
}

// Polls the request file (the Node client appends one JSON line per request)
// and answers on stdout (the launcher redirects it to the response file).
// Complete lines only: a partially written line stays buffered until its
// newline arrives.
func runServer(_ requestPath: String) {
    print(json(["ready": true]))
    fflush(stdout)
    var offset: UInt64 = 0
    var pending = ""
    var lastActivity = Date()
    while true {
        guard let fh = FileHandle(forReadingAtPath: requestPath) else {
            usleep(100_000)
            continue
        }
        fh.seek(toFileOffset: offset)
        let data = fh.readDataToEndOfFile()
        offset = fh.offsetInFile
        fh.closeFile()
        if data.isEmpty {
            // Reclaim an unused helper instead of leaving it behind forever;
            // the client restarts one lazily on the next request.
            if Date().timeIntervalSince(lastActivity) > 600 { exit(0) }
            usleep(50_000)
            continue
        }
        lastActivity = Date()
        pending += String(data: data, encoding: .utf8) ?? ""
        while let nl = pending.firstIndex(of: "\\n") {
            let line = String(pending[..<nl])
            pending = String(pending[pending.index(after: nl)...])
            handleRequest(line)
        }
    }
}

// ================= main =================

let cliArgs = CommandLine.arguments
if cliArgs.count >= 3 && cliArgs[1] == "--server" {
    runServer(cliArgs[2])
} else {
    dispatch(cliArgs)
}
`;

interface SwiftAxResult {
  ok?: boolean;
  error?: string;
  elements?: RawAxElement[];
  truncated?: boolean;
  id?: number;
  pid?: number;
  name?: string;
  idleSeconds?: number;
  /** True when the lock screen owns the topmost window (frontmost op). */
  lockScreen?: boolean;
  /** Screen size in points and backing scale (the `screen` op). */
  width?: number;
  height?: number;
  scale?: number;
  verified?: boolean;
  observedChanges?: Record<string, unknown>;
}

// The compiled tool is cached under the user's app-support dir, keyed by the
// source hash (see darwinAxPaths) — NOT /tmp. /tmp is world-writable (any
// process can overwrite the binary or trigger a rebuild) and is cleared on
// reboot, which twice silently regressed the AX layer to an older embedded
// source during the macOS 15 regression hunt. A hash-named binary is
// immutable: the embedded source never changes, so the tool is compiled at
// most once per install and the old mtime-compare dance disappears entirely.
// The resident helper keeps one process per transport alive (see
// darwin-ax-client.ts); the same hash-keyed binary backs its one-shot CLI.

/**
 * Resident AX clients, one per transport. Keyed by the base runner so a
 * per-action counting wrapper reuses the same helper process; the key is
 * unwrapped to the bottom of the wrapper chain.
 */
const darwinAxClients = new WeakMap<object, DarwinAxClient>();
/** Stable per-transport id used to keep protocol files from colliding. */
const darwinAxTransportIds = new WeakMap<object, number>();
let nextDarwinAxTransportId = 1;

function darwinAxClientKey(runner: ExecRunner): object {
  let current: ExecRunner = runner;
  const seen = new Set<ExecRunner>();
  while (!seen.has(current)) {
    seen.add(current);
    const base = (current as ExecRunner & { base?: ExecRunner }).base;
    if (!base) break;
    current = base;
  }
  return current as object;
}

function darwinAxTransportId(key: object): number {
  let id = darwinAxTransportIds.get(key);
  if (id === undefined) {
    id = nextDarwinAxTransportId++;
    darwinAxTransportIds.set(key, id);
  }
  return id;
}

export function getDarwinAxClient(
  runner: ExecRunner,
  logger?: Logger,
  bundledDir?: string,
): DarwinAxClient {
  const key = darwinAxClientKey(runner);
  let client = darwinAxClients.get(key);
  if (!client || client.isStopped) {
    client = new DarwinAxClient({
      source: SWIFT_AX_TOOL_SOURCE,
      discriminator: `t${darwinAxTransportId(key)}`,
      ...(logger ? { logger } : {}),
      ...(bundledDir ? { bundledDir } : {}),
    });
    darwinAxClients.set(key, client);
  } else if (logger) {
    client.attachLogger(logger);
  }
  return client;
}

/**
 * Run the Swift AX tool through the resident helper. A normal call is one
 * helper round trip (no swiftc check, no per-action process start): the
 * helper is compiled once per embedded source and kept alive per transport.
 * Returns the parsed JSON result, or null when the command fails or emits no
 * valid JSON — callers must treat null as a graceful degradation signal,
 * never throw.
 */
export async function runSwiftAx(
  runner: ExecRunner,
  args: string[],
  timeoutMs = AX_TOOL_TIMEOUT_MS,
): Promise<SwiftAxResult | null> {
  return (await getDarwinAxClient(runner).request(runner, args, {
    timeoutMs,
  })) as SwiftAxResult | null;
}

/** One helper round trip for several subcommands (merged queries, C2). */
export async function runSwiftAxBatch(
  runner: ExecRunner,
  ops: string[][],
  timeoutMs = AX_TOOL_TIMEOUT_MS,
): Promise<(SwiftAxResult | null)[]> {
  const results = await getDarwinAxClient(runner).requestBatch(runner, ops, { timeoutMs });
  return results as (SwiftAxResult | null)[];
}

/**
 * Run a shell command and a helper request that observes its effect in ONE
 * SSH round trip (e.g. activate the app, then read the frontmost pid).
 */
export async function runSwiftAxWithPrefix(
  runner: ExecRunner,
  prefixCommand: string,
  ops: string[][],
  timeoutMs = AX_TOOL_TIMEOUT_MS,
): Promise<(SwiftAxResult | null)[]> {
  const results = await getDarwinAxClient(runner).requestWithPrefix(runner, prefixCommand, ops, {
    timeoutMs,
  });
  return results as (SwiftAxResult | null)[];
}

/**
 * One-shot CLI mode for diagnostics: exec the already-compiled hash-keyed
 * binary directly, without the resident server. Same JSON contract as the
 * helper.
 */
export async function runSwiftAxOnce(
  runner: ExecRunner,
  args: string[],
  timeoutMs = AX_TOOL_TIMEOUT_MS,
): Promise<SwiftAxResult | null> {
  const paths = darwinAxPaths(SWIFT_AX_TOOL_SOURCE);
  try {
    const res = await runner.exec(`"${paths.binary}" ${args.join(' ')}`, { timeoutMs });
    const trimmed = res.stdout.trim();
    if (!trimmed) return null;
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? (parsed as SwiftAxResult) : null;
  } catch {
    return null;
  }
}

/** kCGEventFlagMaskShift — required by uppercase/symbol-shifted keys. */
const CG_EVENT_FLAG_SHIFT = 0x020000;

/**
 * ASCII character -> macOS virtual key code + Shift flag (US ANSI layout).
 * Uppercase letters and symbol-shifted punctuation need the Shift flag;
 * characters without a US-layout keycode (e.g. CJK) resolve to null and
 * skip straight to the synthesized-input fallback. Key codes are hardware
 * scan codes — unlike the keystroke fallback they are layout-independent.
 */
const MAC_ASCII_KEY_CODES: Record<string, { code: number; shift: boolean }> = (() => {
  const plain: Array<[string, number]> = [
    ['a', 0],
    ['s', 1],
    ['d', 2],
    ['f', 3],
    ['h', 4],
    ['g', 5],
    ['z', 6],
    ['x', 7],
    ['c', 8],
    ['v', 9],
    ['b', 11],
    ['q', 12],
    ['w', 13],
    ['e', 14],
    ['r', 15],
    ['y', 16],
    ['t', 17],
    ['o', 31],
    ['u', 32],
    ['i', 34],
    ['p', 35],
    ['l', 37],
    ['j', 38],
    ['k', 40],
    ['n', 45],
    ['m', 46],
    ['1', 18],
    ['2', 19],
    ['3', 20],
    ['4', 21],
    ['5', 23],
    ['6', 22],
    ['7', 26],
    ['8', 28],
    ['9', 25],
    ['0', 29],
    [' ', 49],
    ['-', 27],
    ['=', 24],
    ['[', 33],
    [']', 30],
    ['\\', 42],
    [';', 41],
    ["'", 39],
    [',', 43],
    ['.', 47],
    ['/', 44],
    ['`', 50],
  ];
  const shifted: Array<[string, number]> = [
    ['~', 50],
    ['!', 18],
    ['@', 19],
    ['#', 20],
    ['$', 21],
    ['%', 23],
    ['^', 22],
    ['&', 26],
    ['*', 28],
    ['(', 25],
    [')', 29],
    ['_', 27],
    ['+', 24],
    ['{', 33],
    ['}', 30],
    ['|', 42],
    [':', 41],
    ['"', 39],
    ['<', 43],
    ['>', 47],
    ['?', 44],
  ];
  const map: Record<string, { code: number; shift: boolean }> = {};
  for (const [ch, code] of plain) map[ch] = { code, shift: false };
  for (const [ch, code] of shifted) map[ch] = { code, shift: true };
  for (let i = 0; i < 26; i++) {
    const lower = String.fromCharCode(97 + i);
    const upper = String.fromCharCode(65 + i);
    if (map[lower]) map[upper] = { code: map[lower].code, shift: true };
  }
  return map;
})();

/** CGEvent modifier masks, for combo keys and the System Events fallback. */
const CG_EVENT_FLAG_COMMAND = 0x001000;
const CG_EVENT_FLAG_CONTROL = 0x040000;
const CG_EVENT_FLAG_ALTERNATE = 0x080000;

/** Modifier prefix name -> CGEvent flag mask. "Meta" is the cross-platform
 * name agents emit; on macOS it means Command. */
const MAC_MODIFIER_FLAGS: Record<string, number> = {
  Cmd: CG_EVENT_FLAG_COMMAND,
  Command: CG_EVENT_FLAG_COMMAND,
  Meta: CG_EVENT_FLAG_COMMAND,
  Super: CG_EVENT_FLAG_COMMAND,
  Win: CG_EVENT_FLAG_COMMAND,
  Windows: CG_EVENT_FLAG_COMMAND,
  Ctrl: CG_EVENT_FLAG_CONTROL,
  Control: CG_EVENT_FLAG_CONTROL,
  Alt: CG_EVENT_FLAG_ALTERNATE,
  Option: CG_EVENT_FLAG_ALTERNATE,
  Opt: CG_EVENT_FLAG_ALTERNATE,
  Shift: CG_EVENT_FLAG_SHIFT,
};

/**
 * Resolve a press_key value to a virtual key code + modifier flags, or null
 * when the key has no US-layout keycode (CJK characters etc.). Supports
 * single keys ("l", "Return", "F5") and combo keys ("Cmd+L", "Meta+A",
 * "Ctrl+Shift+Z") — the base letter is matched lowercase so the Shift flag
 * comes only from an explicit Shift modifier, never from the letter case.
 */
function macKeyToKeyEvent(key: string): { code: number; flags: number } | null {
  const named = MAC_KEY_CODES[key];
  if (named !== undefined) return { code: named, flags: 0 };
  if (key.length === 1) {
    const m = MAC_ASCII_KEY_CODES[key];
    if (m) return { code: m.code, flags: m.shift ? CG_EVENT_FLAG_SHIFT : 0 };
  }
  const parts = key.split('+');
  if (parts.length >= 2) {
    let flags = 0;
    for (const mod of parts.slice(0, -1)) {
      const f = MAC_MODIFIER_FLAGS[mod];
      if (f === undefined) return null;
      flags |= f;
    }
    const baseRaw = parts[parts.length - 1];
    let code = MAC_KEY_CODES[baseRaw];
    if (code === undefined && baseRaw.length === 1) {
      const m = MAC_ASCII_KEY_CODES[baseRaw.toLowerCase()];
      if (m) code = m.code;
    }
    if (code === undefined) return null;
    return { code, flags };
  }
  return null;
}

/** Map CGEvent flags to the System Events `key code ... using {...}`
 * modifier list (empty when no modifiers). */
function macModifiersAppleScript(flags: number): string {
  const mods: string[] = [];
  if (flags & CG_EVENT_FLAG_COMMAND) mods.push('command down');
  if (flags & CG_EVENT_FLAG_SHIFT) mods.push('shift down');
  if (flags & CG_EVENT_FLAG_CONTROL) mods.push('control down');
  if (flags & CG_EVENT_FLAG_ALTERNATE) mods.push('option down');
  return mods.length > 0 ? ` using {${mods.join(', ')}}` : '';
}

/** Number of grapheme clusters (Intl.Segmenter when available). */
function graphemeCount(value: string): number {
  if (typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(segmenter.segment(value)).length;
  }
  return Array.from(value).length;
}

/**
 * Whether a press_key value is literal text (a single grapheme, not a named
 * key, not a modifier combo) that can only be delivered as unicode. Named
 * keys without a keycode and combos are rejected, never typed literally.
 */
function isUnicodeTextKey(key: string): boolean {
  if (!key || key.includes('+')) return false;
  if (MAC_KEY_CODES[key] !== undefined) return false;
  return graphemeCount(key) === 1;
}

/** Cap for injected text (64KB); oversized payloads are truncated. */
const MAX_AX_TEXT_LENGTH = 64 * 1024;

/**
 * Build a safe `osascript` keystroke command for macOS.
 *
 * Two layers of quoting are involved and BOTH must be handled:
 *   1. AppleScript string literal — escape `\` and `"` so the text stays a
 *      single string argument to `keystroke`.
 *   2. POSIX shell — the whole `-e` script is passed as one argv element via
 *      single-quote wrapping (`quoteShellArg`), so a `'` / `$` / backtick in
 *      the user text can no longer break out of the quoting and inject a
 *      command. Previously only `\` and `"` were escaped and the script was
 *      wrapped in raw single quotes, so any `'` in the text escaped the shell
 *      quoting → arbitrary command execution over SSH.
 */
export function macKeystrokeCommand(text: string): string {
  const appleScriptSafe = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const script = `tell application "System Events" to keystroke "${appleScriptSafe}"`;
  return `osascript -e ${quoteShellArg(script)}`;
}

/**
 * Bring the app with the given pid to the front via System Events.
 * Used only *before* degraded synthesized-input fallbacks (keystroke), so
 * the typed text lands in the leased app instead of whatever is currently
 * frontmost. The pid is an integer, so injection into the AppleScript is
 * impossible.
 */
export function macActivateAppCommand(pid: number): string {
  const script = `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`;
  return `osascript -e ${quoteShellArg(script)}`;
}

/**
 * One helper round trip for the foreground facts the focus guard needs:
 * frontmost pid/name and user idle seconds (IOHIDIdleTime read natively
 * inside the helper, no ioreg/osascript processes). Unknown fields are
 * omitted — callers must never block on an unknown answer.
 */
interface ForegroundProbe {
  frontmostPid?: number;
  frontmostName?: string;
  idleSeconds?: number;
}

async function probeForeground(runner: ExecRunner): Promise<ForegroundProbe> {
  const [frontmost, idle] = await runSwiftAxBatch(runner, [['frontmost'], ['idle']]);
  const probe: ForegroundProbe = {};
  if (typeof frontmost?.pid === 'number' && frontmost.pid > 0) {
    probe.frontmostPid = frontmost.pid;
  }
  if (typeof frontmost?.name === 'string' && frontmost.name) {
    probe.frontmostName = frontmost.name;
  }
  if (typeof idle?.idleSeconds === 'number' && idle.idleSeconds >= 0) {
    probe.idleSeconds = idle.idleSeconds;
  }
  return probe;
}

/**
 * Bring the app to the front and verify it actually became frontmost.
 * Used only before degraded synthesized-input fallbacks (`key code` /
 * keystroke) so the keys land in the leased app instead of whatever the
 * user has on top — mirrors the Windows SetForegroundWindow + verification
 * pattern. The background AX/CGEvent routes never call this (C4).
 */
async function ensureAppFrontmost(runner: ExecRunner, pid: number): Promise<boolean> {
  // Activation is asynchronous on the app side: one probe right after the
  // osascript activate can race the window server. Retry a few times before
  // declaring failure (each attempt is one merged SSH round trip).
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // Activation and its verification share one SSH round trip: the helper
      // request runs right after osascript in the same invocation.
      const [probe] = await runSwiftAxWithPrefix(runner, macActivateAppCommand(pid), [
        ['frontmost'],
      ]);
      if (probe?.pid === pid) return true;
    } catch {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

/**
 * The pid of the app currently holding the foreground (helper query),
 * undefined when the query fails (TCC, no frontmost app) — callers must not
 * block on an unknown answer.
 */
async function getFrontmostPid(runner: ExecRunner): Promise<number | undefined> {
  return (await probeForeground(runner)).frontmostPid;
}

interface FrontmostSwap {
  ok: boolean;
  /** Failure reason when !ok (the user is active — the foreground must not be stolen). */
  error?: string;
  /** The app that held the foreground before the swap; restore target. */
  prevFgPid?: number;
}

/** Guard values shared by every input-injecting darwin path. */
function inputGuardOptions(action: Action, injectionClock?: InjectionClock): UserActivityOptions {
  return {
    userActiveMs: action.userActiveMs,
    userActiveWaitMs: action.userActiveWaitMs,
    force: action.force,
    injectionClock,
  };
}

/** Record that the call about to run injects input the idle counter sees. */
function markInjection(injectionClock?: InjectionClock): void {
  injectionClock?.mark();
}

/** Idle time of the foreground user in ms (undefined when the probe fails). */
async function sampleIdleMs(runner: ExecRunner): Promise<number | undefined> {
  const probe = await probeForeground(runner);
  return probe.idleSeconds === undefined ? undefined : probe.idleSeconds * 1000;
}

/**
 * Activity gate for physical injection that is NOT bound to a foreground
 * window (`click at` coordinate clicks, double clicks): the synthesized event
 * is addressed by screen point, so there is no app to activate and no
 * foreground to hand back. It still refuses or waits while the user is
 * actively using the computer, with the same threshold/wait/force semantics
 * as every other platform (see waitForUserIdle).
 */
async function guardPhysicalInput(
  runner: ExecRunner,
  options: UserActivityOptions,
): Promise<FrontmostSwap> {
  const gate = await waitForUserIdle(() => sampleIdleMs(runner), options);
  return gate.ok ? { ok: true } : { ok: false, error: gate.error };
}

/**
 * Ensure synthesized (frontmost-bound) input would reach the leased app:
 * refuse while the user is actively using the computer, then activate and
 * verify. Returns false when the app cannot be brought to the front — the
 * caller must fail rather than post keys into the user's app. Mirrors the
 * Windows USER_ACTIVE guard + foreground hand-back pattern.
 *
 * The activity gate only runs when a foreground swap is actually needed
 * (the target is not frontmost): on macOS the injected keystroke itself
 * refreshes HIDIdleTime, so gating the already-frontmost case would make a
 * key chain block on its own previous injection. A coordinate injection that
 * does not swap the foreground is gated unconditionally by
 * guardPhysicalInput instead.
 */
async function requireFrontmostForInput(
  runner: ExecRunner,
  pid: number | undefined,
  options: UserActivityOptions,
): Promise<FrontmostSwap> {
  if (pid === undefined || pid <= 0) {
    // No app to bind to: the keys still land in the frontmost app, so only
    // the user-activity gate applies.
    return guardPhysicalInput(runner, options);
  }
  // One helper round trip answers "is the leased app frontmost?" and "is the
  // user active?" together.
  let probe = await probeForeground(runner);
  if (probe.frontmostPid === pid) return { ok: true };
  const gate = await waitForUserIdle(
    async () => {
      probe = await probeForeground(runner);
      return probe.idleSeconds === undefined ? undefined : probe.idleSeconds * 1000;
    },
    options,
    { idleMs: probe.idleSeconds === undefined ? undefined : probe.idleSeconds * 1000 },
  );
  if (!gate.ok) return { ok: false, error: gate.error };
  const prevFgPid = probe.frontmostPid;
  if (!(await ensureAppFrontmost(runner, pid))) {
    return { ok: false, error: 'Could not foreground target app' };
  }
  return { ok: true, prevFgPid };
}

/**
 * Hand the foreground back to the app that held it before an agent-initiated
 * activation, but only while the target still holds it — a third app means
 * the user/OS switched, never yank it away.
 */
async function restoreFrontmost(
  runner: ExecRunner,
  targetPid: number | undefined,
  prevFgPid?: number,
): Promise<boolean> {
  if (!prevFgPid || !targetPid || prevFgPid === targetPid) return false;
  // A third app (or the user) switched after the agent activation — never
  // yank the foreground away from it. An unknown answer (helper down) is not
  // a reason to leave the agent's app in front: attempt the hand-back.
  const current = await getFrontmostPid(runner);
  if (current !== undefined && current !== targetPid) return false;
  try {
    await runner.exec(macActivateAppCommand(prevFgPid));
    return true;
  } catch {
    return false;
  }
}

/**
 * List running macOS applications via osascript — visible processes (those
 * with windows on the desktop). Shared by the SSH provider and the local
 * macOS provider (local-darwin).
 */
export async function listDarwinApps(runner: ExecRunner): Promise<AppInfo[]> {
  try {
    const result = await runner.exec(
      `osascript -e 'tell application "System Events" to get name of every process whose visible is true'`,
    );
    const names = result.stdout
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return names.map((name) => ({
      appId: name,
      name,
      running: true,
      windows: [],
    }));
  } catch {
    return [];
  }
}

export interface DarwinWindowState {
  screenshotBase64: string;
  windowTitle: string;
  elements: UIElement[];
  /** True when the frontmost process is loginwindow (screen locked / at the login screen). */
  locked?: boolean;
  /** Screen size in points (the coordinate space of AX bounds and clicks). */
  display?: { width: number; height: number };
  /** Human-readable note when the AX tree could not be read (e.g. TCC). */
  axError?: string;
}

/** Notice appended to the agent-visible state when the screen is locked. */
export const DARWIN_LOCKED_NOTICE =
  'The Mac screen is at the login/lock screen (frontmost process: loginwindow). ' +
  'The user session may still be active, but visual control requires the screen to be ' +
  'unlocked — ask the user to unlock the Mac; do not attempt to type credentials.';

/**
 * Read the current state of the remote macOS desktop: screenshot, front
 * process name and the accessibility (AX) tree. Every step degrades
 * gracefully (never throws): a failed/non-JSON helper result silently
 * yields an empty element list.
 *
 * One helper round trip answers the whole query (C2): frontmost pid/name,
 * the AX tree, the leased app's name and its CGWindowNumber. Only the
 * screenshot stays a separate call, and only when it was asked for.
 *
 * @param pid target app pid for the AX tree; 0 (default) = focused app.
 */
export async function readDarwinWindowState(
  runner: ExecRunner,
  leaseId: string,
  pid?: number,
  options?: { screenshot?: boolean },
): Promise<DarwinWindowState> {
  const targetPid = pid !== undefined && pid > 0 ? pid : 0;
  // Frontmost name identifies the locked-screen case (loginwindow); with a
  // lease pid the app's own name is the title. NOTE: `front process` is NOT
  // reliable here — on macOS 15 it reports "loginwindow" even when the screen
  // is unlocked and a real app is frontmost (observed with OhMyAgent:
  // lsappinfo front + `frontmost is true` said ohmyagent-desktop while
  // `front process` said loginwindow). The AX frontmost query reflects the
  // actual focused app (loginwindow only when the lock/login UI really covers
  // the screen), so lock detection keys on it.
  const ops: string[][] = [['frontmost'], ['tree', String(targetPid)], ['screen']];
  if (targetPid > 0) ops.push(['name', String(targetPid)], ['windowid', String(targetPid)]);
  const [frontmost, treeResult, screenResult, nameResult, windowResult] = await runSwiftAxBatch(
    runner,
    ops,
  );

  const frontmostName = typeof frontmost?.name === 'string' ? frontmost.name.trim() : '';
  let windowTitle = truncateStdout(frontmostName);
  const locked = frontmostName.toLowerCase() === 'loginwindow' || frontmost?.lockScreen === true;
  if (targetPid > 0 && typeof nameResult?.name === 'string' && nameResult.name.trim()) {
    windowTitle = truncateStdout(nameResult.name.trim());
  }

  // Screen geometry in points and the backing scale: on a Retina display
  // screencapture returns scale*x pixels while AX bounds and click
  // coordinates are points, so the capture is resized to points below.
  const display =
    typeof screenResult?.width === 'number' && typeof screenResult?.height === 'number'
      ? { width: screenResult.width, height: screenResult.height }
      : undefined;
  const scale =
    typeof screenResult?.scale === 'number' && screenResult.scale > 0 ? screenResult.scale : 1;

  // Capture + base64 + cleanup ride in one exec: one round trip (the shell
  // runs screencapture, base64 and rm). The C2 win is the merged helper
  // request above plus this single capture round trip, not a process count.
  // While the screen is locked the capture is refused (same rule as Windows):
  // the lock screen would be mistaken for the app's UI.
  let screenshotBase64 = '';
  if (options?.screenshot !== false && !locked) {
    const windowId =
      typeof windowResult?.id === 'number' && windowResult.id > 0 ? windowResult.id : undefined;
    const tmp = `/tmp/cua_${leaseId}.png`;
    const capture =
      windowId !== undefined
        ? // A per-window capture can fail (occluded/odd windows, missing
          // Screen Recording for that path): fall back to the full screen
          // instead of returning an empty screenshot.
          `(screencapture -x -l ${windowId} ${tmp} && [ -s ${tmp} ] || screencapture -x -T0 ${tmp})`
        : `screencapture -x -T0 ${tmp}`;
    // sips -z takes height then width; only needed when the capture is scaled.
    const resize =
      scale > 1 && display
        ? ` && sips -z ${display.height} ${display.width} ${tmp} >/dev/null`
        : '';
    try {
      const b64Result = await runner.exec(`${capture}${resize} && base64 -i ${tmp}; rm -f ${tmp}`);
      screenshotBase64 = b64Result.stdout.trim();
    } catch {
      /* screencapture failed */
    }
  }

  // AX tree. The helper returns null when the tool fails / output is not
  // valid JSON — we yield an empty list and surface an axError instead.
  let elements: UIElement[] = [];
  let axError: string | undefined;
  if (treeResult?.ok === true && Array.isArray(treeResult.elements)) {
    elements = treeResult.elements.map(mapRawElement);
  } else if (treeResult?.error === 'API_DISABLED') {
    axError = AX_API_DISABLED_MESSAGE;
  } else if (treeResult === null) {
    // The helper itself failed (non-JSON output / exec error) — with
    // missing Accessibility permission the AX API can reject the process
    // with errors other than API_DISABLED, which aborts the whole script.
    // Surface that instead of reporting a silently empty tree.
    axError = AX_API_DISABLED_MESSAGE;
  }

  // AX was refused: ask macOS to show the accessibility dialog once per
  // process. It names the identity TCC attributes the call to, which is the
  // only reliable way to see why a grant did not apply.
  if (axError) {
    await promptDarwinAxTrust(runner);
  }

  return { screenshotBase64, windowTitle, elements, locked, display, axError };
}

// ---------------------------------------------------------------------------
// AX (JXA) helpers
// ---------------------------------------------------------------------------

let axTrustPrompted = false;

/**
 * Trigger macOS's accessibility permission dialog at most once per process.
 * The dialog names the process TCC attributes the AX call to; an empty tree
 * with a valid grant usually means that identity is not the granted one.
 * Best effort: a helper that cannot run must not change the reported error.
 */
async function promptDarwinAxTrust(runner: ExecRunner): Promise<void> {
  if (axTrustPrompted) return;
  axTrustPrompted = true;
  try {
    await runSwiftAx(runner, ['trusted', 'prompt'], 10_000);
  } catch {
    /* best effort */
  }
}

const AX_API_DISABLED_MESSAGE =
  'macOS accessibility API is disabled (kAXErrorAPIDisabled). Grant ' +
  'Accessibility permission in System Settings > Privacy & Security > ' +
  'Accessibility on the Mac, then retry.';

interface RawAxElement {
  path?: string;
  role?: string;
  label?: string;
  description?: string;
  actions?: string[];
  enabled?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

/** AXRole name -> platform UIElement role. Unknown roles are lowercased. */
const AX_ROLE_MAP: Record<string, string> = {
  AXButton: 'button',
  AXTextField: 'textbox',
  AXTextArea: 'textbox',
  AXSecureTextField: 'passwordfield',
  AXCheckBox: 'checkbox',
  AXComboBox: 'combobox',
  AXRadioButton: 'radiobutton',
  AXMenuItem: 'menuitem',
  AXTabGroup: 'tabgroup',
  AXScrollBar: 'scrollbar',
  AXSlider: 'slider',
  AXTable: 'table',
  AXCell: 'cell',
  AXStaticText: 'text',
  AXWindow: 'window',
  AXPopUpButton: 'button',
  AXMenuBar: 'menubar',
  AXMenu: 'menu',
  AXList: 'list',
  AXScrollArea: 'scrollarea',
  AXGroup: 'group',
  AXImage: 'image',
  AXLink: 'link',
  AXProgressIndicator: 'progressbar',
  AXHeading: 'heading',
};

/** Roles whose value can be set directly via kAXValueAttribute. */
const AX_TEXT_ROLES = new Set([
  'textbox',
  'textarea',
  'textfield',
  'searchfield',
  'passwordfield',
  'combobox',
]);

/** AX scroll action per direction (attached to AXScrollArea elements). */
function mapAxRole(role: string): string {
  return AX_ROLE_MAP[role] ?? role.toLowerCase();
}

function mapRawElement(raw: RawAxElement): UIElement {
  const b = raw.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
  return {
    elementId: raw.path ?? '',
    role: mapAxRole(raw.role ?? 'unknown'),
    label: raw.label || undefined,
    description: raw.description || undefined,
    bounds: { x: b.x ?? 0, y: b.y ?? 0, width: b.width ?? 0, height: b.height ?? 0 },
    enabled: raw.enabled !== false,
    actions: raw.actions,
  };
}

/**
 * Parse an elementId ('/0/2/5') into integer child indices, or null if the
 * id is not a valid AX path. Safe values only — numbers and slashes — so the
 * string may be injected into JXA verbatim.
 */
function parseElementPath(elementId: string | undefined): number[] | null {
  if (!elementId) return null;
  const parts = elementId.split('/').filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return nums;
}

/** Wrap a JXA script in `osascript -l JavaScript -e <script>` (single-quoted). */
function jxaErrorToMessage(result: SwiftAxResult | null): string {
  if (!result) {
    return 'AX action failed: JXA returned no valid result (accessibility tree unavailable)';
  }
  if (result.error === 'API_DISABLED') return AX_API_DISABLED_MESSAGE;
  return `AX action failed: ${result.error}`;
}

async function execCommand(
  runner: ExecRunner,
  command: string,
  action: ActionType,
  injectionClock?: InjectionClock,
): Promise<ActionResult> {
  try {
    markInjection(injectionClock);
    await runner.exec(command);
    return { ok: true, action };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, action, error: message };
  }
}

/**
 * Run a degraded System Events command after the leased app was brought to
 * the foreground, then hand the foreground back. These are physical/focus
 * fallback routes (real synthesized input), so they report `focusStolen` only
 * when an actual foreground swap happened, and `foregroundRestored` whenever
 * focus was stolen. Background AX/CGEvent routes do neither.
 */
async function runForegroundFallback(
  runner: ExecRunner,
  pid: number | undefined,
  swap: FrontmostSwap,
  command: string,
  action: ActionType,
  injectionClock?: InjectionClock,
): Promise<ActionResult> {
  const result = await execCommand(runner, command, action, injectionClock);
  const swapped = swap.prevFgPid !== undefined;
  const restored = swapped ? await restoreFrontmost(runner, pid, swap.prevFgPid) : false;
  return {
    ...result,
    mechanism: 'osascript:physical',
    ...(swapped ? { focusStolen: true, foregroundRestored: restored } : {}),
  };
}

/** Tag a direct synthesized-coordinate fallback (no foreground swap/restore). */
function physicalCoordinateFallback(result: ActionResult): ActionResult {
  return { ...result, mechanism: 'osascript:physical', focusStolen: true };
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Execute a computer-use action on the remote macOS desktop.
 * AX element actions are the primary path (no mouse movement); osascript
 * synthesized input is the fallback for keys, coordinate clicks and
 * AX paths that fail to resolve.
 *
 * @param pid pid of the leased app — the AX tree and element actions are
 *   addressed to this app, so actions never hit the user's focused app.
 *   undefined (or 0) falls back to the focused application, which is only
 *   correct when no lease pid is available (coordinate-only actions).
 */
export async function performDarwinAction(
  runner: ExecRunner,
  action: Action,
  pid?: number,
  textTargetPath?: string,
  injectionClock?: InjectionClock,
): Promise<ActionResult> {
  switch (action.type) {
    // Primary path: AXPress on the snapshot element — never a synthesized
    // coordinate `click at` while a snapshotElement is available.
    case 'click_element': {
      if (!action.snapshotElement) {
        return {
          ok: false,
          action: action.type,
          error: 'No snapshotElement provided for click_element',
        };
      }
      const pathParts = parseElementPath(action.snapshotElement.elementId);
      if (!pathParts) {
        return {
          ok: false,
          action: action.type,
          error: `Invalid elementId '${action.snapshotElement.elementId}' for click_element (expected path like /0/2/5)`,
        };
      }
      const result = await runSwiftAx(runner, [
        'press',
        String(pid ?? 0),
        action.snapshotElement.elementId,
      ]);
      if (result?.ok === true) {
        return {
          ok: true,
          action: action.type,
          mechanism: 'ax:action',
          ...extractActionMeta(result),
        };
      }
      return {
        ok: false,
        action: action.type,
        error: jxaErrorToMessage(result),
        mechanism: 'ax:action',
        ...errorRecoveryForCode(result?.error),
        ...extractActionMeta(result),
      };
    }

    case 'click_point': {
      const cx = Math.round(Number(action.x) || 0);
      const cy = Math.round(Number(action.y) || 0);
      // Primary path: AX hit-test at the screen point and AXPress the
      // resolved element (only when it belongs to the leased app — never
      // click whatever the user has on top). No synthesized mouse event, so
      // the real cursor never moves. Degrades to the explicit System Events
      // click (cursor moves) when no pid is available or AX cannot resolve.
      if (pid !== undefined && pid > 0) {
        const result = await runSwiftAx(runner, ['hitpress', String(pid), String(cx), String(cy)]);
        if (result?.ok === true) {
          return {
            ok: true,
            action: action.type,
            mechanism: 'ax:action',
            ...extractActionMeta(result),
          };
        }
        if (result?.error === 'API_DISABLED') {
          return {
            ok: false,
            action: action.type,
            error: AX_API_DISABLED_MESSAGE,
            mechanism: 'ax:action',
          };
        }
      }
      // Synthesized coordinate click: it is addressed by screen point, so no
      // foreground swap is needed, but it injects real input and still honors
      // the user-activity guard (threshold/wait/force, see guardPhysicalInput).
      const gate = await guardPhysicalInput(runner, inputGuardOptions(action, injectionClock));
      if (!gate.ok) {
        return {
          ok: false,
          action: action.type,
          error: gate.error ?? 'User is actively using the computer; retry later',
        };
      }
      return physicalCoordinateFallback(
        await execCommand(
          runner,
          `osascript -e 'tell application "System Events" to click at {${cx}, ${cy}}'`,
          action.type,
          injectionClock,
        ),
      );
    }

    case 'type_text': {
      if (!action.text) {
        return {
          ok: false,
          action: action.type,
          error: 'No text provided for type_text',
        };
      }
      // Cap oversized payloads (keystroke / SSH command-line sanity limit).
      const text =
        action.text.length > MAX_AX_TEXT_LENGTH
          ? action.text.slice(0, MAX_AX_TEXT_LENGTH)
          : action.text;
      // Primary path: set kAXValueAttribute directly on a text-field element.
      const el = action.snapshotElement;
      if (el && AX_TEXT_ROLES.has(el.role)) {
        const pathParts = parseElementPath(el.elementId);
        if (pathParts) {
          const textB64 = Buffer.from(text, 'utf8').toString('base64');
          const result = await runSwiftAx(runner, [
            'setvalue',
            String(pid ?? 0),
            el.elementId,
            textB64,
          ]);
          if (result?.ok === true) {
            return { ok: true, action: action.type, ...extractActionMeta(result) };
          }
          // Fall through to activate + keystroke degradation on AX failure.
        }
      }
      // Second AX attempt: write into the app's focused element. Covers the
      // no-element case and bypasses the input method (osascript keystroke
      // mangles CJK text through the IME).
      const focusedSet = await runSwiftAx(runner, [
        'setfocused',
        String(pid ?? 0),
        Buffer.from(text, 'utf8').toString('base64'),
      ]);
      if (focusedSet?.ok === true) {
        return { ok: true, action: action.type, ...extractActionMeta(focusedSet) };
      }
      // Last resort: keystroke synthesizes input into the *frontmost* app,
      // so ensure the leased app is frontmost first (activate + verify) —
      // the AX path already failed, so this is an explicit foreground swap,
      // and it must land in the leased app, never the user's front app. The
      // swap refuses while the user is active and is handed back afterwards.
      const swap = await requireFrontmostForInput(
        runner,
        pid,
        inputGuardOptions(action, injectionClock),
      );
      if (!swap.ok) {
        return {
          ok: false,
          action: action.type,
          error: swap.error ?? 'Could not foreground target app for text entry',
        };
      }
      return runForegroundFallback(
        runner,
        pid,
        swap,
        macKeystrokeCommand(text),
        action.type,
        injectionClock,
      );
    }

    case 'press_key': {
      if (!action.key) {
        return {
          ok: false,
          action: action.type,
          error: 'No key provided for press_key',
        };
      }
      const keyEvent = macKeyToKeyEvent(action.key);
      const unicodeKey = !keyEvent && isUnicodeTextKey(action.key);
      // A named key the map does not know (PageDown, F13, ...) or a combo whose
      // base has no keycode (Cmd+你) is not text: typing it literally would
      // report success for something the agent never asked for.
      if (!keyEvent && !unicodeKey) {
        return {
          ok: false,
          action: action.type,
          error: `Unsupported macOS key: '${action.key}'`,
        };
      }
      // Enter/Return: the AX-native commit for text fields is AXConfirm on
      // the focused element. Safari (and most Cocoa apps) ignore Enter
      // posted in the background via CGEventPostToPid for smart-search
      // commits — the value was set but no navigation started (verified on
      // macOS 15). Prefer AXConfirm; fall through to the CGEvent path when
      // no focused element offers it.
      if (keyEvent?.code === MAC_KEYCODE_RETURN && pid !== undefined && pid > 0) {
        const confirm = await runSwiftAx(runner, ['confirmfocused', String(pid)]);
        if (confirm?.ok === true) return { ok: true, action: action.type };
        if (confirm?.error === 'API_DISABLED') {
          return { ok: false, action: action.type, error: AX_API_DISABLED_MESSAGE };
        }
        // A background-launched app keeps the AXWindow as its focused element
        // (actions: AXRaise only) — AXFocusedUIElement never reaches the text
        // field, so confirmfocused fails with NO_CONFIRM. Fall back to the
        // element the caller last set text into (providerState tracks it),
        // which is the intended commit target (Safari's address bar offers
        // AXConfirm).
        if (textTargetPath) {
          const confirmPath = await runSwiftAx(runner, [
            'confirmpath',
            String(pid),
            textTargetPath,
          ]);
          if (confirmPath?.ok === true) return { ok: true, action: action.type };
          if (confirmPath?.error === 'API_DISABLED') {
            return { ok: false, action: action.type, error: AX_API_DISABLED_MESSAGE };
          }
        }
        // NO_FOCUS / NO_CONFIRM / ELEMENT_NOT_FOUND / tool failure — fall
        // through to background post.
      }
      // Primary path: background delivery via CGEventPostToPid straight into
      // the leased app's event queue — no foreground requirement, no global
      // keyboard stream. Only possible with a target pid.
      // pid 0 = the frontmost app, resolved inside the helper: without a
      // lease pid the keys still go to the app the user expects.
      if (keyEvent) {
        const result = await runSwiftAx(runner, [
          'postkey',
          String(pid ?? 0),
          String(keyEvent.code),
          String(keyEvent.flags),
          '1',
        ]);
        if (result?.ok === true) {
          markInjection(injectionClock);
          return { ok: true, action: action.type, ...extractActionMeta(result) };
        }
        if (result?.error === 'API_DISABLED') {
          return { ok: false, action: action.type, error: AX_API_DISABLED_MESSAGE };
        }
        // Other JXA failures degrade to synthesized input below.
      }
      // Keys without a US-layout keycode (a single CJK/emoji grapheme) are
      // still delivered in the background: the text rides on the event itself
      // (CGEventKeyboardSetUnicodeString) and is posted to the leased pid.
      if (unicodeKey) {
        const b64 = Buffer.from(action.key, 'utf8').toString('base64');
        const result = await runSwiftAx(runner, ['postunicode', String(pid ?? 0), b64]);
        if (result?.ok === true) {
          markInjection(injectionClock);
          return { ok: true, action: action.type, mechanism: 'cgevent:pid' };
        }
        if (result?.error === 'API_DISABLED') {
          return { ok: false, action: action.type, error: AX_API_DISABLED_MESSAGE };
        }
        // Unicode delivery failed too — explicit foreground fallback below.
      }
      // Degraded path: System Events key code / keystroke posts into the
      // FRONTMOST app. Ensure the leased app is frontmost first (activate +
      // verify), else the key would land in whatever the user has on top.
      // The swap refuses while the user is active and is handed back once
      // the key has been delivered.
      const swap = await requireFrontmostForInput(
        runner,
        pid,
        inputGuardOptions(action, injectionClock),
      );
      if (!swap.ok) {
        return {
          ok: false,
          action: action.type,
          error: swap.error ?? 'Could not foreground target app for key delivery',
        };
      }
      let command: string;
      if (keyEvent) {
        // Keep the combo modifiers on the degraded path: without them
        // "Cmd+L" would arrive as a bare "l" in the leased app.
        command = `osascript -e 'tell application "System Events" to key code ${keyEvent.code}${macModifiersAppleScript(keyEvent.flags)}'`;
      } else {
        // Only reachable for a unicode grapheme whose background delivery
        // failed; the unsupported-key case returned above.
        command = macKeystrokeCommand(action.key);
      }
      return runForegroundFallback(runner, pid, swap, command, action.type, injectionClock);
    }

    case 'scroll': {
      const direction = (action.direction ?? 'down') as 'up' | 'down' | 'left' | 'right';
      const amount = action.amount ?? 1;
      // Primary path: AX scroll on an ancestor scrollable of the element.
      const el = action.snapshotElement;
      if (el) {
        const pathParts = parseElementPath(el.elementId);
        if (pathParts) {
          const axRepeat = Math.min(Math.max(amount, 1), 10);
          const result = await runSwiftAx(runner, [
            'scroll',
            String(pid ?? 0),
            el.elementId,
            direction,
            String(axRepeat),
          ]);
          if (result?.ok === true) {
            return { ok: true, action: action.type, ...extractActionMeta(result) };
          }
          // Fall through to arrow-key degradation on AX failure.
        }
      }
      const repeat = Math.min(amount, 20);
      const code: Record<string, number> = {
        up: 126,
        down: 125,
        left: 123,
        right: 124,
      };
      const keyCode = code[direction] ?? 125;
      // Degradation path, background first: post the arrow keys into the
      // leased app's queue via CGEventPostToPid (same path as press_key);
      // synthesized input only when no pid is available or JXA fails.
      if (pid !== undefined && pid > 0) {
        const result = await runSwiftAx(runner, [
          'postkey',
          String(pid),
          String(keyCode),
          '0',
          String(repeat),
        ]);
        if (result?.ok === true) {
          markInjection(injectionClock);
          return { ok: true, action: action.type, ...extractActionMeta(result) };
        }
        if (result?.error === 'API_DISABLED') {
          return { ok: false, action: action.type, error: AX_API_DISABLED_MESSAGE };
        }
      }
      // System Events key code targets the frontmost app — same ensure as
      // press_key so the scroll keys reach the leased app, not the user's.
      // Same active-user refusal and foreground hand-back.
      const swap = await requireFrontmostForInput(
        runner,
        pid,
        inputGuardOptions(action, injectionClock),
      );
      if (!swap.ok) {
        return {
          ok: false,
          action: action.type,
          error: swap.error ?? 'Could not foreground target app for scroll keys',
        };
      }
      const command = Array.from(
        { length: repeat },
        () => `osascript -e 'tell application "System Events" to key code ${keyCode}'`,
      ).join(' && ');
      return runForegroundFallback(runner, pid, swap, command, action.type, injectionClock);
    }

    // Explicit coordinate action — degraded, kept as-is.
    case 'double_click': {
      // Two synthesized coordinate clicks move the real pointer; same
      // activity gate as the click_point fallback (no foreground swap).
      const gate = await guardPhysicalInput(runner, inputGuardOptions(action, injectionClock));
      if (!gate.ok) {
        return {
          ok: false,
          action: action.type,
          error: gate.error ?? 'User is actively using the computer; retry later',
        };
      }
      if (action.snapshotElement) {
        const b = action.snapshotElement.bounds;
        const dblCx = Math.round(b.x + b.width / 2);
        const dblCy = Math.round(b.y + b.height / 2);
        return physicalCoordinateFallback(
          await execCommand(
            runner,
            `osascript -e 'tell application "System Events" to click at {${dblCx}, ${dblCy}}' && sleep 0.1 && osascript -e 'tell application "System Events" to click at {${dblCx}, ${dblCy}}'`,
            action.type,
            injectionClock,
          ),
        );
      }
      const dblX = Math.round(Number(action.x) || 0);
      const dblY = Math.round(Number(action.y) || 0);
      return physicalCoordinateFallback(
        await execCommand(
          runner,
          `osascript -e 'tell application "System Events" to click at {${dblX}, ${dblY}}' && sleep 0.1 && osascript -e 'tell application "System Events" to click at {${dblX}, ${dblY}}'`,
          action.type,
          injectionClock,
        ),
      );
    }

    case 'drag': {
      if (
        action.fromX === undefined ||
        action.fromY === undefined ||
        action.x === undefined ||
        action.y === undefined
      ) {
        return {
          ok: false,
          action: action.type,
          error: 'drag requires from_x/from_y (start) and x/y or to_x/to_y (end) coordinates',
          retryable: false,
          suggestion:
            'Pass both the drag start (from_x, from_y) and end (to_x, to_y or x, y) points.',
        };
      }
      // A drag moves the real pointer (AX has no generic drag action), so it
      // must land in the leased app: same foreground guard as the other
      // synthesized-input fallbacks (refuse while the user is active,
      // activate + verify, hand the foreground back afterwards).
      const swap = await requireFrontmostForInput(
        runner,
        pid,
        inputGuardOptions(action, injectionClock),
      );
      if (!swap.ok) {
        return {
          ok: false,
          action: action.type,
          error: swap.error ?? 'Could not foreground target app for drag',
        };
      }
      markInjection(injectionClock);
      const result = await runSwiftAx(runner, [
        'drag',
        String(action.fromX),
        String(action.fromY),
        String(action.x),
        String(action.y),
      ]);
      const swapped = swap.prevFgPid !== undefined;
      const restored = swapped ? await restoreFrontmost(runner, pid, swap.prevFgPid) : false;
      const ok = result?.ok === true;
      return {
        ok,
        action: action.type,
        mechanism: 'cgevent:drag',
        ...(ok ? {} : { error: result?.error ?? 'DRAG_FAILED' }),
        ...(swapped ? { focusStolen: true, foregroundRestored: restored } : {}),
      };
    }

    case 'stop':
      return { ok: true, action: 'stop' };

    default:
      return {
        ok: false,
        action: action.type,
        error: `Unsupported action type: '${action.type}'`,
      };
  }
}
