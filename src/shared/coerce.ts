/**
 * Text coercion for values whose static type is `unknown`.
 *
 * `String(x)` on an object yields `[object Object]` and on an array the
 * comma-joined elements. In a log line, an audit row or a config read that is
 * never a diagnostic: it silently turns a shape mismatch into a string nobody
 * can parse, and `[object Object]` in a stored audit row is indistinguishable
 * from a real value called that.
 *
 * These helpers accept only what can be read as text and fall back otherwise,
 * so a malformed config value or an unexpected event shape degrades to the
 * caller's fallback instead of an inert string.
 */

/** A string, number, boolean or bigint as text; anything else falls back. */
export function asText(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return fallback;
}

/**
 * A string property of an unknown record — `fieldText(msg, 'type')` instead of
 * `String(msg.type)`.
 */
export function fieldText(value: unknown, key: string, fallback = ''): string {
  if (!value || typeof value !== 'object') return fallback;
  return asText((value as Record<string, unknown>)[key], fallback);
}
