import { describe, expect, it } from 'vitest';
import {
  isTrustedProxyPeer,
  normalizeClientIp,
  resolveClientIp,
  VoiceRateLimiter,
} from '../../src/voice/rate-limit.js';
import type { VoiceRateLimitConfig } from '../../src/voice/config.js';

const config: VoiceRateLimitConfig = {
  maxConcurrentCalls: 2,
  maxAttemptsPerIp: 3,
  attemptWindowSec: 60,
  maxCallsPerIp: 2,
  callWindowSec: 60,
};

describe('VoiceRateLimiter', () => {
  it('limits connection attempts per IP within the sliding window', () => {
    const limiter = new VoiceRateLimiter();
    const now = 100_000;
    expect(limiter.consumeAttempt('1.2.3.4', config, now).allowed).toBe(true);
    expect(limiter.consumeAttempt('1.2.3.4', config, now + 1).allowed).toBe(true);
    expect(limiter.consumeAttempt('1.2.3.4', config, now + 2).allowed).toBe(true);
    const denied = limiter.consumeAttempt('1.2.3.4', config, now + 3);
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) expect(denied.reason).toBe('attempts_per_ip');
    expect(limiter.consumeAttempt('5.6.7.8', config, now + 3).allowed).toBe(true);
    expect(limiter.consumeAttempt('1.2.3.4', config, now + 61_000).allowed).toBe(true);
  });

  it('limits accepted calls per IP and global concurrency', () => {
    const limiter = new VoiceRateLimiter();
    const now = 200_000;
    expect(limiter.allowCall('ip', config, 0, now).allowed).toBe(true);
    limiter.recordCall('ip', config, now);
    expect(limiter.allowCall('ip', config, 1, now + 1).allowed).toBe(true);
    limiter.recordCall('ip', config, now + 1);
    const ipDenied = limiter.allowCall('ip', config, 1, now + 2);
    expect(ipDenied.allowed).toBe(false);
    if (!ipDenied.allowed) expect(ipDenied.reason).toBe('calls_per_ip');
    const capacity = limiter.allowCall('other', config, 2, now + 2);
    expect(capacity.allowed).toBe(false);
    if (!capacity.allowed) expect(capacity.reason).toBe('max_concurrent_calls');
  });

  it('normalizes IPv4-mapped and loopback addresses', () => {
    expect(normalizeClientIp('::ffff:192.168.1.5')).toBe('192.168.1.5');
    expect(normalizeClientIp('::1')).toBe('127.0.0.1');
    expect(normalizeClientIp(undefined)).toBe('unknown');
  });

  it('prunes expired windows before evicting entries and evicts the stalest active key', () => {
    const limiter = new VoiceRateLimiter(2);
    const cfg: VoiceRateLimitConfig = { ...config, maxAttemptsPerIp: 2, attemptWindowSec: 60 };
    const t = 1_000_000;

    // A inserts first, B second; A is used again later so B is the stalest.
    expect(limiter.consumeAttempt('A', cfg, t).allowed).toBe(true);
    expect(limiter.consumeAttempt('B', cfg, t + 1).allowed).toBe(true);
    expect(limiter.consumeAttempt('A', cfg, t + 2).allowed).toBe(true);
    // A is now at its limit for the window.
    expect(limiter.consumeAttempt('A', cfg, t + 3).allowed).toBe(false);

    // Map is full; C must evict B (least recently seen), not A (oldest inserted).
    expect(limiter.consumeAttempt('C', cfg, t + 4).allowed).toBe(true);
    // A's counter survived the churn: it is still denied, not reset by C.
    const stillDenied = limiter.consumeAttempt('A', cfg, t + 5);
    expect(stillDenied.allowed).toBe(false);
    if (!stillDenied.allowed) expect(stillDenied.reason).toBe('attempts_per_ip');
    // B was evicted, so it starts fresh (old timestamp would have denied at t+6
    // only if retained, but insertion resets its window).
    expect(limiter.consumeAttempt('B', cfg, t + 6).allowed).toBe(true);
  });

  it('prunes expired entries before evicting an active entry inserted earlier', () => {
    const limiter = new VoiceRateLimiter(2);
    const cfg: VoiceRateLimitConfig = { ...config, maxAttemptsPerIp: 1, attemptWindowSec: 60 };
    const t = 2_000_000;
    // A inserted first, B second. A's window rolls to t+61s while B's stale
    // entry at t+5s is expired by t+70s. FIFO would evict A (oldest insertion)
    // when C arrives; the limiter must prune expired B instead and keep A.
    expect(limiter.consumeAttempt('A', cfg, t).allowed).toBe(true);
    expect(limiter.consumeAttempt('B', cfg, t + 5_000).allowed).toBe(true);
    expect(limiter.consumeAttempt('A', cfg, t + 61_000).allowed).toBe(true);
    expect(limiter.consumeAttempt('C', cfg, t + 70_000).allowed).toBe(true);
    expect(limiter.consumeAttempt('A', cfg, t + 71_000).allowed).toBe(false);
    expect(limiter.consumeAttempt('B', cfg, t + 71_000).allowed).toBe(true);
  });

  it('bounds recorded call entries with the same prune-then-LRU policy', () => {
    const limiter = new VoiceRateLimiter(2);
    const cfg: VoiceRateLimitConfig = { ...config, maxCallsPerIp: 1, callWindowSec: 60 };
    const t = 3_000_000;
    limiter.recordCall('A', cfg, t);
    limiter.recordCall('B', cfg, t + 1);
    // Touch A (denied at its limit) so B becomes least recently seen; FIFO
    // would evict A (inserted first), LRU must evict B.
    expect(limiter.allowCall('A', cfg, 0, t + 2).allowed).toBe(false);
    limiter.recordCall('C', cfg, t + 3);
    expect(limiter.allowCall('A', cfg, 0, t + 4).allowed).toBe(false);
    expect(limiter.allowCall('B', cfg, 0, t + 4).allowed).toBe(true);
    expect(limiter.allowCall('C', cfg, 0, t + 4).allowed).toBe(false);
  });
});

