// src/computer-use/computer-host.ts
//
// Central orchestrator for Computer Use.
// Validates runtime conditions, resolves providers, manages lease lifecycle,
// dispatches actions, and validates snapshots before each action.

import type { Logger } from 'pino';
import type {
  Ctx,
  AppInfo,
  Lease,
  Target,
  AppState,
  Action,
  ActionResult,
  ProviderStatus,
  ActionType,
  UIElement,
  ComputerUseCapabilities,
} from './types.js';
import type { ComputerUseProvider } from './provider-contract.js';
import type { ComputerProviderRegistry } from './provider-registry.js';
import type { ComputerLeaseRegistry } from './lease-registry.js';
import {
  ComputerDeviceRegistry,
  normalizeComputerUsePlatform,
  type ComputerUseDevice,
  type DeviceInfo,
  type DeviceSelection,
} from './device-registry.js';
import { computerUseError, COMPUTER_USE_ERRORS } from './errors.js';
import type { ComputerUseSettings } from './settings.js';
import { canonicalComputerUseAppTarget } from './app-approval-subject.js';

// ---------------------------------------------------------------------------
// Exported types
// ---------------------------------------------------------------------------

export interface ComputerUseStatus {
  enabled: boolean;
  /** Provider status, deduplicated by providerId (legacy shape). */
  providers: ProviderStatus[];
  /** Device status, one entry per machine. */
  devices: DeviceInfo[];
  activeLease?: Lease;
}

// ---------------------------------------------------------------------------
// Action type → capability key mapping
// ---------------------------------------------------------------------------

const ACTION_TO_CAPABILITY: Partial<Record<ActionType, keyof ComputerUseCapabilities>> = {
  click_element: 'elementActions',
  double_click: 'elementDoubleClick',
  click_point: 'pointClick',
  type_text: 'textInput',
  press_key: 'keyboardInput',
  scroll: 'elementActions',
  drag: 'drag',
  perform_secondary_action: 'elementActions',
};

/**
 * Set of capability values that are considered "allowed" — the action may proceed.
 */
const ALLOWED_CAP_VALUES = new Set<string | boolean>([
  true,
  'allowed',
  'semantic',
  'focused',
  'foreground',
  'pidScoped',
]);

// ---------------------------------------------------------------------------
// ComputerUseHost
// ---------------------------------------------------------------------------

/**
 * Debug tracing for Computer Use approval decisions.
 * Enabled only when OHMYAGENT_CU_DEBUG is set.
 */
const CU_DEBUG = !!process.env.OHMYAGENT_CU_DEBUG;
function cuDebugLog(msg: string): void {
  if (!CU_DEBUG) return;
  try {
    require('node:fs').appendFileSync(
      '/tmp/cu-debug.log',
      `[${new Date().toISOString()}] ${msg}\n`,
    );
  } catch {
    // Best-effort debug logging — ignore write failures
  }
}

export class ComputerUseHost {
  private readonly _devices: ComputerDeviceRegistry;
  /** Set only for the legacy `providers` constructor path (tests, old callers). */
  private readonly _legacyProviders?: ComputerProviderRegistry;
  private readonly _defaultDeviceId?: string;
  private readonly _deviceStatusCache = new Map<string, { at: number; info: DeviceInfo }>();
  private static readonly DEVICE_STATUS_TTL_MS = 5_000;
  private readonly _leases: ComputerLeaseRegistry;
  private readonly _platform: string;
  private readonly _getSettings: () => ComputerUseSettings;
  private readonly _getAccessMode: (sessionPath?: string) => string;
  private readonly _getPrimaryAgentId: () => string | null;
  private readonly _logger?: Logger;
  private readonly _approvedAppsGlobal = new Set<string>();
  private readonly _approvedAppsBySession = new Map<string, Set<string>>();
  // One-shot approvals: consumed on the next successful createLease for this app.
  private readonly _approvedAppsOnce = new Map<string, Set<string>>();

