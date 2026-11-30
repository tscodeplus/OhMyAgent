/**
 * Hook for `tool.admission` + `testlog.fold` (phase-1 M1): optional
 * post-processing between tool result production and transcript entry.
 *
 * Caller: `AgentToolAdapterImpl` — inside the already-async tool execution
 * flow, every judge call awaited, so no floating/misused promises are
 * introduced. MCP offload (`src/mcp/offload.ts`) runs UPSTREAM of this hook;
 * when the result metadata carries the spill path the `testlog.fold` pointer
 * lines reference it, otherwise they point at the session log (the full
 * result stays in the session record).
 *
 * `tool.admission` ranks and annotates — it NEVER removes a chunk: a
 * low-relevance chunk moves to the end of the block with a `[low relevance: cN]`
 * marker above its bytes, so the model can still read it. The whole judged
 * pass is bounded by `judge.timeoutMs` (one AbortSignal over all batches), and
 * any failure / no-judgment path returns the text unchanged.
 *
 * STRICT no-ops:
 *   - engine absent — the caller (adapter) skips the hook entirely;
 *   - `tool.admission` mode 'off' → no admission, no ledger line;
 *   - `testlog.fold` mode 'off' → no judged fold pass; the pure rules layer
 *     only runs when `features.testLogFold` is 'rules' or 'jev'.
 * Shadow mode asks + ledger writes but keeps the result unchanged (channel
 * level: zero output change — the defining shadow property).
 */

import type { Logger } from 'pino';
import type { ToolExecutionResult } from '../../tools/platform/tool-result.js';
import type { JudgeEngine } from '../engine.js';
import {
  chunkToolOutputText,
  applyAdmissionOrder,
  admissionFeatureValues,
  createToolAdmissionSpec,
  TOOL_ADMISSION_POINT_ID,
  type ToolAdmissionChunk,
} from '../decisions/tool-admission.js';
import {
  createTestLogFoldSpec,
  testLogFoldPointerLine,
  TESTLOG_FOLD_POINT_ID,
  type TestLogFoldBlock,
} from '../testlog-fold.js';
import { foldTestLogBlocks } from './testlog-fold-rules.js';
import { activeSkillForSession } from '../../agent/skill-activator.js';
import { getTurnTaskHint } from '../../agent/agent-context.js';
import { screenExternalToolResult } from '../hooks/safety-injection-screen.js';

/** Jev-1.13 contextWindow is ~32K tokens — a state over ~24K chars is split into sequential batches. */
const STATE_CHAR_CAP = 24_000;
/** Per-chunk text carried into a state (impl doc §4.1). */
const STATE_CHUNK_TEXT_MAX = 1500;
/** Judge wall-clock budget when `judge.timeoutMs` is unset/0 (matches the engine's floor). */
const ADMISSION_TIMEOUT_FALLBACK_MS = 5000;

export interface AdmitToolResultInput {
  toolName: string;
  sessionId?: string;
  result: ToolExecutionResult;
  /** Present-only contract: the adapter gates on `services.judge` before calling. */
  engine: JudgeEngine;
  logger?: Logger;
}

interface JudgedPart {
  id: string;
  text: string;
}

