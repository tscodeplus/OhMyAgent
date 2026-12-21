// src/computer-use/providers/local-linux.ts
//
// Local Linux ComputerUseProvider (accessibility-first). Drives the exact
// same AT-SPI action layer as the SSH provider (ssh-actions-linux.ts) but
// executes the commands through child_process on this machine — no SSH, no
// nut.js input injection. Replaces NutJSProvider on native Linux (non-WSL,
// non-Termux), which only had window-level elements and injected global
// X11 mouse/keyboard events.

import type { Logger } from 'pino';
import type { ComputerUseProvider } from '../provider-contract.js';
import { normalizeComputerProviderCapabilities } from '../provider-contract.js';
import type {
  Ctx,
  AppInfo,
  ProviderStatus,
  Lease,
  Target,
  AppState,
  Action,
  ActionResult,
  ActionEffect,
  AppStateOptions,
} from '../types.js';
import {
  createCountingExecRunner,
  createLocalExecRunner,
  quoteShellArg,
  InjectionClock,
  type ExecRunner,
} from '../ssh-actions-common.js';
import {
  detectLinuxSession,
  linuxProviderCapabilities,
  listLinuxApps,
  performLinuxAction,
  readLinuxWindowState,
  type LinuxSessionCapabilities,
} from '../ssh-actions-linux.js';
import { LinuxAtspiHelper, createLocalAtspiSpawner } from '../linux-atspi-helper.js';
import { declareActionEffects } from '../effects.js';

export class LocalLinuxProvider implements ComputerUseProvider {
  readonly providerId = 'linux:local';

  private readonly runner: ExecRunner;
  private readonly logger?: Logger;
  /**
   * Resident AT-SPI session for this provider: one pyatspi process serves
   * every tree read/action instead of one per command (D2).
   */
  private readonly helper: LinuxAtspiHelper;
  /** Probed X11/Wayland capabilities; undefined until the first probe. */
  private session?: LinuxSessionCapabilities;
  /** Our own injections, so a physical-action chain does not block itself. */
  private readonly _injectionClock = new InjectionClock();

  constructor(options?: {
    logger?: Logger;
    runner?: ExecRunner;
    /** Injectable resident AT-SPI helper (tests use a one-shot mock). */
    helper?: LinuxAtspiHelper;
  }) {
    this.logger = options?.logger;
    // The action layer talks to the X11 desktop (xdotool, wmctrl) and the
    // AT-SPI bus. When OhMyAgent runs outside a desktop session (systemd,
    // SSH) DISPLAY is not exported — default to ':0', the common case.
    const display = process.env.DISPLAY || ':0';
    this.runner = options?.runner ?? createLocalExecRunner({ display });
    this.helper =
      options?.helper ??
      new LinuxAtspiHelper({
        runner: this.runner,
        spawner: createLocalAtspiSpawner({ display }),
      });
  }

  /**
   * Capabilities depend on the probed session (X11 vs Wayland, installed
   * tools), so they are computed on demand instead of frozen at
   * construction. Without a probe the X11-first defaults apply.
   */
  get capabilities() {
    return normalizeComputerProviderCapabilities(linuxProviderCapabilities(this.session));
  }