  constructor(options: {
    /** Device registry (preferred). */
    devices?: ComputerDeviceRegistry;
    /** Legacy provider registry; adapted into one device per provider. */
    providers?: ComputerProviderRegistry;
    defaultDeviceId?: string;
    defaultProviderId?: string;
    leases: ComputerLeaseRegistry;
    platform?: string;
    getSettings: () => ComputerUseSettings;
    getAccessMode?: (sessionPath?: string) => string;
    getPrimaryAgentId?: () => string | null;
    logger?: Logger;
  }) {
    this._leases = options.leases;

    if (options.devices) {
      this._devices = options.devices;
      this._defaultDeviceId = options.defaultDeviceId;
    } else if (options.providers) {
      // Backward compatibility for tests and callers that still pass a flat
      // provider registry: each provider becomes a device keyed by its id.
      this._devices = new ComputerDeviceRegistry();
      this._legacyProviders = options.providers;
      for (const provider of options.providers.list()) {
        this._devices.register({
          deviceId: provider.providerId,
          platform: normalizeComputerUsePlatform(provider.capabilities.platform),
          providerId: provider.providerId,
          aliases: [],
          provider,
        });
      }
      this._defaultDeviceId = options.defaultProviderId;
    } else {
      throw new Error('ComputerUseHost requires a device registry');
    }
    this._platform = options.platform ?? process.platform;
    this._getSettings = options.getSettings;
    this._getAccessMode = options.getAccessMode ?? (() => 'operate');
    this._getPrimaryAgentId = options.getPrimaryAgentId ?? (() => null);
    this._logger = options.logger;
  }

  // -----------------------------------------------------------------------
  // Runtime validation
  // -----------------------------------------------------------------------

  private _assertRuntimeAllowed(ctx: Ctx): void {
    // 1. Global enabled flag
    if (this._getSettings().enabled !== true) {
      throw computerUseError('DISABLED', COMPUTER_USE_ERRORS.DISABLED);
    }

    // 2. Primary-agent restriction
    const allowedAgentIds = this._getSettings().allowedAgents;
    if (allowedAgentIds.includes('*')) {
      return;
    }
    if (allowedAgentIds.length > 0 && !allowedAgentIds.includes(ctx.agentId ?? '')) {
      throw computerUseError('DISABLED', 'This agent is not allowed to use Computer Use');
    }
    const primaryAgentId = allowedAgentIds.length > 0 ? null : this._getPrimaryAgentId();
    if (primaryAgentId != null && ctx.agentId !== primaryAgentId) {
      throw computerUseError('DISABLED', 'Only the primary agent can use Computer Use');
    }

    // 3. Read-only session check
    if ((ctx.accessMode ?? this._getAccessMode(ctx.sessionPath)) === 'read-only') {
      throw computerUseError('DISABLED', 'Computer Use unavailable in read-only sessions');
    }
  }

  // -----------------------------------------------------------------------
  // Provider resolution
  // -----------------------------------------------------------------------

  /**
   * Resolve the machine for a call. Order is deterministic:
   * explicit device → explicit platform (must be unique) → active lease (only
   * when continuing an operation) → default_device → the only device.
   */
  private _resolveDevice(
    ctx: Ctx,
    selection?: DeviceSelection,
    preferActiveLease = false,
  ): ComputerUseDevice {
    const sel = selection ?? {};

    if (sel.deviceId) {
      const device = this._lookupDevice(sel.deviceId);
      if (device) return device;
      throw computerUseError('DEVICE_NOT_FOUND', `Computer Use device not found: ${sel.deviceId}`, {
        deviceId: sel.deviceId,
        devices: this._deviceIds(),
      });
    }

    if (sel.platform) {
      const matches = this._devices.byPlatform(sel.platform);
      if (matches.length === 1) return matches[0];
      if (matches.length === 0) {
        throw computerUseError(
          'DEVICE_NOT_FOUND',
          `No Computer Use device with platform "${sel.platform}"`,
          { platform: sel.platform, devices: this._deviceIds() },
        );
      }
      throw computerUseError(
        'DEVICE_AMBIGUOUS',
        `Platform "${sel.platform}" matches ${matches.length} devices; pass device:"<id>"`,
        { platform: sel.platform, devices: matches.map((d) => d.deviceId) },
      );
    }

    if (preferActiveLease) {
      const active = this._leases.getActiveLeaseFor(ctx);
      if (active) return this._deviceForLease(active);
    }

    if (this._defaultDeviceId && this._devices.has(this._defaultDeviceId)) {
      return this._devices.require(this._defaultDeviceId);
    }

    const all = this._devices.list();
    if (all.length === 1) return all[0];
    throw computerUseError(
      'DEVICE_REQUIRED',
      'No Computer Use device selected; pass device:"<id>" (see list_devices)',
      { devices: all.map((d) => d.deviceId) },
    );
  }

