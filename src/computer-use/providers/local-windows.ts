/**
 * Local Windows Provider — controls the Windows host via the resident UIA
 * helper process (win-uia-server.ps1, driven by uia-client.ts). Used when
 * OhMyAgent runs in WSL and needs to control the Windows desktop.
 *
 * All interactions are UIA control-level actions (InvokePattern /
 * ValuePattern / ScrollPattern / PostMessage): no mouse movement, no focus
 * stealing, no clipboard use. The only exceptions are the explicit
 * click_point/drag actions and the explicit focus_app (activateOnly) flow,
 * which are user-requested coordinate/foreground operations.
 */

import type { ComputerUseProvider } from '../provider-contract.js';
import { normalizeComputerProviderCapabilities } from '../provider-contract.js';
import type {
  Ctx,
  ProviderStatus,
  AppInfo,
  WindowInfo,
  Lease,
  Target,
  AppState,
  AppStateOptions,
  UIElement,
  Action,
  ActionResult,
  ActionEffect,
  ComputerUseCapabilities,
} from '../types.js';
import type { Logger } from 'pino';
import { UiaClient, type UiaRequester, type UiaResult } from '../win-uia/uia-client.js';
import { declareActionEffects } from '../effects.js';

export interface LocalWindowsProviderOptions {
  logger?: Logger;
  /** Alternate transport (e.g. the remote Session-1 helper). */
  client?: UiaRequester;
  providerId?: string;
  capabilities?: ComputerUseCapabilities;
  /** IUIAutomation2.ConnectionTimeout forwarded to the resident helper (B1). */
  uiaConnectTimeoutMs?: number;
  /** IUIAutomation2.TransactionTimeout forwarded to the resident helper (B1). */
  uiaTransactionTimeoutMs?: number;
  /** Bounded wait (ms) for the user to go idle before a foreground input. */
  userActiveWaitMs?: number;
}

/**
 * PNG IHDR dimensions. The helper's `screenshot` command returns pixels but no
 * bounds, and the desktop capture must report the real screen size (the lease's
 * window rect would be wrong).
 */
function pngDimensions(base64: string): { width: number; height: number } | undefined {
  try {
    const buf = Buffer.from(base64, 'base64');
    if (buf.length < 24 || buf.readUInt32BE(12) !== 0x49484452) return undefined;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } catch {
    return undefined;
  }
}

/** A cached tree older than this is dropped even on an idle lease (P2-6). */
export const WINDOWS_STATE_CACHE_TTL_MS = 5_000;
/** Bound per provider instance so a session that never releases cannot grow it (P2-8). */
export const WINDOWS_STATE_CACHE_MAX_ENTRIES = 16;

interface UiaAppStateResult {
  hwnd?: number;
  gen?: number;
  windowTitle?: string;
  windowRect?: { x: number; y: number; width: number; height: number };
  display?: { x?: number; y?: number; width: number; height: number };
  elements?: UiaElementResult[];
  screenshot?: string;
  truncated?: boolean;
}

interface UiaElementResult {
  elementId: string;
  role: string;
  label?: string;
  value?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  enabled?: boolean;
  focused?: boolean;
  sensitive?: boolean;
  offscreen?: boolean;
  automationId?: string;
  nativeId?: number;
  indexPath?: number[];
  actions?: string[];
}

/** Optional witness/effect fields the resident UIA helper returns per action. */
interface UiaActionMeta {
  mechanism?: string;
  focusStolen?: boolean;
  foregroundRestored?: boolean;
  foregroundRetained?: boolean;
  verified?: boolean;
  observedChanges?: Record<string, unknown>;
  retryable?: boolean;
  suggestion?: string;
  retryAfterMs?: number;
}

