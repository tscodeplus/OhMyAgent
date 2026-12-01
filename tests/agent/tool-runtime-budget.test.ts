import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TOOL_RUNTIME_MS,
  toolSilenceWindowMs,
  type RuntimeBudgetedTool,
} from '../../src/tools/platform/tool-runtime-budget.js';

const BASE = 300_000;
const GRACE = 10_000;

describe('toolSilenceWindowMs', () => {
  it('uses the declared fixed budget plus the settle grace', () => {
    const tools: RuntimeBudgetedTool[] = [{ name: 'shell', runtimeBudgetMs: 900_000 }];
    expect(toolSilenceWindowMs(tools, 'shell', {}, BASE, GRACE)).toBe(910_000);
  });

  it('derives the budget from the invocation arguments', () => {
    const tools: RuntimeBudgetedTool[] = [
      {
        name: 'spawn_agent',
        runtimeBudgetMs: (args) =>
          (args as { timeoutSec?: number })?.timeoutSec
            ? (args as { timeoutSec: number }).timeoutSec * 1000
            : undefined,
      },
    ];
    expect(toolSilenceWindowMs(tools, 'spawn_agent', { timeoutSec: 1800 }, BASE, GRACE)).toBe(
      1_810_000,
    );
    // No argument → the undeclared fallback.
    expect(toolSilenceWindowMs(tools, 'spawn_agent', {}, BASE, GRACE)).toBe(
      DEFAULT_TOOL_RUNTIME_MS + GRACE,
    );
  });

  it('never shrinks below the base window for a short budget', () => {
    const tools: RuntimeBudgetedTool[] = [{ name: 'web_fetch', runtimeBudgetMs: 35_000 }];
    expect(toolSilenceWindowMs(tools, 'web_fetch', {}, BASE, GRACE)).toBe(BASE);
  });

  it('falls back to the default budget for undeclared and unknown tools', () => {
    const tools: RuntimeBudgetedTool[] = [{ name: 'shell' }];
    expect(toolSilenceWindowMs(tools, 'shell', {}, BASE, GRACE)).toBe(
      DEFAULT_TOOL_RUNTIME_MS + GRACE,
    );
    expect(toolSilenceWindowMs(tools, 'not_in_surface', {}, BASE, GRACE)).toBe(
      DEFAULT_TOOL_RUNTIME_MS + GRACE,
    );
    expect(toolSilenceWindowMs(undefined, 'shell', {}, BASE, GRACE)).toBe(
      DEFAULT_TOOL_RUNTIME_MS + GRACE,
    );
  });

  it('ignores unusable declarations instead of producing a broken timer', () => {
    const tools: RuntimeBudgetedTool[] = [
      { name: 'a', runtimeBudgetMs: 0 },
      { name: 'b', runtimeBudgetMs: Number.NaN },
      { name: 'c', runtimeBudgetMs: () => Number.POSITIVE_INFINITY },
    ];
    for (const name of ['a', 'b', 'c']) {
      expect(toolSilenceWindowMs(tools, name, {}, BASE, GRACE)).toBe(
        DEFAULT_TOOL_RUNTIME_MS + GRACE,
      );
    }
  });
});
