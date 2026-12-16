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
  AppStateOptions,
  Action,
  ActionResult,
  ActionEffect,
  ElementPageInfo,
  ProviderStatus,
  ActionType,
  UIElement,
  ComputerUseCapabilities,
} from './types.js';
import type { ComputerUseProvider } from './provider-contract.js';
import type { ComputerLeaseRegistry } from './lease-registry.js';
import { ComputerRefStore, isElementRef, matchElementByLocator } from './ref-store.js';
import type { RefEntry, RefScope } from './ref-store.js';
import { declareActionEffects, reconcileActionEffects } from './effects.js';
import { preflightAction } from './preflight.js';
import { applyWitnessToResult, captureWitness } from './witness.js';
import {
  filterElements,
  paginateElements,
  parseCursorSnapshot,
  providerTreeOptions,
} from './element-query.js';
import type {
  ComputerDeviceRegistry,
  ComputerUseDevice,
  DeviceInfo,
  DeviceSelection,
} from './device-registry.js';
import { computerUseError, COMPUTER_USE_ERRORS } from './errors.js';
import { focusFallbackApprovalRequired, isComputerUseFocusFallbackAction } from './focus-policy.js';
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
  private readonly _refs: ComputerRefStore;

  constructor(options: {
    devices: ComputerDeviceRegistry;
    defaultDeviceId?: string;
    leases: ComputerLeaseRegistry;
    platform?: string;
    getSettings: () => ComputerUseSettings;
    getAccessMode?: (sessionPath?: string) => string;
    getPrimaryAgentId?: () => string | null;
    logger?: Logger;
    refStore?: ComputerRefStore;
  }) {
    this._leases = options.leases;
    this._devices = options.devices;
    this._defaultDeviceId = options.defaultDeviceId;
    this._platform = options.platform ?? process.platform;
    this._getSettings = options.getSettings;
    this._getAccessMode = options.getAccessMode ?? (() => 'operate');
    this._getPrimaryAgentId = options.getPrimaryAgentId ?? (() => null);
    this._logger = options.logger;
    this._refs = options.refStore ?? new ComputerRefStore();
  }

  // -----------------------------------------------------------------------
  // Retained refs
  // -----------------------------------------------------------------------

  private _refScope(lease: Lease): RefScope {
    return {
      sessionPath: lease.sessionPath,
      agentId: lease.agentId,
      leaseId: lease.leaseId,
      deviceId: lease.deviceId,
    };
  }

  private _syncRefTtl(): void {
    this._refs.setTtlMs(this._getSettings().refTtlMs);
  }

  /**
   * Read the provider tree, record the snapshot and mint/rebind retained refs.
   * Every screen read goes through here so refs and snapshots never diverge.
   */
  private async _readProviderState(
    ctx: Ctx,
    lease: Lease,
    device: ComputerUseDevice,
    options?: AppStateOptions,
  ): Promise<AppState & { snapshotId: string }> {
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
    this._syncRefTtl();
    const refs = this._refs.registerSnapshot(
      this._refScope(lease),
      recorded.snapshotId,
      recorded.elements,
    );
    return {
      ...recorded,
      elements: recorded.elements.map((element) => ({
        ...element,
        ref: refs.get(element.elementId),
      })),
    };
  }

  // -----------------------------------------------------------------------
  // Focus / foreground fallback policy
  // -----------------------------------------------------------------------

  getFocusFallbackPolicy(): ComputerUseSettings['focusFallbackPolicy'] {
    return this._getSettings().focusFallbackPolicy ?? 'allow';
  }

  isFocusFallbackAction(args: unknown): boolean {
    return isComputerUseFocusFallbackAction(args);
  }

  focusFallbackApprovalRequired(args: unknown): boolean {
    return focusFallbackApprovalRequired(this.getFocusFallbackPolicy(), args);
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
      const device = this._devices.get(sel.deviceId);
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
    return this._devices.list().map((d) => d.deviceId);
  }

  private _deviceForLease(lease: Lease): ComputerUseDevice {
    if (lease.deviceId) {
      const device = this._devices.get(lease.deviceId);
      if (device) return device;
    }
    const match = this._devices.list().find((d) => d.providerId === lease.providerId);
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
    // Refs are lease-scoped: a taken-over lease must not leave resolvable
    // tokens behind for the next session.
    this._refs.releaseLease(this._refScope(lease));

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

    const device = this._resolveDevice(
      ctx,
      {
        deviceId: target.deviceId ?? ctx.deviceId,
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
    options?: AppStateOptions & { deviceId?: string; platform?: string },
  ): Promise<
    AppState & {
      snapshotId: string;
      leaseId: string;
      providerId: string;
      deviceId: string;
      allowedActions: ActionType[];
      pageInfo: ElementPageInfo;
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

    // Paging through an unchanged snapshot costs no provider round trip: the
    // cursor names the snapshot it was minted from, and a cursor whose
    // snapshot is no longer the lease's last one is stale (an action or a new
    // view_screen happened in between).
    const cursorSnapshot = parseCursorSnapshot(options?.cursor);
    if (cursorSnapshot) {
      if (cursorSnapshot !== lease.lastSnapshotId) {
        throw computerUseError('STALE_SNAPSHOT', COMPUTER_USE_ERRORS.STALE_SNAPSHOT, {
          cursor: options?.cursor,
          cursorSnapshotId: cursorSnapshot,
          lastSnapshotId: lease.lastSnapshotId,
          retryable: true,
          suggestion: 'Call view_screen again without a cursor to get a current snapshot.',
        });
      }
      const stored = this._leases.validateSnapshot(ctx, lease.leaseId, cursorSnapshot);
      this._syncRefTtl();
      const scope = this._refScope(lease);
      const elements = stored.elements.map((element) => ({
        ...element,
        ref: this._refs.refForElement(scope, element.elementId, cursorSnapshot),
      }));
      const filtered = filterElements(elements, options?.filter);
      const paged = paginateElements(filtered, {
        maxElements: options?.maxElements,
        page: options?.page,
        cursor: options?.cursor,
        filter: options?.filter,
        defaultPageSize: this._getSettings().defaultMaxElements,
        snapshotId: cursorSnapshot,
        filtered: Boolean(options?.filter && options.filter.trim()),
        truncated: stored.truncated,
      });
      return {
        ...stored,
        elements: paged.elements,
        pageInfo: paged.pageInfo,
        leaseId: lease.leaseId,
        providerId: device.providerId,
        deviceId: device.deviceId,
        allowedActions: [...lease.allowedActions],
      };
    }

    const state = await this._readProviderState(ctx, lease, device, providerTreeOptions(options));

    const filtered = filterElements(state.elements, options?.filter);
    const { elements, pageInfo } = paginateElements(filtered, {
      maxElements: options?.maxElements,
      page: options?.page,
      cursor: options?.cursor,
      filter: options?.filter,
      defaultPageSize: this._getSettings().defaultMaxElements,
      snapshotId: state.snapshotId,
      filtered: Boolean(options?.filter && options.filter.trim()),
      truncated: state.truncated,
    });

    return {
      ...state,
      elements,
      pageInfo,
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

    this._syncRefTtl();

    // Retained ref resolution (A3). A ref may also arrive in elementId for
    // callers written before the separate field existed.
    const refToken =
      action.ref ??
      (action.elementId && isElementRef(action.elementId) ? action.elementId : undefined);
    let refEntry: RefEntry | undefined;
    let actionForProvider: Action = action;
    if (refToken) {
      refEntry = this._refs.resolve(this._refScope(lease), refToken);
      if (refEntry) {
        actionForProvider = {
          ...action,
          ref: refToken,
          elementId: refEntry.elementId,
          snapshotId: action.snapshotId ?? refEntry.snapshotId,
        };
      }
    }

    // Validate snapshot if one was referenced. A ref may name an older
    // snapshot than the lease's last one (an action refreshed the tree in
    // between); validating it would throw STALE_SNAPSHOT before the locator
    // can rebind, so that case resolves against the current tree instead.
    let validatedSnapshot: (AppState & { snapshotId: string }) | null = null;
    const refSnapshotStale =
      refEntry !== undefined &&
      actionForProvider.snapshotId !== undefined &&
      actionForProvider.snapshotId !== lease.lastSnapshotId;
    if (actionForProvider.snapshotId && !refSnapshotStale) {
      validatedSnapshot = this._leases.validateSnapshot(
        ctx,
        lease.leaseId,
        actionForProvider.snapshotId,
      );
    }

    const provider = device.provider;

    // Capability check
    this._assertCapability(provider.capabilities, actionForProvider);

    // Element lookup
    if (actionForProvider.elementId) {
      let snap: (AppState & { snapshotId: string }) | null =
        validatedSnapshot ??
        (lease.lastSnapshotId
          ? this._leases.validateSnapshot(ctx, lease.leaseId, lease.lastSnapshotId)
          : null);

      // No snapshot at all yet: a ref still lets us read the live tree.
      if (!snap && refEntry) {
        snap = await this._readProviderState(ctx, lease, device, { screenshot: false });
      }

      if (!snap) {
        throw computerUseError('STALE_SNAPSHOT', COMPUTER_USE_ERRORS.STALE_SNAPSHOT, {
          leaseId: lease.leaseId,
          elementId: actionForProvider.elementId,
        });
      }

      let element: UIElement | null;
      if (refEntry) {
        element =
          matchElementByLocator(refEntry, snap.elements) ??
          snap.elements.find((e) => e.elementId === refEntry!.elementId) ??
          null;
        if (!element) {
          // Live re-read by locator before giving up: the tree may have
          // refreshed under the ref without a new snapshot on this lease.
          const fresh = await this._readProviderState(ctx, lease, device, {
            screenshot: false,
          });
          element =
            matchElementByLocator(refEntry, fresh.elements) ??
            fresh.elements.find((e) => e.elementId === refEntry!.elementId) ??
            null;
          if (element) snap = fresh;
        }
        // Bind the action to the snapshot the element was actually found in,
        // so preflight and witness read the same tree.
        if (element) {
          validatedSnapshot = snap;
          actionForProvider = { ...actionForProvider, snapshotId: snap.snapshotId };
        }
        if (!element) {
          throw computerUseError('TARGET_NOT_FOUND', COMPUTER_USE_ERRORS.TARGET_NOT_FOUND, {
            ref: refToken,
            elementId: refEntry.elementId,
            retryable: true,
            suggestion:
              'The element behind this ref is gone. Re-read the screen (view_screen) and retry with a fresh ref.',
          });
        }
      } else {
        // 回退匹配:模型常把 view_screen 显示格式 "#<id>: <role> \"<label>\""
        // 中的 "#<id>" 或 label 直接当 element_id 传回。精确匹配失败时:
        // ① 剥离 "#" 前缀后按 elementId 匹配
        // ② 再按 label 精确匹配
        element = snap.elements.find((e) => e.elementId === actionForProvider.elementId) ?? null;
        if (!element && actionForProvider.elementId.startsWith('#')) {
          const stripped = actionForProvider.elementId.slice(1);
          element = snap.elements.find((e) => e.elementId === stripped) ?? null;
        }
        if (!element) {
          element = snap.elements.find((e) => e.label === actionForProvider.elementId) ?? null;
        }
      }
      if (!element) {
        throw computerUseError('TARGET_NOT_FOUND', COMPUTER_USE_ERRORS.TARGET_NOT_FOUND, {
          elementId: actionForProvider.elementId,
          retryable: true,
          suggestion: 'Re-read the screen (view_screen) and retry with a current element id.',
        });
      }
      actionForProvider = { ...actionForProvider, snapshotElement: element };
    }

    // Per-device user-activity guard settings ride on the action: one provider
    // instance is shared by every device on its transport, so the values cannot
    // live there. Precedence: device > global default (provider option) > script.
    actionForProvider = {
      ...actionForProvider,
      ...(device.userActiveWaitMs !== undefined
        ? { userActiveWaitMs: device.userActiveWaitMs }
        : {}),
      ...(device.userActiveMs !== undefined ? { userActiveMs: device.userActiveMs } : {}),
    };

    // Declared effects (A1/A2): provider first, shared table as fallback.
    const declaredEffects: ActionEffect[] =
      provider.declareEffects?.(actionForProvider) ??
      declareActionEffects({
        platform: provider.capabilities.platform,
        actionType: actionForProvider.type,
        hasElement: actionForProvider.snapshotElement !== undefined,
        hasCoordinates: actionForProvider.x !== undefined && actionForProvider.y !== undefined,
      });
    actionForProvider = { ...actionForProvider, effects: declaredEffects };

    const actionStart = Date.now();

    // Live actionability preflight (A4). Lease/snapshot validity was already
    // checked above; this rejects disabled, unsized, offscreen or unsupported
    // targets with a structured, retryable outcome.
    const preflight = preflightAction({
      action: actionForProvider,
      element: actionForProvider.snapshotElement ?? null,
      display: validatedSnapshot?.display,
      allowOffscreen: actionForProvider.allowOffscreen,
    });
    if (!preflight.ok) {
      const elapsed = Date.now() - actionStart;
      this._logger?.info(
        {
          leaseId: lease.leaseId,
          actionType: action.type,
          code: preflight.code,
          effects: declaredEffects,
          durationMs: elapsed,
          platformCalls: 0,
        },
        'Computer Use action rejected by preflight',
      );
      return {
        ok: false,
        action: action.type,
        error: `${preflight.code}: ${preflight.error}`,
        retryable: preflight.retryable,
        suggestion: preflight.suggestion,
        effects: declaredEffects,
        durationMs: elapsed,
        platformCalls: 0,
      };
    }

    // Witness pre-state (A5) from the snapshot already in hand - no extra read.
    const witnessEnabled = this._getSettings().witnessEnabled;
    const witnessBefore =
      witnessEnabled && validatedSnapshot
        ? captureWitness(validatedSnapshot, actionForProvider.snapshotElement)
        : undefined;

    this._logger?.debug(
      {
        leaseId: lease.leaseId,
        deviceId: device.deviceId,
        providerId: device.providerId,
        actionType: action.type,
        effects: declaredEffects,
      },
      'Computer Use calling provider.performAction',
    );
    let result = await provider.performAction(ctx, lease, actionForProvider);
    let platformCalls = result.platformCalls ?? 1;

    // Witness post-state: only when the provider did not already prove the
    // change, so a platform helper's own readback is never replaced by a
    // weaker generic diff.
    if (
      witnessEnabled &&
      result.ok &&
      witnessBefore &&
      actionForProvider.type !== 'stop' &&
      result.verified === undefined &&
      result.observedChanges === undefined
    ) {
      try {
        // Witness only needs the tree: skip screenshot capture/base64. The
        // read must bypass the provider cache, or pre/post witnesses would be
        // served the same tree and could never detect a change.
        const after = await this._readProviderState(ctx, lease, device, {
          screenshot: false,
          fresh: true,
        });
        platformCalls += 1;
        const target = actionForProvider.snapshotElement;
        const afterElement = target
          ? (matchElementByLocator(
              {
                locator: target.locator,
                elementId: target.elementId,
                role: target.role,
                name: target.label,
                value: target.value,
              },
              after.elements,
            ) ?? after.elements.find((e) => e.elementId === target.elementId))
          : undefined;
        result = applyWitnessToResult(
          result,
          actionForProvider,
          witnessBefore,
          captureWitness(after, afterElement),
        );
      } catch (err) {
        // A failed readback must not turn a successful action into a failure.
        this._logger?.debug({ err, leaseId: lease.leaseId }, 'Witness readback failed');
      }
    }

    // Measured after the witness readback so latency telemetry is truthful.
    const durationMs = Date.now() - actionStart;

    const effects = reconcileActionEffects(declaredEffects, {
      mechanism: result.mechanism,
      focusStolen: result.focusStolen,
      foregroundRestored: result.foregroundRestored,
    });
    result = {
      ...result,
      effects: result.effects ?? effects,
      durationMs: result.durationMs ?? durationMs,
      platformCalls: result.platformCalls ?? platformCalls,
    };

    this._logger?.info(
      {
        leaseId: lease.leaseId,
        deviceId: device.deviceId,
        providerId: device.providerId,
        actionType: action.type,
        ok: result.ok,
        mechanism: result.mechanism,
        effects: result.effects,
        focusStolen: result.focusStolen,
        verified: result.verified,
        durationMs: result.durationMs,
        platformCalls: result.platformCalls,
      },
      'Computer Use action summary',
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

    this._refs.releaseLease(this._refScope(lease));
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

    this._refs.releaseLease(this._refScope(lease));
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
        this._refs.releaseLease(this._refScope(lease));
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