  private _deviceIds(): string[] {
    const ids = new Set(this._devices.list().map((d) => d.deviceId));
    for (const provider of this._legacyProviders?.list() ?? []) ids.add(provider.providerId);
    return Array.from(ids);
  }

  /**
   * Resolve a device id, materializing a device for a legacy provider that was
   * registered after the host was constructed (tests keep the live registry).
   */
  private _lookupDevice(id: string): ComputerUseDevice | undefined {
    const existing = this._devices.get(id);
    if (existing) return existing;
    const provider = this._legacyProviders?.get(id);
    if (!provider) return undefined;
    const device: ComputerUseDevice = {
      deviceId: provider.providerId,
      platform: normalizeComputerUsePlatform(provider.capabilities.platform),
      providerId: provider.providerId,
      aliases: [],
      provider,
    };
    this._devices.register(device);
    return device;
  }

  private _deviceForLease(lease: Lease): ComputerUseDevice {
    if (lease.deviceId) {
      const device = this._lookupDevice(lease.deviceId);
      if (device) return device;
    }
    // Legacy lease created before the device refactor.
    const match =
      this._devices.list().find((d) => d.providerId === lease.providerId) ??
      (this._legacyProviders?.get(lease.providerId)
        ? this._lookupDevice(lease.providerId)
        : undefined);
    if (match) return match;
    throw computerUseError(
      'DEVICE_NOT_FOUND',
      `Lease ${lease.leaseId} references unknown device "${lease.deviceId ?? lease.providerId}"`,
      { leaseId: lease.leaseId, devices: this._deviceIds() },
    );
  }

  private _assertLeaseDevice(lease: Lease, ctx: Ctx, selection?: DeviceSelection): void {
    const wantedDeviceId = selection?.deviceId ?? ctx.deviceId;
    const wantedPlatform = selection?.platform;
    if (!wantedDeviceId && !wantedPlatform) return;

    const expected = this._resolveDevice(
      ctx,
      { deviceId: wantedDeviceId, platform: wantedPlatform },
      false,
    );
    const actual = this._deviceForLease(lease);
    if (expected.deviceId !== actual.deviceId) {
      throw computerUseError(
        'DEVICE_MISMATCH',
        `Lease ${lease.leaseId} controls "${actual.deviceId}", not "${expected.deviceId}"`,
        { leaseId: lease.leaseId, leaseDevice: actual.deviceId, requested: expected.deviceId },
      );
    }
  }

  // -----------------------------------------------------------------------
  // Device discovery
  // -----------------------------------------------------------------------

  /** Static device descriptors (no health probe) for tool descriptions. */
  describeDevices(): Array<{
    deviceId: string;
    platform: string;
    providerId: string;
    label?: string;
    aliases: string[];
  }> {
    return this._devices.list().map((d) => ({
      deviceId: d.deviceId,
      platform: d.platform,
      providerId: d.providerId,
      label: d.label,
      aliases: d.aliases,
    }));
  }

  /** Live device list with a short health cache (list_devices action). */
  async listDevices(ctx: Ctx): Promise<DeviceInfo[]> {
    const now = Date.now();
    return Promise.all(
      this._devices.list().map(async (device) => {
        const cached = this._deviceStatusCache.get(device.deviceId);
        if (cached && now - cached.at < ComputerUseHost.DEVICE_STATUS_TTL_MS) {
          return cached.info;
        }
        let info: DeviceInfo;
        try {
          const status = await device.provider.getStatus(ctx);
          info = {
            deviceId: device.deviceId,
            platform: device.platform,
            providerId: device.providerId,
            label: device.label,
            aliases: device.aliases,
            available: status.available,
            message: status.message,
          };
        } catch (err) {
          info = {
            deviceId: device.deviceId,
            platform: device.platform,
            providerId: device.providerId,
            label: device.label,
            aliases: device.aliases,
            available: false,
            message: err instanceof Error ? err.message : 'Provider error',
          };
        }
        this._deviceStatusCache.set(device.deviceId, { at: now, info });
        return info;
      }),
    );
  }

  /** Resolve a device id for approval keying (no active-lease fallback). */
  resolveDeviceId(ctx: Ctx, selection?: DeviceSelection): string {
    return this._resolveDevice(
      ctx,
      { deviceId: selection?.deviceId ?? ctx.deviceId, platform: selection?.platform },
      false,
    ).deviceId;
  }

