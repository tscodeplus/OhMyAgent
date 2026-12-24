/**
 * In-memory admission limits for `/ws/voice` upgrades:
 * - per-IP connection-attempt window (cheap rejection before auth/DB work);
 * - per-IP call-start window (accepted calls only);
 * - process-wide concurrent active-call cap.
 */

import { isIP } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import type { VoiceRateLimitConfig } from './config.js';

interface WindowEntry {
  timestamps: number[];
  /** Last time this key was observed (allowed or denied), for LRU eviction. */
  lastSeen: number;
}

export interface RateLimitDenied {
  allowed: false;
  reason: 'attempts_per_ip' | 'calls_per_ip' | 'max_concurrent_calls';
  retryAfterSec: number;
}

export type RateLimitDecision = { allowed: true } | RateLimitDenied;

/** Upper bound on tracked keys per map; kept bounded under spoofed/IP churn. */
export const MAX_RATE_LIMIT_IPS = 4096;

function prune(timestamps: number[], now: number, windowMs: number): void {
  const cutoff = now - windowMs;
  while (timestamps.length > 0 && timestamps[0]! <= cutoff) timestamps.shift();
}

export class VoiceRateLimiter {
  private attempts = new Map<string, WindowEntry>();
  private calls = new Map<string, WindowEntry>();

  constructor(private readonly maxIps: number = MAX_RATE_LIMIT_IPS) {
    if (!Number.isFinite(maxIps) || maxIps < 1) {
      throw new RangeError('VoiceRateLimiter maxIps must be a positive number');
    }
  }

  /**
   * Drop entries whose window has fully drained before considering eviction:
   * old churn should free its slots instead of pushing out active clients.
   */
  private pruneExpiredEntries(map: Map<string, WindowEntry>, now: number, windowMs: number): void {
    const cutoff = now - windowMs;
    for (const [ip, entry] of map) {
      const newest = entry.timestamps[entry.timestamps.length - 1];
      if (newest === undefined || newest <= cutoff) map.delete(ip);
    }
  }

  /** Make room for a new key: prune expired windows, then evict the stalest. */
  private ensureCapacity(map: Map<string, WindowEntry>, now: number, windowMs: number): void {
    if (map.size < this.maxIps) return;
    this.pruneExpiredEntries(map, now, windowMs);
    while (map.size >= this.maxIps) {
      let stalestIp: string | undefined;
      let stalestSeen = Number.POSITIVE_INFINITY;
      for (const [ip, entry] of map) {
        if (entry.lastSeen < stalestSeen) {
          stalestSeen = entry.lastSeen;
          stalestIp = ip;
        }
      }
      if (stalestIp === undefined) break;
      map.delete(stalestIp);
    }
  }

  private consume(
    map: Map<string, WindowEntry>,
    ip: string,
    limit: number,
    windowSec: number,
    now: number,
    reason: 'attempts_per_ip' | 'calls_per_ip',
  ): RateLimitDecision {
    const windowMs = Math.max(1, windowSec) * 1000;
    let entry = map.get(ip);
    if (!entry) {
      this.ensureCapacity(map, now, windowMs);
      entry = { timestamps: [], lastSeen: now };
      map.set(ip, entry);
    }
    entry.lastSeen = now;
    prune(entry.timestamps, now, windowMs);
    if (entry.timestamps.length >= Math.max(1, limit)) {
      const oldest = entry.timestamps[0] ?? now;
      return {
        allowed: false,
        reason,
        retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
      };
    }
    entry.timestamps.push(now);
    return { allowed: true };
  }

  /** Count and check one /ws/voice connection attempt for `ip`. */
  consumeAttempt(ip: string, config: VoiceRateLimitConfig, now = Date.now()): RateLimitDecision {
    return this.consume(
      this.attempts,
      ip,
      config.maxAttemptsPerIp,
      config.attemptWindowSec,
      now,
      'attempts_per_ip',
    );
  }

