# Computer Use: devices and provider routing

Computer Use controls **machines**, not protocols. A device is a named machine
(`phone`, `windows-desktop`, `mac-mini`, `linux-box`); its provider
(`node`, `windows-helper`, `ssh`, `local`) is an implementation detail. The
agent selects a device; the gateway picks the protocol.

This is what lets one Termux gateway drive an Android phone, a Windows desktop,
a Mac and a Linux box at the same time without reconfiguring between calls.

```
computer_use tool
  └─ device: "windows-desktop"          ← agent-facing selection
       └─ provider: windows-helper      ← transport
            └─ Session-1 helper on the Windows machine
```

## Configuration

```yaml
computer_use:
  enabled: true
  default_device: windows-desktop
  focus_fallback_policy: allow # default; or require_approval
  ref_ttl_seconds: 900 # retained element ref lifetime
  witness_enabled: true # post-action readback/diff
  default_max_elements: 100 # view_screen page size
  uia_connect_timeout_ms: 2000 # Windows UIA helper
  uia_transaction_timeout_ms: 5000
  user_active_wait_ms: 2000 # global fallback: wait for the user to go idle before foreground input

  devices:
    phone:
      platform: android
      provider: node
      label: 我的手机
      aliases: [手机, phone]
      node:
        url: http://127.0.0.1:8473
        token: ${MIMIC_TOKEN}

    windows-desktop:
      platform: windows
      provider: windows-helper
      label: 主力 Windows 台式机
      aliases: [windows, 台式机, 电脑]
      windows_helper:
        url: http://100.125.47.56:8765
        token: ${CUA_HELPER_TOKEN}
      # Optional Windows-only overrides (device > global > helper default):
      user_active_wait_ms: 2000 # wait for the user to go idle before foreground input
      user_active_ms: 3000 # user-activity threshold; 0 disables the guard

    mac-mini:
      platform: darwin
      provider: ssh
      ssh:
        host: 192.168.1.50
        user: me
        key_path: ~/.ssh/id_ed25519
        display: ':0'

    linux-box:
      platform: linux
      provider: ssh
      ssh:
        host: 192.168.1.60
        user: me
        key_path: ~/.ssh/id_ed25519
        display: ':0'
```

Every field can also be written flat on the device when the provider only needs
those fields:

```yaml
devices:
  windows-desktop:
    platform: windows
    provider: windows-helper
    url: http://192.168.1.203:8765
    token: ${CUA_HELPER_TOKEN}
  phone:
    platform: android
    provider: node
    url: http://127.0.0.1:8473
```

Device fields:

| Field                             | Meaning                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| `platform`                        | `android` \| `windows` \| `darwin` \| `linux` (aliases: `win32`, `macos`, `osx` normalized)      |
| `provider`                        | `node` \| `windows-helper` \| `ssh` \| `local` (also accepts `windows:helper`, `windows_helper`) |
| `label`, `aliases`                | Human names the model matches user wording against                                               |
| `allowed_apps`                    | Per-device app allowlist; when set it **replaces** the global `allowed_apps`                     |
| `enabled: false`                  | Skips the device without deleting its config                                                     |
| `user_active_wait_ms`             | Bounded wait (ms) for the user to go idle before a foreground input (all platforms)              |
| `user_active_ms`                  | User-activity threshold (ms); 0 disables the guard (all platforms)                               |
| `ssh` / `node` / `windows_helper` | Provider connection block (or write the same fields flat on the device)                          |

`computer_use.devices` is the only configuration shape. `platform` is required
for routing by platform and should be set for SSH devices.

## Tool usage

The tool description lists the configured devices. All actions accept:

- `device: "<id>"` — explicit machine.
- `platform: "windows" | "android" | "darwin" | "linux"` — convenience shortcut,
  valid only when exactly one device has that platform.

`action: "list_devices"` returns live availability plus labels/aliases:

```
windows-desktop | platform=windows | provider=windows:helper | available | 主力 Windows 台式机
phone           | platform=android | provider=node             | available | 我的手机
```

Examples:

```jsonc
{ "action": "open_app",        "device": "windows-desktop", "target": "chrome" }
{ "action": "send_screenshot", "device": "windows-desktop", "fullscreen": true }
{ "action": "view_screen",     "platform": "android" }
{ "action": "list_devices" }
```

## Drag

`action: "drag"` presses the primary mouse button at a start point, moves
through interpolated steps and releases at an end point.

- `from_x` / `from_y` — start point in screen coordinates. Pass both or
  neither.
- `to_x` / `to_y` — end point. `x` / `y` are accepted as the end point when
  `to_x` / `to_y` are absent (the original nut.js drag semantics).
- `keep_foreground` / `force` behave as for `click_point`.

