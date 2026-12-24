import { describe, expect, it } from 'vitest';
import { classifyStreamRetryReason } from '../../src/agent/retry-reason.js';

describe('classifyStreamRetryReason', () => {
  it('classifies upstream 429/rate-limit retries', () => {
    expect(
      classifyStreamRetryReason(
        '429: {"message":"Upstream model provider is temporarily unavailable. Please try again in a moment.","type":"rate_limit_error"}',
      ),
    ).toBe('rate_limit');
    expect(classifyStreamRetryReason('HTTP 429 Too Many Requests')).toBe('rate_limit');
  });

  it('classifies mid-stream idle timeouts', () => {
    expect(classifyStreamRetryReason('Provider stream timed out: no data for 90s')).toBe('timeout');
    expect(classifyStreamRetryReason('Request timeout after 45s')).toBe('timeout');
  });

  it('falls back to transient for other retryable errors', () => {
    expect(classifyStreamRetryReason('socket hang up')).toBe('transient');
    expect(classifyStreamRetryReason(undefined)).toBe('transient');
  });
});
