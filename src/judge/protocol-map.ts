/**
 * Wire protocol mapping: OhMyAgent question/answer shapes ↔ pi-mono
 * ClassifierQuestion/ClassifierAnswer (src/pi-mono/ai/types.ts), plus the
 * fail-closed answer validation the engine runs before anything touches
 * behavior (plan §7.5 — never silently normalize into "plausible" answers).
 */

import type {
  ClassifierAnswer,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierOptions,
  ClassifierQuestion,
  ClassifierResult,
} from '@earendil-works/pi-ai';
import {
  classifySystemOne,
  type ResolvedSystemOneCompat,
  type SystemOneTransport,
} from '../pi-mono/ai/api/system-one-shared.js';
import { isRecord } from '../pi-mono/ai/api/classifier-shared.js';
import {
  DEFAULT_GRAY_BAND,
  type ChoiceQ,
  type GrayBand,
  type JudgeAnswer,
  type JudgeEntryConfig,
  type JudgeQuestion,
  type NoulQ,
  type ScoreQ,
} from './types.js';

// ─── Custom relay judges (plan §8.1 `judge.judges`, milestone M5) ──────────

/** Default System One model id a relay judge is assumed to serve (entry `model` overrides). */
export const CUSTOM_JUDGE_DEFAULT_MODEL = 'jev-latest';

/**
 * v1.4.0 System One transports auto-detect image-input compat. Relay judges hide
 * behind custom baseUrls, so detect off the host the same way upstream's
 * typesafe transport does: OpenRouter hosts take image_url state parts (no
 * opt-in header); anything else follows TypeSafe (assets + opt-in header).
 */
const detectRelayCompat = (model: ClassifierModel<ClassifierApi>): ResolvedSystemOneCompat =>
  model.provider === 'openrouter' || model.baseUrl.includes('openrouter.ai')
    ? { imageInput: 'state-image-urls', sendImageOptInHeader: false }
    : { imageInput: 'assets', sendImageOptInHeader: true };

/** Classifier api id tagged onto custom `http`-type judge results (open ClassifierApi union). */
export const SYSTEM_ONE_HTTP_API = 'system-one-http';

/**
 * Wire transports for the two custom-judge protocols (plan §8.1 `judges` entries):
 * - `typesafe`: the typesafe-system-one envelope — POST `<baseUrl>/systemone` with
 *   `{ model, state, questions }` (the exact wire OpenCode/OpenRouter serve);
 * - `http`: the plain System One wire — POST `baseUrl` verbatim with
 *   `{ state, questions }`, expecting `{ answers, usage }` back.
 * Both share classifySystemOne's fail-closed answer parsing and never reject.
 */
/**
 * Relays that emit a different meaning for the answer `confidence` field
 * (Laya: normalized entropy, where <0.5 means nothing about calibration) break
 * the engine's gray-zone rules, which were calibrated on Jev's semantics:
 * such relay answers get escalated regardless of their actual backing.
 * Rewire `confidence` to the answer-backing probability mass when the relay
 * supplies one (`answer_confidence`, then `x_jev_confidence`); only
 * choice/score answers — noul carries no confidence on the Jev wire. The
 * relay's raw fields stay on the answer for any caller that wants them.
 */
