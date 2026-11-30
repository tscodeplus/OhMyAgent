/**
 * Server-side reasoning policy.
 *
 * Resolves a configured thinking *policy* (`auto`, or any concrete level) to a
 * concrete level for one turn. This is the only place where `auto` is turned
 * into a level: pi-mono has no notion of `auto`, and
 * `clampThinkingLevel(model, "auto")` silently returns the model's first
 * supported level — "off" — which is how a configured `auto` used to disable
 * reasoning with no error and no log.
 *
 * The rules are deliberately order-sensitive:
 *   (a) an explicit off (policy `off`, or `forceOff`) is never overridden;
 *   (b) an explicit level is kept when the model supports it and otherwise
 *       clamped to the nearest supported level;
 *   (c) `auto` scores the message with language-independent structural signals
 *       first; the zh-CN and en keyword tables below only reinforce that score;
 *   (d) on a reasoning-capable model `auto` never resolves to `off`;
 *   (e) escalation is capped at `maxLevel` (default `high`);
 *   (f) a single weak signal does not de-escalate: `auto` drops a level only
 *       on positive evidence of a simpler task (score 2), otherwise it keeps
 *       the previous turn's level.
 *
 * Nothing here reads a locale setting: the policy is about the *user's message*
 * and the *model*, not about the UI language.
 */

import { clampThinkingLevel, getSupportedThinkingLevels, type Model } from '@earendil-works/pi-ai';
import type { Api } from '../pi-mono/ai/types.js';
import { REASONING_LEVELS, isReasoningLevel, type ReasoningLevel } from './reasoning-levels.js';

/** Highest level `auto` may escalate to unless the caller overrides it. */
const DEFAULT_MAX_LEVEL: ReasoningLevel = 'high';

/** Mid tier used when the policy has no signal and there is no history. */
const MODEL_DEFAULT_LEVEL: ReasoningLevel = 'medium';

/**
 * Multi-step connectors — the strongest cheap signal that a message asks for
 * planning rather than a one-shot answer. Counting is purposefully
 * language-independent: it looks at the shape of the request, not its words.
 */
const MULTI_STEP_RE =
  /\b(?:first|firstly|second|secondly|third|then|next|finally|afterwards|meanwhile|step\s*\d+)\b|首先|其次|再次|接着|然后|之后|最后|步骤|并且|同时|另外|第一|第二|第三/giu;

/** Verbs that imply acting on the repository rather than chatting about it. */
const TOOL_INTENT_RE =
  /\b(?:search|find|read|open|run|execute|edit|modify|fix|write|create|delete|install|build|compile|test|deploy|debug|refactor)\b|搜索|查找|读取|打开|运行|执行|编辑|修改|修复|创建|删除|安装|构建|编译|测试|部署|调试|重构/iu;

/**
 * Reinforcement vocabulary. zh-CN and English only — a message in any other
 * language still gets the full structural score. These are not translated from
 * UI_LANGUAGE; they are two fixed tables that nudge an already-computed score.
 */
const REASONING_VOCABULARY_RE =
  /\b(?:plan|design|architect\w*|analy[sz]\w*|evaluat\w*|compar\w*|refactor\w*|implement\w*|debug\w*|migrat\w*|report|strateg\w*|why|explain|trade-?offs?|step-by-step)\b|计划|方案|架构|设计|分析|评估|比较|对比|重构|实现|调试|迁移|报告|策略|为什么|解释|步骤|权衡/iu;

export type ThoughtLevelSource = 'user' | 'rule' | 'default';

export interface ThoughtLevelInput {
  /** Configured policy: a concrete level, `auto`, or (from a stale config) anything else. */
  policy: string;
  /** The model the turn will actually use. Undefined means "no capability data". */
  model?: Model<Api>;
  /** The user's message for this turn. The only content the rules look at. */
  userText?: string;
  /** Last turn's concrete level, kept when the rules have no signal. */
  previousLevel?: string;
  hasAttachments?: boolean;
  hasCodeBlock?: boolean;
  /** Caller-level kill switch (e.g. a judge verdict): off, no escalation. */
  forceOff?: boolean;
}

export interface ResolvedThoughtLevel {
  level: ReasoningLevel;
  source: ThoughtLevelSource;
  reason: string;
}

export interface ResolveThoughtLevelOptions {
  /** Cap on escalation from `auto`. Defaults to `high`. */
  maxLevel?: ReasoningLevel;
}

interface SignalScore {
  score: number;
  hits: string[];
}

