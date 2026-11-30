/**
 * tool.admission decision spec + admission hook (phase-1 M1).
 *
 * The point RANKS AND ANNOTATES: every chunk survives, a low-relevance chunk
 * moves to the end of the rendered block with a `[low relevance: cN]` marker.
 * Deterministic mock judge (./mock.ts) throughout — no network.
 *
 * Invariants under test:
 *   - disabled / gray / parse-rejected / timed-out → today's text, byte-equal;
 *   - a judged block is a permutation of the input plus marker lines only;
 *   - every input chunk id appears exactly once in the rendered block;
 *   - marker overhead stays inside MAX_ANNOTATION_OVERHEAD_CHARS.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyAdmissionOrder,
  admissionMarkerLine,
  chunkToolOutputText,
  createToolAdmissionSpec,
  MAX_ANNOTATION_OVERHEAD_CHARS,
  TOOL_ADMISSION_POINT_ID,
  type ToolAdmissionChunk,
} from '../../src/judge/decisions/tool-admission.js';
import { admitToolResult } from '../../src/judge/admission/admission-hook.js';
import { JudgeEngine } from '../../src/judge/index.js';
import { JudgeLedger } from '../../src/judge/ledger.js';
import type { JudgeSectionConfig } from '../../src/judge/types.js';
import { setTurnTaskHint } from '../../src/agent/agent-context.js';
import { mockJudgeConfig, createMockTier, type MockTierSpec } from './mock.js';
import type { ToolExecutionResult } from '../../src/tools/platform/tool-result.js';

let tmpDir: string;
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'judge-admission-'));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeEngine(
  mode: 'active' | 'shadow' | 'off',
  tierOverrides: Partial<MockTierSpec> = {},
  configOverrides: Partial<JudgeSectionConfig> = {},
): {
  engine: JudgeEngine;
  calls: NonNullable<MockTierSpec['calls']>;
} {
  const calls: NonNullable<MockTierSpec['calls']> = [];
  const tier = createMockTier({ judgeId: 'mock/j1', calls, ...tierOverrides });
  const engine = new JudgeEngine({
    config: mockJudgeConfig({
      ...(mode === 'active' ? {} : { modes: { default: mode } }),
      ...configOverrides,
    }),
    resolver: () => ({ tiers: [tier], noKeyRefs: [], unresolvableRefs: [] }),
    ledger: new JudgeLedger({ dir: tmpDir }),
  });
  return { engine, calls };
}

// noul answers are P(keep). Default gray band is [0.25, 0.75] and the default
// keepThreshold is 0.75, so LOW lands below the band and the policy annotates.
const HIGH = 0.9;
const LOW = 0.05;
const GRAY = 0.5; // inside the gray band → the whole call falls back

function chunk(id: string, text: string): ToolAdmissionChunk {
  return { id, firstLine: text, sizeChars: text.length, text };
}

function resultOf(text: string): ToolExecutionResult {
  return { content: [{ type: 'text', text }], metadata: {} };
}

function textOf(result: ToolExecutionResult): string {
  return (result.content[0] as { type: 'text'; text: string }).text;
}

describe('tool.admission spec policy — rank, never remove', () => {
  it('moves a low-relevance chunk to the end with a marker; every id stays', async () => {
    const { engine, calls } = makeEngine('active', {
      answers: {
        c1: { type: 'noul', probability: HIGH },
        c2: { type: 'noul', probability: LOW },
        c3: { type: 'noul', probability: HIGH },
      },
    });
    const verdict = await engine.decideMany(createToolAdmissionSpec(['c1', 'c2', 'c3']), {
      state: {
        taskHint: 'fix the failing build',
        chunks: [chunk('c1', 'aaa'), chunk('c2', 'bbb'), chunk('c3', 'ccc')],
      },
      sessionId: 's1',
    });
    expect(verdict.mode).toBe('active');
    expect(verdict.outcome).toEqual({
      action: 'reorder',
      order: ['c1', 'c3', 'c2'],
      annotations: { c2: '[low relevance: c2]' },
    });
    // one batched call, taskHint included, no eviction vocabulary
    expect(calls.length).toBe(1);
    const state = calls[0]!.context.state as { taskHint: string; chunks: unknown[] };
    expect(state.taskHint).toBe('fix the failing build');
    expect(state.chunks).toHaveLength(3);
  });

  it('all-clear verdicts keep every chunk in place (keep-all)', async () => {
    const { engine } = makeEngine('active', {
      answers: {
        c1: { type: 'noul', probability: HIGH },
        c2: { type: 'noul', probability: HIGH },
      },
    });
    const verdict = await engine.decideMany(createToolAdmissionSpec(['c1', 'c2']), {
      state: { chunks: [chunk('c1', 'a'), chunk('c2', 'b')] },
    });
    expect(verdict.outcome).toEqual({ action: 'keep-all' });
  });

  it('a single chunk is never ranked (no marker churn)', async () => {
    const { engine } = makeEngine('active', {
      answers: { c1: { type: 'noul', probability: LOW } },
    });
    const verdict = await engine.decideMany(createToolAdmissionSpec(['c1']), {
      state: { chunks: [chunk('c1', 'only')] },
    });
    expect(verdict.outcome).toEqual({ action: 'keep-all' });
  });

  it('shadow asks (ledger line) but the outcome is the keep-all fallback', async () => {
    const { engine } = makeEngine('shadow', {
      answers: { c1: { type: 'noul', probability: LOW } },
    });
    const verdict = await engine.decideMany(createToolAdmissionSpec(['c1', 'c2']), {
      state: { chunks: [chunk('c1', 'a'), chunk('c2', 'b')] },
      sessionId: 's1',
    });
    expect(verdict.mode).toBe('shadow');
    expect(verdict.outcome).toEqual({ action: 'keep-all' });
    expect(engine.ledger.recent(1).length).toBe(1);
  });

  it('off: never asked, no ledger line', async () => {
    const { engine, calls } = makeEngine('off');
    const verdict = await engine.decideMany(createToolAdmissionSpec(['c1']), {
      state: { chunks: [] },
      sessionId: 's1',
    });
    expect(verdict.fallbackReason).toBe('mode-off');
    expect(calls).toHaveLength(0);
    expect(engine.ledger.recent(1).length).toBe(0);
  });

  it('every input id appears exactly once for any verdict set', async () => {
    const ids = ['c1', 'c2', 'c3', 'c4'];
    const verdictSets: Array<Record<string, { type: 'noul'; probability: number }>> = [
      { c1: { type: 'noul', probability: LOW } },
      { c1: { type: 'noul', probability: LOW }, c2: { type: 'noul', probability: LOW } },
      { c2: { type: 'noul', probability: LOW }, c4: { type: 'noul', probability: LOW } },
      {
        c1: { type: 'noul', probability: HIGH },
        c2: { type: 'noul', probability: LOW },
        c3: { type: 'noul', probability: LOW },
        c4: { type: 'noul', probability: HIGH },
      },
      {},
    ];
    for (const answers of verdictSets) {
      const { engine } = makeEngine('active', { answers });
      const verdict = await engine.decideMany(createToolAdmissionSpec(ids), {
        state: { chunks: ids.map((id) => chunk(id, `text-${id}`)) },
      });
      if (verdict.outcome.action === 'keep-all') continue;
      expect(verdict.outcome.action).toBe('reorder');
      if (verdict.outcome.action !== 'reorder') continue;
      expect([...verdict.outcome.order].sort()).toEqual([...ids].sort());
      for (const annotated of Object.keys(verdict.outcome.annotations)) {
        expect(verdict.outcome.order).toContain(annotated);
      }
    }
  });

  it('annotation overhead stays inside MAX_ANNOTATION_OVERHEAD_CHARS', async () => {
    const count = 80;
    const ids = Array.from({ length: count }, (_, i) => `c${i + 1}`);
    const answers: Record<string, { type: 'noul'; probability: number }> = {};
    for (const id of ids) answers[id] = { type: 'noul', probability: LOW };
    const { engine } = makeEngine('active', { answers });
    const verdict = await engine.decideMany(createToolAdmissionSpec(ids), {
      state: { chunks: ids.map((id) => chunk(id, `text-${id}`)) },
    });
    expect(verdict.outcome.action).toBe('reorder');
    if (verdict.outcome.action !== 'reorder') return;
    const markers = Object.values(verdict.outcome.annotations);
    expect(markers.length).toBeLessThan(count); // the tail keeps its place
    const overhead = markers.reduce((sum, marker) => sum + marker.length + 1, 0);
    expect(overhead).toBeLessThanOrEqual(MAX_ANNOTATION_OVERHEAD_CHARS);
    expect([...verdict.outcome.order].sort()).toEqual([...ids].sort());
  });
});

describe('tool.admission chunking + rendering', () => {
  it('chunks at line boundaries and reconstructs byte-identically', () => {
    const text = 'l1\nl2\nl3\nl4\nl5\n';
    const chunks = chunkToolOutputText(text, 3);
    // 2-char lines + separator = 3 → one chunk per line (trailing empty line too)
    expect(chunks.map((c) => c.id)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
    expect(chunks.map((c) => c.text).join('\n')).toBe(text);

    const grouped = chunkToolOutputText(text, 7);
    expect(grouped.map((c) => c.id)).toEqual(['c1', 'c2']); // 3+3+3=9, 2+2+1=5→7 flushes
    expect(grouped.map((c) => c.text).join('\n')).toBe(text);
  });

  it('keep-all is the byte-equal no-op; a reorder is a permutation plus markers', () => {
    const chunks = [chunk('c1', 'one'), chunk('c2', 'two')];
    expect(applyAdmissionOrder(chunks, { action: 'keep-all' })).toBeUndefined();
    const rendered = applyAdmissionOrder(chunks, {
      action: 'reorder',
      order: ['c1', 'c2'],
      annotations: { c2: admissionMarkerLine('c2') },
    });
    expect(rendered).toBe(`one\n${admissionMarkerLine('c2')}\ntwo`);
    expect(admissionMarkerLine('c2')).toBe('[low relevance: c2]');
  });

  it('a malformed order (missing or repeated id) never drops bytes', () => {
    const chunks = [chunk('c1', 'one'), chunk('c2', 'two'), chunk('c3', 'three')];
    expect(
      applyAdmissionOrder(chunks, { action: 'reorder', order: ['c1', 'c2'], annotations: {} }),
    ).toBeUndefined();
    expect(
      applyAdmissionOrder(chunks, {
        action: 'reorder',
        order: ['c1', 'c1', 'c2', 'c3'],
        annotations: {},
      }),
    ).toBeUndefined();
    expect(
      applyAdmissionOrder(chunks, {
        action: 'reorder',
        order: ['c1', 'c2', 'c9'],
        annotations: {},
      }),
    ).toBeUndefined();
  });
});

describe('admission hook (admitToolResult)', () => {
  const blockSize = 100;
  /** One 100-char line per chunk (`judge.features.admission.chunkSizeChars`). */
  const perLineChunks: Partial<JudgeSectionConfig> = {
    features: { testLogFold: 'off', admission: { chunkSizeChars: blockSize, keepThreshold: 0.75 } },
  };
  function blockText(count: number): { text: string; payloads: string[] } {
    const payloads: string[] = [];
    for (let i = 0; i < count; i++) {
      const prefix = `chunk ${i + 1} payload `;
      payloads.push(prefix + 'x'.repeat(blockSize - prefix.length));
    }
    return { text: payloads.join('\n'), payloads };
  }

  it('low-relevance chunk is rendered last with its marker and still present', async () => {
    const { text, payloads } = blockText(3);
    const { engine, calls } = makeEngine(
      'active',
      {
        answers: {
          c1: { type: 'noul', probability: HIGH },
          c2: { type: 'noul', probability: LOW },
          c3: { type: 'noul', probability: HIGH },
        },
      },
      perLineChunks,
    );
    const original = resultOf(text);
    const admitted = await admitToolResult({ toolName: 'shell', result: original, engine });
    const out = textOf(admitted);
    expect(calls).toHaveLength(1);
    expect(out).toBe(`${payloads[0]}\n${payloads[2]}\n[low relevance: c2]\n${payloads[1]}`);
    // every chunk survives exactly once
    for (const payload of payloads) expect(out.split(payload).length - 1).toBe(1);
    // only annotation overhead is added
    expect(out.length).toBe(text.length + admissionMarkerLine('c2').length + 1);
  });

  it('judge off → chunk order and text identical to today', async () => {
    const { text } = blockText(4);
    const { engine, calls } = makeEngine('off', {}, perLineChunks);
    const original = resultOf(text);
    const admitted = await admitToolResult({ toolName: 'shell', result: original, engine });
    expect(admitted).toBe(original);
    expect(textOf(admitted)).toBe(text);
    expect(calls).toHaveLength(0);
    expect(engine.ledger.recent(1).length).toBe(0);
  });

  it('shadow → judged (ledger line) but the text is unchanged', async () => {
    const { text } = blockText(3);
    const { engine, calls } = makeEngine(
      'shadow',
      { answers: { c2: { type: 'noul', probability: LOW } } },
      perLineChunks,
    );
    const original = resultOf(text);
    const admitted = await admitToolResult({ toolName: 'shell', result: original, engine });
    expect(calls).toHaveLength(1);
    expect(engine.ledger.recent(5).length).toBe(1);
    expect(textOf(admitted)).toBe(text);
  });

  it('gray answers fall back to today’s text', async () => {
    const { text } = blockText(3);
    const { engine } = makeEngine(
      'active',
      {
        answers: {
          c1: { type: 'noul', probability: HIGH },
          c2: { type: 'noul', probability: GRAY },
          c3: { type: 'noul', probability: HIGH },
        },
      },
      perLineChunks,
    );
    const admitted = await admitToolResult({ toolName: 'shell', result: resultOf(text), engine });
    expect(textOf(admitted)).toBe(text);
  });

  it('parse-rejected answers fall back to today’s text', async () => {
    const { text } = blockText(3);
    const { engine } = makeEngine('active', { answers: {} }, perLineChunks);
    const admitted = await admitToolResult({ toolName: 'shell', result: resultOf(text), engine });
    expect(textOf(admitted)).toBe(text);
  });

  it('a judge timeout falls back to today’s text without hanging the turn', async () => {
    const { text } = blockText(3);
    const { engine } = makeEngine(
      'active',
      { hangUntilAbort: true },
      { ...perLineChunks, timeoutMs: 25 }, // the hook's AbortSignal fires here
    );
    const started = Date.now();
    const admitted = await admitToolResult({ toolName: 'shell', result: resultOf(text), engine });
    expect(textOf(admitted)).toBe(text);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('state-cap split: >24K chunks go through multiple sequential decideMany calls', async () => {
    // 20 chunks of ~4000 chars: capped at 1500 state-chars per chunk → 16 per
    // batch (24K) → two batches.
    const chunkSize = 2000;
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) {
      lines.push(`chunk ${i + 1} data payload ${'x'.repeat(chunkSize - 20)}`, '');
    }
    const text = lines.join('\n');
    const answers: MockTierSpec['answers'] = {};
    for (let i = 1; i <= 20; i++) answers[`c${i}`] = { type: 'noul', probability: HIGH };
    answers.c19 = { type: 'noul', probability: LOW };
    const { engine, calls } = makeEngine('active', { answers });
    setTurnTaskHint('sess-1', 'write tests for the judge kernel');
    const admitted = await admitToolResult({
      toolName: 'shell',
      sessionId: 'sess-1',
      result: resultOf(text),
      engine,
    });
    expect(calls.length).toBe(2);
    expect(calls[0]!.opts.timeoutMs).toBeGreaterThan(0);
    const out = textOf(admitted);
    // the low-relevance chunk is last and still readable
    expect(out).toContain('[low relevance: c19]');
    expect(out).toContain('chunk 19 data payload');
    // marker sits directly above the chunk bytes, and the block ends there
    expect(out).toContain(`[low relevance: c19]\n\nchunk 19 data payload ${'x'.repeat(1980)}`);
    expect(out.lastIndexOf('[low relevance:')).toBe(out.indexOf('[low relevance: c19]'));
    // taskHint from the turn-task store reached the judge state
    const state = calls[0]!.context.state as { taskHint: string };
    expect(state.taskHint).toBe('write tests for the judge kernel');
  });

  it('a single chunk is left untouched (no judge call, no marker)', async () => {
    const oneLine = `single-line ${'y'.repeat(3000)}`;
    const { engine, calls } = makeEngine(
      'active',
      { answers: { c1: { type: 'noul', probability: LOW } } },
      perLineChunks,
    );
    const original = resultOf(oneLine);
    const admitted = await admitToolResult({ toolName: 'shell', result: original, engine });
    expect(calls).toHaveLength(0);
    expect(admitted).toBe(original);
  });

  it('result under chunkSizeChars is untouched (no call)', async () => {
    const { engine, calls } = makeEngine('active');
    const result = resultOf('short output');
    const admitted = await admitToolResult({ toolName: 'shell', result, engine });
    expect(admitted).toBe(result);
    expect(calls).toHaveLength(0);
  });
});

