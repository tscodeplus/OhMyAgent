// src/computer-use/ref-store.ts
//
// Retained element references (A3).
//
// A snapshot element id is a DFS index (`win-{hwnd}:{gen}:{index}`) that dies
// with the next tree walk. A ref is a lease-scoped token (`@<snapshotId>:eN`)
// that carries the element's multi-evidence locator, so a later tree refresh
// can rebind it to the same control instead of a full rescan.
//
// Refs are scoped to lease + session + agent + device. A ref minted in one
// lease (or on one machine) is rejected in another, which keeps a token from
// being replayed across sessions.

import type { ElementLocator, UIElement } from './types.js';
import { computerUseError } from './errors.js';

export const REF_TTL_MS = 15 * 60 * 1000;

/** Identity of the caller a ref belongs to. */
export interface RefScope {
  sessionPath?: string;
  agentId?: string;
  leaseId: string;
  deviceId?: string;
}

export interface RefEntry {
  ref: string;
  snapshotId: string;
  elementId: string;
  locator?: ElementLocator;
  role: string;
  name?: string;
  value?: string;
  leaseId: string;
  deviceId?: string;
  sessionPath: string;
  agentId: string;
  /** Epoch ms of the last snapshot that contained (or rebound) this element. */
  lastSeen: number;
}

export interface RefStoreOptions {
  now?: () => number;
  ttlMs?: number;
  /** Upper bound per lease; the oldest ref is evicted first. */
  maxEntriesPerLease?: number;
}

const REF_PATTERN = /^@(.+):e(\d+)$/;

/** True when `value` has the retained-ref shape (`@<snapshotId>:eN`). */
export function isElementRef(value: unknown): value is string {
  return typeof value === 'string' && REF_PATTERN.test(value);
}

function scopeKey(scope: RefScope): string {
  return [scope.sessionPath ?? '', scope.agentId ?? '', scope.leaseId, scope.deviceId ?? ''].join(
    '\u0000',
  );
}

export class ComputerRefStore {
  private readonly now: () => number;
  private ttlMs: number;
  private readonly maxEntriesPerLease: number;

  /** ref → entry (old refs stay as aliases after a rebind). */
  private readonly byRef = new Map<string, RefEntry>();
  /** lease key → refs minted for that lease (for purge/release). */
  private readonly refsByLease = new Map<string, Set<string>>();
  /** lease key → most recent snapshot id. */
  private readonly lastSnapshotByLease = new Map<string, string>();

  constructor(options?: RefStoreOptions) {
    this.now = options?.now ?? (() => Date.now());
    this.ttlMs = options?.ttlMs ?? REF_TTL_MS;
    this.maxEntriesPerLease = options?.maxEntriesPerLease ?? 5_000;
  }

  /**
   * Record a snapshot and mint a ref per element. When the lease already had a
   * snapshot, older refs are rebound to the new tree first (locator evidence,
   * not DFS index). Returns elementId → ref for the new snapshot.
   */
  registerSnapshot(
    scope: RefScope,
    snapshotId: string,
    elements: readonly UIElement[],
  ): Map<string, string> {
    const now = this.now();
    this.purgeExpired(now);
    const key = scopeKey(scope);
    const previous = this.lastSnapshotByLease.get(key);
    if (previous && previous !== snapshotId) {
      this.rebindLocked(key, snapshotId, elements, now);
    }

    const refs = new Map<string, string>();
    elements.forEach((element, index) => {
      const ref = `@${snapshotId}:e${index + 1}`;
      const entry: RefEntry = {
        ref,
        snapshotId,
        elementId: element.elementId,
        locator: element.locator,
        role: element.role,
        name: element.label,
        // Secrets are never retained in the store.
        value: element.sensitive ? undefined : element.value,
        leaseId: scope.leaseId,
        deviceId: scope.deviceId,
        sessionPath: scope.sessionPath ?? '',
        agentId: scope.agentId ?? '',
        lastSeen: now,
      };
      this.byRef.set(ref, entry);
      this.refsFor(key).add(ref);
      refs.set(element.elementId, ref);
    });

    this.lastSnapshotByLease.set(key, snapshotId);
    this.enforceCapacity(key);
    return refs;
  }