function scoreUserText(input: ThoughtLevelInput): SignalScore {
  const text = input.userText ?? '';
  const hits: string[] = [];
  let score = 0;

  // Length: a long request carries more context to weigh.
  if (text.length >= 400) {
    score += 2;
    hits.push('long-text');
  } else if (text.length >= 120) {
    score += 1;
    hits.push('medium-text');
  }

  // Several question marks mean several things to work through.
  const questions = text.match(/[?？]/g)?.length ?? 0;
  if (questions >= 2) {
    score += 1;
    hits.push('multi-question');
  }

  // Code or attachments mean the model has material to reason over.
  if (input.hasCodeBlock === true || text.includes('```')) {
    score += 2;
    hits.push('code');
  }
  if (input.hasAttachments === true) {
    score += 2;
    hits.push('attachments');
  }

  // Ordered steps: one connector is a hint, two or more is a plan.
  const steps = text.match(MULTI_STEP_RE)?.length ?? 0;
  if (steps >= 2) {
    score += 2;
    hits.push('multi-step');
  } else if (steps === 1) {
    score += 1;
    hits.push('step');
  }

  if (TOOL_INTENT_RE.test(text)) {
    score += 1;
    hits.push('tool-intent');
  }

  if (REASONING_VOCABULARY_RE.test(text)) {
    score += 1;
    hits.push('reasoning-vocabulary');
  }

  return { score, hits };
}

/**
 * Map a signal score to a level. A score of 1 is deliberately NOT mapped:
 * one weak signal (a bare "fix"/"edit" verb) is not evidence that the turn is
 * simple, it is the absence of evidence for escalation. Mapping it down would
 * reproduce pi-jev's failure mode, where a two-word follow-up mid-refactor
 * dropped the session's level. 0 and 1 both fall through to the low-confidence
 * branch, which keeps the previous level.
 */
function levelForScore(score: number): ReasoningLevel | undefined {
  if (score >= 3) return 'high';
  if (score === 2) return 'medium';
  return undefined;
}

function supportedLevels(model: Model<Api> | undefined): ReasoningLevel[] {
  if (!model) return [...REASONING_LEVELS];
  return getSupportedThinkingLevels(model) as ReasoningLevel[];
}

/** Cap escalation at maxLevel; de-escalation is never capped. */
function capLevel(level: ReasoningLevel, maxLevel: ReasoningLevel): ReasoningLevel {
  const maxIndex = REASONING_LEVELS.indexOf(maxLevel);
  return REASONING_LEVELS.indexOf(level) > maxIndex ? maxLevel : level;
}

/**
 * Return `level` narrowed to what `model` supports. `clampThinkingLevel` is
 * only ever called with a concrete level — the guard in `resolution()` is the
 * backstop if that ever stops being true.
 */
function clampToModel(model: Model<Api> | undefined, level: ReasoningLevel): ReasoningLevel {
  if (!model) return level;
  return clampThinkingLevel(model, level) as ReasoningLevel;
}

function resolution(
  level: string,
  source: ThoughtLevelSource,
  reason: string,
): ResolvedThoughtLevel {
  if (!isReasoningLevel(level)) {
    // "auto" (or anything else non-concrete) escaping would reach pi-mono,
    // which silently degrades it to the model's first level — usually "off".
    throw new Error(
      `reasoning-policy produced a non-concrete thinking level "${level}" (${reason})`,
    );
  }
  return { level, source, reason };
}

export function resolveThoughtLevel(
  input: ThoughtLevelInput,
  options: ResolveThoughtLevelOptions = {},
): ResolvedThoughtLevel {
  const maxLevel = options.maxLevel ?? DEFAULT_MAX_LEVEL;
  const model = input.model;

  // (a) An explicit off always wins.
  if (input.forceOff === true) return resolution('off', 'default', 'forced-off');
  if (input.policy === 'off') return resolution('off', 'user', 'policy:off');

  // (b) An explicit level: keep it when supported, else take the nearest one.
  if (isReasoningLevel(input.policy)) {
    return resolution(clampToModel(model, input.policy), 'user', `policy:${input.policy}`);
  }

  // (c) `auto`. An unknown policy (config validation rejects those at startup,
  // but a stale per-model value can still arrive) is treated as `auto` so it
  // can never fall through to "off".
  const unknownPolicy = input.policy === 'auto' ? '' : `:unknown-policy(${input.policy})`;
  const signals = scoreUserText(input);
  const ruleLevel = levelForScore(signals.score);
  if (ruleLevel) {
    const level = clampToModel(model, capLevel(ruleLevel, maxLevel));
    return resolution(level, 'rule', `auto:${signals.hits.join('+')}${unknownPolicy}`);
  }

  // Low confidence: stay where the previous turn was, when the model still
  // supports it. Otherwise use the model default — never "off" on a model that
  // can reason.
  const previousLevel = input.previousLevel;
  if (
    previousLevel &&
    isReasoningLevel(previousLevel) &&
    supportedLevels(model).includes(previousLevel)
  ) {
    return resolution(
      previousLevel,
      'default',
      `auto:low-confidence:keep-previous${unknownPolicy}`,
    );
  }
  return resolution(
    clampToModel(model, MODEL_DEFAULT_LEVEL),
    'default',
    `auto:low-confidence:model-default${unknownPolicy}`,
  );
}
