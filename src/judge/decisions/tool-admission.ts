/**
 * Decision point `tool.admission` (phase-1 M1, MyDocs/JEV_JUDGE_KERNEL_PLAN.md
 * §6 point 1, impl doc §4.1).
 *
 * Batches ONE `decideMany` call over N chunks of a tool result: one noul per
 * chunk (keys = chunk ids c1..cN), with a shared minimal state that carries the
 * task hint and per-chunk digest + truncated text. The caller (hook) owns
 * chunking, batching, the 24K state cap and the judge deadline; this module
 * owns the question wording, the state normalization and the policy.
 *
 * Nothing is ever dropped. The point ranks and annotates:
 *   - P(keep) < keepThreshold (default 0.75) marks a chunk LOW relevance;
 *   - low-relevance chunks move to the END of the rendered block and each gets
 *     a one-line text marker (`[low relevance: c3]`) directly above its bytes,
 *     so the model can still read what the judge thought it would not need;
 *   - annotation overhead is capped at MAX_ANNOTATION_OVERHEAD_CHARS; chunks
 *     that do not fit the remaining budget keep their original place (an
 *     unmarked move is invisible to the model, so it is pure churn);
 *   - gray answers never reach this policy (the engine cascades a gray answer
 *     to the fallback), and with the default gray band [0.25, 0.75] only
 *     P(keep) <= 0.25 can reach it at the default threshold.
 *
 * Outcome: `{ action: 'reorder', order, annotations }` where `order` is a
 * permutation of every chunk id and `annotations` maps the annotated ids to
 * their marker line. The fallback is `keep-all` — byte-equal to the pre-judge
 * behavior, and also what a single-chunk result yields (nothing to rank).
 *
 * Version 1 was the eviction policy (drop at P(drop) >= 0.9 behind a pointer
 * line); a dropped chunk was indistinguishable from a tool that never returned
 * that part, which is the failure mode this project actually measured.
 */

import {
  defineDecision,
  noul,
  type DecisionOutcome,
  type DecisionSpec,
  type JudgeSectionConfig,
} from '../types.js';

export const TOOL_ADMISSION_POINT_ID = 'tool.admission';

/** One judged chunk. `text` is truncated in the state by `buildToolAdmissionState`. */
export interface ToolAdmissionChunk {
  /** Answer key for this chunk ("c1".."cN"). */
  id: string;
  /** First line of the chunk, truncated to {@link FIRST_LINE_MAX}. */
  firstLine: string;
  /** Raw chunk size in characters (pre-truncation). */
  sizeChars: number;
  /** Chunk body (pre-truncation; state keeps at most CHUNK_TEXT_MAX chars). */
  text: string;
}

export interface ToolAdmissionState {
  /** First 200 chars of the turn's user message. */
  taskHint: string;
  /** One-line goal/skill frame when one is active. */
  goalHint?: string;
  toolName?: string;
  chunks: ToolAdmissionChunk[];
}

/** Per-chunk text carried into the state (impl doc §4.1: 全文截断 ≤1500 字符). */
export const CHUNK_TEXT_MAX = 1500;
/** taskHint length cap (plan §4.1). */
const TASK_HINT_MAX = 200;
const FIRST_LINE_MAX = 120;

/** noul answer interpreted as P(keep) — "true" = the chunk is still needed. */
const QUESTION_INSTRUCTIONS = 'does the current task still need this part of the tool output?';
const QUESTION_CRITERIA = {
  true: 'contains facts, errors, or results the current task needs',
  false: 'pure repetition, progress spam, or unrelated to the current task',
} as const;

/** Default cutoff for "low relevance" (`judge.features.admission.keepThreshold`). */
export const DEFAULT_ADMISSION_KEEP_THRESHOLD = 0.75;

/**
 * Marker budget for one rendered block. Each marker is `[low relevance: cN]`
 * (~22 chars), so the default allows annotating ~50 chunks; past that the
 * remaining low-relevance chunks keep their original position.
 */