  // -----------------------------------------------------------------------
  // Lease resolution
  // -----------------------------------------------------------------------

  private _resolveActiveLease(ctx: Ctx, leaseId: string | null | undefined): Lease {
    if (leaseId) {
      return this._leases.requireActiveLease(ctx, leaseId);
    }

    // No explicit leaseId — try to find an active lease for this session
    const active = this._leases.getActiveLeaseFor(ctx);
    if (active) return active;

    // No active lease — check whether there was one that has been released
    const last = this._leases.getLastLeaseFor(ctx);
    if (!last) {
      throw computerUseError('LEASE_NOT_FOUND', COMPUTER_USE_ERRORS.LEASE_NOT_FOUND);
    }

    // A lease exists but isn't active — it was released or stopping
    throw computerUseError('LEASE_RELEASED', COMPUTER_USE_ERRORS.LEASE_RELEASED);
  }

  // -----------------------------------------------------------------------
  // App approval check
  // -----------------------------------------------------------------------

  private _assertAppApproved(
    provider: ComputerUseProvider,
    _providerId: string,
    target: Target,
    ctx?: Ctx,
    deviceId?: string,
  ): void {
    // Isolated (mock/sandbox) providers skip app approval
    if (provider.capabilities.isolated) return;

    const appId =
      target.appId ??
      target.appName ??
      (target.pid != null ? `pid:${target.pid}` : undefined) ??
      (target.processId != null ? `pid:${target.processId}` : undefined);

    if (appId && !this.isAppApproved(ctx ?? {}, appId, deviceId)) {
      throw computerUseError('APP_APPROVAL_REQUIRED', COMPUTER_USE_ERRORS.APP_APPROVAL_REQUIRED, {
        appId,
      });
    }
  }

  isAppApproved(ctx: Ctx, appId: string, deviceId?: string): boolean {
    const canonicalAppId = canonicalComputerUseAppTarget(appId);
    const device = deviceId ? this._devices.get(deviceId) : undefined;
    // A per-device allowlist replaces the global one; approvals stay scoped to
    // the device so approving an app on the phone cannot unlock it on Windows.
    const allowedApps = device?.allowedApps ?? this._getSettings().allowedApps;
    const canonicalAllowedApps = allowedApps.map((app) => canonicalComputerUseAppTarget(app));
    const approvalKey = this._approvalKey(deviceId, canonicalAppId);
    // `approveApp` called without a device stores a wildcard (legacy global
    // approval); a device-scoped call still prefers its own key.
    const wildcardKey = this._approvalKey(undefined, canonicalAppId);
    if (allowedApps.includes('*') || canonicalAllowedApps.includes(canonicalAppId)) {
      cuDebugLog(
        `isAppApproved: ${appId} -> ${canonicalAppId} [${deviceId ?? 'global'}] ALLOWED by allowedApps [${allowedApps.join(',')}]`,
      );
      return true;
    }
    if (this._approvedAppsGlobal.has(approvalKey) || this._approvedAppsGlobal.has(wildcardKey)) {
      cuDebugLog(
        `isAppApproved: ${appId} -> ${canonicalAppId} [${deviceId ?? 'global'}] ALLOWED by global set`,
      );
      return true;
    }

    const sessionKey = ctx.sessionPath ?? '';

    // Check one-shot approvals (consumed on use)
    const onceSet = this._approvedAppsOnce.get(sessionKey);
    if (onceSet?.has(approvalKey) || onceSet?.has(wildcardKey)) {
      cuDebugLog(`isAppApproved: ${appId} -> ${canonicalAppId} ALLOWED by once`);
      return true;
    }

    const sessionSet = this._approvedAppsBySession.get(sessionKey);
    const result = sessionSet?.has(approvalKey) === true || sessionSet?.has(wildcardKey) === true;
    cuDebugLog(
      `isAppApproved: ${appId} -> ${canonicalAppId} [${deviceId ?? 'global'}] result=${result} allowedApps=[${allowedApps.join(',')}] sessionKey="${sessionKey}" globalSize=${this._approvedAppsGlobal.size} sessionSize=${this._approvedAppsBySession.get(sessionKey)?.size ?? 0} onceSize=${onceSet?.size ?? 0}`,
    );
    return result;
  }

