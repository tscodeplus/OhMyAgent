// src/computer-use/ssh-actions-linux.ts
//
// Linux desktop window-state reading and action execution.
// Primary path: AT-SPI2 accessibility tree + control actions (no mouse
// movement, no foreground requirement). Input synthesis is the explicit
// fallback: XSendEvent first (no focus change), then a guarded
// focus -> inject -> restore cycle that marks focusStolen/foregroundRestored.
//
// AT-SPI2 access runs through linux-atspi-helper.ts: a resident python3 +
// pyatspi process when the transport can hold one, or the same server script
// one-shot per request otherwise. SSH non-login sessions have no
// DBUS_SESSION_BUS_ADDRESS, so the script recovers the address from the
// at-spi-bus-launcher / dbus-daemon --session process (via
// /proc/<pid>/environ) before touching the bus.

import type { ExecRunner, ActionResultMeta } from './ssh-actions-common.js';
import type {
  Action,
  ActionResult,
  AppInfo,
  ComputerUseCapabilities,
  UIElement,
  WindowInfo,
} from './types.js';
import {
  truncateStdout,
  errorRecoveryForCode,
  runSectionedCommand,
  waitForUserIdle,
  DEFAULT_USER_ACTIVE_MS,
} from './ssh-actions-common.js';
import type { InjectionClock, SectionOutput, UserActivityOptions } from './ssh-actions-common.js';
import {
  LinuxAtspiHelper,
  buildAtspiOnceRequestCommand,
  parseAtspiHelperOutput,
  type AtspiHelperResponse,
  type AtspiHelperWitness,
} from './linux-atspi-helper.js';

// ---------------------------------------------------------------------------
// Session capabilities (X11 vs Wayland, tool availability)
// ---------------------------------------------------------------------------

export type LinuxSessionType = 'x11' | 'wayland' | 'unknown';

/**
 * What the Linux desktop session can actually do. `physicalInput` is the
 * crucial distinction: under Wayland xdotool/XTEST cannot inject into native
 * Wayland windows (only XWayland ones), while AT-SPI semantic actions keep
 * working through the accessibility bus for apps that expose it.
 */
export interface LinuxSessionCapabilities {
  sessionType: LinuxSessionType;
  /** A Wayland session with an XWayland DISPLAY (some windows are X11). */
  xwayland: boolean;
  display?: string;
  tools: {
    xdotool: boolean;
    wmctrl: boolean;
    scrot: boolean;
    importTool: boolean;
    python3: boolean;
    xprintidle: boolean;
  };
  /** XTEST/xdotool reach: all X11 windows, only XWayland windows, or nothing. */
  physicalInput: 'full' | 'xwayland-only' | 'unavailable';
  /** AT-SPI is expected to work when python3/pyatspi is present. */
  atspi: 'expected' | 'unavailable';
  notes: string[];
}

const EMPTY_TOOLS: LinuxSessionCapabilities['tools'] = {
  xdotool: false,
  wmctrl: false,
  scrot: false,
  importTool: false,
  python3: false,
  xprintidle: false,
};

/**
 * Probe the desktop session once: session type, DISPLAY/WAYLAND_DISPLAY and
 * the X11/AT-SPI toolchain. Never throws; a failed probe reports an unknown
 * session with no tools so callers can degrade instead of silently assuming
 * X11.
 */
export async function detectLinuxSession(
  runner: ExecRunner,
  options?: {
    /**
     * DISPLAY to report instead of the shell environment. Local callers pass
     * the real process DISPLAY because their runner injects a default (:0).
     */
    display?: string;
  },
): Promise<LinuxSessionCapabilities> {
  const displayExpr =
    options?.display !== undefined ? JSON.stringify(options.display) : '"${DISPLAY:-}"';
  const probe = [
    'echo "SESSION=${XDG_SESSION_TYPE:-}"',
    'echo "WAYLAND=${WAYLAND_DISPLAY:-}"',
    'echo "WAYLANDSOCK=$(ls /run/user/$(id -u)/wayland-* 2>/dev/null | head -n 1)"',
    `echo "DISPLAY=${displayExpr}"`,
    'for t in xdotool wmctrl scrot import python3 xprintidle; do printf "%s=%s\\n" "$t" "$(command -v $t)"; done',
    'python3 -c "import pyatspi" 2>/dev/null && echo "PYATSPI=ok" || echo "PYATSPI=missing"',
  ].join('; ');

  let stdout = '';
  try {
    const result = await runner.exec(probe, { timeoutMs: 10_000 });
    stdout = result.stdout;
  } catch {
    return {
      sessionType: 'unknown',
      xwayland: false,
      tools: { ...EMPTY_TOOLS },
      physicalInput: 'unavailable',
      atspi: 'unavailable',
      notes: ['Linux session probe failed; X11/Wayland capabilities are unknown.'],
    };
  }

  const values = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    values.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
  }

  const sessionRaw = (values.get('SESSION') ?? '').toLowerCase();
  const waylandDisplay = values.get('WAYLAND') ?? '';
  const waylandSocket = values.get('WAYLANDSOCK') ?? '';
  const display = values.get('DISPLAY') ?? '';
  let sessionType: LinuxSessionType = 'unknown';
  // A Wayland socket is authoritative even when the environment was stripped
  // (systemd service) and DISPLAY was injected by the runner.
  if (sessionRaw.includes('wayland') || waylandDisplay || waylandSocket) {
    sessionType = 'wayland';
  } else if (sessionRaw.includes('x11')) {
    sessionType = 'x11';
  } else if (display) {
    sessionType = 'x11';
  }

  const tools = {
    xdotool: Boolean(values.get('xdotool')),
    wmctrl: Boolean(values.get('wmctrl')),
    scrot: Boolean(values.get('scrot')),
    importTool: Boolean(values.get('import')),
    python3: Boolean(values.get('python3')),
    xprintidle: Boolean(values.get('xprintidle')),
  };

  const xwayland = sessionType === 'wayland' && Boolean(display);
  const pyatspiOk = values.get('PYATSPI') === 'ok' || (!values.has('PYATSPI') && tools.python3);
  const physicalInput: LinuxSessionCapabilities['physicalInput'] =
    sessionType === 'wayland'
      ? xwayland && tools.xdotool
        ? 'xwayland-only'
        : 'unavailable'
      : display && tools.xdotool
        ? 'full'
        : 'unavailable';

  const notes: string[] = [];
  if (sessionType === 'wayland') {
    notes.push(
      xwayland
        ? 'Wayland session (XWayland present): xdotool/XTEST can only reach XWayland windows; native Wayland windows ignore synthetic input. AT-SPI semantic actions still work where the app exposes the accessibility bus.'
        : 'Wayland session without XWayland: xdotool/XTEST cannot inject input. Use AT-SPI element actions, or run an X11 session.',
    );
  }
  if (!tools.xdotool)
    notes.push('xdotool is missing: key/coordinate input is unavailable (apt install xdotool).');
  if (!tools.wmctrl)
    notes.push(
      'wmctrl is missing: window listing falls back to xdotool search (apt install wmctrl).',
    );
  if (!tools.scrot && !tools.importTool) {
    notes.push('scrot/import is missing: screenshots are unavailable (apt install scrot).');
  }
  if (!tools.python3) notes.push('python3 is missing: AT-SPI tree/actions are unavailable.');
  if (!tools.xprintidle) {
    notes.push(
      'xprintidle is missing: the user-active guard cannot detect recent input (apt install xprintidle).',
    );
  }

  return {
    sessionType,
    xwayland,
    ...(display ? { display } : {}),
    tools,
    physicalInput,
    atspi: pyatspiOk ? 'expected' : 'unavailable',
    notes,
  };
}