/** Structured recovery hints for known helper error codes. */
function errorRecovery(code?: string): { retryable?: boolean; suggestion?: string } {
  switch (code) {
    case 'ELEMENT_STALE_TREE':
      return {
        retryable: true,
        suggestion:
          'The element is stale; refresh the snapshot, re-resolve by label/locator, and retry.',
      };
    case 'TARGET_NOT_FOUND':
      return {
        retryable: true,
        suggestion:
          'The element id and its locator evidence no longer resolve; re-read the screen (view_screen) and retry with a fresh element or ref.',
      };
    case 'FOCUS_REQUIRED':
      return {
        retryable: true,
        suggestion:
          'No background key route exists for this target. Retry only with an approved focus fallback (focus_steal), or target an element that exposes a semantic pattern.',
      };
    case 'USER_ACTIVE':
      return {
        retryable: true,
        suggestion:
          'The user is actively using the computer; wait for input to settle and retry, or use a background semantic action.',
      };
    case 'SESSION_LOCKED':
      return {
        retryable: true,
        suggestion: 'The Windows session is locked; unlock the desktop and retry the capture.',
      };
    case 'UIPI_BLOCKED':
      return {
        retryable: false,
        suggestion:
          'The target window is elevated and the helper runs at a lower integrity level; run the helper in the elevated interactive session or target a non-elevated app.',
      };
    case 'ELEMENT_NO_ACTION':
      return {
        retryable: false,
        suggestion:
          'The element exposes no performable accessibility action (background caret/focus is not set); use type_text to enter text, or an explicit coordinate/physical click fallback.',
      };
    case 'TIMEOUT':
    case 'SERVER_CRASHED':
    case 'SERVER_STOPPED':
    case 'TRANSPORT':
      return {
        retryable: true,
        suggestion:
          'The Windows helper did not respond; ensure the Session-1 helper is running and reachable, then retry.',
      };
    default:
      return {};
  }
}

export class LocalWindowsProvider implements ComputerUseProvider {
  readonly providerId: string;
  readonly capabilities: ComputerUseCapabilities;

  private readonly _logger?: Logger;
  private readonly _providedClient?: UiaRequester;
  private readonly _uiaConnectTimeoutMs?: number;
  private readonly _uiaTransactionTimeoutMs?: number;
  private readonly _userActiveWaitMs?: number;
  private _client?: UiaRequester;
  /** B4: one cached tree per lease; TTL- and size-bounded, dropped after writes. */
  private readonly _stateCache = new Map<
    string,
    {
      hwnd?: string | number;
      depth?: number;
      maxElements?: number;
      capturedAt: number;
      state: AppState;
    }
  >();

  constructor(options?: LocalWindowsProviderOptions) {
    this._logger = options?.logger;
    this._providedClient = options?.client;
    this._uiaConnectTimeoutMs = options?.uiaConnectTimeoutMs;
    this._uiaTransactionTimeoutMs = options?.uiaTransactionTimeoutMs;
    this._userActiveWaitMs = options?.userActiveWaitMs;
    this.providerId = options?.providerId ?? 'windows:local';
    this.capabilities =
      options?.capabilities ??
      normalizeComputerProviderCapabilities({
        platform: 'win32',
        observationModes: ['vision-native'],
        screenshot: true,
        accessibilityTree: true,
        elementActions: 'semantic',
        elementDoubleClick: true,
        backgroundControl: 'full',
        pointClick: 'allowed',
        drag: 'allowed',
        textInput: 'semantic',
        keyboardInput: 'pidScoped',
        requiresForegroundForInput: false,
        nativeCursor: false,
        isolated: false,
        supportsFocusApp: true,
        supportsCloseApp: true,
      });
  }

  private client(): UiaRequester {
    if (this._providedClient) return this._providedClient;
    if (!this._client) {
      this._client = new UiaClient({
        logger: this._logger,
        uiaConnectTimeoutMs: this._uiaConnectTimeoutMs,
        uiaTransactionTimeoutMs: this._uiaTransactionTimeoutMs,
      });
    }
    return this._client;
  }

