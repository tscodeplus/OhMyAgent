// src/computer-use/ssh-actions-win32.ts
//
// Windows window-state reading and action execution over SSH.
// Primary path: stateless UIA (UI Automation) one-shot scripts. Each action is
// ONE SSH round trip: powershell.exe reads the generated script from stdin and
// executes a single command against the accessibility tree, printing one JSON
// line (mechanism `ssh:win32:oneshot`). A resident remote helper is not used:
// the SSH transport holds no persistent command channel, and the stdin path
// already removes the per-action file-materialization round trips that were
// the dominant cost. All interaction is control-level (InvokePattern /
// ValuePattern / ScrollPattern / PostMessage) — the user's mouse, keyboard,
// focus and clipboard are never touched. Coordinate actions (click_point,
// double_click and drag without an element) use the PostMessage chain (deepest
// child + WS_EX_NOACTIVATE guard), so they never move the real cursor or
// steal the foreground either.

import type { ExecRunner } from './ssh-actions-common.js';
import { extractActionMeta, errorRecoveryForCode } from './ssh-actions-common.js';
import type { Action, ActionResult, UIElement } from './types.js';
import { buildWinUiaOnceScript, buildWinUiaOnceStdinCommand } from './win-uia/win-uia-scripts.js';
import type { WinUiaOnceCommand, WinUiaOncePayload } from './win-uia/win-uia-scripts.js';

export interface Win32WindowState {
  screenshotBase64: string;
  windowTitle: string;
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  elements: UIElement[];
}

/** UIA element id format: `win-{hwnd}:{gen}:{index}` (hwnd may be negative). */
const WIN_UIA_ELEMENT_ID_RE = /^win--?\d+:\d+:\d+$/;

interface WinUiaError {
  code?: unknown;
  message?: unknown;
  focusStolen?: unknown;
  foregroundRestored?: unknown;
  retryAfterMs?: unknown;
}

