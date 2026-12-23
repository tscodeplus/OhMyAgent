import { describe, expect, it } from 'vitest';
import { normalizeClientIp, VoiceRateLimiter } from '../../src/voice/rate-limit.js';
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
});
