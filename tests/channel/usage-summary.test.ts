/**
 * Footer reasoning strength for the text channels.
 *
 * `auto` is a per-turn POLICY, not a level — the gateway resolves it before the
 * request leaves, so the footer composes the two (`auto→high`). These tests pin
 * that composition, the `off` rendering (the only place an operator can confirm
 * a reasoning model did not think) and the unknown-level fallback.
 */

import { describe, it, expect } from 'vitest';
import { formatReasoningStrength } from '../../src/channel/usage-summary';
import type { FooterConfig } from '../../src/app/types';

/** Every footer toggle off except the ones a test needs. */
function footer(overrides: Partial<FooterConfig> = {}): FooterConfig {
  return {
    showAgentName: false,
    showModel: false,
    showCompleted: false,
    showElapsed: false,
    ...overrides,
  };
}

const on = footer({ showReasoning: true });

describe('formatReasoningStrength', () => {
  it('composes policy and resolved level for an auto turn', () => {
    expect(formatReasoningStrength({ policy: 'auto', level: 'high' }, on)).toBe('auto→high');
  });

  it('collapses to a single label when the model decides its own strength', () => {
    // A model that natively accepts "auto" reports `auto` as its level; the
    // footer must not read `auto→auto`.
    expect(formatReasoningStrength({ policy: 'auto', level: 'auto' }, on)).toBe('auto');
  });

  it('shows the level alone for a pinned turn', () => {
    expect(formatReasoningStrength({ policy: 'medium', level: 'medium' }, on)).toBe('medium');
  });

  it('shows off rather than hiding it', () => {
    expect(formatReasoningStrength({ policy: 'off', level: 'off' }, on)).toBe('off');
  });

  it('renders an unknown level verbatim instead of leaking a dictionary key', () => {
    expect(formatReasoningStrength({ policy: 'auto', level: 'turbo' }, on)).toBe('auto→turbo');
  });

  it('is silent unless the footer setting is on', () => {
    expect(formatReasoningStrength({ policy: 'auto', level: 'high' }, footer())).toBeUndefined();
    expect(
      formatReasoningStrength({ policy: 'auto', level: 'high' }, footer({ showReasoning: false })),
    ).toBeUndefined();
    expect(formatReasoningStrength(undefined, on)).toBeUndefined();
  });
});
