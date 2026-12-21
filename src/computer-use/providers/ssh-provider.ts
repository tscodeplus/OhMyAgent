// src/computer-use/providers/ssh-provider.ts
//
// SSH-based ComputerUseProvider that controls a remote desktop
// (Linux / macOS / Windows) via SSH commands. Platform-specific window-state
// reading and action execution live in ssh-actions-{linux,darwin,win32}.ts;
// this file is the dispatcher (OS detection, lease lifecycle, listing).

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
  UIElement,
  Action,
  ActionResult,
  ActionEffect,
  AppStateOptions,
} from '../types.js';
import type { ComputerUseSSHSettings } from '../settings.js';
import type { SSHPool } from '../transports/ssh-pool.js';
import type { Logger } from 'pino';
import { psListWindows, wrapPowerShell } from '../powershell-scripts.js';
import {
  detectLinuxSession,
  listLinuxApps,
  performLinuxAction,
  readLinuxWindowState,
  type LinuxSessionCapabilities,
} from '../ssh-actions-linux.js';
import {
  listDarwinApps,
  readDarwinWindowState,
  performDarwinAction,
  DARWIN_LOCKED_NOTICE,
  getDarwinAxClient,
} from '../ssh-actions-darwin.js';
import { readWin32WindowState, performWin32Action } from '../ssh-actions-win32.js';
import { createCountingExecRunner, InjectionClock, quoteShellArg } from '../ssh-actions-common.js';
import { declareActionEffects } from '../effects.js';

