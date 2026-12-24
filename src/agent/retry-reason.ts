/**
 * Classify why a model stream is being retried.
 *
 * Retry events carry the raw provider error only at the server boundary (it is
 * deliberately not forwarded to UIs verbatim). The voice filler uses this
 * classification to avoid telling the user "that stalled" for a fast upstream
 * 429 that is retried after a short backoff, while still announcing real
 * mid-stream timeouts and fallbacks.
 */
export type StreamRetryReason = 'timeout' | 'rate_limit' | 'transient';

export function classifyStreamRetryReason(errorMessage?: string): StreamRetryReason {
  const text = (errorMessage ?? '').toLowerCase();
  if (
    /provider stream timed out|no data for \d+s|\btimed out\b|timeout|etimedout|request timeout/.test(
      text,
    )
  ) {
    return 'timeout';
  }
  if (/\b429\b|rate[_ -]?limit|too many requests|temporarily unavailable|server_busy/.test(text)) {
    return 'rate_limit';
  }
  return 'transient';
}