/** Split sequential decideMany batches so each state stays under STATE_CHAR_CAP. */
function splitBatches(
  parts: Array<{ id: string; text: string }>,
): Array<Array<{ id: string; text: string }>> {
  const batches: Array<Array<{ id: string; text: string }>> = [];
  let current: Array<{ id: string; text: string }> = [];
  let currentChars = 0;
  for (const part of parts) {
    const partChars = Math.min(part.text.length, STATE_CHUNK_TEXT_MAX);
    if (currentChars + partChars > STATE_CHAR_CAP && current.length > 0) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(part);
    currentChars += partChars;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function pointerFor(result: ToolExecutionResult): string {
  const spill = (result.metadata as Record<string, unknown> | undefined)?.fullOutputPath;
  return typeof spill === 'string' && spill.length > 0 ? spill : 'session log';
}

/** Text blocks merged for judging; everything else (images/files) rides along untouched. */
function splitResultText(result: ToolExecutionResult): {
  textBlocks: Array<{ type: 'text'; text: string }>;
  mergedText: string;
  nonTextBlocks: ToolExecutionResult['content'];
} {
  const textBlocks = result.content.filter(
    (block): block is { type: 'text'; text: string } => block.type === 'text',
  );
  const mergedText = textBlocks.map((block) => block.text).join('\n');
  const nonTextBlocks = result.content.filter((block) => block.type !== 'text');
  return { textBlocks, mergedText, nonTextBlocks };
}

/**
 * Judged fold pass (`features.testLogFold: 'jev'`): goal-aware noul per block
 * of the rule-folded text; evicts at P(not needed) >= 0.9, gray keeps.
 */
async function judgeFoldBlocks(input: {
  engine: JudgeEngine;
  text: string;
  chunkSizeChars: number;
  toolName: string;
  pointer: string;
  taskHint: string;
  sessionId?: string;
  logger?: Logger;
}): Promise<string> {
  const blocks: TestLogFoldBlock[] = chunkToolOutputText(input.text, input.chunkSizeChars).map(
    (chunk, index) => ({
      id: `t${index + 1}`,
      firstLine: chunk.firstLine,
      sizeChars: chunk.sizeChars,
      text: chunk.text,
    }),
  );
  if (blocks.length === 0) return input.text;

  const evicted = new Map<string, string>(); // block id → pointer line
  for (const batch of splitBatches(blocks)) {
    try {
      const verdict = await input.engine.decideMany(createTestLogFoldSpec(batch.map((b) => b.id)), {
        state: { taskHint: input.taskHint, toolName: input.toolName, blocks: batch },
        sessionId: input.sessionId,
      });
      if (
        verdict.source === 'judge' &&
        verdict.mode === 'active' &&
        verdict.outcome.action === 'keep'
      ) {
        const kept = new Set(verdict.outcome.ids);
        for (const block of batch) {
          if (!kept.has(block.id)) {
            evicted.set(block.id, testLogFoldPointerLine(block.id, input.toolName, input.pointer));
          }
        }
      }
    } catch (err) {
      input.logger?.warn({ err }, 'Judge testlog.fold pass failed (non-fatal)');
    }
  }
  if (evicted.size === 0) return input.text;
  return blocks.map((block) => evicted.get(block.id) ?? block.text).join('\n');
}

/**
 * Judged chunk ranking (`tool.admission`): reorder + annotate, never drop.
 *
 * Batches are disjoint (state cap), so the accumulated `low` set orders the
 * whole block: high-relevance chunks in their original order, then annotated
 * chunks in their original order. Returns `undefined` — today's text — when
 * nothing was marked or the judge produced no verdict.
 *
 * One AbortSignal covers every batch, so the turn waits at most
 * `judge.timeoutMs` no matter how many batches the result needs.
 */
async function judgeChunkOrder(input: {
  engine: JudgeEngine;
  chunks: ToolAdmissionChunk[];
  keepThreshold: number;
  toolName: string;
  taskHint: string;
  goalHint?: string;
  sessionId?: string;
  logger?: Logger;
}): Promise<string | undefined> {
  const timeoutMs =
    input.engine.section.timeoutMs > 0
      ? input.engine.section.timeoutMs
      : ADMISSION_TIMEOUT_FALLBACK_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const low = new Set<string>();
  const annotations: Record<string, string> = {};

  for (const batch of splitBatches(input.chunks)) {
    if (deadline.aborted) {
      input.logger?.warn(
        { toolName: input.toolName, timeoutMs },
        'Judge tool.admission deadline reached — remaining chunks keep their order',
      );
      break;
    }
    try {
      const verdict = await input.engine.decideMany(
        createToolAdmissionSpec(
          batch.map((chunk) => chunk.id),
          { keepThreshold: input.keepThreshold },
        ),
        {
          state: {
            taskHint: input.taskHint,
            ...(input.goalHint ? { goalHint: input.goalHint } : {}),
            toolName: input.toolName,
            chunks: batch,
          },
          sessionId: input.sessionId,
        },
        deadline,
      );
      // Only `outcome` is applied (shadow/off/gray/fallback all carry
      // `keep-all`, so they leave the text byte-identical).
      if (verdict.outcome.action !== 'reorder') continue;
      for (const [id, marker] of Object.entries(verdict.outcome.annotations)) {
        annotations[id] = marker;
        low.add(id);
      }
    } catch (err) {
      input.logger?.warn({ err }, 'Judge tool.admission batch failed (non-fatal)');
    }
  }

  if (low.size === 0) return undefined;
  const order = [
    ...input.chunks.filter((chunk) => !low.has(chunk.id)).map((chunk) => chunk.id),
    ...input.chunks.filter((chunk) => low.has(chunk.id)).map((chunk) => chunk.id),
  ];
  return applyAdmissionOrder(input.chunks, { action: 'reorder', order, annotations });
}

/**
 * Apply the judged admission pipeline to one tool result. Never throws —
 * per-batch failures only log and keep that batch.
 */
export async function admitToolResult(input: AdmitToolResultInput): Promise<ToolExecutionResult> {
  const { engine, result } = input;
  const features = engine.section.features;
  const { chunkSizeChars, keepThreshold } = admissionFeatureValues(engine.section);
  const pointer = pointerFor(result);
  const taskHint = input.sessionId ? (getTurnTaskHint(input.sessionId) ?? '') : '';

  const { mergedText, nonTextBlocks } = splitResultText(result);
  if (mergedText.length === 0) return result;

  let working = mergedText;

  // ── kernel M3 `injection.screen`: per-paragraph screening of external results ──
  // web_fetch / mcp__* results only; runs BEFORE admission so judged-AI-directed
  // instruction segments are replaced (one-line note) before chunk admission.
  // Gated + fail-closed inside the hook module (src/judge/hooks/safety-injection-screen.ts).
  working = await screenExternalToolResult({
    engine,
    toolName: input.toolName,
    sessionId: input.sessionId,
    text: working,
    logger: input.logger,
  });

  // ── test-log folding: pure rules, plus the judged pass in 'jev' mode ──
  const foldMode = features?.testLogFold ?? 'off';
  if (foldMode !== 'off') {
    const folded = foldTestLogBlocks(working);
    if (folded.stats.folded > 0) working = folded.text;
    if (foldMode === 'jev' && engine.modeFor(TESTLOG_FOLD_POINT_ID) !== 'off') {
      working = await judgeFoldBlocks({
        engine,
        text: working,
        chunkSizeChars,
        toolName: input.toolName,
        pointer,
        taskHint,
        sessionId: input.sessionId,
        logger: input.logger,
      });
    }
  }

  // ── judged chunk ranking: reorder + annotate, never drop ──
  if (engine.modeFor(TOOL_ADMISSION_POINT_ID) !== 'off' && working.length > chunkSizeChars) {
    const judged = chunkToolOutputText(working, chunkSizeChars);
    // One chunk cannot be ranked, and a marker would only add churn.
    if (judged.length > 1) {
      try {
        const goalHint = input.sessionId
          ? activeSkillForSession.get(input.sessionId)?.skill.manifest.id
          : undefined;
        const reordered = await judgeChunkOrder({
          engine,
          chunks: judged,
          keepThreshold,
          toolName: input.toolName,
          taskHint,
          ...(goalHint ? { goalHint } : {}),
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.logger ? { logger: input.logger } : {}),
        });
        if (reordered !== undefined) working = reordered;
      } catch (err) {
        // Belt and braces: the judged pass must never break the turn.
        input.logger?.warn({ err }, 'Judge tool.admission pass failed (non-fatal)');
      }
    }
  }

  if (working === mergedText) return result;
  return {
    ...result,
    content: [{ type: 'text', text: working }, ...nonTextBlocks],
  };
}
