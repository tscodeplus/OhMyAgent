/**
 * Judge kernel core types (MyDocs/JEV_JUDGE_KERNEL_PLAN.md §5/§7,
 * MyDocs/JEV_JUDGE_KERNEL_IMPLEMENTATION.md §2).
 *
 * Three bounded question shapes (choice / noul / score) with calibrated
 * answers, the verdict ledger shape, and the decision-point spec contract.
 * This module intentionally has NO runtime imports — it is the dependency
 * floor of `src/judge/` (the protocol mapping to pi-mono classifier types
 * lives in `protocol-map.ts`).
 */

import type { ClassifierContext, ClassifierResult } from '@earendil-works/pi-ai';

// ─── Errors ────────────────────────────────────────────────────────────────

/** Raised for misconfiguration the user must correct (bad ref syntax, llm: placeholder, unknown model). */
export class JudgeError extends Error {
  readonly code: 'unsupported' | 'invalid-ref' | 'unknown-model' | 'not-classifier';

  constructor(code: JudgeError['code'], message: string) {
    super(message);
    this.name = 'JudgeError';
    this.code = code;
  }
}

// ─── Modes ─────────────────────────────────────────────────────────────────

/** Decision-point mode: `active` applies, `shadow` questions and records only, `off` never asks. */
export type JudgeMode = 'active' | 'shadow' | 'off';

/**
 * Default mode for a registered point that has no `judge.modes` entry.
 *
 * `active` — the verdict counts. mu (qybaihe/mu 0.3.13) ships
 * `{"modes":{"default":"active"}}` and 34 of its 41 points act from the first
 * run; the ledger (not a shadow period) is what tells you a point is not worth
 * its calls. Every point here is one config line away from `shadow`/`off`, and
 * a judge that is missing or unreachable is a strict no-op (§`spec.fallback`),
 * so acting by default cannot make behaviour worse than having no judge at all.
 */
export const DEFAULT_JUDGE_MODE: JudgeMode = 'active';

/**
 * Points that record their verdict but never apply it, even with the default
 * above. Two reasons to list one:
 *
 * 1. **Brand new** — no ledger evidence yet. A new point ships here for its
 *    first release; drop it once `worthALook()` has nothing to say (verdicts
 *    differ from the no-judge floor and come back on time).
 * 2. **Irreversible** — the action cannot be undone, so a confident mistake is
 *    permanent. `memory.merge` is the only one today: a merge rewrites stored
 *    memories, and `off` already keeps the LLM merge path, so shadow loses
 *    nothing while still producing the evidence to decide.
 */
export const SHADOW_BY_DEFAULT: readonly string[] = ['memory.merge'];

/** Effective default for one point when `judge.modes` says nothing about it. */
export function defaultJudgeModeFor(pointId: string): JudgeMode {
  return SHADOW_BY_DEFAULT.includes(pointId) ? 'shadow' : DEFAULT_JUDGE_MODE;
}

/**
 * THE precedence rule, shared by the engine, the status API and the diagnostic
 * audit so the panel can never show one mode while the ledger shows another:
 *
 *   1. the point's own entry — the only explicit "run this point" statement;
 *   2. the irreversible exception (`SHADOW_BY_DEFAULT`) — a merge cannot be
 *      undone, so a *bulk* `modes.default: active` must not enable it;
 *   3. the blanket `default`, when set;
 *   4. the point's own default.
 *
 * Step 2 sits above step 3 on purpose: the exception is a property of the
 * decision point, and one `default: active` (written by an older WebUI save)
 * used to silently turn the merge judge on.
 */
export function resolveJudgeMode(
  modes: Record<string, JudgeMode> | undefined,
  pointId: string,
): JudgeMode {
  const pinned = modes?.[pointId];
  if (pinned) return pinned;
  if (SHADOW_BY_DEFAULT.includes(pointId)) return 'shadow';
  return modes?.default ?? DEFAULT_JUDGE_MODE;
}