function assertSafeAppName(appName: string): void {
  // Spaces allowed — real app names are "Microsoft Edge" / "Google Chrome".
  // The name is embedded in an AppleScript string literal and passed
  // through quoteShellArg, so quotes and shell metacharacters remain
  // forbidden.
  if (!/^[A-Za-z0-9._+\- ]+$/.test(appName)) {
    throw new Error(`Invalid application name: '${appName}'`);
  }
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class SSHComputerUseProvider implements ComputerUseProvider {
  readonly providerId = 'ssh';
  readonly capabilities = normalizeComputerProviderCapabilities({
    platform: 'linux',
    observationModes: ['vision-native'],
    screenshot: true,
    accessibilityTree: true,
    // Shared by all three SSH platforms (Linux AT-SPI / macOS AX / win32 UIA):
    // element actions and text input go through the accessibility tree
    // (semantic, no foreground requirement); press_key is pidScoped and
    // background: macOS posts CGEventPostToPid into the app's event queue
    // (no foreground), win32 uses PostMessage. Linux xdotool key still needs
    // the target window focused, so the shared capability stays 'partial'.
    elementActions: 'semantic',
    elementDoubleClick: true,
    backgroundControl: 'partial',
    pointClick: 'allowed',
    // Shared across the three SSH platforms: Windows, Linux and macOS all
    // implement drag (macOS drives the real pointer behind the foreground
    // guard).
    drag: 'allowed',
    textInput: 'semantic',
    keyboardInput: 'pidScoped',
    requiresForegroundForInput: false,
    nativeCursor: false,
    isolated: false,
  });

  private readonly sshPool: SSHPool;
  private readonly ssh: ComputerUseSSHSettings;
  private readonly logger?: Logger;
  /** Bounded wait (ms) for the user to go idle before a Windows foreground input. */
  private readonly _userActiveWaitMs?: number;
  /** Our own injections, so a physical-action chain does not block itself. */
  private readonly _injectionClock = new InjectionClock();

  /** Cache for remote OS detection (null = not yet detected). */
  private _remotePlatform: string | null = null;
  /** Timestamp of the last OS detection, for TTL-based invalidation. */
  private _remotePlatformDetectedAt = 0;
  /** Re-detect remote OS after this many ms (default: 5 minutes). */
  private static readonly OS_CACHE_TTL_MS = 5 * 60 * 1000;
  /** Cached X11/Wayland capability probe for the remote Linux host (D3). */
  private _linuxSession?: Promise<LinuxSessionCapabilities>;
  /** Timestamp of the cached Linux probe, invalidated on the OS TTL. */
  private _linuxSessionDetectedAt = 0;

  constructor(options: {
    sshPool: SSHPool;
    ssh: ComputerUseSSHSettings;
    logger?: Logger;
    userActiveWaitMs?: number;
  }) {
    this.sshPool = options.sshPool;
    this.ssh = options.ssh;
    this.logger = options.logger;
    this._userActiveWaitMs = options.userActiveWaitMs;
  }

  // -----------------------------------------------------------------------
  // Status
  // -----------------------------------------------------------------------

  async getStatus(_ctx: Ctx): Promise<ProviderStatus> {
    const result = await this.sshPool.healthCheck();
    return {
      providerId: 'ssh',
      available: result.reachable,
      permissions: [],
      message: result.reachable ? undefined : 'SSH connection failed',
    };
  }

  // -----------------------------------------------------------------------
  // Application listing
  // -----------------------------------------------------------------------

  async listApps(_ctx: Ctx): Promise<AppInfo[]> {
    const remoteOS = await this._detectRemoteOS();
    if (remoteOS === 'darwin') {
      return listDarwinApps(this.sshPool);
    }
    if (remoteOS === 'win32') {
      return this._listAppsWindows();
    }
    return listLinuxApps(this.sshPool);
  }

  private async _listAppsWindows(): Promise<AppInfo[]> {
    try {
      const { stdout } = await this.sshPool.exec(wrapPowerShell(psListWindows()), {
        timeoutMs: 10000,
      });
      const apps = new Map<string, { name: string; pid: number; windows: WindowInfo[] }>();
      for (const line of stdout.split('\n')) {
        if (!line.startsWith('APP|')) continue;
        const [, procName, pidStr, hwnd, title] = line.split('|');
        const name = procName || 'unknown';
        const pid = parseInt(pidStr, 10);
        if (!apps.has(name)) {
          apps.set(name, { name, pid, windows: [] });
        }
        apps.get(name)!.windows.push({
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
    } catch {
      return [];
    }
  }

  // -----------------------------------------------------------------------
  // Lease lifecycle
  // -----------------------------------------------------------------------

  async createLease(ctx: Ctx, target: Target): Promise<Lease> {
    let pid: number | undefined;
    let windowId: string | undefined;
    const appName = target.appName;
    // Validate before any SSH command runs (injection guard).
    if (appName) assertSafeAppName(appName);

    const remoteOS = await this._detectRemoteOS();
    if (appName) {
      if (remoteOS === 'darwin') {
        // macOS has no app command in PATH: LaunchServices launches by
        // name, and -g keeps the launch in the background (no focus steal).
        await this.sshPool.exec(`open -g -a ${quoteShellArg(appName)}`).catch(() => {});
      } else {
        // 1. Verify the application exists on the remote system.
        try {
          await this.sshPool.exec(`command -v -- ${quoteShellArg(appName)}`);
        } catch {
          throw new Error(`Application '${appName}' not found on remote system`);
        }

        // 2. Launch the application in the background.
        await this.sshPool.exec(`nohup ${quoteShellArg(appName)} >/dev/null 2>&1 &`);
      }

      // 3. Resolve the running process — platform-specific (wmctrl/xdotool
      // do not exist on macOS; pgrep exists on both).
      if (remoteOS === 'darwin') {
        // macOS: the AX tree is addressed by pid, so the pid is what
        // matters. pgrep -f matches the just-launched process (the remote
        // shell itself is excluded via $$) and tail -1 picks the newest.
        try {
          const pidResult = await this.sshPool.exec(
            `pgrep -f -i ${quoteShellArg(appName)} | grep -v "^$$\$" | tail -1`,
          );
          const parsed = parseInt(pidResult.stdout.trim(), 10);
          if (!isNaN(parsed)) pid = parsed;
        } catch {
          // PID extraction is best-effort.
        }
      } else {
        // Linux (and Windows via the shared fallback): poll wmctrl up to
        // 10 times (500 ms apart) until the window appears.
        for (let i = 0; i < 10; i++) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          try {
            const wmResult = await this.sshPool.exec('wmctrl -l');
            const lines = wmResult.stdout.trim().split('\n').filter(Boolean);
            for (const line of lines) {
              const parts = line.split(/\s+/);
              if (parts.length >= 4) {
                const title = parts.slice(3).join(' ');
                if (title.toLowerCase().includes(appName.toLowerCase())) {
                  windowId = parts[0];
                  break;
                }
              }
            }
            if (windowId) break;
          } catch {
            // Continue polling.
          }
        }

        // 4. Extract the process PID via xdotool.
        if (windowId) {
          try {
            const pidResult = await this.sshPool.exec(`xdotool getwindowpid ${windowId}`);
            const parsed = parseInt(pidResult.stdout.trim(), 10);
            if (!isNaN(parsed)) pid = parsed;
          } catch {
            // PID extraction is best-effort.
          }
        }
      }
    } else {
      // Use the identifiers the caller supplied directly.
      windowId = target.windowId;
      pid = target.pid ?? target.processId;
    }

    return {
      leaseId: `ssh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sessionPath: ctx.sessionPath ?? '',
      agentId: ctx.agentId ?? '',
      providerId: 'ssh',
      appId: appName ?? target.appId ?? 'unknown',
      windowId: windowId ?? undefined,
      createdAt: new Date().toISOString(),
      status: 'active',
      allowedActions: [
        'click_element',
        'double_click',
        'type_text',
        'press_key',
        'scroll',
        'click_point',
        'drag',
        'stop',
      ],
      providerState: {
        pid,
        windowId,
        display: this.ssh.display,
      },
    };
  }

  // -----------------------------------------------------------------------
  // App state observation
  // -----------------------------------------------------------------------

  async getAppState(_ctx: Ctx, lease: Lease, options?: AppStateOptions): Promise<AppState> {
    const providerState = lease.providerState as
      { pid?: number; windowId?: string; display?: string } | undefined;
    const leaseId = lease.leaseId;
    const remoteOS = await this._detectRemoteOS();

    let screenshotBase64 = '';
    let windowTitle = '';
    let notice: string | undefined;
    let windowWidth = 1920;
    let windowHeight = 1080;
    let screenWidth = windowWidth;
    let screenHeight = windowHeight;
    let elements: UIElement[] = [];

    if (remoteOS === 'darwin') {
      // Attach this provider's logger to the resident AX helper (shared per
      // SSH transport) so compile failures and restarts are visible.
      getDarwinAxClient(this.sshPool, this.logger);
      const st = await readDarwinWindowState(
        this.sshPool,
        leaseId,
        providerState?.pid, // AX tree targets the leased app; undefined = focused app
        options,
      );
      screenshotBase64 = st.screenshotBase64;
      windowTitle = st.windowTitle;
      elements = st.elements;
      // Darwin reports one screen size in points (the coordinate space of AX
      // bounds and clicks); there is no separate window/screen pair.
      if (st.display) {
        windowWidth = st.display.width;
        windowHeight = st.display.height;
        screenWidth = st.display.width;
        screenHeight = st.display.height;
      }
      if (st.axError) {
        this.logger?.warn({ axError: st.axError }, 'macOS accessibility tree unavailable');
      } else if (st.elements.length === 0) {
        this.logger?.warn(
          { pid: providerState?.pid },
          'macOS accessibility tree returned no elements — the app may expose no AX tree; screenshot fallback only',
        );
      }
      if (st.locked) {
        this.logger?.warn('macOS screen is at the login/lock screen (loginwindow)');
        notice = DARWIN_LOCKED_NOTICE;
      }
    } else if (remoteOS === 'win32') {
      const st = await readWin32WindowState(
        this.sshPool,
        leaseId,
        providerState?.windowId || lease.windowId,
        options,
      );
      screenshotBase64 = st.screenshotBase64;
      windowTitle = st.windowTitle;
      windowWidth = st.width;
      windowHeight = st.height;
      screenWidth = st.screenWidth;
      screenHeight = st.screenHeight;
      elements = st.elements;
    } else {
      const st = await readLinuxWindowState(
        this.sshPool,
        leaseId,
        providerState?.windowId || lease.windowId,
        { ...(options ?? {}), session: await this._linuxSessionCaps() },
      );
      screenshotBase64 = st.screenshotBase64;
      windowTitle = st.windowTitle;
      windowWidth = st.width;
      windowHeight = st.height;
      screenWidth = st.screenWidth;
      screenHeight = st.screenHeight;
      elements = st.elements;
      if (st.warnings && st.warnings.length > 0) {
        notice = [notice, ...st.warnings].filter(Boolean).join(' ');
      }
    }

    return {
      mode: 'vision-native',
      screenshot: screenshotBase64
        ? { type: 'image', mimeType: 'image/png', data: screenshotBase64 }
        : undefined,
      display: {
        width: windowWidth,
        height: windowHeight,
        originalWidth: screenWidth,
        originalHeight: screenHeight,
      },
      elements,
      windowTitle: windowTitle || undefined,
      notice,
    };
  }

  // -----------------------------------------------------------------------
  // Remote OS detection
  // -----------------------------------------------------------------------

  /**
   * Detect the remote operating system by running `uname -s` via the SSH pool.
   * Results are cached with a TTL (default 5 min) to handle reconnection to
   * a different OS host.
   *
   * Returns 'darwin', 'linux', or 'win32'.  Falls back to 'linux' when the
   * remote host cannot be reached.
   */
  private async _detectRemoteOS(): Promise<string> {
    const now = Date.now();
    if (
      this._remotePlatform &&
      now - this._remotePlatformDetectedAt < SSHComputerUseProvider.OS_CACHE_TTL_MS
    ) {
      return this._remotePlatform;
    }
    try {
      const result = await this.sshPool.exec('uname -s');
      const name = result.stdout.trim().toLowerCase();
      if (name.includes('darwin')) {
        this._remotePlatform = 'darwin';
      } else if (name.includes('linux')) {
        this._remotePlatform = 'linux';
      } else if (name.includes('mingw') || name.includes('msys') || name.includes('cygwin')) {
        this._remotePlatform = 'win32';
      } else {
        this._remotePlatform = 'linux';
      }
    } catch {
      // Keep old cached value on transient failure when TTL hasn't expired
      if (!this._remotePlatform) {
        this._remotePlatform = 'linux';
      }
    }
    this._remotePlatformDetectedAt = now;
    return this._remotePlatform;
  }

  // -----------------------------------------------------------------------
  // Action execution
  // -----------------------------------------------------------------------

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
    const remoteOS = await this._detectRemoteOS();
    const providerState = lease.providerState as { pid?: number; windowId?: string } | undefined;

    if (remoteOS === 'darwin') {
      getDarwinAxClient(this.sshPool, this.logger);
      // AX element actions must target the *leased* app, never the user's
      // focused app — the pid is embedded in the helper request.
      const textTargetPath = (providerState as { lastTextTargetPath?: string } | undefined)
        ?.lastTextTargetPath;
      const counted = createCountingExecRunner(this.sshPool);
      const result = await performDarwinAction(
        counted.runner,
        action,
        providerState?.pid,
        textTargetPath,
        this._injectionClock,
      );
      // Track where text was last set so a following Enter can AXConfirm
      // that element (background apps keep the window focused; see
      // ssh-actions-darwin).
      if (result.ok && action.type === 'type_text') {
        const path = action.snapshotElement?.elementId ?? action.elementId;
        if (path && lease.providerState) lease.providerState.lastTextTargetPath = path;
      }
      return result.platformCalls !== undefined
        ? result
        : { ...result, platformCalls: counted.calls() };
    }
    if (remoteOS === 'win32') {
      const counted = createCountingExecRunner(this.sshPool);
      const result = await performWin32Action(
        counted.runner,
        action,
        providerState?.windowId || lease.windowId,
        {
          // The host resolved the device config onto the action; the
          // constructor option is the global fallback.
          userActiveWaitMs: action.userActiveWaitMs ?? this._userActiveWaitMs,
          userActiveMs: action.userActiveMs,
        },
      );
      return result.platformCalls !== undefined
        ? result
        : { ...result, platformCalls: counted.calls() };
    }
    const counted = createCountingExecRunner(this.sshPool);
    const result = await performLinuxAction(counted.runner, action, {
      windowId: providerState?.windowId || lease.windowId,
      pid: providerState?.pid,
      session: await this._linuxSessionCaps(),
      userActiveMs: action.userActiveMs,
      userActiveWaitMs: action.userActiveWaitMs,
      force: action.force,
      injectionClock: this._injectionClock,
    });
    return result.platformCalls !== undefined
      ? result
      : { ...result, platformCalls: counted.calls() };
  }

  /** Probe the remote Linux session once (X11 vs Wayland, installed tools). */
  private _linuxSessionCaps(): Promise<LinuxSessionCapabilities> {
    const now = Date.now();
    if (
      !this._linuxSession ||
      now - this._linuxSessionDetectedAt > SSHComputerUseProvider.OS_CACHE_TTL_MS
    ) {
      this._linuxSessionDetectedAt = now;
      this._linuxSession = detectLinuxSession(this.sshPool);
    }
    return this._linuxSession;
  }

  // -----------------------------------------------------------------------
  // Clean-up
  // -----------------------------------------------------------------------

  async releaseLease(_ctx: Ctx, lease: Lease): Promise<void> {
    this._injectionClock.reset();
    // Remove the remote screenshot file (best-effort).
    try {
      await this.sshPool.exec(`rm -f /tmp/cua_${lease.leaseId}.png`);
    } catch {
      // Non-critical.
    }
  }

  async stop(_ctx: Ctx, _lease: Lease): Promise<void> {
    // Phase 1: no SIGTERM to the remote process — clean-up only.
    // Future phases may send SIGTERM to the PID stored in lease.providerState.
  }
}