  private _approvalKey(deviceId: string | undefined, canonicalAppId: string): string {
    return `${deviceId ?? '*'}\u0000${canonicalAppId}`;
  }

  /** Consume the one-shot approval for an app (called after successful createLease). */
  private _consumeApproveOnce(ctx: Ctx, appId: string, deviceId?: string): void {
    const canonicalAppId = canonicalComputerUseAppTarget(appId);
    const sessionKey = ctx.sessionPath ?? '';
    const onceSet = this._approvedAppsOnce.get(sessionKey);
    onceSet?.delete(this._approvalKey(deviceId, canonicalAppId));
    // Also clear a legacy/wildcard approval so it cannot authorize twice.
    onceSet?.delete(this._approvalKey(undefined, canonicalAppId));
  }

  approveApp(
    ctx: Ctx,
    appId: string,
    scope: 'session' | 'global' | 'once' = 'session',
    deviceId?: string,
  ): void {
    const canonicalAppId = canonicalComputerUseAppTarget(appId);
    const approvalKey = this._approvalKey(deviceId ?? ctx.deviceId, canonicalAppId);
    if (scope === 'global') {
      this._approvedAppsGlobal.add(approvalKey);
      return;
    }
    if (scope === 'once') {
      const sessionKey = ctx.sessionPath ?? '';
      const apps = this._approvedAppsOnce.get(sessionKey) ?? new Set<string>();
      apps.add(approvalKey);
      this._approvedAppsOnce.set(sessionKey, apps);
      return;
    }

    const sessionKey = ctx.sessionPath ?? '';
    const apps = this._approvedAppsBySession.get(sessionKey) ?? new Set<string>();
    apps.add(approvalKey);
    this._approvedAppsBySession.set(sessionKey, apps);
  }

  // -----------------------------------------------------------------------
  // Capability assertion
  // -----------------------------------------------------------------------

  private _assertCapability(capabilities: ComputerUseCapabilities, action: Action): void {
    // A coordinate double-click is a point action, not an element action: the
    // Windows desktop exposes icons only as pixels (no UIA element), so gating
    // it on `elementDoubleClick` would reject the one way to open an icon.
    const capKey =
      action.type === 'double_click' && action.elementId === undefined
        ? 'pointClick'
        : ACTION_TO_CAPABILITY[action.type];
    if (!capKey) {
      // No capability mapping for this action type (e.g. stop) — allow through
      return;
    }

    const value = capabilities[capKey] as string | boolean;

    // Values that indicate the action is supported
    if (ALLOWED_CAP_VALUES.has(value)) return;

    // Foreground required
    if (value === 'foreground' || value === 'requiresForeground') {
      throw computerUseError(
        'ACTION_REQUIRES_FOREGROUND',
        COMPUTER_USE_ERRORS.ACTION_REQUIRES_FOREGROUND,
        { action: action.type, capability: capKey },
      );
    }

    // Input-injection approval required
    if (value === 'requiresApproval') {
      throw computerUseError(
        'ACTION_REQUIRES_INPUT_INJECTION_APPROVAL',
        COMPUTER_USE_ERRORS.ACTION_REQUIRES_INPUT_INJECTION_APPROVAL,
        { action: action.type, capability: capKey },
      );
    }

    // Everything else (false, 'unsupported', etc.) → unsupported
    throw computerUseError('CAPABILITY_UNSUPPORTED', COMPUTER_USE_ERRORS.CAPABILITY_UNSUPPORTED, {
      action: action.type,
      capability: capKey,
      value,
    });
  }

  // -----------------------------------------------------------------------
  // Lease lifecycle helpers
  // -----------------------------------------------------------------------

  /**
   * Check whether an already-active lease can be reused, or release it for
   * takeover by a different app.
   */
  private _reuseOrReplaceActiveLease(
    ctx: Ctx,
    device: ComputerUseDevice,
    target: Target,
  ): Lease | null {
    const active = this._leases.getActiveLease();
    if (!active) return null;

    const activeDeviceId = active.deviceId ?? active.providerId;
    // Same owner and same target → reuse
    const sameOwner =
      active.sessionPath === (ctx.sessionPath ?? '') && active.agentId === (ctx.agentId ?? '');
    const sameTarget =
      activeDeviceId === device.deviceId && active.appId === (target.appId ?? target.appName ?? '');

    if (sameOwner && sameTarget) {
      return active;
    }

    // Different session/app → release for takeover
    this._releaseLeaseForTakeover(ctx, active);
    return null;
  }