export type JudgmentSource = 'judge' | 'fallback';

/** Why a verdict fell back. Ledgered for every shadow/active line (never written for `off`). */
export type FallbackReason =
  /** off-mode: no call was made. */
  | 'mode-off'
  /** Circuit breaker open for this decision point. */
  | 'circuit-open'
  /** Every chain ref lacked a provider key (or the required provider env). */
  | 'no-key'
  /** Ref syntax not supported yet (e.g. the phase-3 `llm:` adapter). */
  | 'unsupported-ref'
  /** Model ref could not be resolved to a classifier model. */
  | 'unknown-model'
  /** Model returned answers that failed fail-closed validation (service itself healthy). */
  | 'parse-rejected'
  /** Judge call failed (network/provisionable error — feeds the circuit breaker). */
  | 'unavailable'
  /** Call aborted by the caller. */
  | 'aborted'
  /** Answer(s) landed in the calibrated gray zone and the cascade chain was exhausted. */
  | 'gray-zone';

// ─── Question builders (system-one choice/noul/score semantics) ────────────

export interface ChoiceQ {
  type: 'choice';
  instructions: string;
  /** `null` = self-explanatory label. Escape hatches (`other`/`none`) must carry a description. */
  criteria: Record<string, string | null>;
}

export interface NoulQ {
  type: 'noul';
  instructions: string;
  criteria?: { true: string; false: string };
}

export interface ScoreQ {
  type: 'score';
  instructions: string;
  criteria: string[];
}

export type JudgeQuestion = ChoiceQ | NoulQ | ScoreQ;

export const choice = (instructions: string, criteria: Record<string, string | null>): ChoiceQ => ({
  type: 'choice',
  instructions,
  criteria,
});
export const noul = (instructions: string, criteria?: { true: string; false: string }): NoulQ => ({
  type: 'noul',
  instructions,
  ...(criteria ? { criteria } : {}),
});
export const score = (instructions: string, criteria: string[]): ScoreQ => ({
  type: 'score',
  instructions,
  criteria,
});

// ─── Answers / verdicts ────────────────────────────────────────────────────

/**
 * A bounded answer with a calibrated probability.
 * `noul` probability IS the uncertainty (0.5 = maximally unsure) — no
 * confidence field; `choice`/`score` carry confidence.
 */
export type JudgeAnswer =
  | { type: 'noul'; probability: number }
  | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: 'score'; score: number; confidence: number };

export type JudgeAnswerMap = Record<string, JudgeAnswer>;

/** One judged decision for `pointId`. Returned by `JudgeEngine.decide/decideMany` — these never reject. */
/** One tier's failure detail carried on a fallback Verdict (diagnostics only). */
export interface VerdictTierFailure {
  judgeId: string;
  /** Bounded provider error detail (e.g. "System One API error (403): ...FreeTierError..."). */
  error: string;
}

export interface Verdict {
  pointId: string;
  /** spec.id + version (e.g. "tool.admission@v1") so ledger stats can track wording evolution. */
  decisionId: string;
  /** Validated judge answers; `{}` when the call fell back. */
  answers: JudgeAnswerMap;
  /**
   * Fallback only (`fallbackReason === 'gray-zone'`): the answers that landed
   * in the calibrated gray zone. They are otherwise discarded, which left the
   * autopilot's gray rate unexplainable from the ledger alone.
   */
  grayAnswers?: JudgeAnswerMap;
  /** Fallback only: the answer keys that were gray (e.g. `['k3']` in a batch). */
  grayKeys?: string[];
  /** Winning judge (e.g. "opencode/jev-1.13") or "" when unanswered. */
  judgeId: string;
  source: JudgmentSource;
  fallbackReason?: FallbackReason;
  /** Per-tier failure details for the tiers tried before falling back (may be unset). */
  tierErrors?: VerdictTierFailure[];
  latencyMs: number;
  usage?: { input: number; output: number };
  /** Effective mode — hook points read this, not their own config. */
  mode: JudgeMode;
  /**
   * Behavior decision: `spec.policy(...)` in active mode, `spec.fallback`
   * otherwise (shadow/off/unanswered). Hook points MUST apply only this
   * field; `answers` are for the ledger and shadow audits.
   */
  outcome: DecisionOutcome;
}