| Platform                                   | Route                                                                                                                                                                                                                                                             | Focus/pointer effects                                                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows (local helper or `windows-helper`) | `postmessage:drag`: `WM_LBUTTONDOWN` at the start, interpolated `WM_MOUSEMOVE` with `MK_LBUTTON`, `WM_LBUTTONUP` at the end, posted to the deepest child under the start point; the root is held `WS_EX_NOACTIVATE` and a host that self-activates is handed back | `focusStolen: false`; no window is activated and the real cursor does not move                                                                                                                 |
| Windows over SSH                           | same one-shot script (`ssh:win32:oneshot`)                                                                                                                                                                                                                        | same                                                                                                                                                                                           |
| Linux / X11 (local or SSH)                 | `xdotool:drag` (`mousemove` → `mousedown 1` → steps → `mouseup 1`)                                                                                                                                                                                                | declared `cursor_move` + `physical_input`, `focusStolen: false` (no window is raised); unavailable on Wayland without XWayland or without xdotool                                              |
| macOS (local or SSH)                       | `cgevent:drag`: real pointer `mouseMoved` → `leftMouseDown` → interpolated `leftMouseDragged` → `leftMouseUp` through the resident AX helper (AX has no generic drag action)                                                                                      | real pointer move; guarded like the other foreground-bound input: refused while the user is active, the leased app is activated + verified first, and the foreground is handed back afterwards |
| nut.js (any desktop OS)                    | nut.js mouse drag                                                                                                                                                                                                                                                 | real pointer; without `from_x`/`from_y` it starts at the current pointer position                                                                                                              |

On Windows the action declares `focus_steal`/`cursor_move`/`physical_input`
before dispatch, so `focus_fallback_policy: require_approval` and `force` apply
like `click_point`; the observed `postmessage:drag` result reconciles the focus
declaration back off.

## User-activity guard, `force` and `retryAfterMs`

A foreground/physical input route (press-key SendKeys fallback, coordinate
activation) first checks whether the user is actively typing or moving the
mouse. Instead of failing immediately it waits, bounded by
`user_active_wait_ms` (default 2000 ms, 0 = check once and refuse when active),
and only then returns `USER_ACTIVE`.

The same gate covers every route that injects real pointer or keyboard input:
foreground-bound key fallbacks, coordinate clicks/double-clicks and drags on
macOS, Linux and Windows. Background, target-addressed message injection
(`CGEventPostToPid`, `PostMessage` to the focused child, `XSendEvent`) and
semantic accessibility actions stay unguarded, so they never wait. When the
target already holds the foreground the keyboard path skips the gate: the
injected key itself refreshes the idle counter, so gating it would make a key
chain block on its own previous key.

The agent's own injection is not user activity. Each provider instance records
when it last injected input, and the guard discounts an idle sample whose age
matches the time since that injection (within 500 ms of skew). A chain of
physical actions therefore does not block on its own previous event, while real
user input after the injection (a much fresher idle sample) or before it (an
older one) is still counted. The nut.js provider, which injects through native
calls instead of exec commands, takes the same gate using the platform's idle
counter (GetLastInputInfo / HIDIdleTime / xprintidle). On Windows the exclusion
lives in the helper script, which knows the tick count of its own SendKeys /
keybd_event calls.

The Windows guard is configured per device, because one gateway can drive
several Windows machines through the same resident helper; macOS and Linux
honor the same wait (`user_active_wait_ms`) instead of refusing at once:

1. `computer_use.devices.<id>.user_active_wait_ms` (device)
2. `computer_use.user_active_wait_ms` (global fallback)
3. the helper's own default (2000 ms)

The threshold that decides whether the user counts as active is
`computer_use.devices.<id>.user_active_ms` (helper default 3000 ms). `0`
disables the guard entirely; an absent device value keeps the helper default.
Both values ride on the action, so a single resident UIA server per transport
serves all devices.

`press_key`, `click_point` and `double_click` accept `force: true` to override
that guard for one action. `force` needs explicit approval from PolicyCenter
even when `focus_fallback_policy: allow`; it never bypasses the declared
`focus_steal` requirement, the foreground hand-back, or the honest
`focusStolen` / `foregroundRestored` result fields.

A `USER_ACTIVE` failure carries `retryAfterMs` (the helper suggests 1000 ms), and
the tool prints `Retry after <n> ms` so the agent can back off instead of
hammering the desktop.

On Windows, Enter and Space first try the focused element's semantic default
action (InvokePattern / LegacyIAccessible DoDefaultAction) and report
`uia:InvokePattern` / `uia:LegacyDefaultAction` with `focusStolen: false`
before any physical key injection.

## Element refs, preflight and witness

`view_screen` and `find` return each element as
`#<element_id> [@<snapshot>:eN]: <role> "<label>" at <x,y,w,h>`.

- **ref** is a retained token scoped to the lease, session, agent and device.
  It carries the element's multi-evidence locator (`automationId`, `nativeId`,
  `role+name+value`, `indexPath`) and is rebound after a tree refresh instead of
  a full rescan. Actions accept `ref` or the legacy `element_id`; a ref from
  another lease/device is rejected (`REF_SCOPE_MISMATCH`), and an expired one
  (`computer_use.ref_ttl_seconds`, default 900 s) returns `REF_EXPIRED` with a
  refresh suggestion.