export const MAX_ANNOTATION_OVERHEAD_CHARS = 1200;

function chunkNoul(): DecisionSpec['questions'][string] {
  return noul(QUESTION_INSTRUCTIONS, QUESTION_CRITERIA);
}

/**
 * Slice tool output text into (~chunkSizeChars) line-boundary chunks.
 * Chunks never split mid-line, so `chunks.map(c => c.text).join('\n')`
 * reconstructs the input byte-identically.
 */
export function chunkToolOutputText(text: string, chunkSizeChars: number): ToolAdmissionChunk[] {
  const lines = text.split('\n');
  const chunks: ToolAdmissionChunk[] = [];
  let current: string[] = [];
  let currentSize = 0;
  const flush = (): void => {
    if (current.length === 0) return;
    const id = `c${chunks.length + 1}`;
    chunks.push({
      id,
      firstLine: (current[0] ?? '').slice(0, FIRST_LINE_MAX),
      sizeChars: currentSize,
      text: current.join('\n'),
    });
    current = [];
    currentSize = 0;
  };
  for (const line of lines) {
    current.push(line);
    currentSize += line.length + 1; // +1 reconciles the join('\n') separator
    if (currentSize >= chunkSizeChars) flush();
  }
  flush();
  return chunks;
}

/** Normalize the hook-provided state: caps per plan §7.4 (state minimization). */
export function buildToolAdmissionState(raw: unknown): ToolAdmissionState {
  // engine.decide passes the whole DecisionInput ({ state, sessionId,
  // questionIds }) — unwrap the state member when present.
  const call = raw as { state?: unknown } | undefined;
  const input = ((call && typeof call === 'object' && 'state' in call ? call.state : raw) ??
    {}) as Partial<ToolAdmissionState>;
  return {
    taskHint: typeof input.taskHint === 'string' ? input.taskHint.slice(0, TASK_HINT_MAX) : '',
    ...(input.goalHint !== undefined
      ? { goalHint: String(input.goalHint).slice(0, TASK_HINT_MAX) }
      : {}),
    ...(input.toolName !== undefined
      ? { toolName: String(input.toolName).slice(0, FIRST_LINE_MAX) }
      : {}),
    chunks: (Array.isArray(input.chunks) ? input.chunks : []).map((chunk) => ({
      id: String((chunk as ToolAdmissionChunk)?.id ?? ''),
      firstLine: String((chunk as ToolAdmissionChunk)?.firstLine ?? '').slice(0, FIRST_LINE_MAX),
      sizeChars: Number((chunk as ToolAdmissionChunk)?.sizeChars ?? 0),
      text: String((chunk as ToolAdmissionChunk)?.text ?? '').slice(0, CHUNK_TEXT_MAX),
    })),
  };
}

/** The one-line text marker that travels with a reordered chunk. */
export function admissionMarkerLine(chunkId: string): string {
  return `[low relevance: ${chunkId}]`;
}

/**
 * Policy: rank, never remove. Chunks with P(keep) below `keepThreshold` move to
 * the end of the block with a marker line, up to the annotation budget; every
 * other chunk (high-relevance, unanswered, over budget) keeps its place.
 * Requires `state.chunks` to carry the chunk order.
 */