interface OnceResult {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: WinUiaError;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asNum(value: unknown): number | undefined {
  return typeof value === 'number' && isFinite(value) ? value : undefined;
}

/**
 * Parse a windowId (from listApps / lease) into a decimal hwnd usable by the
 * UIA script. Accepts '0x…' hex, plain decimal (possibly negative 64-bit
 * handles) and ignores 'pid-…' windowIds. Returns 0 when unknown.
 */
export function parseWin32WindowId(windowId: string | undefined): number {
  if (!windowId) return 0;
  const s = windowId.trim();
  if (s.startsWith('pid-')) return 0;
  let v: number;
  if (/^0x[0-9a-fA-F]+$/.test(s)) {
    v = parseInt(s, 16);
  } else if (/^-?\d+$/.test(s)) {
    v = parseInt(s, 10);
  } else {
    return 0;
  }
  return Number.isSafeInteger(v) && v !== 0 ? v : 0;
}

/** Map a UIA error code to a readable message. */
function onceErrorToMessage(once: OnceResult, fallback: string): string {
  const code = once.error?.code;
  if (code === 'ELEMENT_STALE_TREE') {
    return 'Element belongs to a stale accessibility tree, refresh the snapshot';
  }
  if (code === 'ELEMENT_NO_ACTION') {
    return 'Element does not expose a performable action';
  }
  if (code === 'USER_ACTIVE') {
    return 'User is actively using the computer; retry later';
  }
  const message = once.error?.message;
  return `${fallback}: ${typeof message === 'string' && message ? message : String(code ?? 'unknown')}`;
}

/** Mechanism tag for the stateless PowerShell path (one SSH round trip). */
export const SSH_WIN32_ONESHOT_MECHANISM = 'ssh:win32:oneshot';

/**
 * Map a stateless one-shot UIA result to the shared ActionResult shape,
 * preserving any witness/effect meta the script reports (mechanism,
 * focusStolen, verified, observedChanges, ...) and attaching structured
 * recovery hints for known error codes. The one-shot script does not report a
 * fine-grained mechanism, so the SSH one-shot tag is the stable default;
 * script-emitted meta (including a more specific mechanism) overrides it.
 */
function mapWin32ActionResult(
  actionType: Action['type'],
  once: OnceResult,
  fallbackError: string,
  keepForeground = false,
): ActionResult {
  if (once.ok) {
    const mapped: ActionResult = {
      ok: true,
      action: actionType,
      mechanism: SSH_WIN32_ONESHOT_MECHANISM,
      ...extractActionMeta(once.result),
    };
    if (keepForeground) {
      mapped.suggestion =
        mapped.suggestion ??
        'keep_foreground left the target in front. The stateless one-shot transport cannot hand the foreground back automatically: focus the user window when the chain ends.';
    }
    return mapped;
  }
  const code = typeof once.error?.code === 'string' ? once.error.code : undefined;
  return {
    ok: false,
    action: actionType,
    error: onceErrorToMessage(once, fallbackError),
    mechanism: SSH_WIN32_ONESHOT_MECHANISM,
    ...(typeof once.error?.focusStolen === 'boolean'
      ? { focusStolen: once.error.focusStolen }
      : {}),
    ...(typeof once.error?.foregroundRestored === 'boolean'
      ? { foregroundRestored: once.error.foregroundRestored }
      : {}),
    ...errorRecoveryForCode(code),
    ...(typeof once.error?.retryAfterMs === 'number'
      ? { retryAfterMs: once.error.retryAfterMs }
      : {}),
  };
}

/**
 * Execute a single stateless UIA command in ONE SSH round trip: the script
 * travels on stdin (powershell reads it in full, then executes), so neither
 * the action nor its readback pays the chunked file-materialization round
 * trips of the two-stage path.
 */
async function runWin32Once(
  runner: ExecRunner,
  cmd: WinUiaOnceCommand,
  payload: WinUiaOncePayload,
): Promise<OnceResult> {
  const script = buildWinUiaOnceScript(cmd, payload);
  try {
    const res = await runner.exec(buildWinUiaOnceStdinCommand(), {
      timeoutMs: 15_000,
      stdin: script,
    });
    const line = res.stdout.split('\n').find((l) => l.trim().startsWith('{'));
    if (!line) {
      return {
        ok: false,
        error: { code: 'SERVER_ERROR', message: 'UIA script returned no JSON output' },
      };
    }
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) {
      return {
        ok: false,
        error: { code: 'SERVER_ERROR', message: 'UIA script returned invalid JSON' },
      };
    }
    if (parsed.ok === true) {
      return { ok: true, result: isRecord(parsed.result) ? parsed.result : {} };
    }
    return {
      ok: false,
      error: isRecord(parsed.error)
        ? {
            code: parsed.error.code,
            message: parsed.error.message,
            ...(typeof parsed.error.retryAfterMs === 'number'
              ? { retryAfterMs: parsed.error.retryAfterMs }
              : {}),
          }
        : { code: 'SERVER_ERROR', message: 'UIA script failed' },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { code: 'SERVER_ERROR', message } };
  }
}

interface RawWinUiaElement {
  elementId?: unknown;
  role?: unknown;
  label?: unknown;
  value?: unknown;
  bounds?: unknown;
  enabled?: unknown;
  focused?: unknown;
  sensitive?: unknown;
  offscreen?: unknown;
  automationId?: unknown;
  nativeId?: unknown;
  indexPath?: unknown;
  actions?: unknown;
}