  async getStatus(_ctx: Ctx): Promise<ProviderStatus> {
    try {
      const session = await this.ensureSession();
      // python3 alone is not enough: pyatspi must import and the bus be expected.
      const atspi = session.atspi === 'expected';
      const input = session.physicalInput !== 'unavailable';
      return {
        providerId: this.providerId,
        // AT-SPI semantic control keeps working on Wayland even when
        // xdotool/XTEST cannot inject input, so either channel is enough.
        available: atspi || input,
        permissions: [
          { name: 'accessibility', granted: atspi },
          { name: 'x11-input', granted: input },
        ],
        message: session.notes.length > 0 ? session.notes.join(' ') : undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.debug({ err: message }, 'LocalLinuxProvider: session probe failed');
      return {
        providerId: this.providerId,
        available: false,
        permissions: [],
        message: `Linux session unavailable: ${message}`,
      };
    }
  }

  /** Probe the session once and reuse it for capabilities and actions. */
  private async ensureSession(): Promise<LinuxSessionCapabilities> {
    if (!this.session) {
      // The action runner injects DISPLAY=:0 when the environment has none;
      // report the real process DISPLAY so a Wayland session is not
      // misclassified as X11.
      this.session = await detectLinuxSession(this.runner, {
        display: process.env.DISPLAY ?? '',
      });
    }
    return this.session;
  }

  async listApps(_ctx: Ctx): Promise<AppInfo[]> {
    return listLinuxApps(this.runner);
  }

  async createLease(ctx: Ctx, target: Target): Promise<Lease> {
    // A new lease gets a fresh helper crash budget.
    this.helper.resetRestartBudget();
    const session = await this.ensureSession();
    let windowId: string | undefined;
    let pid: number | undefined;
    const appName = target.appName;

    if (appName) {
      assertSafeAppName(appName);
      await this.runner.exec(`nohup ${quoteShellArg(appName)} >/dev/null 2>&1 &`);
      // Poll wmctrl up to 10 times (500 ms apart) until the window appears,
      // then resolve the process PID via xdotool (same as the SSH provider).
      for (let i = 0; i < 10 && windowId === undefined; i++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        try {
          const wmResult = await this.runner.exec('wmctrl -l');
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
        } catch {
          // Continue polling.
        }
      }

      if (windowId) {
        try {
          const pidResult = await this.runner.exec(`xdotool getwindowpid ${windowId}`);
          const parsed = parseInt(pidResult.stdout.trim(), 10);
          if (!isNaN(parsed)) pid = parsed;
        } catch {
          // PID extraction is best-effort.
        }
      }
    } else {
      windowId = target.windowId;
      pid = target.pid ?? target.processId;
    }

    return {
      leaseId: `linux-local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sessionPath: ctx.sessionPath ?? '',
      agentId: ctx.agentId ?? '',
      providerId: this.providerId,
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
        display: session.display ?? process.env.DISPLAY ?? ':0',
      },
    };
  }

  async releaseLease(_ctx: Ctx, _lease: Lease): Promise<void> {
    this._injectionClock.reset();
    // The resident AT-SPI helper outlives a single lease; it is closed in stop().
  }

  async stop(_ctx: Ctx, _lease: Lease): Promise<void> {
    await this.helper.close();
  }

  async getAppState(_ctx: Ctx, lease: Lease, options?: AppStateOptions): Promise<AppState> {
    const providerState = lease.providerState as { pid?: number; windowId?: string } | undefined;
    const session = await this.ensureSession();
    const st = await readLinuxWindowState(this.runner, lease.leaseId, providerState?.windowId, {
      ...(options ?? {}),
      helper: this.helper,
      session,
    });
    if (st.elements.length === 0) {
      this.logger?.warn(
        { windowId: providerState?.windowId },
        'Linux accessibility tree returned no elements — the app may expose no AT-SPI tree; coordinate fallback only',
      );
    }
    return {
      mode: 'vision-native',
      screenshot: st.screenshotBase64
        ? { type: 'image', mimeType: 'image/png', data: st.screenshotBase64 }
        : undefined,
      display: {
        width: st.width,
        height: st.height,
        originalWidth: st.screenWidth,
        originalHeight: st.screenHeight,
      },
      elements: st.elements,
      windowTitle: st.windowTitle || undefined,
      ...(st.warnings && st.warnings.length > 0 ? { notice: st.warnings.join(' ') } : {}),
    };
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
    const session = await this.ensureSession();
    const providerState = lease.providerState as { pid?: number; windowId?: string } | undefined;
    const counted = createCountingExecRunner(this.runner);
    const helperCallsBefore = this.helper.requests;
    const result = await performLinuxAction(counted.runner, action, {
      windowId: providerState?.windowId,
      pid: providerState?.pid,
      session,
      helper: this.helper,
      userActiveMs: action.userActiveMs,
      userActiveWaitMs: action.userActiveWaitMs,
      force: action.force,
      injectionClock: this._injectionClock,
    });
    const helperCalls = this.helper.requests - helperCallsBefore;
    return {
      ...result,
      platformCalls: (result.platformCalls ?? counted.calls()) + helperCalls,
    };
  }
}

function assertSafeAppName(appName: string): void {
  if (!/^[A-Za-z0-9._+-]+$/.test(appName)) {
    throw new Error(`Invalid application name: '${appName}'`);
  }
}