  /**
   * Resolve a retained ref. Returns `undefined` when the value is not a ref
   * (the caller then treats it as a plain elementId). Throws for a ref that is
   * unknown, expired, or belongs to another lease/session/device.
   */
  resolve(scope: RefScope, ref: string): RefEntry | undefined {
    if (!isElementRef(ref)) return undefined;
    const entry = this.byRef.get(ref);
    if (!entry) {
      throw computerUseError('REF_INVALID', `Unknown element ref ${ref}`, {
        ref,
        retryable: true,
        suggestion: 'Re-read the screen (view_screen) and use a ref from the new snapshot.',
      });
    }
    if (
      entry.leaseId !== scope.leaseId ||
      entry.sessionPath !== (scope.sessionPath ?? '') ||
      entry.agentId !== (scope.agentId ?? '') ||
      (entry.deviceId ?? '') !== (scope.deviceId ?? '')
    ) {
      throw computerUseError(
        'REF_SCOPE_MISMATCH',
        `Element ref ${ref} belongs to another lease, session or device`,
        {
          ref,
          leaseId: scope.leaseId,
          refLeaseId: entry.leaseId,
          deviceId: scope.deviceId,
          refDeviceId: entry.deviceId,
          retryable: false,
          suggestion: 'Refs are lease-scoped; take a new snapshot in this session.',
        },
      );
    }
    if (this.now() - entry.lastSeen > this.ttlMs) {
      this.removeRef(entry.ref);
      throw computerUseError('REF_EXPIRED', `Element ref ${ref} expired`, {
        ref,
        ttlMs: this.ttlMs,
        retryable: true,
        suggestion: 'Re-read the screen (view_screen) to obtain a fresh ref.',
      });
    }
    return entry;
  }

  /** Ref for an element of the current snapshot, if one was minted. */
  refForElement(scope: RefScope, elementId: string, snapshotId?: string): string | undefined {
    const key = scopeKey(scope);
    const wantedSnapshot = snapshotId ?? this.lastSnapshotByLease.get(key);
    if (!wantedSnapshot) return undefined;
    for (const ref of this.refsFor(key)) {
      const entry = this.byRef.get(ref);
      if (entry && entry.snapshotId === wantedSnapshot && entry.elementId === elementId) {
        return ref;
      }
    }
    return undefined;
  }

  /** Drop every ref of a lease (release/stop/abort). */
  releaseLease(scope: RefScope): void {
    const key = scopeKey(scope);
    for (const ref of this.refsFor(key)) this.byRef.delete(ref);
    this.refsByLease.delete(key);
    this.lastSnapshotByLease.delete(key);
  }