function normalizeJevConfidence(body: Record<string, unknown>): Record<string, unknown> {
  const answers = body.answers;
  if (!isRecord(answers)) return body;
  for (const answer of Object.values(answers)) {
    if (!isRecord(answer)) continue;
    if (answer.type !== 'choice' && answer.type !== 'score') continue;
    const candidates = [answer.answer_confidence, answer.x_jev_confidence];
    const jev = candidates.find(
      (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1,
    );
    if (jev !== undefined) answer.confidence = jev;
  }
  return body;
}

export function customJudgeTransport(type: JudgeEntryConfig['type']): SystemOneTransport {
  if (type === 'typesafe') {
    return {
      api: 'typesafe-system-one',
      label: 'Custom typesafe relay',
      detectCompat: detectRelayCompat,
      url: (model) => new URL('systemone', `${model.baseUrl.replace(/\/+$/u, '')}/`),
      payload: (model, request) => ({ model: model.id, ...request }),
      output: (body) => {
        if (!isRecord(body))
          throw new Error('Custom typesafe relay returned an unexpected response');
        return normalizeJevConfidence(body);
      },
    };
  }
  return {
    api: SYSTEM_ONE_HTTP_API,
    label: 'System One HTTP relay',
    detectCompat: detectRelayCompat,
    url: (model) => new URL(model.baseUrl),
    payload: (_model, request) => request,
    output: (body) => {
      if (!isRecord(body)) throw new Error('System One HTTP relay returned an unexpected response');
      return body;
    },
  };
}

/** The synthetic classifier model entry a custom judge tier classifies against. */
export function customJudgeModel(entry: JudgeEntryConfig): ClassifierModel<ClassifierApi> {
  return {
    type: 'classifier',
    id: entry.model || CUSTOM_JUDGE_DEFAULT_MODEL,
    name: `Custom judge (${entry.type})`,
    api: customJudgeTransport(entry.type).api,
    provider: 'custom-judge',
    baseUrl: entry.baseUrl ?? '',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32000,
  };
}

/**
 * Classify through a custom relay judge entry (JudgeResolver builds the tier).
 * `options.apiKey` must already be resolved from the entry's `apiKeyEnv`;
 * classifySystemOne turns a missing key into a `stopReason: "error"` result.
 */
export function classifyCustomJudge(
  entry: JudgeEntryConfig,
  context: ClassifierContext,
  options: ClassifierOptions | undefined,
): Promise<ClassifierResult> {
  return classifySystemOne(
    customJudgeTransport(entry.type),
    customJudgeModel(entry),
    context,
    options,
  );
}

/**
 * OhMyAgent question → pi-mono ClassifierQuestion.
 *
 * - `noul` maps to wire type `bool` (system-one calls the public type `noul`);
 *   when the builder received no criteria, the criteria FIELD IS OMITTED —
 *   never an empty object (system-one-shared spreads the question as-is).
 * - `choice` criteria with `null` description → empty string description.
 */
export function toClassifierQuestion(question: JudgeQuestion): ClassifierQuestion {
  switch (question.type) {
    case 'noul': {
      // Wire shape: public `bool` → TypeSafe noul (system-one-shared spreads
      // the question as-is, so omitting criteria here omits it on the wire).
      const base: {
        type: 'bool';
        instructions: string;
        criteria?: { true: string; false: string };
      } = {
        type: 'bool',
        instructions: question.instructions,
        ...(question.criteria
          ? { criteria: { true: question.criteria.true, false: question.criteria.false } }
          : {}),
      };
      return base as ClassifierQuestion;
    }
    case 'choice': {
      const criteria: Record<string, string> = {};
      for (const [key, description] of Object.entries(question.criteria)) {
        criteria[key] = description ?? '';
      }
      return { type: 'choice', instructions: question.instructions, criteria };
    }
    case 'score':
      return { type: 'score', instructions: question.instructions, criteria: question.criteria };
  }
}

export function toClassifierQuestions(
  questions: Record<string, JudgeQuestion>,
): Record<string, ClassifierQuestion> {
  const out: Record<string, ClassifierQuestion> = {};
  for (const [id, question] of Object.entries(questions)) {
    out[id] = toClassifierQuestion(question);
  }
  return out;
}

/**
 * pi-mono ClassifierAnswer → JudgeAnswer, fail-closed.
 * Returns `undefined` for anything that does not match its question exactly:
 * missing fields, wrong shapes, choice keys outside the question criteria —
 * discarded, never coerced.
 */
export function toJudgeAnswer(
  question: JudgeQuestion,
  answer: ClassifierAnswer | undefined,
): JudgeAnswer | undefined {
  if (!answer) return undefined;
  switch (question.type) {
    case 'noul': {
      if (answer.type !== 'bool') return undefined;
      const p = answer.probability;
      return typeof p === 'number' && Number.isFinite(p)
        ? { type: 'noul', probability: p }
        : undefined;
    }
    case 'choice': {
      if (answer.type !== 'choice') return undefined;
      if (typeof answer.choice !== 'string') return undefined;
      if (!(answer.choice in question.criteria)) return undefined;
      const probabilities: Record<string, number> = {};
      for (const [key, probability] of Object.entries(answer.probabilities ?? {})) {
        if (
          key in question.criteria &&
          typeof probability === 'number' &&
          Number.isFinite(probability)
        ) {
          probabilities[key] = probability;
        }
      }
      const conf = answer.confidence;
      const confidence = typeof conf === 'number' && Number.isFinite(conf) ? conf : undefined;
      if (confidence === undefined) return undefined;
      return { type: 'choice', choice: answer.choice, probabilities, confidence };
    }
    case 'score': {
      if (answer.type !== 'score') return undefined;
      const s = answer.score;
      const conf = answer.confidence;
      if (typeof s !== 'number' || !Number.isFinite(s)) return undefined;
      if (typeof conf !== 'number' || !Number.isFinite(conf)) return undefined;
      return { type: 'score', score: s, confidence: conf };
    }
  }
}

/**
 * Gray-zone detection (cascade escalation trigger, impl doc §3.1 step 6):
 * - noul: probability inside the point's open gray band (default 0.25..0.75);
 * - choice: confidence below the band midpoint (choice is a relative judgment —
 *   its confidence is the margin);
 * - score: same as choice.
 *
 * `band` is the POINT's band (`judge.points.<id>.grayBand`); the 0.25/0.75
 * pair is only what an unmeasured point inherits. The midpoint rule keeps the
 * default band identical to the historical fixed 0.5 confidence threshold.
 */
export function isGrayAnswer(
  question: JudgeQuestion,
  answer: JudgeAnswer,
  band: GrayBand = DEFAULT_GRAY_BAND,
): boolean {
  const [low, high] = band;
  // Answer and question types are validated together in validateAnswers(),
  // so the answer discriminant is authoritative here.
  switch (answer.type) {
    case 'noul':
      return answer.probability > low && answer.probability < high;
    case 'choice':
      return answer.confidence < (low + high) / 2;
    case 'score':
      return answer.confidence < (low + high) / 2;
  }
}

/**
 * Validate a whole result against a question map. Returns the valid answers,
 * whether any of them is gray, and WHICH keys are (the ledger keeps the latter
 * so a batch point can show which candidate hedged).
 */
export function validateAnswers(
  questions: Record<string, JudgeQuestion>,
  answers: Record<string, ClassifierAnswer | undefined>,
  band: GrayBand = DEFAULT_GRAY_BAND,
): { valid: Record<string, JudgeAnswer>; anyGray: boolean; grayKeys: string[] } {
  const valid: Record<string, JudgeAnswer> = {};
  const grayKeys: string[] = [];
  for (const [id, question] of Object.entries(questions)) {
    const answer = toJudgeAnswer(question, answers[id]);
    if (answer === undefined) continue;
    valid[id] = answer;
    if (isGrayAnswer(question, answer, band)) grayKeys.push(id);
  }
  return { valid, anyGray: grayKeys.length > 0, grayKeys };
}
