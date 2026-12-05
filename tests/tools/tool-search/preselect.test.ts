// ---------------------------------------------------------------------------
// Judge-assisted tool preselection (action #3)
// ---------------------------------------------------------------------------
//
// Recall is BM25 over the deferred candidates, precision is one noul per
// candidate, and the answer is a hint returned by tool_search — NOT part of the
// tool declaration, which is cached on the provider side and was measured to
// lose the entire conversation prefix when it changed. No tool is unlocked,
// removed or reordered. Every judge here is the deterministic mock tier (zero
// network, zero keys).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Type } from 'typebox';
import { assembleTools } from '../../../src/tools/tool-search/assemble.js';
import { TOOL_SEARCH_NAME } from '../../../src/tools/tool-search/bridge-tools.js';
import type { ToolSearchConfig } from '../../../src/tools/tool-search/config.js';
import {
  MAX_PRESELECTED_TOOLS,
  PRESELECT_RECALL_LIMIT,
  PRESELECT_SUGGESTION_PREFIX,
  TOOL_PRESELECT_POINT_ID,
  createToolPreselectSpec,
  formatPreselectSuggestion,
  preselectCandidates,
  preselectTools,
} from '../../../src/tools/tool-search/preselect.js';
import { shouldPreselect } from '../../../src/tools/tool-search/threshold.js';
import { JudgeEngine } from '../../../src/judge/index.js';
import { JudgeLedger } from '../../../src/judge/ledger.js';
import type { AgentTool } from '../../../src/pi-mono/agent/types.js';
import { createMockTier, mockJudgeConfig, type MockTierSpec } from '../../judge/mock.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let tmpDir: string;
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'tool-preselect-'));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function tool(name: string, description: string): AgentTool {
  return {
    name,
    label: name,
    description,
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }),
  };
}

function config(overrides: Partial<ToolSearchConfig> = {}): ToolSearchConfig {
  return {
    enabled: 'on',
    thresholdPct: 10,
    searchDefaultLimit: 5,
    maxSearchLimit: 20,
    preselect: 'on',
    ...overrides,
  };
}

/** Deferred catalog for the assembly tests (all non-core ⇒ all deferrable). */
function catalogTools(): AgentTool[] {
  return [
    tool('file_read', 'Read a file'), // core — never deferred
    tool('mcp__excel_tool__file', 'Excel spreadsheet file operations'),
    tool('mcp__excel_tool__sheet', 'Excel worksheet rows'),
    tool('web_search', 'Search the web'),
  ];
}

const MESSAGE = 'read this excel spreadsheet';

function makeEngine(
  overrides: Partial<MockTierSpec> = {},
  modes: Record<string, 'active' | 'shadow' | 'off'> = { [TOOL_PRESELECT_POINT_ID]: 'active' },
): { engine: JudgeEngine; calls: NonNullable<MockTierSpec['calls']> } {
  const calls: NonNullable<MockTierSpec['calls']> = [];
  const tier = createMockTier({ judgeId: 'mock/j1', calls, ...overrides });
  const engine = new JudgeEngine({
    config: mockJudgeConfig({ modes, timeoutMs: 60 }),
    resolver: () => ({ tiers: [tier], noKeyRefs: [], unresolvableRefs: [] }),
    ledger: new JudgeLedger({ dir: tmpDir }),
  });
  return { engine, calls };
}

/** The tool_search description of an assembly, or '' when absent. */
function toolSearchDescription(tools: AgentTool[]): string {
  return tools.find((t) => t.name === TOOL_SEARCH_NAME)?.description ?? '';
}

/**
 * Run tool_search and return the text of its result.
 *
 * The shortlist is delivered here rather than in the declaration: a changed
 * declaration invalidates the provider's cached prefix for the whole request.
 */
async function searchResultText(tools: AgentTool[], query: string): Promise<string> {
  const search = tools.find((t) => t.name === TOOL_SEARCH_NAME)!;
  const result = await search.execute!('1', { query }, undefined, undefined);
  return (result.content[0]! as { type: 'text'; text: string }).text;
}

/** The declaration must stay free of catalog names and per-turn hints. */
function expectDeclarationClean(tools: AgentTool[]): void {
  const description = toolSearchDescription(tools);
  expect(description).not.toContain('mcp__excel_tool');
  expect(description).not.toContain(PRESELECT_SUGGESTION_PREFIX);
}

// ---------------------------------------------------------------------------
// (a) off → byte-identical
// ---------------------------------------------------------------------------