/**
 * Provider capabilities derived from a probed session. Without a probe the
 * historical X11-first defaults are returned (never silently claim Wayland
 * input works).
 */
export function linuxProviderCapabilities(
  session?: LinuxSessionCapabilities,
): Partial<ComputerUseCapabilities> {
  const base: Partial<ComputerUseCapabilities> = {
    platform: 'linux',
    observationModes: ['vision-native'],
    screenshot: true,
    accessibilityTree: true,
    elementActions: 'semantic',
    elementDoubleClick: true,
    backgroundControl: 'partial',
    pointClick: 'allowed',
    drag: 'allowed',
    textInput: 'semantic',
    keyboardInput: 'pidScoped',
    requiresForegroundForInput: false,
    nativeCursor: false,
    isolated: false,
  };
  if (!session) return base;

  const input = session.physicalInput;
  return {
    ...base,
    screenshot: session.tools.scrot || session.tools.importTool,
    accessibilityTree: session.tools.python3,
    elementActions: session.tools.python3 ? 'semantic' : false,
    pointClick:
      input === 'full'
        ? 'allowed'
        : input === 'xwayland-only'
          ? 'requiresForeground'
          : 'unsupported',
    drag:
      input === 'full'
        ? 'allowed'
        : input === 'xwayland-only'
          ? 'requiresForeground'
          : 'unsupported',
    keyboardInput:
      input === 'full' ? 'pidScoped' : input === 'xwayland-only' ? 'foreground' : 'unsupported',
    textInput: session.tools.python3 ? 'semantic' : 'unsupported',
    requiresForegroundForInput: session.sessionType === 'wayland',
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Known xdotool key names (beyond alphanumeric chars). */
const SPECIAL_KEYS = new Set([
  'Return',
  'Escape',
  'Tab',
  'BackSpace',
  'Delete',
  'Home',
  'End',
  'Page_Up',
  'Page_Down',
  'Up',
  'Down',
  'Left',
  'Right',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  'space',
  'minus',
  'equal',
  'bracketleft',
  'bracketright',
  'backslash',
  'semicolon',
  'apostrophe',
  'comma',
  'period',
  'slash',
  'grave',
]);

/**
 * Returns true if `key` is a single alphanumeric character or a known
 * xdotool special key name.
 */
function isValidKey(key: string): boolean {
  if (/^[a-zA-Z0-9]$/.test(key)) return true;
  return SPECIAL_KEYS.has(key);
}

/**
 * Escape a string for safe use inside a double-quoted SSH command argument.
 *
 * Applied transformations:
 *   - Backslash `\` → `\\`
 *   - Double quote `"` → `\"`
 *   - Dollar sign `$` → `\$`
 *   - Backtick `` ` `` → `` \` ``
 *   - Newline → space
 */
function escapeShellText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`')
    .replace(/\n/g, ' ');
}

/**
 * Element ids from the AT-SPI tree are DFS index paths ("/0/2/5"). Anything
 * else (legacy ids, window handles) has no accessibility path.
 */
const ATSPI_PATH_RE = /^\/\d+(?:\/\d+)*$/;

/** Cap for injected text (64KB); oversized payloads are truncated. */
const MAX_TEXT_LENGTH = 64 * 1024;

/** Default user-active threshold shared with the macOS/Windows guards. */
const USER_ACTIVE_MS = DEFAULT_USER_ACTIVE_MS;

/** Window ids come from wmctrl (hex) or xdotool (decimal); nothing else. */
const WINDOW_ID_RE = /^(?:0x[0-9a-fA-F]+|\d+)$/;

/**
 * Canonical decimal window id. wmctrl prints hex (`0x04000007`) while
 * xdotool prints decimal (`67108871`), so every comparison (activation
 * verification, restore, press_key) must normalize first or it never matches.
 */
export function normalizeWindowId(windowId: string | undefined): string | undefined {
  if (!windowId) return undefined;
  const trimmed = windowId.trim();
  if (!WINDOW_ID_RE.test(trimmed)) return undefined;
  try {
    return BigInt(trimmed).toString(10);
  } catch {
    return undefined;
  }
}

/**
 * Log a degraded (non-accessibility-tree) fallback. The action modules have
 * no pino logger, so stderr keeps the note out of any protocol stdout.
 */
function logDegraded(reason: string): void {
  console.error(`[computer-use/linux] degraded fallback: ${reason}`);
}

/**
 * List running applications on a Linux desktop. Primary path: `wmctrl -l`
 * (windows grouped by first word of the title); fallback: `xdotool search`
 * + `getwindowname` per window. Shared by the SSH provider and the local
 * Linux provider (local-linux).
 */
export async function listLinuxApps(runner: ExecRunner): Promise<AppInfo[]> {
  // Primary path: wmctrl -l
  try {
    const result = await runner.exec('wmctrl -l');
    const stdout = truncateStdout(result.stdout);
    const lines = stdout.trim().split('\n').filter(Boolean);

    // Group windows by first word of the title.
    const appMap = new Map<string, WindowInfo[]>();

    for (const line of lines) {
      const parts = line.split(/\s+/);
      if (parts.length < 4) continue;
      const wid = parts[0];
      const title = parts.slice(3).join(' ');
      const firstWord = title.split(/\s+/)[0] || title;

      const win: WindowInfo = { windowId: wid, title };
      const existing = appMap.get(firstWord) ?? [];
      existing.push(win);
      appMap.set(firstWord, existing);
    }

    return Array.from(appMap.entries()).map(([name, windows]) => ({
      appId: `app.${name.toLowerCase()}`,
      name,
      windows,
      running: true,
    }));
  } catch {
    // Fallback: xdotool search --name '' && getwindowname for each window
    try {
      const searchResult = await runner.exec('xdotool search --name ""');
      const wids = searchResult.stdout.trim().split('\n').filter(Boolean);
      const apps: AppInfo[] = [];

      for (const wid of wids) {
        try {
          const nameResult = await runner.exec(`xdotool getwindowname ${wid}`);
          const title = nameResult.stdout.trim();
          if (!title) continue;

          const firstWord = title.split(/\s+/)[0];
          const existing = apps.find((a) => a.name === firstWord);
          if (existing) {
            existing.windows.push({ windowId: wid, title });
          } else {
            apps.push({
              appId: `app.${firstWord.toLowerCase()}`,
              name: firstWord,
              windows: [{ windowId: wid, title }],
              running: true,
            });
          }
        } catch {
          // Skip windows we cannot read the name of.
        }
      }

      return apps;
    } catch {
      return [];
    }
  }
}

// ---------------------------------------------------------------------------
// Window state
// ---------------------------------------------------------------------------

export interface LinuxWindowState {
  screenshotBase64: string;
  windowTitle: string;
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  elements: UIElement[];
  /** Per-operation capability gaps (missing tools, unreachable AT-SPI bus). */
  warnings?: string[];
}

export interface LinuxWindowStateOptions {
  screenshot?: boolean;
  /** Resident AT-SPI helper; a one-shot helper is created when absent. */
  helper?: LinuxAtspiHelper;
  /** Probed session capabilities (declares missing tools per operation). */
  session?: LinuxSessionCapabilities;
}

/**
 * Read the current state of the remote Linux desktop: screenshot, window
 * title/geometry, display geometry and the AT-SPI2 accessibility tree.
 * Every step degrades gracefully (never throws).
 *
 * The AT-SPI state request also returns window metadata (title, geometry,
 * pid), so a healthy tree costs one helper round trip instead of separate
 * xdotool title/geometry queries (D2).
 */
export async function readLinuxWindowState(
  runner: ExecRunner,
  leaseId: string,
  windowId?: string,
  options?: LinuxWindowStateOptions,
): Promise<LinuxWindowState> {
  // NOTE: this function must never activate the target window — stealing
  // focus would violate the no-intrusion core promise of the accessibility
  // tree path. xdotool can read metadata of *any* window by id, so the
  // leased window is addressed directly below; only when no window id is
  // known do we fall back to the currently active window's metadata (no
  // activation involved).
  const warnings: string[] = [];
  const session = options?.session;
  const helper = options?.helper ?? new LinuxAtspiHelper({ runner });

  // 1. Capture a screenshot (skipped for tree-only witness reads). Capture,
  // encode and cleanup are one round trip: the temp file only lives between
  // the steps and the marker tells capture failure apart from encode failure.
  let screenshotBase64 = '';
  if (options?.screenshot !== false) {
    const tmp = `/tmp/cua_${leaseId}.png`;
    const shotCommand =
      `( scrot -z ${tmp} 2>/dev/null || import -window root ${tmp} 2>/dev/null ) && echo '@@OMA_SHOT:1' || echo '@@OMA_SHOT:0'; ` +
      `base64 -w0 ${tmp} 2>/dev/null; rm -f ${tmp}`;
    try {
      const shot = await runner.exec(shotCommand, { timeoutMs: 15_000 });
      const captured = shot.stdout.includes('@@OMA_SHOT:1');
      const encoded = shot.stdout.replace(/@@OMA_SHOT:[01]\n?/, '').trim();
      if (!captured) {
        warnings.push('scrot/import is unavailable: no screenshot was captured.');
      } else if (!encoded) {
        warnings.push('base64 failed: the screenshot could not be encoded.');
      } else {
        screenshotBase64 = encoded;
      }
    } catch {
      warnings.push('scrot/import is unavailable: no screenshot was captured.');
    }
  }

  // 2. Window owner pid + display geometry in ONE round trip (both are
  // independent read-only X11 queries).
  const safeWid = normalizeWindowId(windowId);
  const canXdotool = !session || session.tools.xdotool;
  let appTarget: string | number | undefined;
  let screenWidth = 0;
  let screenHeight = 0;
  let x11: Map<string, SectionOutput> = new Map();
  if (canXdotool) {
    try {
      x11 = await runSectionedCommand(
        runner,
        [
          ...(safeWid ? [{ id: 'pid', command: `xdotool getwindowpid ${safeWid}` }] : []),
          { id: 'display', command: 'xdotool getdisplaygeometry' },
        ],
        { timeoutMs: 10_000 },
      );
    } catch {
      /* Non-critical */
    }
    const parsedPid = parseInt(x11.get('pid')?.stdout.trim() ?? '', 10);
    if (!isNaN(parsedPid)) appTarget = parsedPid;
    const displayParts = (x11.get('display')?.stdout ?? '').trim().split(/\s+/);
    if (displayParts.length >= 2) {
      screenWidth = parseInt(displayParts[0], 10) || 0;
      screenHeight = parseInt(displayParts[1], 10) || 0;
    }
  }

  // 3. One AT-SPI request: tree + window metadata.
  const state = await helper.request('state', { target: appTarget ?? null });
  const elements = state.ok ? parseTreeElements(state.elements) : [];
  if (!state.ok) {
    warnings.push(atspiDiagnostic(state));
  }

  // 4. Window title/geometry from AT-SPI metadata; xdotool only as a
  // fallback, and then both queries share ONE round trip.
  let windowTitle = state.window?.title ?? '';
  let windowWidth = state.window?.bounds?.width ?? 0;
  let windowHeight = state.window?.bounds?.height ?? 0;
  if ((!windowTitle || windowWidth <= 0 || windowHeight <= 0) && canXdotool) {
    try {
      const fallback = await runSectionedCommand(
        runner,
        [
          {
            id: 'title',
            command: safeWid
              ? `xdotool getwindowname ${safeWid}`
              : 'xdotool getactivewindow getwindowname',
          },
          {
            id: 'geo',
            command: safeWid
              ? `xdotool getwindowgeometry --shell ${safeWid}`
              : 'xdotool getactivewindow getwindowgeometry --shell',
          },
        ],
        { timeoutMs: 10_000 },
      );
      if (!windowTitle) windowTitle = truncateStdout(fallback.get('title')?.stdout.trim() ?? '');
      if (windowWidth <= 0 || windowHeight <= 0) {
        for (const line of (fallback.get('geo')?.stdout ?? '').trim().split('\n')) {
          const eqIdx = line.indexOf('=');
          if (eqIdx === -1) continue;
          const key = line.slice(0, eqIdx);
          const value = line.slice(eqIdx + 1);
          if (key === 'WIDTH') windowWidth = parseInt(value, 10) || windowWidth;
          else if (key === 'HEIGHT') windowHeight = parseInt(value, 10) || windowHeight;
        }
      }
    } catch {
      /* Use defaults */
    }
  }
  if (windowWidth <= 0) windowWidth = 1920;
  if (windowHeight <= 0) windowHeight = 1080;

  // 5. Full display geometry (needed to sanity-check coordinates).
  if (!canXdotool) {
    warnings.push('xdotool is unavailable: display geometry could not be read.');
  }
  const resolvedScreenWidth = screenWidth || windowWidth;
  const resolvedScreenHeight = screenHeight || windowHeight;

  return {
    screenshotBase64,
    windowTitle,
    width: windowWidth,
    height: windowHeight,
    screenWidth: resolvedScreenWidth,
    screenHeight: resolvedScreenHeight,
    elements,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

// ---------------------------------------------------------------------------
// Tree parsing
// ---------------------------------------------------------------------------

/**
 * Map verbose pyatspi role names to the concise roles used in UIElement.
 * Unmapped roles pass through unchanged.
 */
const LINUX_ROLE_MAP: Record<string, string> = {
  'push button': 'button',
  'text entry': 'textbox',
  'check box': 'checkbox',
  'combo box': 'combobox',
  'radio button': 'radiobutton',
  'page tab': 'tabitem',
  'menu item': 'menuitem',
  'spin button': 'spinbutton',
  'tree table cell': 'cell',
  label: 'text',
};

interface RawTreeElement {
  path?: unknown;
  role?: unknown;
  label?: unknown;
  description?: unknown;
  actions?: unknown;
  bounds?: unknown;
  enabled?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function mapTreeElement(raw: RawTreeElement): UIElement | null {
  if (typeof raw.path !== 'string' || typeof raw.role !== 'string') return null;
  const bounds = isRecord(raw.bounds) ? raw.bounds : {};
  const num = (v: unknown): number => (typeof v === 'number' && isFinite(v) ? v : 0);
  const actions = Array.isArray(raw.actions)
    ? raw.actions.filter((a): a is string => typeof a === 'string')
    : undefined;
  return {
    elementId: raw.path,
    role: LINUX_ROLE_MAP[raw.role] ?? raw.role,
    label: typeof raw.label === 'string' && raw.label ? raw.label : undefined,
    description:
      typeof raw.description === 'string' && raw.description ? raw.description : undefined,
    bounds: {
      x: num(bounds.x),
      y: num(bounds.y),
      width: num(bounds.width),
      height: num(bounds.height),
    },
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    ...(actions && actions.length > 0 ? { actions } : {}),
  };
}

function parseTreeElements(rawElements: unknown): UIElement[] {
  if (!Array.isArray(rawElements)) return [];
  const elements: UIElement[] = [];
  for (const raw of rawElements) {
    if (!isRecord(raw)) continue;
    const el = mapTreeElement(raw as RawTreeElement);
    if (el) elements.push(el);
  }
  return elements;
}

/** Readable diagnostic for a failed AT-SPI helper response. */
function atspiDiagnostic(response: AtspiHelperResponse): string {
  const code = response.error ?? 'ATSPI_FAILED';
  if (response.diagnostic) return `${code}: ${response.diagnostic}`;
  if (response.detail) return `${code}: ${response.detail}`;
  return code;
}

/**
 * Read the AT-SPI2 accessibility tree.
 *
 * `appNameOrPid` optionally narrows the tree to one application (process name
 * or numeric pid). Without it the helper uses the focused window's
 * application, then the first application on the desktop.
 *
 * Returns [] (never throws) when pyatspi is not installed, the session has no
 * accessible bus, or the helper output is not JSON.
 */
export async function readLinuxAccessibilityTree(
  runner: ExecRunner,
  appNameOrPid?: string | number,
  helper?: LinuxAtspiHelper,
): Promise<UIElement[]> {
  const client = helper ?? new LinuxAtspiHelper({ runner });
  const response = await client.request('state', { target: appNameOrPid ?? null });
  if (!response.ok) return [];
  return parseTreeElements(response.elements);
}

// ---------------------------------------------------------------------------
// Foreground / user-active helpers (shared pattern with darwin/win32)
// ---------------------------------------------------------------------------

/** Currently active X11 window id, undefined when the query fails. */
export async function getActiveWindowId(runner: ExecRunner): Promise<string | undefined> {
  return (await readFocusSnapshot(runner)).activeWindowId;
}

/**
 * Whether the user touched keyboard/mouse within `thresholdMs` (xprintidle).
 * Unknown (tool missing, command failed) means idle: the guard must never
 * block on an unknown answer.
 */
export async function isLinuxUserActive(
  runner: ExecRunner,
  thresholdMs: number = USER_ACTIVE_MS,
): Promise<boolean> {
  if (thresholdMs <= 0) return false;
  const idleMs = (await readFocusSnapshot(runner)).idleMs;
  if (idleMs === undefined) return false;
  return idleMs < thresholdMs;
}

interface FocusSnapshot {
  /** Active X11 window id, undefined when xdotool is unavailable. */
  activeWindowId?: string;
  /** Milliseconds since the last input, undefined when xprintidle is unavailable. */
  idleMs?: number;
}

/**
 * Read the active window and the user's idle time in ONE round trip: the
 * focus guard always needs both, and two SSH round trips per check was the
 * dominant cost of every foreground fallback.
 */
async function readFocusSnapshot(runner: ExecRunner): Promise<FocusSnapshot> {
  try {
    const sections = await runSectionedCommand(
      runner,
      [
        { id: 'active', command: 'xdotool getactivewindow 2>/dev/null' },
        { id: 'idle', command: 'xprintidle 2>/dev/null' },
      ],
      { timeoutMs: 10_000 },
    );
    const activeRaw = sections.get('active')?.stdout.trim() ?? '';
    const idleRaw = sections.get('idle')?.stdout.trim() ?? '';
    const idleMs = parseInt(idleRaw, 10);
    return {
      activeWindowId: WINDOW_ID_RE.test(activeRaw) ? normalizeWindowId(activeRaw) : undefined,
      ...(isNaN(idleMs) ? {} : { idleMs }),
    };
  } catch {
    return {};
  }
}

interface FocusSwap {
  ok: boolean;
  /** Failure code: USER_ACTIVE or FOCUS_FAILED. */
  error?: string;
  /** Window that held the foreground before the swap; restore target. */
  previousWindowId?: string;
  /** True when the target was already active (no swap happened). */
  alreadyActive: boolean;
}

/**
 * Activate a window and verify it in ONE round trip: activation is followed
 * by a read-back of the active window inside the same shell invocation.
 */
async function activateWindow(runner: ExecRunner, windowId: string): Promise<boolean> {
  try {
    const sections = await runSectionedCommand(
      runner,
      [
        {
          id: 'activate',
          command: `xdotool windowactivate --sync ${windowId} 2>/dev/null || xdotool windowfocus ${windowId} 2>/dev/null`,
        },
        { id: 'active', command: 'xdotool getactivewindow 2>/dev/null' },
      ],
      { timeoutMs: 10_000 },
    );
    return sections.get('active')?.stdout.trim() === windowId;
  } catch {
    return false;
  }
}

/**
 * Ensure synthesized input reaches the leased window: no-op when it is
 * already active; otherwise refuse while the user is active, then activate
 * and verify. Mirrors the macOS `requireFrontmostForInput` and the Windows
 * USER_ACTIVE guard. Active-window and idle probes share one round trip.
 */
async function focusForInput(
  runner: ExecRunner,
  windowId: string,
  options: UserActivityOptions,
): Promise<FocusSwap> {
  const snapshot = await readFocusSnapshot(runner);
  if (snapshot.activeWindowId === windowId) return { ok: true, alreadyActive: true };
  // Same bounded user-activity gate as every other platform (threshold/wait/
  // force, see waitForUserIdle); the active+idle probe is reused as the first
  // sample so the swap still costs one round trip.
  const gate = await waitForUserIdle(
    () => readFocusSnapshot(runner).then((s) => s.idleMs),
    options,
    { idleMs: snapshot.idleMs },
  );
  if (!gate.ok) return { ok: false, error: 'USER_ACTIVE', alreadyActive: false };
  if (!(await activateWindow(runner, windowId))) {
    return {
      ok: false,
      error: 'FOCUS_FAILED',
      alreadyActive: false,
      previousWindowId: snapshot.activeWindowId,
    };
  }
  return { ok: true, alreadyActive: false, previousWindowId: snapshot.activeWindowId };
}

/**
 * Bounded activity gate for a path that injects real input without needing a
 * foreground swap (wheel scroll, coordinate clicks, drag). Coordinate input is
 * addressed by screen point, so raising a window would only move the target
 * under the pointer; the user-activity guard still applies.
 */
async function guardPhysicalInput(
  runner: ExecRunner,
  options: UserActivityOptions,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // No pre-read snapshot: waitForUserIdle short-circuits force / disabled
  // guards before it samples, so no round trip is paid for them.
  const gate = await waitForUserIdle(
    () => readFocusSnapshot(runner).then((s) => s.idleMs),
    options,
  );
  return gate.ok ? { ok: true } : { ok: false, error: gate.error ?? 'USER_ACTIVE' };
}

/** Guard values shared by every input-injecting Linux path. */
function guardOptions(context: LinuxActionContext): UserActivityOptions {
  return {
    userActiveMs: context.userActiveMs,
    userActiveWaitMs: context.userActiveWaitMs,
    force: context.force,
    injectionClock: context.injectionClock,
  };
}

/** Record that the command about to run injects input the idle counter sees. */
function markInjection(context: LinuxActionContext): void {
  context.injectionClock?.mark();
}

/**
 * Hand the foreground back after an agent-initiated activation, but only
 * while the target still holds it — a third window means the user/OS
 * switched, never yank it away. The check and the hand-back run in ONE round
 * trip; the marker reports whether the restore really happened.
 */
async function restoreForeground(
  runner: ExecRunner,
  targetWindowId: string,
  previousWindowId?: string,
): Promise<boolean> {
  if (!previousWindowId || previousWindowId === targetWindowId) return false;
  const command =
    `if [ "$(xdotool getactivewindow 2>/dev/null)" = "${targetWindowId}" ]; then ` +
    `if ( xdotool windowactivate ${previousWindowId} 2>/dev/null || xdotool windowfocus ${previousWindowId} 2>/dev/null ); then echo '@@OMA_RESTORED:1'; else echo '@@OMA_RESTORED:0'; fi; ` +
    `else echo '@@OMA_RESTORED:0'; fi`;
  try {
    const result = await runner.exec(command, { timeoutMs: 10_000 });
    return result.stdout.includes('@@OMA_RESTORED:1');
  } catch {
    return false;
  }
  // The WM may refuse the activation: only claim a restore when the readback
  // proves the previous window is active again.
  return (await getActiveWindowId(runner)) === previousWindowId;
}

// ---------------------------------------------------------------------------
// Key witness
// ---------------------------------------------------------------------------

type WitnessField = keyof AtspiHelperWitness;
const WITNESS_FIELDS: readonly WitnessField[] = [
  'focusedPath',
  'focusedName',
  'focusedRole',
  'focusedValue',
  'windowTitle',
];

async function readKeyWitness(
  helper: LinuxAtspiHelper,
  target?: string | number,
): Promise<AtspiHelperWitness | undefined> {
  const response = await helper.request('witness', { target: target ?? null });
  return response.ok ? response.witness : undefined;
}

/** True when the witness carries at least one observable field. */
function hasWitnessBaseline(witness: AtspiHelperWitness | undefined): boolean {
  if (!witness) return false;
  return WITNESS_FIELDS.some((field) => witness[field] !== undefined && witness[field] !== '');
}

/** Changed witness fields only; undefined when nothing changed. */
function witnessChanges(
  before: AtspiHelperWitness,
  after: AtspiHelperWitness,
): Record<string, unknown> | undefined {
  const changes: Record<string, unknown> = {};
  for (const field of WITNESS_FIELDS) {
    if (after[field] !== undefined && before[field] !== after[field]) {
      changes[field] = after[field];
    }
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

// ---------------------------------------------------------------------------
// Action execution
// ---------------------------------------------------------------------------

export interface LinuxActionContext {
  /** Leased X11 window id (enables no-focus XSendEvent and foreground restore). */
  windowId?: string;
  /** Leased application pid (AT-SPI targeting + witness). */
  pid?: number;
  /** Probed session; absent means legacy X11 assumptions (direct callers). */
  session?: LinuxSessionCapabilities;
  /** Resident AT-SPI helper; a one-shot helper is created when absent. */
  helper?: LinuxAtspiHelper;
  /** User-active guard threshold (ms); 0 disables the guard. */
  userActiveMs?: number;
  /** Bounded wait (ms) for the user to go idle before a foreground input. */
  userActiveWaitMs?: number;
  /** Approved force: skips the user-active wait/refusal. */
  force?: boolean;
  /** Provider-owned record of our own injections (self-activity exclusion). */
  injectionClock?: InjectionClock;
}

interface CommandOutcome {
  ok: boolean;
  error?: string;
}

async function runCommand(runner: ExecRunner, command: string): Promise<CommandOutcome> {
  try {
    await runner.exec(command);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Missing-tool / unavailable-input message for a session, if any. */
function inputBlockedReason(
  session: LinuxSessionCapabilities | undefined,
  tool: 'xdotool' | 'python3' = 'xdotool',
): string | undefined {
  if (!session) return undefined;
  if (tool === 'xdotool') {
    if (session.physicalInput === 'unavailable') {
      return session.sessionType === 'wayland'
        ? 'Wayland session without XWayland: xdotool/XTEST cannot inject input into native Wayland windows. Use AT-SPI element actions, or run an X11 session.'
        : 'xdotool is not installed: install it with "apt install xdotool".';
    }
    return undefined;
  }
  if (!session.tools.python3) {
    return 'python3 is not installed: AT-SPI tree and semantic actions are unavailable. Install python3 and python3-pyatspi.';
  }
  return undefined;
}

function blockedResult(
  action: Action,
  code: 'INPUT_UNAVAILABLE' | 'TOOL_MISSING',
  reason: string,
): ActionResult {
  return {
    ok: false,
    action: action.type,
    error: `${code}: ${reason}`,
    retryable: false,
    suggestion: reason,
    mechanism: 'xdotool:unavailable',
  };
}

function atspiErrorResult(action: Action, response: AtspiHelperResponse): ActionResult {
  const code = response.error ?? 'ATSPI_FAILED';
  return {
    ok: false,
    action: action.type,
    error: atspiDiagnostic(response),
    mechanism: 'atspi:action',
    ...errorRecoveryForCode(code),
  };
}

function semanticResult(action: Action, meta?: ActionResultMeta): ActionResult {
  return {
    ok: true,
    action: action.type,
    mechanism: 'atspi:action',
    effects: ['semantic_write'],
    ...(meta ?? {}),
  };
}

/** Refusal shared by every activity-gated path (retryable, back off). */
function userActiveResult(action: Action, mechanism: string): ActionResult {
  return {
    ok: false,
    action: action.type,
    error: 'USER_ACTIVE: the user is actively using the computer; retry later',
    retryable: true,
    suggestion: 'The user is actively using the computer; wait for input to settle and retry.',
    mechanism,
  };
}

/**
 * Focus the leased window, run a foreground-bound command, then hand the
 * foreground back. Reports focusStolen/foregroundRestored only when an
 * actual swap happened.
 */
async function runForegroundCommand(
  runner: ExecRunner,
  action: Action,
  windowId: string,
  command: string,
  context: LinuxActionContext,
  extra: Partial<ActionResult> = {},
): Promise<ActionResult> {
  const swap = await focusForInput(runner, windowId, guardOptions(context));
  if (!swap.ok) {
    const userActive = swap.error === 'USER_ACTIVE';
    // Activation can partially succeed even when verification failed: if the
    // target really is active now, hand the foreground back before failing.
    const becameActive =
      swap.error === 'FOCUS_FAILED' && (await getActiveWindowId(runner)) === windowId;
    const restored = becameActive
      ? await restoreForeground(runner, windowId, swap.previousWindowId)
      : false;
    return {
      ok: false,
      action: action.type,
      error: userActive
        ? 'USER_ACTIVE: the user is actively using the computer; retry later'
        : 'FOCUS_FAILED: could not bring the target window to the foreground',
      retryable: userActive,
      suggestion: userActive
        ? 'The user is actively using the computer; wait for input to settle and retry.'
        : 'The window manager refused the activation; check that the window still exists and retry.',
      mechanism: 'xdotool:foreground',
      focusStolen: becameActive,
      ...(becameActive ? { foregroundRestored: restored } : {}),
      ...extra,
    };
  }

  markInjection(context);
  const outcome = await runCommand(runner, command);
  const restored = swap.alreadyActive
    ? false
    : await restoreForeground(runner, windowId, swap.previousWindowId);
  const focusStolen = !swap.alreadyActive;
  const base: ActionResult = {
    ok: outcome.ok,
    action: action.type,
    ...(outcome.error ? { error: outcome.error } : {}),
    mechanism: 'xdotool:foreground',
    focusStolen,
    // Always report the hand-back outcome when focus was taken, even when the
    // previous window was unknown (false = not restored).
    ...(focusStolen ? { foregroundRestored: restored } : {}),
    ...extra,
  };
  if (!outcome.ok) {
    return {
      ...base,
      retryable: true,
      suggestion: 'Synthetic input failed; verify the window still exists and retry.',
    };
  }
  return base;
}

async function performPressKey(
  runner: ExecRunner,
  action: Action,
  context: LinuxActionContext,
): Promise<ActionResult> {
  const key = action.key;
  if (!key) return { ok: false, action: action.type, error: 'No key provided for press_key' };
  if (!isValidKey(key)) {
    return { ok: false, action: action.type, error: `Invalid key: '${key}'` };
  }
  const blocked = inputBlockedReason(context.session);
  if (blocked) return blockedResult(action, 'INPUT_UNAVAILABLE', blocked);

  const helper = context.helper ?? new LinuxAtspiHelper({ runner });
  const windowId = normalizeWindowId(context.windowId);
  const active = await getActiveWindowId(runner);

  // No leased window, or it already holds the focus: plain injection is
  // already non-stealing (the key goes where the user expects).
  if (!windowId || active === windowId) {
    // Without a leased window the key lands in whatever the user has focused:
    // the injection is unbound, so it still takes the activity gate. With the
    // target focused the injection is bound and the gate is skipped (the key
    // injection itself refreshes the X idle counter, so gating it would make a
    // key chain block on its own previous keystroke).
    if (!windowId) {
      const gate = await guardPhysicalInput(runner, guardOptions(context));
      if (!gate.ok) return userActiveResult(action, 'xdotool:key');
    }
    markInjection(context);
    const outcome = await runCommand(runner, `xdotool key "${key}"`);
    if (!outcome.ok) {
      return {
        ok: false,
        action: action.type,
        error: outcome.error ?? 'xdotool key failed',
        mechanism: 'xdotool:key',
        focusStolen: false,
        retryable: true,
      };
    }
    return {
      ok: true,
      action: action.type,
      mechanism: 'xdotool:key',
      focusStolen: false,
      effects: ['physical_input'],
    };
  }

  // 1. No-focus XSendEvent, verified by a witness. Toolkits often ignore
  //    synthetic events, so only attempt it when the target app exposes a
  //    witness baseline that can distinguish "delivered" from "dropped".
  // The witness is only meaningful when scoped to the leased app's pid: an
  // unscoped witness would describe whatever the user has focused.
  const witnessTarget = context.pid;
  const readWitness = (): Promise<AtspiHelperWitness | undefined> =>
    witnessTarget !== undefined
      ? readKeyWitness(helper, witnessTarget)
      : Promise.resolve(undefined);
  const before = await readWitness();
  if (before && hasWitnessBaseline(before)) {
    // Send the key and read the witness back. A resident helper needs no SSH
    // round trip; on a one-shot transport both steps share ONE round trip so
    // the no-focus attempt stays as cheap as the batched state read.
    let xsendOk = false;
    let after: AtspiHelperWitness | undefined;
    if (helper.resident) {
      const xsend = await runCommand(runner, `xdotool key --window ${windowId} "${key}"`);
      xsendOk = xsend.ok;
      if (xsendOk) after = await readWitness();
    } else {
      try {
        const sections = await runSectionedCommand(
          runner,
          [
            { id: 'xsend', command: `xdotool key --window ${windowId} "${key}"` },
            {
              id: 'witness',
              command: buildAtspiOnceRequestCommand('witness', { target: witnessTarget }),
            },
          ],
          { timeoutMs: 20_000 },
        );
        xsendOk = sections.get('xsend')?.exitCode === 0;
        const parsed = parseAtspiHelperOutput(sections.get('witness')?.stdout ?? '');
        after = parsed?.ok ? parsed.witness : undefined;
      } catch {
        xsendOk = false;
      }
    }
    if (xsendOk) {
      const changes = after ? witnessChanges(before, after) : undefined;
      if (changes) {
        return {
          ok: true,
          action: action.type,
          mechanism: 'xdotool:xsend-event',
          focusStolen: false,
          verified: true,
          observedChanges: changes,
          effects: ['physical_input'],
        };
      }
      // The event may have been delivered without an observable witness
      // change (Return/Escape, values past the read cap, async processing).
      // Re-injecting the same key could submit/dismiss twice, so stop and let
      // the caller retry deliberately.
      return {
        ok: false,
        action: action.type,
        error:
          'UNVERIFIED_XSEND_EVENT: the no-focus key event was sent but the witness did not confirm delivery',
        mechanism: 'xdotool:xsend-event',
        focusStolen: false,
        verified: false,
        retryable: true,
        suggestion:
          'The key may already have been delivered. Re-observe the screen before retrying; a focus-based retry requires an explicit decision.',
        effects: ['physical_input'],
      };
    }
    // The command itself failed: nothing was delivered, so the focus path is
    // safe.
  }

  // 2. Focus the target, re-baseline the witness after the swap (activation
  //    alone can change the focused descendant), then inject and restore.
  logDegraded('press_key: XSendEvent unavailable or not witnessed; focusing the target window');
  const swap = await focusForInput(runner, windowId, guardOptions(context));
  if (!swap.ok) {
    const userActive = swap.error === 'USER_ACTIVE';
    const becameActive =
      swap.error === 'FOCUS_FAILED' && (await getActiveWindowId(runner)) === windowId;
    const restored = becameActive
      ? await restoreForeground(runner, windowId, swap.previousWindowId)
      : false;
    return {
      ok: false,
      action: action.type,
      error: userActive
        ? 'USER_ACTIVE: the user is actively using the computer; retry later'
        : 'FOCUS_FAILED: could not bring the target window to the foreground',
      retryable: userActive,
      suggestion: userActive
        ? 'The user is actively using the computer; wait for input to settle and retry.'
        : 'The window manager refused the activation; check that the window still exists and retry.',
      mechanism: 'xdotool:foreground',
      focusStolen: becameActive,
      ...(becameActive ? { foregroundRestored: restored } : {}),
      effects: ['focus_steal', 'physical_input'],
    };
  }

  const baseline = await readWitness();
  const baselineUsable = baseline !== undefined && hasWitnessBaseline(baseline);
  markInjection(context);
  const outcome = await runCommand(runner, `xdotool key "${key}"`);
  // Read the witness while the target still holds the focus: after the
  // hand-back the target app loses its focused descendant, which would look
  // like a witness change caused by the key.
  const after = baselineUsable ? await readWitness() : undefined;
  const focusStolen = !swap.alreadyActive;
  const restored = swap.alreadyActive
    ? false
    : await restoreForeground(runner, windowId, swap.previousWindowId);
  const changes = baselineUsable && baseline && after ? witnessChanges(baseline, after) : undefined;
  return {
    ok: outcome.ok,
    action: action.type,
    ...(outcome.error ? { error: outcome.error } : {}),
    mechanism: 'xdotool:foreground',
    focusStolen,
    ...(focusStolen ? { foregroundRestored: restored } : {}),
    effects: ['focus_steal', 'physical_input'],
    ...(changes
      ? { verified: true, observedChanges: changes }
      : {
          verified: false,
          verificationReason: baselineUsable
            ? 'the key press produced no witness change'
            : 'no witness baseline for the target app',
        }),
    ...(outcome.ok
      ? {}
      : {
          retryable: true,
          suggestion: 'Synthetic input failed; verify the window still exists and retry.',
        }),
  };
}

async function performTypeText(
  runner: ExecRunner,
  action: Action,
  context: LinuxActionContext,
): Promise<ActionResult> {
  if (!action.text) {
    return { ok: false, action: action.type, error: 'No text provided for type_text' };
  }
  const text =
    action.text.length > MAX_TEXT_LENGTH ? action.text.slice(0, MAX_TEXT_LENGTH) : action.text;
  const helper = context.helper ?? new LinuxAtspiHelper({ runner });
  const elementId = action.snapshotElement?.elementId;
  const role = action.snapshotElement?.role;

  // EditableText only exists on real input fields; static "text" (label)
  // elements must not go down this path.
  if (
    typeof elementId === 'string' &&
    ATSPI_PATH_RE.test(elementId) &&
    (role === 'textbox' || role === 'password text')
  ) {
    const response = await helper.request('type', { path: elementId, text });
    if (response.ok) return semanticResult(action);
    if (response.error !== 'NO_EDITABLE_TEXT') return atspiErrorResult(action, response);
    logDegraded('type_text: element lacks EditableText; focusing the target and typing');
  } else {
    logDegraded(
      `type_text: element role '${role ?? 'none'}' is not a text field; focusing the target and typing`,
    );
  }

  // Keyboard fallback: never type into whatever happens to have focus.
  const windowId = normalizeWindowId(context.windowId);
  const blocked = inputBlockedReason(context.session);
  if (blocked) return blockedResult(action, 'INPUT_UNAVAILABLE', blocked);
  if (!windowId) {
    return {
      ok: false,
      action: action.type,
      error:
        'TARGET_REQUIRED: type_text without an EditableText element needs a leased window id to focus and restore',
      retryable: false,
      suggestion:
        'Target a text field element (AT-SPI EditableText) or provide a lease with a window id.',
    };
  }
  const escaped = escapeShellText(text);
  logDegraded('type_text: using xdotool type in the focused target window');
  return runForegroundCommand(
    runner,
    action,
    windowId,
    `xdotool type --delay 50 "${escaped}"`,
    context,
    { effects: ['focus_steal', 'physical_input'] },
  );
}

async function performScroll(
  runner: ExecRunner,
  action: Action,
  context: LinuxActionContext,
): Promise<ActionResult> {
  const direction = action.direction ?? 'down';
  const amount = action.amount ?? 1;
  const elementId = action.snapshotElement?.elementId;
  const helper = context.helper ?? new LinuxAtspiHelper({ runner });

  if (typeof elementId === 'string' && ATSPI_PATH_RE.test(elementId)) {
    const response = await helper.request('scroll', { path: elementId, direction, amount });
    if (response.ok) return semanticResult(action);
  }

  const blocked = inputBlockedReason(context.session);
  if (blocked) return blockedResult(action, 'INPUT_UNAVAILABLE', blocked);
  // Wheel events are injected at the pointer: unbound to the leased window, so
  // the activity gate applies (no foreground swap).
  const gate = await guardPhysicalInput(runner, guardOptions(context));
  if (!gate.ok) return userActiveResult(action, 'xdotool:wheel');
  const buttonMap: Record<string, number> = { up: 4, down: 5, left: 6, right: 7 };
  const button = buttonMap[direction] ?? 5;
  logDegraded('scroll: no AT-SPI scrollable; using xdotool wheel clicks');
  markInjection(context);
  const outcome = await runCommand(runner, `xdotool click ${button} --repeat ${amount}`);
  if (!outcome.ok) {
    return {
      ok: false,
      action: action.type,
      error: outcome.error ?? 'xdotool wheel click failed',
      mechanism: 'xdotool:wheel',
      retryable: true,
    };
  }
  // The wheel goes to the window under the pointer: no pointer move and no
  // focus change, but it is still synthesized physical input.
  return {
    ok: true,
    action: action.type,
    mechanism: 'xdotool:wheel',
    focusStolen: false,
    effects: ['physical_input'],
  };
}

async function performClickPoint(
  runner: ExecRunner,
  action: Action,
  context: LinuxActionContext,
): Promise<ActionResult> {
  if (action.x === undefined || action.y === undefined) {
    return {
      ok: false,
      action: action.type,
      error: 'No coordinates provided for click_point',
    };
  }
  const blocked = inputBlockedReason(context.session);
  if (blocked) return blockedResult(action, 'INPUT_UNAVAILABLE', blocked);
  // Real pointer move + click: unbound to a window (the point decides), so the
  // activity gate applies without a foreground swap.
  const gate = await guardPhysicalInput(runner, guardOptions(context));
  if (!gate.ok) return userActiveResult(action, 'xdotool:coordinate');
  const x = Math.round(Number(action.x) || 0);
  const y = Math.round(Number(action.y) || 0);
  markInjection(context);
  const outcome = await runCommand(runner, `xdotool mousemove ${x} ${y} click 1`);
  if (!outcome.ok) {
    return {
      ok: false,
      action: action.type,
      error: outcome.error ?? 'xdotool coordinate click failed',
      mechanism: 'xdotool:coordinate',
      retryable: true,
    };
  }
  return {
    ok: true,
    action: action.type,
    mechanism: 'xdotool:coordinate',
    // A pointer click may focus the clicked window, and always moves the
    // real pointer; both are declared.
    focusStolen: true,
    effects: ['cursor_move', 'physical_input'],
  };
}

async function performDoubleClick(
  runner: ExecRunner,
  action: Action,
  context: LinuxActionContext,
): Promise<ActionResult> {
  const helper = context.helper ?? new LinuxAtspiHelper({ runner });
  const elementId = action.snapshotElement?.elementId;

  // AT-SPI element: two semantic activations, no pointer movement.
  if (typeof elementId === 'string' && ATSPI_PATH_RE.test(elementId)) {
    const first = await helper.request('click', { path: elementId });
    if (!first.ok) return atspiErrorResult(action, first);
    const second = await helper.request('click', { path: elementId });
    if (!second.ok) return atspiErrorResult(action, second);
    return {
      ok: true,
      action: action.type,
      mechanism: 'atspi:action',
      effects: ['semantic_write'],
      // No witness for two action invocations: report success, not proof.
    };
  }

  // Coordinate double-click only when the user asked for coordinates.
  if (action.x === undefined || action.y === undefined) {
    return {
      ok: false,
      action: action.type,
      error:
        'COORDINATES_REQUIRED: double_click without an AT-SPI element needs explicit x/y coordinates',
      retryable: false,
      suggestion:
        'Pass explicit coordinates (click_point semantics) or target an element that exposes an AT-SPI action.',
    };
  }
  const blocked = inputBlockedReason(context.session);
  if (blocked) return blockedResult(action, 'INPUT_UNAVAILABLE', blocked);
  const gate = await guardPhysicalInput(runner, guardOptions(context));
  if (!gate.ok) return userActiveResult(action, 'xdotool:coordinate');
  const x = Math.round(Number(action.x) || 0);
  const y = Math.round(Number(action.y) || 0);
  markInjection(context);
  const outcome = await runCommand(runner, `xdotool mousemove ${x} ${y} click --repeat 2 1`);
  if (!outcome.ok) {
    return {
      ok: false,
      action: action.type,
      error: outcome.error ?? 'xdotool double click failed',
      mechanism: 'xdotool:coordinate',
      retryable: true,
    };
  }
  return {
    ok: true,
    action: action.type,
    mechanism: 'xdotool:coordinate',
    focusStolen: true,
    effects: ['cursor_move', 'physical_input'],
  };
}

/**
 * Drag with xdotool: press the button at the start point, step the pointer
 * toward the end point and release. One xdotool invocation runs the whole
 * chain, so the button stays held between steps.
 */
async function performDrag(
  runner: ExecRunner,
  action: Action,
  context: LinuxActionContext,
): Promise<ActionResult> {
  if (action.fromX === undefined || action.fromY === undefined) {
    return {
      ok: false,
      action: action.type,
      error: 'drag requires from_x/from_y (start) coordinates on Linux',
      retryable: false,
      suggestion: 'Pass both the drag start (from_x, from_y) and end (to_x, to_y or x, y) points.',
    };
  }
  if (action.x === undefined || action.y === undefined) {
    return { ok: false, action: action.type, error: 'No end coordinates provided for drag' };
  }
  const blocked = inputBlockedReason(context.session);
  if (blocked) return blockedResult(action, 'INPUT_UNAVAILABLE', blocked);
  // Real pointer press/move/release: unbound to a window, so the activity gate
  // applies (the drag never raises a window).
  const gate = await guardPhysicalInput(runner, guardOptions(context));
  if (!gate.ok) return userActiveResult(action, 'xdotool:drag');
  const fx = Math.round(Number(action.fromX) || 0);
  const fy = Math.round(Number(action.fromY) || 0);
  const tx = Math.round(Number(action.x) || 0);
  const ty = Math.round(Number(action.y) || 0);
  const steps = 8;
  const parts = [`xdotool mousemove ${fx} ${fy} mousedown 1`];
  for (let i = 1; i <= steps; i++) {
    const mx = Math.round(fx + ((tx - fx) * i) / steps);
    const my = Math.round(fy + ((ty - fy) * i) / steps);
    parts.push(`sleep 0.01 mousemove ${mx} ${my}`);
  }
  parts.push('mouseup 1');
  markInjection(context);
  const outcome = await runCommand(runner, parts.join(' '));
  if (!outcome.ok) {
    return {
      ok: false,
      action: action.type,
      error: outcome.error ?? 'xdotool drag failed',
      mechanism: 'xdotool:drag',
      retryable: true,
    };
  }
  return {
    ok: true,
    action: action.type,
    mechanism: 'xdotool:drag',
    // The drag moves the real pointer and injects button events, but it never
    // raises or focuses a window (no windowactivate in the command).
    focusStolen: false,
    effects: ['cursor_move', 'physical_input'],
  };
}

/**
 * Execute a computer-use action on the Linux desktop.
 *
 * Accessibility-tree actions (element path based, no mouse movement) are the
 * primary path. Input synthesis is an explicit fallback with declared
 * effects: XSendEvent first, then a user-active-guarded focus swap that
 * restores the previous foreground. Coordinate clicks require explicit
 * coordinates.
 */
export async function performLinuxAction(
  runner: ExecRunner,
  action: Action,
  context: LinuxActionContext = {},
): Promise<ActionResult> {
  const helper = context.helper ?? new LinuxAtspiHelper({ runner });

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
      if (typeof elementId === 'string' && ATSPI_PATH_RE.test(elementId)) {
        const response = await helper.request('click', { path: elementId });
        if (response.ok) return semanticResult(action);
        return atspiErrorResult(action, response);
      }
      return {
        ok: false,
        action: action.type,
        error:
          'NO_ATSPI_PATH: the element exposes no accessibility path, so no semantic action is possible',
        retryable: false,
        suggestion:
          'Use click_point with explicit x/y coordinates if a pointer click is intended, or target an element that exposes an AT-SPI action.',
      };
    }

    case 'click_point':
      return performClickPoint(runner, action, context);

    case 'type_text':
      return performTypeText(runner, action, context);

    case 'press_key':
      return performPressKey(runner, action, context);

    case 'scroll':
      return performScroll(runner, action, context);

    case 'double_click':
      return performDoubleClick(runner, action, context);

    case 'drag':
      return performDrag(runner, action, context);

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
