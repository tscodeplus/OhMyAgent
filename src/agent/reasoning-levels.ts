/**
 * Canonical thinking-level vocabulary.
 *
 * Shared by config validation, the model resolver, the reasoning policy and the
 * WebUI request guards so a new level cannot be added to one of them and be
 * silently dropped by another.
 *
 * `auto` is a *policy*, not a thinking level. It is valid configuration input,
 * and reasoning-policy.ts turns it into a concrete level per turn. It must
 * never be handed to pi-mono's `clampThinkingLevel`, which treats an unknown
 * level as "nothing is supported" and falls back to "off".
 */

export const REASONING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

/** Everything an operator may configure: the concrete levels plus `auto`. */
export const THINKING_POLICIES = [...REASONING_LEVELS, 'auto'] as const;

export type ThinkingPolicy = (typeof THINKING_POLICIES)[number];

const REASONING_LEVEL_SET: ReadonlySet<string> = new Set(REASONING_LEVELS);
const THINKING_POLICY_SET: ReadonlySet<string> = new Set(THINKING_POLICIES);

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return typeof value === 'string' && REASONING_LEVEL_SET.has(value);
}

export function isThinkingPolicy(value: unknown): value is ThinkingPolicy {
  return typeof value === 'string' && THINKING_POLICY_SET.has(value);
}