  /** Check per-IP accepted-call window and global concurrency before openCall. */
  allowCall(
    ip: string,
    config: VoiceRateLimitConfig,
    activeCalls: number,
    now = Date.now(),
  ): RateLimitDecision {
    if (activeCalls >= config.maxConcurrentCalls) {
      return { allowed: false, reason: 'max_concurrent_calls', retryAfterSec: 5 };
    }
    const windowMs = Math.max(1, config.callWindowSec) * 1000;
    const entry = this.calls.get(ip);
    if (entry) entry.lastSeen = now;
    const timestamps = entry?.timestamps ?? [];
    prune(timestamps, now, windowMs);
    if (timestamps.length >= Math.max(1, config.maxCallsPerIp)) {
      const oldest = timestamps[0] ?? now;
      return {
        allowed: false,
        reason: 'calls_per_ip',
        retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
      };
    }
    return { allowed: true };
  }

  /** Record an accepted call (called only once openCall succeeded). */
  recordCall(ip: string, config: VoiceRateLimitConfig, now = Date.now()): void {
    const windowMs = Math.max(1, config.callWindowSec) * 1000;
    let entry = this.calls.get(ip);
    if (!entry) {
      this.ensureCapacity(this.calls, now, windowMs);
      entry = { timestamps: [], lastSeen: now };
      this.calls.set(ip, entry);
    }
    entry.lastSeen = now;
    prune(entry.timestamps, now, windowMs);
    entry.timestamps.push(now);
  }

  reset(): void {
    this.attempts.clear();
    this.calls.clear();
  }
}

const IPV4_MAPPED_PREFIX = '::ffff:';

/** Normalize socket addresses (IPv4-mapped IPv6, loopback). */
export function normalizeClientIp(address: string | undefined): string {
  const raw = (address ?? '').trim();
  if (!raw) return 'unknown';
  if (raw.toLowerCase().startsWith(IPV4_MAPPED_PREFIX)) return raw.slice(7);
  if (raw === '::1' || raw === '0:0:0:0:0:0:0:1') return '127.0.0.1';
  return raw;
}

function ipv4Octets(ip: string): number[] | undefined {
  if (isIP(ip) !== 4) return undefined;
  const parts = ip.split('.').map((part) => Number.parseInt(part, 10));
  return parts.length === 4 && parts.every((n) => Number.isFinite(n)) ? parts : undefined;
}

/**
 * Whether the socket peer may legitimately be a local reverse proxy (Tailscale
 * serve, Cloudflare Tunnel/cloudflared, a local nginx) that appends the real
 * client to X-Forwarded-For. The documented deployments run the proxy process
 * on the same device, so only loopback peers are trusted. Direct clients —
 * public, tailnet or LAN — are not proxies and must not be able to choose
 * their own rate-limit bucket by spoofing the header.
 */
export function isTrustedProxyPeer(ip: string): boolean {
  const octets = ipv4Octets(ip);
  if (octets) return octets[0] === 127;
  const lower = ip.toLowerCase();
  return lower === '::1' || lower === '0:0:0:0:0:0:0:1';
}

/** Parse X-Forwarded-For, keeping only well-formed IP literals. */
function forwardedForCandidates(header: string | string[] | undefined): string[] {
  if (header === undefined) return [];
  const raw = Array.isArray(header) ? header.join(',') : header;
  const candidates: string[] = [];
  for (const part of raw.split(',')) {
    const normalized = normalizeClientIp(part);
    if (normalized === 'unknown') continue;
    if (isIP(normalized) === 0) continue;
    candidates.push(normalized);
  }
  return candidates;
}

/**
 * Resolve the client IP used for voice admission limits.
 *
 * Mirrors the Fastify server's trust-proxy semantics (`trustProxy: true` in
 * `extensions/channel-feishu/feishu-server.ts`: the left-most valid
 * X-Forwarded-For entry is the client), with the additional guard that the
 * header is only honoured when the socket peer is a trusted local reverse
 * proxy (loopback).
 */
export function resolveClientIp(
  request: {
    socket?: { remoteAddress?: string | null } | null;
    headers?: IncomingHttpHeaders;
  },
  options: { trustProxy?: boolean } = {},
): string {
  const peer = normalizeClientIp(request.socket?.remoteAddress ?? undefined);
  if (options.trustProxy === false) return peer;
  if (peer === 'unknown' || !isTrustedProxyPeer(peer)) return peer;
  const forwarded = forwardedForCandidates(request.headers?.['x-forwarded-for']);
  return forwarded[0] ?? peer;
}
