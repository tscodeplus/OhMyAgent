import type { FooterConfig, Usage } from '../app/types.js';
import { i18n } from '../i18n/index.js';
import { REASONING_LEVELS } from '../agent/reasoning-levels.js';

export function computeCacheHitRate(
  usage: Pick<Usage, 'input' | 'cacheRead' | 'cacheWrite'>,
): number | undefined {
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  // Show cache hit rate even when cacheRead is 0, so users see consistent
  // footer behavior across providers that do/don't support prompt caching.
  if (promptTokens <= 0) return undefined;
  return (usage.cacheRead || 0) / promptTokens;
}

export function formatUsageSummary(usage?: Usage, footerConfig?: FooterConfig): string | undefined {
  if (!usage) return undefined;

  const parts: string[] = [];

  if (footerConfig?.showUsage ?? false) {
    const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
    parts.push(`↓ ${inputTokens} ↑ ${usage.output}`);
  }

  const hitRate = computeCacheHitRate(usage);
  if ((footerConfig?.showCacheHitRate ?? false) && hitRate !== undefined) {
    parts.push(i18n.t('messages:footer.cacheHit', { percent: (hitRate * 100).toFixed(1) }));
  }

  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/**
 * Reasoning strength as a footer part: `自动→高`, `高`, or `关闭`.
 *
 * `auto` is a policy the gateway resolves per turn, so showing `自动` alone
 * would only echo the user's choice — the resolved level is the information.
 * The two are composed while they differ; a model that decides its own
 * strength on the wire reports `auto` as its level, and then the composite
 * collapses to the plain `自动` label instead of `自动→自动`.
 *
 * `off` is rendered rather than omitted: it is the only place an operator can
 * confirm that a reasoning-capable model really did not think on this turn.
 */
export function formatReasoningStrength(
  strength: { policy: string; level: string } | undefined,
  footerConfig?: FooterConfig,
): string | undefined {
  if (!strength || !(footerConfig?.showReasoning ?? false)) return undefined;

  const level = reasoningLabel(strength.level);
  if (strength.policy !== 'auto' || strength.level === 'auto') return level;
  return `${reasoningLabel('auto')}→${level}`;
}

/** Localized label for a level, falling back to the raw value for an unknown one. */
function reasoningLabel(level: string): string {
  if (!(REASONING_LEVELS as readonly string[]).includes(level) && level !== 'auto') return level;
  const key = `messages:footer.reasoningLevels.${level}`;
  const label = i18n.t(key);
  // i18next returns the key itself when the dictionary has no entry (or the
  // fallback service is still installed) — show the raw level, not a key path.
  return label.includes('footer.reasoningLevels.') ? level : label;
}