// ─── Decision specs ───────────────────────────────────────────────────────

/** Input for one decide() call: minimal sanitized state plus an optional subset of question ids. */
export interface DecisionInput {
  /** buildState product — minimized, secrets stripped (plan §7.4). */
  state: unknown;
  questionIds?: string[];
  /** Session id for the ledger file path; defaults to "unknown" when omitted. */
  sessionId?: string;
}

/** Context handed to `spec.policy`. Individual decision points extend it via generics in phase 1. */
export interface PolicyContext {
  mode: JudgeMode;
  input: DecisionInput;
}

/** What a decision point changes. Bounded set — new actions are added per decision point, not invented per call. */
export type DecisionOutcome =
  | { action: 'keep-all' }
  | { action: 'keep'; ids: string[] }
  /**
   * Rank without removing: `order` permutes the caller's item ids, and
   * `annotations` maps annotated ids to a one-line marker rendered with them
   * (tool.admission). Every input id must appear exactly once in `order`.
   */
  | { action: 'reorder'; order: string[]; annotations: Record<string, string> }
  | { action: 'discard' }
  | { action: 'replace'; find: string; replacement: string }
  | { action: 'none' }
  | { action: 'proceed' }
  | { action: 'ask' }
  /** Steering prompt for an ongoing turn (turn.drift) or an end-of-turn nudge (turn.completion). */
  | { action: 'steer'; message: string }
  | { action: 'route'; choice: string };

/**
 * A decision point: its questions, an applied policy (active mode only) and
 * the safe fallback used whenever there is no judgment (fail open to the
 * pre-judge behavior — plan §5 lifecycle rule 2).
 */
export interface DecisionSpec<
  TQuestions extends Record<string, JudgeQuestion> = Record<string, JudgeQuestion>,
> {
  id: string;
  /** Bump when wording/policy semantics change; the ledger keys on (id, version). */
  version: number;
  questions: TQuestions;
  /** Build the minimal state for this point from the caller-provided input. */
  buildState?: (input: DecisionInput) => unknown;
  /** Applied only in active mode; the result goes into `Verdict.outcome`. */
  policy?: (answers: JudgeAnswerMap, ctx: PolicyContext) => DecisionOutcome;
  /** No-verdict behavior — must equal the pre-judge behavior exactly. */
  fallback: DecisionOutcome;
}

/** Type-preserving identity — documents that a literal is a full DecisionSpec. */
export const defineDecision = <TQuestions extends Record<string, JudgeQuestion>>(
  spec: DecisionSpec<TQuestions>,
): DecisionSpec<TQuestions> => spec;

// ─── Judge chain (resolver output) ────────────────────────────────────────

/**
 * One candidate judge. `classify` maps to pi-mono `Models.classify` and, like
 * it, resolves with `stopReason: "error"` results — implementations must not
 * reject for request-level failures.
 */