describe('resolveClientIp (trust proxy)', () => {
  const req = (remoteAddress: string | undefined, xff?: string) => ({
    socket: { remoteAddress },
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
  });

  it('uses the socket peer for direct connections', () => {
    expect(resolveClientIp(req('192.168.1.50'))).toBe('192.168.1.50');
    expect(resolveClientIp(req('203.0.113.9'))).toBe('203.0.113.9');
  });

  it('uses X-Forwarded-For only for trusted local proxy peers', () => {
    expect(resolveClientIp(req('127.0.0.1', '203.0.113.7'))).toBe('203.0.113.7');
    expect(resolveClientIp(req('::ffff:127.0.0.1', '203.0.113.7'))).toBe('203.0.113.7');
    expect(resolveClientIp(req('::1', '203.0.113.7'))).toBe('203.0.113.7');
    // Left-most valid entry matches Fastify's trustProxy:true semantics.
    expect(resolveClientIp(req('127.0.0.1', 'malformed, 203.0.113.7'))).toBe('203.0.113.7');
    expect(resolveClientIp(req('127.0.0.1', '198.51.100.2, 203.0.113.7'))).toBe('198.51.100.2');
    // IPv4-mapped IPv6 forwarded entries normalize as well.
    expect(resolveClientIp(req('127.0.0.1', '::ffff:203.0.113.7'))).toBe('203.0.113.7');
  });

  it('ignores spoofed X-Forwarded-For from direct public peers and when trustProxy is off', () => {
    expect(resolveClientIp(req('203.0.113.9', '1.2.3.4'))).toBe('203.0.113.9');
    expect(resolveClientIp(req('127.0.0.1', '203.0.113.7'), { trustProxy: false })).toBe(
      '127.0.0.1',
    );
    // Malformed/garbage forwarded values fall back to the peer.
    expect(resolveClientIp(req('127.0.0.1', 'not-an-ip'))).toBe('127.0.0.1');
  });

  it('classifies trusted proxy peers without trusting public addresses', () => {
    expect(isTrustedProxyPeer('127.0.0.1')).toBe(true);
    expect(isTrustedProxyPeer('127.0.0.2')).toBe(true);
    // Tailnet/LAN peers connect directly, not as local proxies, and must not
    // be allowed to pick their own rate-limit bucket.
    expect(isTrustedProxyPeer('100.64.1.2')).toBe(false);
    expect(isTrustedProxyPeer('192.168.1.1')).toBe(false);
    expect(isTrustedProxyPeer('10.0.0.2')).toBe(false);
    expect(isTrustedProxyPeer('203.0.113.9')).toBe(false);
    expect(isTrustedProxyPeer('unknown')).toBe(false);
  });
});