  /**
   * Release a lease so another session can take over. Fire-and-forget the
   * provider cleanup so a provider error never blocks a takeover.
   */
  private _releaseLeaseForTakeover(ctx: Ctx, lease: Lease): void {
    this._leases.releaseLeaseRecord(lease);

    try {
      const provider = this._deviceForLease(lease).provider;
      // Fire-and-forget: provider errors should never block takeover
      provider.stop(ctx, lease).catch(() => {});
      provider.releaseLease(ctx, lease).catch(() => {});
    } catch (err) {
      this._logger?.warn(
        { err, leaseId: lease.leaseId },
        'Error releasing lease for takeover — lease record already released',
      );
    }
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  /** Get overall status of all devices/providers. */
  async getStatus(ctx: Ctx): Promise<ComputerUseStatus> {
    const devices = await this.listDevices(ctx);

    // Legacy shape: one provider status per protocol (devices using the same
    // protocol collapse into the first one).
    const byProvider = new Map<string, ProviderStatus>();
    for (const device of devices) {
      if (byProvider.has(device.providerId)) continue;
      byProvider.set(device.providerId, {
        providerId: device.providerId,
        available: device.available,
        permissions: [],
        message: device.message,
      });
    }

    const activeLease = this._leases.getActiveLease() ?? undefined;

    return {
      enabled: this._getSettings().enabled,
      providers: Array.from(byProvider.values()),
      devices,
      activeLease,
    };
  }

  /** List available apps on the target machine. */
  async listApps(ctx: Ctx, selection?: DeviceSelection | string | null): Promise<AppInfo[]> {
    this._assertRuntimeAllowed(ctx);

    const sel: DeviceSelection =
      typeof selection === 'string'
        ? { deviceId: selection }
        : (selection ?? { deviceId: ctx.deviceId });
    const device = this._resolveDevice(ctx, sel, false);
    return device.provider.listApps(ctx);
  }

  /** Create a lease to control an app. */
  async createLease(ctx: Ctx, target: Target): Promise<Lease> {
    this._assertRuntimeAllowed(ctx);

    // Legacy callers may still pass a provider protocol id in `providerId`;
    // resolve it to the first device using that protocol.
    const legacyDevice = target.providerId
      ? (this._lookupDevice(target.providerId) ??
        this._devices.list().find((d) => d.providerId === target.providerId))
      : undefined;
    const device = this._resolveDevice(
      ctx,
      {
        deviceId: target.deviceId ?? legacyDevice?.deviceId ?? ctx.deviceId,
        platform: target.platform,
      },
      false,
    );
    const provider = device.provider;
    const providerId = device.providerId;
    this._logger?.debug(
      {
        deviceId: device.deviceId,
        providerId,
        target,
        sessionPath: ctx.sessionPath,
        agentId: ctx.agentId,
      },
      'Computer Use createLease requested',
    );

    // activateOnly skips app approval and launch — just focuses an existing window
    if (!target.activateOnly) {
      this._assertAppApproved(provider, providerId, target, ctx, device.deviceId);
    }

    // Only reuse for activateOnly (focus_app). For open_app, always create a
    // fresh lease so the provider can re-launch the app if it was closed.
    if (target.activateOnly) {
      const existing = this._reuseOrReplaceActiveLease(ctx, device, target);
      if (existing) return existing;
    }

    // One active lease at a time: switching device always takes over, and a
    // stale lease for the same app on the same device is replaced.
    const active = this._leases.getActiveLease();
    const activeDeviceId = active?.deviceId ?? active?.providerId;
    if (
      active &&
      (activeDeviceId !== device.deviceId ||
        (active.providerId === providerId &&
          active.appId === (target.appId ?? target.appName ?? '')))
    ) {
      this._releaseLeaseForTakeover(ctx, active);
    }

    // Create a new lease through the provider
    const providerStart = Date.now();
    this._logger?.debug(
      { deviceId: device.deviceId, providerId, appId: target.appId ?? target.appName, target },
      'Computer Use calling provider.createLease',
    );
    const providerLease = await provider.createLease(ctx, target);
    this._logger?.info(
      {
        deviceId: device.deviceId,
        providerId,
        appId: providerLease.appId,
        elapsedMs: Date.now() - providerStart,
      },
      'Computer Use provider.createLease completed',
    );

    // Consume one-shot approval for this app (approve_once)
    const approveOnceAppId = target.appId ?? target.appName;
    if (approveOnceAppId) {
      this._consumeApproveOnce(ctx, approveOnceAppId, device.deviceId);
    }

    const lease = this._leases.createLease(ctx, {
      ...providerLease,
      providerId,
      deviceId: device.deviceId,
      appId: providerLease.appId || target.appId || '',
    });

    this._logger?.info(
      {
        leaseId: lease.leaseId,
        deviceId: device.deviceId,
        providerId,
        appId: lease.appId,
        target,
      },
      'Computer Use lease created',
    );

    return lease;
  }

  /** Close an app by name. Delegates to the selected device's provider. */
  async closeApp(ctx: Ctx, target: string, selection?: DeviceSelection): Promise<void> {
    const device = this._resolveDevice(
      ctx,
      { deviceId: selection?.deviceId ?? ctx.deviceId, platform: selection?.platform },
      true,
    );
    const provider = device.provider;
    if (!provider.closeApp) {
      throw computerUseError(
        'CAPABILITY_UNSUPPORTED',
        `close_app is not supported by provider "${device.providerId}"`,
      );
    }
    await provider.closeApp(ctx, target);
  }

  /** Get the current screen state (screenshot + UI elements). */
  async getAppState(
    ctx: Ctx,
    leaseId?: string | null,
    options?: { fullscreen?: boolean; deviceId?: string; platform?: string },
  ): Promise<
    AppState & {
      snapshotId: string;
      leaseId: string;
      providerId: string;
      deviceId: string;
      allowedActions: ActionType[];
    }
  > {
    this._assertRuntimeAllowed(ctx);

    const lease = this._resolveActiveLease(ctx, leaseId);
    this._assertLeaseDevice(lease, ctx, {
      deviceId: options?.deviceId,
      platform: options?.platform,
    });
    const device = this._deviceForLease(lease);
    this._logger?.debug(
      {
        leaseId: lease.leaseId,
        requestedLeaseId: leaseId,
        deviceId: device.deviceId,
        providerId: device.providerId,
        appId: lease.appId,
        sessionPath: ctx.sessionPath,
        agentId: ctx.agentId,
      },
      'Computer Use getAppState requested',
    );
    const provider = device.provider;

    const stateStart = Date.now();
    const state = await provider.getAppState(ctx, lease, options);
    this._logger?.info(
      {
        leaseId: lease.leaseId,
        deviceId: device.deviceId,
        providerId: device.providerId,
        elementCount: state.elements.length,
        elapsedMs: Date.now() - stateStart,
      },
      'Computer Use provider.getAppState completed',
    );
    const recorded = this._leases.recordSnapshot(ctx, lease.leaseId, state);

    return {
      ...state,
      snapshotId: recorded.snapshotId,
      leaseId: lease.leaseId,
      providerId: device.providerId,
      deviceId: device.deviceId,
      allowedActions: [...lease.allowedActions],
    };
  }

  /** Perform an action (click, type, scroll, etc.). */
  async performAction(ctx: Ctx, leaseId: string | null, action: Action): Promise<ActionResult> {
    this._assertRuntimeAllowed(ctx);

    const lease = this._resolveActiveLease(ctx, leaseId);
    this._assertLeaseDevice(lease, ctx);
    const device = this._deviceForLease(lease);
    this._logger?.debug(
      {
        leaseId: lease.leaseId,
        requestedLeaseId: leaseId,
        deviceId: device.deviceId,
        providerId: device.providerId,
        appId: lease.appId,
        actionType: action.type,
        sessionPath: ctx.sessionPath,
        agentId: ctx.agentId,
      },
      'Computer Use performAction requested',
    );

    // Policy check: is this action type allowed by the lease?
    if (lease.allowedActions.length > 0 && !lease.allowedActions.includes(action.type)) {
      throw computerUseError(
        'ACTION_BLOCKED_BY_POLICY',
        COMPUTER_USE_ERRORS.ACTION_BLOCKED_BY_POLICY,
        { actionType: action.type, allowedActions: lease.allowedActions },
      );
    }

    // Validate snapshot if one was referenced
    let validatedSnapshot: (AppState & { snapshotId: string }) | null = null;
    if (action.snapshotId) {
      validatedSnapshot = this._leases.validateSnapshot(ctx, lease.leaseId, action.snapshotId);
    }

    const provider = device.provider;

    // Capability check
    this._assertCapability(provider.capabilities, action);

    // Element lookup
    let actionForProvider = action;
    if (action.elementId) {
      const snap =
        validatedSnapshot ??
        (lease.lastSnapshotId
          ? this._leases.validateSnapshot(ctx, lease.leaseId, lease.lastSnapshotId)
          : null);

      if (!snap) {
        throw computerUseError('STALE_SNAPSHOT', COMPUTER_USE_ERRORS.STALE_SNAPSHOT, {
          leaseId: lease.leaseId,
          elementId: action.elementId,
        });
      }

      // 回退匹配:模型常把 view_screen 显示格式 "#<id>: <role> "<label>"
      // 中的 "#<id>" 或 label 直接当 element_id 传回。精确匹配失败时:
      // ① 剥离 "#" 前缀后按 elementId 匹配
      // ② 再按 label 精确匹配
      let element: UIElement | null =
        snap.elements.find((e) => e.elementId === action.elementId) ?? null;
      if (!element && action.elementId.startsWith('#')) {
        const stripped = action.elementId.slice(1);
        element = snap.elements.find((e) => e.elementId === stripped) ?? null;
      }
      if (!element) {
        element = snap.elements.find((e) => e.label === action.elementId) ?? null;
      }
      if (!element) {
        throw computerUseError('TARGET_NOT_FOUND', COMPUTER_USE_ERRORS.TARGET_NOT_FOUND, {
          elementId: action.elementId,
        });
      }
      actionForProvider = { ...action, snapshotElement: element };
    }

    const actionStart = Date.now();
    this._logger?.debug(
      {
        leaseId: lease.leaseId,
        deviceId: device.deviceId,
        providerId: device.providerId,
        actionType: action.type,
      },
      'Computer Use calling provider.performAction',
    );
    const result = await provider.performAction(ctx, lease, actionForProvider);
    this._logger?.info(
      {
        leaseId: lease.leaseId,
        deviceId: device.deviceId,
        providerId: device.providerId,
        actionType: action.type,
        ok: result.ok,
        elapsedMs: Date.now() - actionStart,
      },
      'Computer Use provider.performAction completed',
    );

    this._logger?.info(
      { leaseId: lease.leaseId, actionType: action.type, ok: result.ok },
      'Performed action',
    );

    return result;
  }

  /** Release a lease. */
  async releaseLease(ctx: Ctx, leaseId: string): Promise<boolean> {
    const lease = this._leases.getLease(ctx, leaseId);
    if (!lease) return false;

    try {
      const provider = this._deviceForLease(lease).provider;
      await provider.releaseLease(ctx, lease);
    } catch (err) {
      this._logger?.debug({ err, leaseId }, 'Error releasing lease from provider');
    }

    this._leases.releaseLease(ctx, leaseId);
    return true;
  }

  /** Stop controlling and release. */
  async stop(ctx: Ctx, leaseId?: string | null): Promise<boolean> {
    const lease = this._resolveActiveLease(ctx, leaseId);
    const provider = this._deviceForLease(lease).provider;

    try {
      await provider.stop(ctx, lease);
    } catch (err) {
      this._logger?.warn({ err, leaseId: lease.leaseId }, 'Error stopping lease');
    }

    this._leases.releaseLease(ctx, lease.leaseId);
    return true;
  }

  /**
   * Release all leases for a session (e.g. on disconnect).
   * 除标记 lease 记录外,还要调 provider.releaseLease 做资源收尾
   * (如 node provider 的 restoreScreen 解除常亮/熄屏),fire-and-forget。
   */
  abortSession(sessionPath: string): void {
    for (const lease of this._leases.listBySession(sessionPath)) {
      if (lease.status !== 'active') continue;
      try {
        const provider = this._deviceForLease(lease).provider;
        const ctx: Ctx = { sessionPath: lease.sessionPath, agentId: lease.agentId };
        provider.releaseLease(ctx, lease).catch(() => {});
      } catch (err) {
        this._logger?.warn(
          { err, leaseId: lease.leaseId },
          'Error releasing lease in abortSession',
        );
      }
    }
    this._leases.releaseBySession(sessionPath);
  }
}