function mapWinUiaElement(raw: RawWinUiaElement): UIElement | null {
  if (typeof raw.elementId !== 'string' || typeof raw.role !== 'string') return null;
  const b = isRecord(raw.bounds) ? raw.bounds : {};
  const actions = Array.isArray(raw.actions)
    ? raw.actions.filter((a): a is string => typeof a === 'string')
    : undefined;
  const sensitive = typeof raw.sensitive === 'boolean' ? raw.sensitive : undefined;
  const value =
    typeof raw.value === 'string' && raw.value && sensitive !== true ? raw.value : undefined;
  const automationId =
    typeof raw.automationId === 'string' && raw.automationId ? raw.automationId : undefined;
  const nativeId =
    typeof raw.nativeId === 'number' && raw.nativeId !== 0 ? raw.nativeId : undefined;
  const indexPath = Array.isArray(raw.indexPath)
    ? raw.indexPath.filter((n): n is number => typeof n === 'number')
    : undefined;
  const locator = {
    ...(automationId ? { automationId } : {}),
    ...(nativeId ? { nativeId } : {}),
    role: raw.role,
    ...(typeof raw.label === 'string' && raw.label ? { name: raw.label } : {}),
    ...(value ? { value } : {}),
    ...(indexPath && indexPath.length > 0 ? { indexPath } : {}),
  };
  return {
    elementId: raw.elementId,
    role: raw.role,
    label: typeof raw.label === 'string' && raw.label ? raw.label : undefined,
    ...(value ? { value } : {}),
    bounds: {
      x: asNum(b.x) ?? 0,
      y: asNum(b.y) ?? 0,
      width: asNum(b.width) ?? 0,
      height: asNum(b.height) ?? 0,
    },
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    ...(typeof raw.focused === 'boolean' ? { focused: raw.focused } : {}),
    ...(sensitive !== undefined ? { sensitive } : {}),
    ...(raw.offscreen === true ? { offscreen: true } : {}),
    ...(actions && actions.length > 0 ? { actions } : {}),
    locator,
  };
}

// ---------------------------------------------------------------------------
// State reading
// ---------------------------------------------------------------------------

/**
 * Read the current state of the remote Windows desktop via one stateless
 * UIA `get-app-state` round-trip: accessibility tree + window info +
 * optional screenshot of the target window. Every step degrades gracefully
 * (never throws).
 *
 * @param windowId the leased window (decimal or '0x…' hwnd); absent/unknown
 *   windows fall back to the foreground window.
 */
