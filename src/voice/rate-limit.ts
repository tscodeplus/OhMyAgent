/**
 * In-memory admission limits for `/ws/voice` upgrades:
 * - per-IP connection-attempt window (cheap rejection before auth/DB work);
 * - per-IP call-start window (accepted calls only);
 * - process-wide concurrent active-call cap.
 */

import type { VoiceRateLimitConfig } from './config.js';

interface WindowEntry {
  timestamps: number[];
}

export interface RateLimitDenied {
  allowed: false;
  reason: 'attempts_per_ip' | 'calls_per_ip' | 'max_concurrent_calls';
  retryAfterSec: number;
}

export type RateLimitDecision = { allowed: true } | RateLimitDenied;

const MAX_IPS = 4096;

function prune(timestamps: number[], now: number, windowMs: number): void {
  const cutoff = now - windowMs;
  while (timestamps.length > 0 && timestamps[0]! <= cutoff) timestamps.shift();
}

export class VoiceRateLimiter {
  private attempts = new Map<string, WindowEntry>();
  private calls = new Map<string, WindowEntry>();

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
      if (map.size >= MAX_IPS) {
        // Drop the oldest insertion to keep memory bounded under spoofed IPs.
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      entry = { timestamps: [] };
      map.set(ip, entry);
    }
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
      if (this.calls.size >= MAX_IPS) {
        const oldest = this.calls.keys().next().value;
        if (oldest !== undefined) this.calls.delete(oldest);
      }
      entry = { timestamps: [] };
      this.calls.set(ip, entry);
    }
    prune(entry.timestamps, now, windowMs);
    entry.timestamps.push(now);
  }

  reset(): void {
    this.attempts.clear();
    this.calls.clear();
  }
}

/** Normalize socket addresses (IPv4-mapped IPv6, loopback). */
export function normalizeClientIp(address: string | undefined): string {
  const raw = (address ?? '').trim();
  if (!raw) return 'unknown';
  if (raw.startsWith('::ffff:')) return raw.slice(7);
  if (raw === '::1') return '127.0.0.1';
  return raw;
}