export interface JudgeTier {
  /** e.g. "opencode/jev-1.13". */
  judgeId: string;
  classify(
    context: ClassifierContext,
    opts: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<ClassifierResult>;
}

/** The resolved cascade for one decision point. Empty `tiers` = nothing usable. */
export interface ResolvedJudgeChain {
  tiers: JudgeTier[];
  /** Chain refs dropped because the provider had no key; reported once per startup. */
  noKeyRefs: string[];
  /** Chain refs that could not be parsed/resolved at all. */
  unresolvableRefs: string[];
}

/** Engine-facing resolver: pointId → ordered cascade. Injected (the mock in tests is just a stub of this). */
export type JudgeModelResolver = (pointId: string) => ResolvedJudgeChain;

// ─── Config section (schema lives in src/app/config.ts; shape mirrored here) ──

export interface JudgeEntryConfig {
  type: 'typesafe' | 'http';
  baseUrl?: string;
  /** Inline API key. Simplest option; read at hot-reload time, no restart needed.
   *  For cloud relays prefer apiKeyEnv so the key never lives in a synced file. */
  apiKey?: string;
  /** Environment variable NAME that holds the key (alternative to inline apiKey). */
  apiKeyEnv?: string;
  /** System One model id the relay serves. Default: CUSTOM_JUDGE_DEFAULT_MODEL ('jev-latest'). */
  model?: string;
}

/**
 * Calibrated gray band for one point: `[low, high]` in 0..1.
 *
 * `noul` answers whose probability falls inside the open interval are
 * uncertain; `choice`/`score` answers whose confidence is below the band's
 * midpoint are (the midpoint of `[0.25, 0.75]` is the historical 0.5).
 */
export type GrayBand = readonly [low: number, high: number];

/**
 * The global fallback band. Every point's numbers are supposed to come from
 * its own measured answer distribution (`judge.points.<id>.grayBand`); this
 * pair is only what an unmeasured point inherits.
 */
export const DEFAULT_GRAY_BAND: GrayBand = [0.25, 0.75];

/** Per-point override block (`judge.points.<id>`). */
export interface JudgePointConfig {
  /** Per-point gray band; absent → DEFAULT_GRAY_BAND. */
  grayBand?: GrayBand;
}

/** The `judge:` section of config.yaml — the only source of truth (plan §8.1). */
export interface JudgeSectionConfig {
  enabled: boolean;
  /** Explicit primary judge provider — no implicit env-detection chain. */
  provider?: string;
  /** Model ref within `provider` (e.g. "jev-1.13"). */
  modelRef?: string;
  /** Explicit cascade chain members, ref-syntax strings. Empty/absent = no cascade. */
  fallbackTiers?: string[];
  /**
   * Full ordered chain as the WebUI writes it (bare provider ids = added but
   * model-less groups; `judges.<name>` refs; `provider/model` refs). Present
   * and non-empty → replaces the [provider/modelRef, ...fallbackTiers] legacy
   * derivation; routes[pointId] still overrides everything.
   */
  chain?: string[];
  /** Per-point override: replaces the whole chain for that point. */
  routes?: Record<string, string[]>;
  /**
   * modes[pointId] ?? modes.default; unset → defaultJudgeModeFor(pointId)
   * (`active`, except the points in SHADOW_BY_DEFAULT).
   */
  modes: Record<string, JudgeMode>;
  /** Per-point knobs (measured gray bands). */
  points?: Record<string, JudgePointConfig>;
  /**
   * Automatic promotion/demotion is retired (`enabled: false`): the gates in
   * `src/judge/autopilot.ts` stay as diagnostics over the ledger, but nothing
   * writes `judge.modes` on its own any more. Absent = disabled.
   */
  autopilot?: { enabled?: boolean };
  /** Custom judges (phase-M5); keys may be inline (apiKey) or via apiKeyEnv. */
  judges?: Record<string, JudgeEntryConfig>;
  features: {
    testLogFold: 'off' | 'rules';
    admission: {
      chunkSizeChars: number;
      keepThreshold: number;
    };
    /**
     * context.compact mode (impl doc §4.6): default 'llm' keeps the current
     * LLM-summary compression byte-identical; 'judged' enables the judged
     * pre-compaction prune (the point mode gates whether the judge is asked).
     */
    compact?: 'llm' | 'judged';
  };
  timeoutMs: number;
  /** Persist the judged state into ledger lines (contains user content — default off). */
  recordState: boolean;
}