  async getStatus(_ctx: Ctx): Promise<ProviderStatus> {
    try {
      const res = await this.client().request('ping', {}, { timeoutMs: 5000 });
      return {
        providerId: this.providerId,
        available: res.ok,
        permissions: [],
        message: res.ok ? undefined : 'UIA server unavailable',
      };
    } catch {
      return {
        providerId: this.providerId,
        available: false,
        permissions: [],
        message: 'UIA server unavailable',
      };
    }
  }

  async listApps(_ctx: Ctx): Promise<AppInfo[]> {
    const res = await this.client().request('list-apps');
    if (!res.ok) return [];
    const appsData = (res.result as { apps?: string[] })?.apps ?? [];
    const apps = new Map<string, { name: string; pid: number; windows: WindowInfo[] }>();

    for (const line of appsData) {
      if (!line.startsWith('APP|')) continue;
      const [, procName, pidStr, hwnd, title] = line.split('|');
      const name = procName || 'unknown';
      const pid = parseInt(pidStr, 10);
      const key = name;

      if (!apps.has(key)) {
        apps.set(key, { name, pid, windows: [] });
      }
      apps.get(key)!.windows.push({
        windowId: hwnd || `pid-${pid}`,
        title: title || name,
        isOnScreen: true,
      });
    }

    return Array.from(apps.values()).map((a) => ({
      appId: a.name,
      name: a.name,
      pid: a.pid,
      running: true,
      windows: a.windows,
    }));
  }

  async closeApp(_ctx: Ctx, target: string): Promise<void> {
    const res = await this.client().request('close-app', { name: target });
    if (!res.ok) {
      throw new Error(`Failed to close Windows app "${target}": ${res.error.message}`);
    }
  }

