import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHILD_TIMEOUT_MS,
  formatTimeoutLabel,
  resolveChildTimeoutMs,
} from '../../src/shared/child-timeout.js';

describe('resolveChildTimeoutMs', () => {
  it('falls back to the configured default when timeoutSec is omitted', () => {
    expect(resolveChildTimeoutMs(undefined, 120_000)).toBe(120_000);
    expect(resolveChildTimeoutMs(null, undefined)).toBe(DEFAULT_CHILD_TIMEOUT_MS);
  });

  it('falls back to the default for unusable values instead of failing', () => {
    expect(resolveChildTimeoutMs(Number.NaN, 60_000)).toBe(60_000);
    expect(resolveChildTimeoutMs(Number.POSITIVE_INFINITY, 60_000)).toBe(60_000);
    expect(resolveChildTimeoutMs(-5, 60_000)).toBe(60_000);
    expect(resolveChildTimeoutMs('not-a-number', 60_000)).toBe(60_000);
  });

  it('converts a per-call override from seconds', () => {
    expect(resolveChildTimeoutMs(900, 300_000)).toBe(900_000);
    expect(resolveChildTimeoutMs(0.5, 300_000)).toBe(500);
    // Numeric strings arrive from lenient tool-call arguments.
    expect(resolveChildTimeoutMs('120', 300_000)).toBe(120_000);
  });

  it('treats 0 as "no cap"', () => {
    expect(resolveChildTimeoutMs(0, 300_000)).toBe(0);
  });

  it('clamps to the setTimeout ceiling so a huge cap does not fire instantly', () => {
    // 2^31-1 ms is the largest delay Node honours; larger values fire at once.
    expect(resolveChildTimeoutMs(9_999_999_999, 300_000)).toBe(2_147_483_647);
  });

  it('lets the per-call value win over the configured default', () => {
    expect(resolveChildTimeoutMs(600, 300_000)).not.toBe(300_000);
  });
});

describe('formatTimeoutLabel', () => {
  it('renders seconds, or "unlimited" when the cap is disabled', () => {
    expect(formatTimeoutLabel(300_000)).toBe('300s');
    expect(formatTimeoutLabel(0)).toBe('unlimited');
  });
});