function toolAdmissionPolicy(
  answers: Record<string, unknown>,
  ctx: { input: { state: unknown } },
  keepThreshold: number,
): DecisionOutcome {
  const chunks = buildToolAdmissionState(ctx.input.state).chunks;
  // A single chunk has nothing to rank; keep-all also avoids marker churn on
  // results that barely crossed the chunking threshold.
  if (chunks.length < 2) return { action: 'keep-all' };

  const low: string[] = [];
  const annotations: Record<string, string> = {};
  let overhead = 0;
  for (const chunk of chunks) {
    const answer = answers[chunk.id] as { type?: string; probability?: number } | undefined;
    if (answer?.type !== 'noul' || typeof answer.probability !== 'number') continue;
    if (answer.probability >= keepThreshold) continue;
    const marker = admissionMarkerLine(chunk.id);
    // Budget exhausted: the chunk stays where it is (an unmarked move would be
    // invisible to the model, so it would only shuffle bytes).
    if (overhead + marker.length + 1 > MAX_ANNOTATION_OVERHEAD_CHARS) continue;
    overhead += marker.length + 1;
    low.push(chunk.id);
    annotations[chunk.id] = marker;
  }
  if (low.length === 0) return { action: 'keep-all' };

  const moved = new Set(low);
  return {
    action: 'reorder',
    order: [...chunks.filter((chunk) => !moved.has(chunk.id)).map((chunk) => chunk.id), ...low],
    annotations,
  };
}

const TOOL_ADMISSION_FALLBACK: DecisionOutcome = { action: 'keep-all' };

/**
 * Per-call spec: variable chunk arity is expressed by generating one noul
 * question per chunk id (instructions are chunk-agnostic; chunk identity comes
 * from the state). `keepThreshold` is the call's config cutoff, so the policy
 * stays config-driven without widening the policy context. `toolAdmissionSpec`
 * is the registry-facing canonical instance.
 */
export function createToolAdmissionSpec(
  chunkIds: string[],
  opts: { keepThreshold?: number } = {},
): DecisionSpec {
  const questions: Record<string, ReturnType<typeof chunkNoul>> = {};
  for (const id of chunkIds) questions[id] = chunkNoul();
  const keepThreshold = opts.keepThreshold ?? DEFAULT_ADMISSION_KEEP_THRESHOLD;
  return defineDecision({
    id: TOOL_ADMISSION_POINT_ID,
    // v2: reorder + annotate (v1 evicted chunks behind a pointer line).
    version: 2,
    questions,
    buildState: buildToolAdmissionState,
    // Cast keeps the shared policy over the widened generic answers map.
    policy: ((answers: Record<string, unknown>, ctx: { input: { state: unknown } }) =>
      toolAdmissionPolicy(answers, ctx, keepThreshold)) as DecisionSpec['policy'],
    fallback: TOOL_ADMISSION_FALLBACK,
  });
}

/** Canonical registered instance (one-chunk template; hooks create per-call specs). */
export const toolAdmissionSpec: DecisionSpec = createToolAdmissionSpec(['c1']);

/** Default feature values mirrored from the judge section (hook read helper). */
export function admissionFeatureValues(config: JudgeSectionConfig | undefined): {
  chunkSizeChars: number;
  keepThreshold: number;
} {
  const features = config?.features?.admission;
  return {
    chunkSizeChars: features?.chunkSizeChars ?? 2000,
    keepThreshold: features?.keepThreshold ?? DEFAULT_ADMISSION_KEEP_THRESHOLD,
  };
}

/**
 * Render the ranked block: `order` permutes the chunks, an annotated id gets
 * its marker line directly above its bytes. Returns `undefined` — the
 * byte-equal no-op — for `keep-all` and for any outcome that is not a total
 * permutation of the input (a malformed outcome must never lose a chunk).
 */
export function applyAdmissionOrder(
  chunks: ToolAdmissionChunk[],
  outcome: DecisionOutcome,
): string | undefined {
  if (outcome.action !== 'reorder') return undefined;
  if (outcome.order.length !== chunks.length) return undefined;
  const remaining = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  const ordered: ToolAdmissionChunk[] = [];
  for (const id of outcome.order) {
    const chunk = remaining.get(id);
    if (!chunk) return undefined; // unknown or repeated id
    remaining.delete(id);
    ordered.push(chunk);
  }
  if (remaining.size > 0) return undefined; // an input chunk would be dropped
  return ordered
    .map((chunk) => {
      const marker = outcome.annotations[chunk.id];
      return marker ? `${marker}\n${chunk.text}` : chunk.text;
    })
    .join('\n');
}