  async createLease(ctx: Ctx, target: Target): Promise<Lease> {
    let hwnd: number | undefined;
    let launched: { pid?: number; hwnd?: number; title?: string } | undefined;

    if (target.appName) {
      const res = await this.client().request(target.activateOnly ? 'focus-app' : 'launch-app', {
        name: target.appName,
      });
      if (!res.ok) {
        throw new Error(
          `Failed to ${target.activateOnly ? 'focus' : 'launch'} Windows app "${target.appName}": ${res.error.message}`,
        );
      }
      launched = res.result as { pid?: number; hwnd?: number; title?: string };
      hwnd = launched.hwnd;
    }

    // Get window info for the lease. With focus-free launch the foreground
    // after launch is the caller's own window - reading it would store the
    // wrong title/rect. A launch that yields no window must not silently bind
    // the lease to whatever happens to be in front (Win11 Notepad's preloaded
    // windowless processes used to do exactly that); only explicit focus
    // requests and window-id targets may fall back to the foreground.
    let windowTitle = '';
    let windowRect = { x: 0, y: 0, width: 0, height: 0 };
    if ((hwnd === undefined || hwnd === 0) && target.appName && !target.activateOnly) {
      throw new Error(
        `Launched Windows app "${target.appName}" but no window appeared; retry with the executable name (e.g. notepad.exe) or check that the app opened`,
      );
    }
    if (hwnd === undefined || hwnd === 0) {
      const fg = await this.client().request('get-foreground');
      if (fg.ok) {
        const info = fg.result as { hwnd?: number; title?: string; windowRect?: typeof windowRect };
        if (hwnd === undefined || hwnd === 0) hwnd = info.hwnd;
        windowTitle = info.title || target.appName || '';
        windowRect = info.windowRect || windowRect;
      }
    } else if (launched?.title) {
      windowTitle = launched.title;
    }

    const leaseId = `win-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return {
      leaseId,
      sessionPath: ctx.sessionPath ?? '',
      agentId: ctx.agentId ?? '',
      providerId: this.providerId,
      appId: target.appName || target.appId || 'desktop',
      windowId: target.windowId,
      createdAt: new Date().toISOString(),
      status: 'active',
      allowedActions: [
        'click_element',
        'click_point',
        'double_click',
        'drag',
        'type_text',
        'press_key',
        'scroll',
        'stop',
      ],
      providerState: { hwnd, windowTitle, windowRect, targetApp: target.appName },
    };
  }

  async releaseLease(_ctx: Ctx, lease: Lease): Promise<void> {
    // The resident server is shared; only the per-lease tree cache is ours.
    this._stateCache.delete(lease.leaseId);
    await this._restorePendingForeground(lease);
  }

  async getAppState(_ctx: Ctx, lease: Lease, options?: AppStateOptions): Promise<AppState> {
    const providerState = lease.providerState as
      { hwnd?: number; windowTitle?: string } | undefined;

    if (options?.fullscreen) {
      if (options?.screenshot === false) {
        return {
          mode: 'vision-native',
          display: { width: 0, height: 0 },
          elements: [],
          windowTitle: 'Desktop',
          notice: 'Fullscreen capture skipped (screenshot=false).',
        };
      }
      // The UIA server's `screenshot` without a target window uses
      // CopyFromScreen over the primary display: the taskbar and every
      // window are included even when the leased window is minimized.
      const shot = await this.client().request('screenshot', {});
      if (!shot.ok) {
        throw new Error(`Failed to capture the desktop: ${shot.error.message}`);
      }
      const data = (shot.result as { screenshot?: string }).screenshot;
      if (!data) {
        throw new Error('Failed to capture the desktop: the helper returned no image');
      }
      return {
        mode: 'vision-native',
        screenshot: { type: 'image', mimeType: 'image/png', data },
        display: pngDimensions(data) ?? { width: 1920, height: 1080 },
        elements: [],
        windowTitle: 'Desktop',
        notice:
          'Full desktop capture (taskbar included). Element actions still target the leased app window; use click_point for screen coordinates.',
      };
    }

    const hwnd = providerState?.hwnd ?? lease.windowId;
    const needScreenshot = options?.screenshot !== false;
    const fresh = options?.fresh === true;
    const cached = this._stateCache.get(lease.leaseId);
    if (
      !fresh &&
      cached &&
      Date.now() - cached.capturedAt <= WINDOWS_STATE_CACHE_TTL_MS &&
      cached.hwnd === hwnd &&
      cached.depth === options?.depth &&
      cached.maxElements === options?.maxElements &&
      (!needScreenshot || cached.state.screenshot)
    ) {
      // B4: reuse the tree within the TTL; writes and witness reads bypass it.
      this._logger?.debug({ cmd: 'get-app-state', cached: true }, 'Windows CUA round trip');
      return needScreenshot ? cached.state : { ...cached.state, screenshot: undefined };
    }
    const startedAt = Date.now();
    const res = await this.client().request('get-app-state', {
      hwnd,
      ...(options?.depth !== undefined ? { depth: options.depth } : {}),
      ...(options?.maxElements !== undefined ? { maxElements: options.maxElements } : {}),
      ...(options?.screenshot === false ? { screenshot: false } : {}),
    });
    this._logger?.debug(
      { cmd: 'get-app-state', cached: false, elapsedMs: Date.now() - startedAt },
      'Windows CUA round trip',
    );
    if (!res.ok) {
      throw new Error(`Failed to read Windows app state: ${res.error.message}`);
    }
    const state = res.result as UiaAppStateResult;

    const elements: UIElement[] = (state.elements ?? []).map((el: UiaElementResult) => {
      const role = el.role || 'pane';
      const label = el.label || undefined;
      // A sensitive element's value is never copied out of the helper.
      const value = !el.sensitive && el.value ? el.value : undefined;
      return {
        elementId: el.elementId,
        role,
        label,
        ...(value ? { value } : {}),
        bounds: el.bounds ?? { x: 0, y: 0, width: 0, height: 0 },
        enabled: el.enabled !== false,
        focused: el.focused,
        sensitive: el.sensitive,
        ...(el.offscreen === true ? { offscreen: true } : {}),
        // PS 5.1 serializes an empty array property as null — normalize to [].
        actions: Array.isArray(el.actions) ? el.actions : [],
        // Multi-evidence identity bundle. automationId/nativeId come from the
        // raw UIA tree; role/name/value/indexPath let a stale id rebind.
        locator: {
          ...(el.automationId ? { automationId: el.automationId } : {}),
          ...(typeof el.nativeId === 'number' && el.nativeId !== 0
            ? { nativeId: el.nativeId }
            : {}),
          role,
          ...(label ? { name: label } : {}),
          ...(value ? { value } : {}),
          ...(Array.isArray(el.indexPath) ? { indexPath: el.indexPath } : {}),
        },
      };
    });

    const mapped: AppState = {
      mode: 'vision-native',
      screenshot: state.screenshot
        ? {
            type: 'image',
            mimeType: 'image/png',
            data: state.screenshot,
          }
        : undefined,
      display: {
        ...(typeof state.display?.x === 'number' ? { x: state.display.x } : {}),
        ...(typeof state.display?.y === 'number' ? { y: state.display.y } : {}),
        width: state.display?.width || 1920,
        height: state.display?.height || 1080,
      },
      elements,
      windowTitle: state.windowTitle || providerState?.windowTitle,
      ...(state.truncated ? { truncated: true } : {}),
    };
    this._stateCache.delete(lease.leaseId);
    while (this._stateCache.size >= WINDOWS_STATE_CACHE_MAX_ENTRIES) {
      const oldest = this._stateCache.keys().next().value;
      if (oldest === undefined) break;
      this._stateCache.delete(oldest);
    }
    this._stateCache.set(lease.leaseId, {
      hwnd,
      depth: options?.depth,
      maxElements: options?.maxElements,
      capturedAt: Date.now(),
      state: mapped,
    });
    return mapped;
  }

  /**
   * Declared effects before dispatch. Delegates to the shared table so the
   * vocabulary stays central; observed mechanism refines it in the host.
   */
  declareEffects(action: Action): ActionEffect[] {
    return declareActionEffects({
      platform: this.capabilities.platform,
      actionType: action.type,
      hasElement: action.elementId !== undefined || action.snapshotElement !== undefined,
      hasCoordinates: action.x !== undefined && action.y !== undefined,
    });
  }

  async performAction(_ctx: Ctx, lease: Lease, action: Action): Promise<ActionResult> {
    const elementId = action.elementId ?? action.snapshotElement?.elementId;
    const locator = action.snapshotElement?.locator;
    const startedAt = Date.now();

    switch (action.type) {
      case 'click_element': {
        if (!elementId) {
          return {
            ok: false,
            action: action.type,
            error: 'No elementId provided for click_element',
          };
        }
        const res = await this.client().request('click-element', {
          elementId,
          ...(locator ? { locator } : {}),
        });
        return this._after(lease, action, res, startedAt);
      }
      case 'click_point': {
        if (action.x === undefined || action.y === undefined) {
          return { ok: false, action: action.type, error: 'x and y coordinates required' };
        }
        const providerState = lease.providerState as
          { hwnd?: number; foregroundToRestore?: number } | undefined;
        const res = await this.client().request('click-point', {
          x: action.x,
          y: action.y,
          ...(providerState?.hwnd ? { hwnd: providerState.hwnd } : {}),
          ...this._foregroundPayload(action, providerState),
        });
        return this._after(lease, action, res, startedAt);
      }
      case 'double_click': {
        // Element double-click goes through the helper's PostMessage burst at
        // the element center; a bare coordinate double-click stays a point
        // action on the desktop (icons are pixels, not UIA elements).
        if (elementId) {
          const res = await this.client().request('click-element', {
            elementId,
            clickCount: 2,
            ...(locator ? { locator } : {}),
          });
          return this._after(lease, action, res, startedAt);
        }
        if (action.x === undefined || action.y === undefined) {
          return { ok: false, action: action.type, error: 'x and y coordinates required' };
        }
        const providerState = lease.providerState as
          { hwnd?: number; foregroundToRestore?: number } | undefined;
        const res = await this.client().request('double-click', {
          x: action.x,
          y: action.y,
          ...(providerState?.hwnd ? { hwnd: providerState.hwnd } : {}),
          ...this._foregroundPayload(action, providerState),
        });
        return this._after(lease, action, res, startedAt);
      }
      case 'type_text': {
        if (!action.text) {
          return { ok: false, action: action.type, error: 'text is required' };
        }
        const res = await this.client().request('type-text', {
          ...(elementId ? { elementId } : {}),
          ...(locator ? { locator } : {}),
          text: action.text,
        });
        return this._after(lease, action, res, startedAt);
      }
      case 'press_key': {
        if (!action.key) {
          return { ok: false, action: action.type, error: 'key is required' };
        }
        const providerState = lease.providerState as
          { hwnd?: number; foregroundToRestore?: number } | undefined;
        const hwnd = providerState?.hwnd;
        if (!hwnd) {
          return { ok: false, action: action.type, error: 'No target window for press_key' };
        }
        // The helper only takes the foreground when the declared effects
        // include focus_steal (policy-approved); otherwise it stays background.
        const focusSteal = action.effects?.includes('focus_steal') === true;
        const res = await this.client().request('press-key', {
          hwnd,
          key: action.key,
          focusSteal,
          ...this._foregroundPayload(action, providerState),
        });
        return this._after(lease, action, res, startedAt);
      }
      case 'scroll': {
        const res = await this.client().request('scroll', {
          ...(elementId ? { elementId } : {}),
          ...(locator ? { locator } : {}),
          direction: action.direction ?? 'down',
          amount: action.amount ?? 3,
        });
        return this._after(lease, action, res, startedAt);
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
        const providerState = lease.providerState as
          { hwnd?: number; foregroundToRestore?: number } | undefined;
        const res = await this.client().request('drag', {
          fromX: action.fromX,
          fromY: action.fromY,
          toX: action.x,
          toY: action.y,
          ...(providerState?.hwnd ? { hwnd: providerState.hwnd } : {}),
          ...this._foregroundPayload(action, providerState),
        });
        return this._after(lease, action, res, startedAt);
      }
      case 'stop':
        return { ok: true, action: 'stop' };
      case 'perform_secondary_action':
        return {
          ok: false,
          action: action.type,
          error: `Action '${action.type}' not yet supported on Windows`,
        };
      default:
        return { ok: false, action: action.type, error: `Unknown action: ${action.type}` };
    }
  }

  async stop(_ctx: Ctx, lease: Lease): Promise<void> {
    // The resident server stays up for other sessions; idle-exits on its own.
    await this._restorePendingForeground(lease);
  }

  /**
   * Hand the foreground back when a keep_foreground chain ends without a
   * restoring action. Cleanup never throws: a failed restore must not fail
   * the release/stop path.
   */
  private async _restorePendingForeground(lease: Lease): Promise<void> {
    const state = lease.providerState as { foregroundToRestore?: number } | undefined;
    const hwnd = state?.foregroundToRestore;
    if (!hwnd) return;
    delete state.foregroundToRestore;
    try {
      const res = await this.client().request('restore-foreground', { hwnd });
      if (!res.ok) {
        this._logger?.debug(
          { hwnd, error: res.error.message },
          'restore-foreground failed; leaving the foreground unchanged',
        );
      }
    } catch (err) {
      this._logger?.debug(
        { err, hwnd },
        'restore-foreground failed; leaving the foreground unchanged',
      );
    }
  }

  /** keep_foreground for the next chain action, otherwise a pending hand-back. */
  private _foregroundPayload(
    action: Action,
    state?: { foregroundToRestore?: number },
  ): {
    keepForeground?: boolean;
    restoreTo?: number;
    userActiveWaitMs?: number;
    userActiveMs?: number;
    force?: boolean;
  } {
    // The host resolves the per-device values onto the action; the constructor
    // option is the global fallback, and the script defaults apply when both
    // are absent.
    const waitMs = action.userActiveWaitMs ?? this._userActiveWaitMs;
    const guard = {
      ...(waitMs !== undefined ? { userActiveWaitMs: waitMs } : {}),
      ...(action.userActiveMs !== undefined ? { userActiveMs: action.userActiveMs } : {}),
    };
    const force = action.force === true ? { force: true } : {};
    if (action.keepForeground === true) return { keepForeground: true, ...guard, ...force };
    const pending = state?.foregroundToRestore;
    return typeof pending === 'number' && pending !== 0
      ? { restoreTo: pending, ...guard, ...force }
      : { ...guard, ...force };
  }

  /**
   * Map a helper response and drop the lease's cached tree after every
   * write-capable action (all except stop). A witness-backed change is not
   * special-cased: unproven writes can change the UI too, and the host's
   * witness readback bypasses the cache with `fresh: true`.
   */
  private _after(lease: Lease, action: Action, res: UiaResult, startedAt: number): ActionResult {
    const result = this._toResult(action.type, res, startedAt);
    if (res.ok && res.result && typeof res.result === 'object') {
      const raw = res.result as {
        foregroundRetained?: unknown;
        foregroundBefore?: unknown;
        foregroundRestored?: unknown;
      };
      const state = lease.providerState as { foregroundToRestore?: number } | undefined;
      if (raw.foregroundRetained === true && typeof raw.foregroundBefore === 'number' && state) {
        state.foregroundToRestore = raw.foregroundBefore;
      } else if (raw.foregroundRestored === true && state) {
        delete state.foregroundToRestore;
      }
    }
    if (action.type !== 'stop') this._stateCache.delete(lease.leaseId);
    return result;
  }

  private _toResult(action: Action['type'], res: UiaResult, startedAt: number): ActionResult {
    const durationMs = Date.now() - startedAt;
    if (!res.ok) {
      return {
        ok: false,
        action,
        error: res.error?.message ?? 'UIA action failed',
        platformCalls: 1,
        durationMs,
        ...(typeof res.error?.focusStolen === 'boolean'
          ? { focusStolen: res.error.focusStolen }
          : {}),
        ...(typeof res.error?.foregroundRestored === 'boolean'
          ? { foregroundRestored: res.error.foregroundRestored }
          : {}),
        ...(typeof res.error?.retryAfterMs === 'number'
          ? { retryAfterMs: res.error.retryAfterMs }
          : {}),
        ...errorRecovery(res.error?.code),
      };
    }
    const r = (res.result ?? {}) as UiaActionMeta;
    return {
      ok: true,
      action,
      platformCalls: 1,
      durationMs,
      ...(typeof r.mechanism === 'string' && r.mechanism ? { mechanism: r.mechanism } : {}),
      ...(typeof r.focusStolen === 'boolean' ? { focusStolen: r.focusStolen } : {}),
      ...(typeof r.foregroundRestored === 'boolean'
        ? { foregroundRestored: r.foregroundRestored }
        : {}),
      ...(typeof r.foregroundRetained === 'boolean'
        ? { foregroundRetained: r.foregroundRetained }
        : {}),
      ...(typeof r.verified === 'boolean' ? { verified: r.verified } : {}),
      ...(r.observedChanges && typeof r.observedChanges === 'object'
        ? { observedChanges: r.observedChanges }
        : {}),
      ...(typeof r.retryable === 'boolean' ? { retryable: r.retryable } : {}),
      ...(typeof r.suggestion === 'string' && r.suggestion ? { suggestion: r.suggestion } : {}),
      ...(typeof r.retryAfterMs === 'number' ? { retryAfterMs: r.retryAfterMs } : {}),
    };
  }
}