describe('tool_search.preselect: off', () => {
  it('leaves the tool list and the tool_search description byte-identical', () => {
    const baseline = assembleTools(catalogTools(), config({ preselect: 'off' }), 200_000);
    // Names would be suggested if the feature were on; off must ignore them.
    const withNames = assembleTools(
      catalogTools(),
      config({ preselect: 'off' }),
      200_000,
      undefined,
      ['mcp__excel_tool__file', 'mcp__excel_tool__sheet'],
    );

    expect(withNames.tools.map((t) => t.name)).toEqual(baseline.tools.map((t) => t.name));
    expect([...withNames.deferredCatalog.keys()]).toEqual([...baseline.deferredCatalog.keys()]);
    expect(withNames.preselectedTools).toEqual([]);
    expect(toolSearchDescription(withNames.tools)).toBe(toolSearchDescription(baseline.tools));
    expectDeclarationClean(baseline.tools);
  });

  it('asks no judge and lists no candidates when the config is off', async () => {
    const { engine, calls } = makeEngine();
    // The caller (AgentService) skips the whole precompute when the config is
    // off; this asserts the point's own gate as the second line of defence.
    const { engine: offEngine, calls: offCalls } = makeEngine(
      {},
      { [TOOL_PRESELECT_POINT_ID]: 'off' },
    );
    const result = await preselectTools({
      engine: offEngine,
      tools: catalogTools(),
      message: MESSAGE,
      sessionId: 's1',
    });
    expect(result).toEqual({
      names: ['mcp__excel_tool__file', 'mcp__excel_tool__sheet'],
      asked: false,
      fallbackReason: 'mode-off',
    });
    expect(offCalls).toHaveLength(0);
    // Sanity: the same fixture under `active` does call the judge.
    const active = await preselectTools({
      engine,
      tools: catalogTools(),
      message: MESSAGE,
      sessionId: 's1',
    });
    expect(active.asked).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// (b) judged subset, rank order, cap, catalog untouched
// ---------------------------------------------------------------------------

describe('preselection with a judging engine', () => {
  it('hints the kept subset in BM25 rank order and never touches the catalog', async () => {
    const { engine, calls } = makeEngine({
      answers: {
        t1: { type: 'noul', probability: 0.02 }, // related → keep
        t2: { type: 'noul', probability: 0.95 }, // unrelated → drop
      },
    });
    const judged = await preselectTools({
      engine,
      tools: catalogTools(),
      message: MESSAGE,
      sessionId: 's1',
    });
    expect(judged).toEqual({ names: ['mcp__excel_tool__file'], asked: true });

    // One noul per candidate, inverted polarity, keyed by rank position.
    const context = calls[0]!.context;
    expect(Object.keys(context.questions)).toEqual(['t1', 't2']);
    expect(context.questions['t1']!.instructions).toBe(
      'is tool mcp__excel_tool__file unrelated to the user request?',
    );
    expect(context.questions['t2']!.instructions).toBe(
      'is tool mcp__excel_tool__sheet unrelated to the user request?',
    );
    const state = context.state as { messageExcerpt: string };
    expect(state.messageExcerpt).toBe(MESSAGE);

    const off = assembleTools(catalogTools(), config({ preselect: 'off' }), 200_000);
    const on = assembleTools(catalogTools(), config(), 200_000, undefined, judged.names);
    expect(on.tools.map((t) => t.name)).toEqual(off.tools.map((t) => t.name));
    expect([...on.deferredCatalog.keys()]).toEqual([...off.deferredCatalog.keys()]);
    expect(on.deferredCatalog.size).toBe(3);
    for (const deferred of on.deferredCatalog.values()) {
      expect(deferred.deferred).toBe(true);
    }
    expect(on.preselectedTools).toEqual(['mcp__excel_tool__file']);
    expect(toolSearchDescription(on.tools)).toBe(toolSearchDescription(off.tools));
    expectDeclarationClean(on.tools);
    // The shortlist rides the search result instead.
    const hinted = JSON.parse(await searchResultText(on.tools, 'excel')) as { suggested?: string };
    expect(hinted.suggested).toBe(formatPreselectSuggestion(['mcp__excel_tool__file']));
  });

  it('caps the hint at 8 names while the judge sees up to 12 candidates', async () => {
    const tools = Array.from({ length: 10 }, (_, i) =>
      tool(`mcp__excel_tool__op${i}`, 'excel operation'),
    );
    const answers: NonNullable<MockTierSpec['answers']> = {};
    for (let i = 1; i <= 10; i++) answers[`t${i}`] = { type: 'noul', probability: 0.05 };
    const { engine, calls } = makeEngine({ answers });

    const result = await preselectTools({ engine, tools, message: 'excel', sessionId: 's1' });
    expect(result.asked).toBe(true);
    expect(result.names).toHaveLength(MAX_PRESELECTED_TOOLS);
    // BM25 order is score, then name ascending: op0..op9.
    expect(result.names).toEqual([
      'mcp__excel_tool__op0',
      'mcp__excel_tool__op1',
      'mcp__excel_tool__op2',
      'mcp__excel_tool__op3',
      'mcp__excel_tool__op4',
      'mcp__excel_tool__op5',
      'mcp__excel_tool__op6',
      'mcp__excel_tool__op7',
    ]);
    expect(Object.keys(calls[0]!.context.questions).length).toBe(
      Math.min(tools.length, PRESELECT_RECALL_LIMIT),
    );

    const assembled = assembleTools(tools, config(), 200_000, undefined, result.names);
    expect(assembled.preselectedTools).toEqual(result.names);
    expectDeclarationClean(assembled.tools);
    const hinted = JSON.parse(await searchResultText(assembled.tools, 'excel')) as {
      suggested?: string;
    };
    expect(hinted.suggested).toContain(PRESELECT_SUGGESTION_PREFIX);
    // Only the capped shortlist (8 of 10) is hinted.
    expect(hinted.suggested).toContain('mcp__excel_tool__op7');
    expect(hinted.suggested).not.toContain('mcp__excel_tool__op8');
  });

  it('keeps a tool the judge is unsure about (P(unrelated) below the drop floor)', async () => {
    const { engine } = makeEngine({
      answers: {
        t1: { type: 'noul', probability: 0.8 }, // unsure, not certain → keep
        t2: { type: 'noul', probability: 0.95 }, // unrelated → drop
      },
    });
    const result = await preselectTools({
      engine,
      tools: catalogTools(),
      message: MESSAGE,
      sessionId: 's1',
    });
    expect(result.names).toEqual(['mcp__excel_tool__file']);
  });
});

// ---------------------------------------------------------------------------
// (c/d) fallbacks: timeout, error, gray → pure BM25 order
// ---------------------------------------------------------------------------

describe('fallbacks keep the pure BM25 order', () => {
  const bm25Order = ['mcp__excel_tool__file', 'mcp__excel_tool__sheet'];

  it('returns the BM25 order when the judge times out', async () => {
    const { engine } = makeEngine({ hangUntilAbort: true });
    const result = await preselectTools({
      engine,
      tools: catalogTools(),
      message: MESSAGE,
      sessionId: 's1',
    });
    expect(result.names).toEqual(bm25Order);
    expect(result.asked).toBe(true);
    expect(result.fallbackReason).toBe('unavailable');
  });

  it('returns the BM25 order when the judge call errors', async () => {
    const { engine } = makeEngine({
      failWith: { stopReason: 'error', errorMessage: 'HTTP 500' },
    });
    const result = await preselectTools({
      engine,
      tools: catalogTools(),
      message: MESSAGE,
      sessionId: 's1',
    });
    expect(result.names).toEqual(bm25Order);
    expect(result.fallbackReason).toBe('unavailable');
  });

  it('returns the BM25 order when an answer lands in the gray band', async () => {
    const { engine } = makeEngine({
      answers: {
        t1: { type: 'noul', probability: 0.5 }, // gray → never a narrowing signal
        t2: { type: 'noul', probability: 0.95 },
      },
    });
    const result = await preselectTools({
      engine,
      tools: catalogTools(),
      message: MESSAGE,
      sessionId: 's1',
    });
    expect(result.names).toEqual(bm25Order);
    expect(result.fallbackReason).toBe('gray-zone');
  });

  it('returns the BM25 order in shadow mode (no behavior change, ledger only)', async () => {
    const { engine, calls } = makeEngine(
      {
        answers: {
          t1: { type: 'noul', probability: 0.95 },
          t2: { type: 'noul', probability: 0.95 },
        },
      },
      { [TOOL_PRESELECT_POINT_ID]: 'shadow' },
    );
    const result = await preselectTools({
      engine,
      tools: catalogTools(),
      message: MESSAGE,
      sessionId: 's1',
    });
    expect(calls).toHaveLength(1);
    expect(result.names).toEqual(bm25Order);
    expect(result.asked).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (e) nonsense message → no suggestion block
// ---------------------------------------------------------------------------

describe('nonsense message', () => {
  it('suggests nothing instead of a random tool list', async () => {
    const { engine } = makeEngine();
    expect(preselectCandidates(catalogTools(), 'zzz qqq wwww')).toEqual([]);

    const result = await preselectTools({
      engine,
      tools: catalogTools(),
      message: 'zzz qqq wwww',
      sessionId: 's1',
    });
    expect(result).toEqual({ names: [], asked: false, fallbackReason: 'no-candidates' });

    const assembled = assembleTools(catalogTools(), config(), 200_000, undefined, result.names);
    expect(assembled.preselectedTools).toEqual([]);
    expectDeclarationClean(assembled.tools);
    // No hint in the result either.
    const plain = JSON.parse(await searchResultText(assembled.tools, 'excel')) as {
      suggested?: string;
    };
    expect(plain.suggested).toBeUndefined();
  });

  it('does not suggest anything for an empty catalog', async () => {
    const { engine } = makeEngine();
    const result = await preselectTools({ engine, tools: [], message: MESSAGE });
    expect(result.names).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (f) auto activates only above the token threshold
// ---------------------------------------------------------------------------

describe('tool_search.preselect: auto', () => {
  it('follows the activation threshold', () => {
    // 12 tokens of catalog against a 200k window: far below any threshold.
    expect(shouldPreselect(config({ preselect: 'auto' }), 12, 200_000)).toBe(false);
    // A big catalog clears the same threshold.
    expect(shouldPreselect(config({ preselect: 'auto' }), 30_000, 200_000)).toBe(true);
    // `on` does not care, `off` never runs, an empty catalog never runs.
    expect(shouldPreselect(config({ preselect: 'on' }), 12, 200_000)).toBe(true);
    expect(shouldPreselect(config({ preselect: 'off' }), 30_000, 200_000)).toBe(false);
    expect(shouldPreselect(config({ preselect: 'auto' }), 0, 200_000)).toBe(false);
  });

  it('drops the hint when auto says the catalog is too small, keeps it under on', () => {
    const names = ['mcp__excel_tool__file'];
    const autoAssembly = assembleTools(
      catalogTools(),
      config({ preselect: 'auto' }),
      200_000,
      undefined,
      names,
    );
    expect(autoAssembly.preselectedTools).toEqual([]);
    expectDeclarationClean(autoAssembly.tools);

    const onAssembly = assembleTools(catalogTools(), config(), 200_000, undefined, names);
    expect(onAssembly.preselectedTools).toEqual(names);
  });
});

// ---------------------------------------------------------------------------
// Suggestions can only name tools that are really deferred
// ---------------------------------------------------------------------------

describe('suggestion scope', () => {
  it('never names a tool that is not in the deferred catalog', () => {
    const assembled = assembleTools(catalogTools(), config(), 200_000, undefined, [
      'file_read', // core: visible, never deferred
      'ghost_tool', // not in the catalog at all
      'mcp__excel_tool__sheet',
      'mcp__excel_tool__sheet', // duplicate
    ]);
    expect(assembled.preselectedTools).toEqual(['mcp__excel_tool__sheet']);
    expect(toolSearchDescription(assembled.tools)).not.toContain('ghost_tool');
    expect(toolSearchDescription(assembled.tools)).not.toContain('`file_read`');
  });

  it('drops suggestions for tools held visible by forceVisible', () => {
    const assembled = assembleTools(
      catalogTools(),
      config(),
      200_000,
      new Set(['mcp__excel_tool__sheet']),
      ['mcp__excel_tool__sheet', 'mcp__excel_tool__file'],
    );
    expect(assembled.preselectedTools).toEqual(['mcp__excel_tool__file']);
  });
});

// ---------------------------------------------------------------------------
// Spec shape
// ---------------------------------------------------------------------------

describe('tool.preselect spec', () => {
  it('asks one inverted-polarity noul per candidate and falls back to keep-all', () => {
    const spec = createToolPreselectSpec([
      { name: 'a', key: 't1' },
      { name: 'b', key: 't2' },
    ]);
    expect(spec.id).toBe(TOOL_PRESELECT_POINT_ID);
    expect(Object.values(spec.questions).map((q) => q.type)).toEqual(['noul', 'noul']);
    expect(spec.fallback).toEqual({ action: 'keep-all' });
    expect(
      spec.policy?.(
        {
          t1: { type: 'noul', probability: 0.97 },
          t2: { type: 'noul', probability: 0.4 },
        },
        {
          mode: 'active',
          input: {
            state: {
              messageExcerpt: '',
              candidates: [
                { name: 'a', key: 't1' },
                { name: 'b', key: 't2' },
              ],
            },
          },
        },
      ),
    ).toEqual({ action: 'keep', ids: ['b'] });
  });
});