describe('adapter integration — engine undefined', () => {
  it('tool result passes through byte-identical when services.judge is missing', async () => {
    const { AgentToolAdapterImpl } = await import('../../src/tools/platform/agent-tool-adapter.js');
    const adapter = new AgentToolAdapterImpl({ getServices: () => ({}) as never });
    const bigText = 'payload\n\n'.repeat(600); // > chunkSizeChars
    const def = {
      name: 'shell',
      label: 'shell',
      description: 'test tool',
      category: 'shell' as const,
      parametersSchema: { type: 'object' },
      capability: {
        category: 'shell' as const,
        readOnly: true,
        readsFiles: false,
        writesFiles: false,
        usesShell: true,
        usesNetwork: false,
        usesComputerUse: false,
        pathAccess: 'none' as const,
        approvalDefault: 'none' as const,
      },
      execute: async () => ({ content: [{ type: 'text' as const, text: bigText }], metadata: {} }),
    };
    const tool = adapter.toAgentTool(def as never);
    const out = await tool.execute('call-1', {}, undefined, undefined);
    expect((out.content[0] as { text: string }).text).toBe(bigText);
  });
});

describe('registered point id contract', () => {
  it('point id matches the registry catalog', () => {
    expect(TOOL_ADMISSION_POINT_ID).toBe('tool.admission');
    expect(makeEngine('active').engine.modeFor(TOOL_ADMISSION_POINT_ID)).toBe('active');
  });
});