- **Preflight** runs before dispatch: the element must still exist, be enabled,
  have non-zero geometry, be inside the display unless `allow_offscreen: true`,
  and expose an action token that fits the request. Failures return
  `ok: false` with `retryable` and a `suggestion` (refresh / wait / coordinate
  fallback) instead of executing a stale snapshot.
- **Witness/diff**: after an element action the host reads the state back once
  (skipped when the provider already returned `verified`/`observedChanges`) and
  diffs value, toggle, expand, selection, focus, window title and element count.
  `verified: true` means the diff proved the intended change; otherwise
  `verified: false` carries a `verificationReason` and the tool advises a
  re-observe. Disable with `computer_use.witness_enabled: false` to save the
  round trip.
- **Effects** are declared per action before dispatch (`semantic_write`,
  `focus_steal`, `cursor_move`, `clipboard_write`, `physical_input`) and the
  observed mechanism refines them afterwards. `focus_fallback_policy` is driven
  by the declared effects; the old action-type heuristic remains only as a
  fallback. Approval reasons name the declared effects.

## Element list paging

`view_screen` accepts `max_elements` (page size, default
`computer_use.default_max_elements`), `depth` (provider tree cap; Windows UIA
honours it), `filter` (case-insensitive substring over role/name/value/
automationId), `page` (one-based) and `cursor` (opaque token from the previous
result, wins over `page`). A cursor is bound to the snapshot, page size and
filter that minted it: a mismatch is rejected (`STALE_SNAPSHOT` for an older
snapshot, `CURSOR_INVALID` for a different page size/filter or a malformed
token) instead of silently returning a page from another list. `find` is the
preferred way to search a large window.

## Resolution rules

For `open_app` / `focus_app` / `close_app` / `list_apps`:

1. explicit `device`
2. explicit `platform` (must match exactly one device)
3. `default_device`
4. the only registered device
5. otherwise `DEVICE_REQUIRED` with the candidate list

For follow-up actions (`view_screen`, `click`, `type_text`, …) the active lease
pins the device. An explicit `device`/`platform` that disagrees with the lease
fails with `DEVICE_MISMATCH` instead of sending input to the wrong machine.
Opening an app on another device takes over the single active lease.

Errors are deliberate — the gateway never silently falls back to another
machine or to `mock`:

| Code               | Meaning                                               |
| ------------------ | ----------------------------------------------------- |
| `DEVICE_REQUIRED`  | Several devices configured, none selected, no default |
| `DEVICE_NOT_FOUND` | Unknown id or no device with the requested platform   |
| `DEVICE_AMBIGUOUS` | `platform` matches multiple devices; pass `device`    |
| `DEVICE_MISMATCH`  | Lease belongs to another device                       |

## Approvals and permissions

- App approval is scoped by `(device, app)`: approving Chrome on the phone does
  not unlock Chrome on the desktop.
- A device's `allowed_apps` replaces the global list for that device.
- Policy approval subjects include the device (`computer_use open_app <device>:<app>`)
  when a device was selected.

## Pinning an agent to a device

```yaml
agents:
  desktop-assistant:
    name: Desktop Assistant
    computer_use_device: windows-desktop
```

Tool calls from that agent use the pinned device as their default. An explicit
`device` in the call still wins.

## Provider capabilities and limits

| Provider         | Target           | Notes                                                                                                                                                                                              |
| ---------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `windows-helper` | Windows          | **Only working remote Windows path.** Runs in Session 1; see `docs/WINDOWS_CUA_HELPER.md`                                                                                                          |
| `node`           | Android          | mimic accessibility service over HTTP; ADB optional for wake/lock                                                                                                                                  |
| `ssh`            | Linux / macOS    | Remote accessibility (AT-SPI / macOS AX). On a Linux target the SSH session must be able to recover the user's `DBUS_SESSION_BUS_ADDRESS`; the action layer does this from the running bus process |
| `ssh`            | Windows          | **Not usable with stock Windows OpenSSH**: the session is in Session 0, so UIA sees no windows and screenshots are black. Use `windows-helper`                                                     |
| `local`          | gateway's own OS | Windows/WSL, macOS, Linux; not registered on Termux                                                                                                                                                |

### macOS Accessibility (TCC) and the bundled helper

macOS refuses Accessibility calls from a helper compiled into Application
Support (`kAXErrorAPIDisabled`): that binary is its own TCC client. The desktop
app therefore ships the helper precompiled inside the bundle —
`Contents/Resources/sidecar/ax/oma-ax-<source hash>`, produced by
`desktop/scripts/build-mac-ax-helper.mjs` from tauri's `beforeBuildCommand` so
it is signed together with the app. The sidecar prefers it and only compiles
the embedded Swift source on first use when it is absent (dev runs, SSH
devices). Regrant Accessibility after an update: the permission is tied to the
signature.

## Operations

- The device registry is built at startup. Adding/removing devices or changing a
  provider URL/token requires a gateway restart; hot reload only refreshes the
  settings snapshot.
- `list_devices` probes availability with a 5 s cache, so repeated calls in one
  turn are cheap.
- Device ids are stable and referenced by logs (`deviceId`), leases, approval
  subjects and agent pins — renaming one is a breaking change for stored agent
  config.