export async function readWin32WindowState(
  runner: ExecRunner,
  _leaseId: string,
  windowId?: string,
  options?: { screenshot?: boolean },
): Promise<Win32WindowState> {
  const once = await runWin32Once(runner, 'get-app-state', {
    hwnd: parseWin32WindowId(windowId),
    screenshot: options?.screenshot !== false,
  });
  if (!once.ok) {
    return {
      screenshotBase64: '',
      windowTitle: '',
      width: 1920,
      height: 1080,
      screenWidth: 1920,
      screenHeight: 1080,
      elements: [],
    };
  }
  const r = once.result ?? {};
  const rawElements = Array.isArray(r.elements) ? r.elements : [];
  const elements: UIElement[] = [];
  for (const raw of rawElements) {
    if (!isRecord(raw)) continue;
    const el = mapWinUiaElement(raw as RawWinUiaElement);
    if (el) elements.push(el);
  }
  const rect = isRecord(r.windowRect) ? r.windowRect : {};
  const display = isRecord(r.display) ? r.display : {};
  return {
    screenshotBase64: typeof r.screenshot === 'string' ? r.screenshot : '',
    windowTitle: typeof r.windowTitle === 'string' ? r.windowTitle : '',
    width: asNum(rect.width) ?? 1920,
    height: asNum(rect.height) ?? 1080,
    screenWidth: asNum(display.width) ?? 1920,
    screenHeight: asNum(display.height) ?? 1080,
    elements,
  };
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Coordinate click — explicit user-requested coordinates only. */
async function runWin32ClickPoint(
  runner: ExecRunner,
  actionType: Action['type'],
  x: number,
  y: number,
  keepForeground = false,
  options: Win32ActionOptions = {},
  force = false,
): Promise<ActionResult> {
  const once = await runWin32Once(runner, 'click-point', {
    x,
    y,
    ...(keepForeground ? { keepForeground: true } : {}),
    ...guardPayload(options, force),
  });
  return mapWin32ActionResult(actionType, once, 'UIA click failed', keepForeground);
}

/** Coordinate double-click via the PostMessage chain (WM_LBUTTONDBLCLK). */
async function runWin32DoubleClick(
  runner: ExecRunner,
  actionType: Action['type'],
  x: number,
  y: number,
  keepForeground = false,
  options: Win32ActionOptions = {},
  force = false,
): Promise<ActionResult> {
  const once = await runWin32Once(runner, 'double-click', {
    x,
    y,
    ...(keepForeground ? { keepForeground: true } : {}),
    ...guardPayload(options, force),
  });
  return mapWin32ActionResult(actionType, once, 'UIA double-click failed', keepForeground);
}

/** Drag via the PostMessage chain (WM_LBUTTONDOWN -> moves -> WM_LBUTTONUP). */
async function runWin32Drag(
  runner: ExecRunner,
  actionType: Action['type'],
  action: Action,
  hwnd: number,
  options: Win32ActionOptions = {},
): Promise<ActionResult> {
  if (
    action.fromX === undefined ||
    action.fromY === undefined ||
    action.x === undefined ||
    action.y === undefined
  ) {
    return {
      ok: false,
      action: actionType,
      error: 'drag requires from_x/from_y (start) and x/y or to_x/to_y (end) coordinates',
      retryable: false,
      suggestion: 'Pass both the drag start (from_x, from_y) and end (to_x, to_y or x, y) points.',
    };
  }
  const keepForeground = action.keepForeground === true;
  const once = await runWin32Once(runner, 'drag', {
    fromX: action.fromX,
    fromY: action.fromY,
    toX: action.x,
    toY: action.y,
    hwnd,
    ...(keepForeground ? { keepForeground: true } : {}),
    ...guardPayload(options, action.force === true),
  });
  return mapWin32ActionResult(actionType, once, 'UIA drag failed', keepForeground);
}

/**
 * Execute a computer-use action on the remote Windows desktop via a
 * stateless UIA one-shot script (control-level pattern actions — no mouse
 * movement, no clipboard, no focus stealing).
 *
 * @param windowId the leased window (for press-key / text-without-element /
 *   scroll-without-element targeting); unknown windows fall back to the
 *   foreground window inside the script.
 */
export interface Win32ActionOptions {
  /** Bounded wait (ms) for the user to go idle before a foreground input. */
  userActiveWaitMs?: number;
  /** User-activity threshold (ms); 0 disables the guard. */
  userActiveMs?: number;
}

/** Guard fields shared by every foreground-capable one-shot payload. */
function guardPayload(
  options: Win32ActionOptions,
  force: boolean,
): { userActiveWaitMs?: number; userActiveMs?: number; force?: boolean } {
  return {
    ...(options.userActiveWaitMs !== undefined
      ? { userActiveWaitMs: options.userActiveWaitMs }
      : {}),
    // 0 is meaningful (guard disabled), so only undefined is dropped.
    ...(options.userActiveMs !== undefined ? { userActiveMs: options.userActiveMs } : {}),
    ...(force ? { force: true } : {}),
  };
}

export async function performWin32Action(
  runner: ExecRunner,
  action: Action,
  windowId?: string,
  options: Win32ActionOptions = {},
): Promise<ActionResult> {
  const hwnd = parseWin32WindowId(windowId);

  switch (action.type) {
    case 'click_element': {
      if (!action.snapshotElement) {
        return {
          ok: false,
          action: action.type,
          error: 'No snapshotElement provided for click_element',
        };
      }
      const elementId = action.snapshotElement.elementId;
      if (!WIN_UIA_ELEMENT_ID_RE.test(elementId)) {
        // Legacy/non-UIA element id — coordinate fallback (explicitly degraded).
        const b = action.snapshotElement.bounds;
        return runWin32ClickPoint(
          runner,
          action.type,
          Math.round(b.x + b.width / 2),
          Math.round(b.y + b.height / 2),
          false,
          options,
          action.force === true,
        );
      }
      const once = await runWin32Once(runner, 'click-element', {
        elementId,
        ...(action.snapshotElement?.locator ? { locator: action.snapshotElement.locator } : {}),
      });
      return mapWin32ActionResult(action.type, once, 'UIA click failed');
    }

    case 'click_point': {
      return runWin32ClickPoint(
        runner,
        action.type,
        action.x ?? 0,
        action.y ?? 0,
        action.keepForeground === true,
        options,
        action.force === true,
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
      // Primary path: ValuePattern.SetValue on the snapshot element (the
      // elementId embeds its own hwnd); without an element the script sends
      // WM_SETTEXT to the leased window.
      const once = await runWin32Once(runner, 'type-text', {
        elementId: action.snapshotElement?.elementId,
        ...(action.snapshotElement?.locator ? { locator: action.snapshotElement.locator } : {}),
        text: action.text,
        hwnd,
      });
      return mapWin32ActionResult(action.type, once, 'UIA type failed');
    }

    case 'press_key': {
      if (!action.key) {
        return {
          ok: false,
          action: action.type,
          error: 'No key provided for press_key',
        };
      }
      // Word-char keys only — the Vk() table maps named keys, F1-F12 and
      // single characters; anything else is rejected up front.
      if (!/^[A-Za-z0-9_.]+$/.test(action.key)) {
        return {
          ok: false,
          action: action.type,
          error: `Invalid key: '${action.key}'`,
        };
      }
      // PostMessage to the leased window (pidScoped semantics, no focus steal).
      // The one-shot script stays background unless the declared effects
      // include focus_steal (policy-approved); then its SendKeys fallback may
      // foreground and restore.
      const once = await runWin32Once(runner, 'press-key', {
        key: action.key,
        hwnd,
        focusSteal: action.effects?.includes('focus_steal') === true,
        ...(action.keepForeground === true ? { keepForeground: true } : {}),
        ...guardPayload(options, action.force === true),
      });
      return mapWin32ActionResult(
        action.type,
        once,
        'UIA press failed',
        action.keepForeground === true,
      );
    }

    case 'scroll': {
      const direction = action.direction ?? 'down';
      const amount = action.amount ?? 1;
      const once = await runWin32Once(runner, 'scroll', {
        elementId: action.snapshotElement?.elementId,
        ...(action.snapshotElement?.locator ? { locator: action.snapshotElement.locator } : {}),
        direction,
        amount,
        hwnd,
      });
      return mapWin32ActionResult(action.type, once, 'UIA scroll failed');
    }

    case 'double_click': {
      if (action.snapshotElement) {
        // Map to a UIA element click (pattern invoke) — no coordinate injection.
        const elementId = action.snapshotElement.elementId;
        if (WIN_UIA_ELEMENT_ID_RE.test(elementId)) {
          const once = await runWin32Once(runner, 'click-element', {
            elementId,
            clickCount: 2,
            ...(action.snapshotElement.locator ? { locator: action.snapshotElement.locator } : {}),
          });
          return mapWin32ActionResult(action.type, once, 'UIA click failed');
        }
        const b = action.snapshotElement.bounds;
        return runWin32DoubleClick(
          runner,
          action.type,
          Math.round(b.x + b.width / 2),
          Math.round(b.y + b.height / 2),
          action.keepForeground === true,
          options,
          action.force === true,
        );
      }
      return runWin32DoubleClick(
        runner,
        action.type,
        action.x ?? 0,
        action.y ?? 0,
        action.keepForeground === true,
        options,
        action.force === true,
      );
    }

    case 'drag': {
      return runWin32Drag(runner, action.type, action, hwnd, options);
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