  /** Evict refs older than the TTL. Returns the number removed. */
  purgeExpired(now = this.now()): number {
    let removed = 0;
    for (const [ref, entry] of this.byRef) {
      if (now - entry.lastSeen > this.ttlMs) {
        this.removeRef(ref, entry);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.byRef.size;
  }

  /** Hot-reload the TTL from settings; existing entries age out on next use. */
  setTtlMs(ttlMs: number): void {
    if (Number.isFinite(ttlMs) && ttlMs > 0) this.ttlMs = ttlMs;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private refsFor(key: string): Set<string> {
    let set = this.refsByLease.get(key);
    if (!set) {
      set = new Set();
      this.refsByLease.set(key, set);
    }
    return set;
  }

  private removeRef(ref: string, entry?: RefEntry): void {
    const target = entry ?? this.byRef.get(ref);
    this.byRef.delete(ref);
    if (!target) return;
    const key = scopeKey(target);
    const set = this.refsByLease.get(key);
    set?.delete(ref);
    if (set && set.size === 0) this.refsByLease.delete(key);
  }

  private rebindLocked(
    key: string,
    snapshotId: string,
    elements: readonly UIElement[],
    now: number,
  ): void {
    for (const ref of this.refsFor(key)) {
      const entry = this.byRef.get(ref);
      if (!entry) continue;
      if (now - entry.lastSeen > this.ttlMs) {
        this.removeRef(ref, entry);
        continue;
      }
      const match = matchElementByLocator(entry, elements);
      if (!match) continue;
      entry.snapshotId = snapshotId;
      entry.elementId = match.elementId;
      if (match.locator) entry.locator = match.locator;
      entry.role = match.role;
      entry.name = match.label;
      entry.value = match.sensitive ? undefined : match.value;
      entry.lastSeen = now;
    }
  }

  private enforceCapacity(key: string): void {
    const refs = this.refsByLease.get(key);
    if (!refs || refs.size <= this.maxEntriesPerLease) return;
    const sorted = [...refs]
      .map((ref) => this.byRef.get(ref))
      .filter((entry): entry is RefEntry => entry !== undefined)
      .sort((a, b) => a.lastSeen - b.lastSeen);
    const overflow = refs.size - this.maxEntriesPerLease;
    for (let i = 0; i < overflow; i += 1) {
      const entry = sorted[i];
      if (entry) this.removeRef(entry.ref, entry);
    }
  }
}

// ---------------------------------------------------------------------------
// Locator matching
// ---------------------------------------------------------------------------

export interface LocatorEvidence {
  locator?: ElementLocator;
  elementId?: string;
  role?: string;
  name?: string;
  value?: string;
}

const MIN_MATCH_SCORE = 5;

/**
 * Best multi-evidence match for a retained entry in a fresh element list.
 * automationId/nativeId/indexPath are strong identity; role+name+value is the
 * weakest acceptable bundle. A lone role match (score 2) never matches.
 */
export function matchElementByLocator(
  target: LocatorEvidence,
  elements: readonly UIElement[],
): UIElement | undefined {
  let best: UIElement | undefined;
  let bestScore = 0;
  let bestStrong = false;
  let ties = 0;

  for (const element of elements) {
    const score = locatorMatchScore(target, element);
    if (score > bestScore) {
      best = element;
      bestScore = score;
      bestStrong = hasStrongEvidence(target, element);
      ties = 1;
    } else if (score === bestScore && score > 0) {
      ties += 1;
      // A tie that includes a strong identity is still ambiguous unless
      // exactly one candidate carries that identity.
      if (hasStrongEvidence(target, element)) bestStrong = false;
    }
  }

  if (bestScore < MIN_MATCH_SCORE) return undefined;
  if (ties > 1 && !bestStrong) return undefined;
  return best;
}

/**
 * True when the candidate matches on identity evidence (automationId,
 * nativeId or indexPath) rather than role/name/value alone.
 */
function hasStrongEvidence(target: LocatorEvidence, element: UIElement): boolean {
  const wanted = target.locator;
  const have = element.locator;
  if (wanted?.automationId && have?.automationId === wanted.automationId) return true;
  if (
    wanted?.nativeId !== undefined &&
    have?.nativeId !== undefined &&
    have.nativeId === wanted.nativeId
  ) {
    return true;
  }
  if (wanted?.indexPath && have?.indexPath && sameNumberPath(wanted.indexPath, have.indexPath)) {
    return true;
  }
  return false;
}

export function locatorMatchScore(target: LocatorEvidence, element: UIElement): number {
  const wanted = target.locator;
  const have = element.locator;
  let score = 0;

  if (wanted?.automationId && have?.automationId === wanted.automationId) score += 10;
  if (
    wanted?.nativeId !== undefined &&
    have?.nativeId !== undefined &&
    have.nativeId === wanted.nativeId
  ) {
    score += 8;
  }
  if (wanted?.indexPath && have?.indexPath) {
    if (sameNumberPath(wanted.indexPath, have.indexPath)) score += 6;
  }
  const wantedRole = wanted?.role ?? target.role;
  const wantedName = wanted?.name ?? target.name;
  const wantedValue = wanted?.value ?? target.value;
  if (wantedRole && element.role === wantedRole) score += 2;
  if (wantedName && element.label === wantedName) score += 3;
  // A secret value is never evidence (and must not be compared/echoed).
  if (wantedValue !== undefined && element.sensitive !== true && element.value === wantedValue) {
    score += 1;
  }

  // A plain elementId is only a tie-breaker: it is a DFS index and may name a
  // different control after a refresh.
  if (target.elementId && element.elementId === target.elementId) score += 1;

  return score;
}

function sameNumberPath(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
