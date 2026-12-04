/**
 * JudgeEngine (impl doc §3.1) — decide/decideMany for one decision point.
 *
 * Execution order:
 *   1. mode check (resolveJudgeMode: point entry → blanket default → point default)
 *      — `off`: not asked, NO ledger line, fallback verdict returned;
 *   2. circuit-breaker check (per decision point);
 *   3. judge chain resolution (JudgeModelResolver — injected, no network);
 *   4. per tier: classify with timeoutMs + merged AbortSignal (classify never
 *      rejects; stopReason checked; aborts/throws are tier failures);
 *   5. fail-closed validation (invalid answers discarded; ALL invalid or the
 *      call failed → next tier, fallbackReason recorded);
 *   6. gray-zone cascade escalation to the next tier; chain exhausted → fallback;
 *   7. policy applied ONLY in active mode; ledger line for every non-off call.
 *
 * decide/decideMany NEVER reject — every failure lands in spec.fallback and is
 * ledgered. The policy result is returned in Verdict.outcome; hook points must
 * apply only that field, never the raw answers (shadow stays behavior-neutral).
 */

import type { ClassifierAnswer, ClassifierQuestion, ClassifierResult } from '@earendil-works/pi-ai';
import type { Logger } from 'pino';
import { JudgeCircuitBreaker } from './circuit-breaker.js';
import type { FreeJevMonitor } from './free-jev.js';
import { isFreeJevJudgeId } from './free-jev.js';
import { JudgeLedger } from './ledger.js';
import { notifyJudgeEnd, notifyJudgeStart } from './observers.js';
import { outcomeEquals } from './outcome.js';
import { toClassifierQuestions, validateAnswers } from './protocol-map.js';
import {
  DEFAULT_GRAY_BAND,
  resolveJudgeMode,
  type DecisionInput,
  type DecisionOutcome,
  type DecisionSpec,
  type FallbackReason,
  type GrayBand,
  type JudgeAnswerMap,
  type JudgeModelResolver,
  type JudgeQuestion,
  type JudgmentSource,
  type JudgeMode,
  type JudgeSectionConfig,
  type JudgeTier,
  type ResolvedJudgeChain,
  type Verdict,
  type VerdictTierFailure,
} from './types.js';

/**
 * One decision call in flight. `watching` marks a call whose provider round has
 * been announced to the session's observers (src/judge/observers.ts), so the end
 * is reported exactly once and only for calls that actually asked a provider.
 */
interface JudgeCall {
  state: unknown;
  sessionId?: string;
  questionIds?: string[];
  watching?: boolean;
}

export interface JudgeEngineOptions {
  config: JudgeSectionConfig;
  resolver: JudgeModelResolver;
  ledger?: JudgeLedger;
  breaker?: JudgeCircuitBreaker;
  /** Injected host for the once-per-day free-Jev notice + sunset detection. */
  freeJev?: FreeJevMonitor;
  logger?: Logger;
  /** Injectable for tests. */
  now?: () => number;
}

/** Consecutive cross-point service failures before every point short-circuits. */
export const GLOBAL_FAILURE_THRESHOLD = 3;
/** How long the shared gate stays closed after the threshold is hit. */
export const GLOBAL_FAILURE_COOLDOWN_MS = 5 * 60_000;

/**
 * Failures that cannot heal without a config change: a bad/absent key, an
 * unresolvable ref, a model the provider no longer serves. Returns the ledger
 * reason to latch the tier with, or undefined for transient failures.
 */
export function permanentFailureReason(message: string | undefined): FallbackReason | undefined {
  const text = (message ?? '').toLowerCase();
  if (text === '') return undefined;
  if (
    /(401|403)|unauthorized|invalid[ _-]?api[ _-]?key|authentication|permission denied/.test(text)
  ) {
    return 'no-key';
  }
  if (
    /404|not found|does not exist|no such model|unknown model|has been deprecated/.test(text) &&
    /model|deploy|endpoint/.test(text)
  ) {
    return 'unknown-model';
  }
  return undefined;
}

export class JudgeEngine {
  readonly ledger: JudgeLedger;
  readonly breaker: JudgeCircuitBreaker;
  readonly freeJev?: FreeJevMonitor;

  private config: JudgeSectionConfig;
  private readonly resolver: JudgeModelResolver;
  private readonly logger?: Logger;
  private readonly now: () => number;
  /**
   * Tiers whose failure cannot heal without a config change (bad key, bad ref,
   * model gone). Asking them again only costs latency: the engine rebuilds on a
   * judge-relevant config reload, which is also when this map is dropped.
   */
  private readonly deadTiers = new Map<string, FallbackReason>();
  /**
   * Consecutive service failures across ALL points. The judge endpoint is
   * shared, so a dead network must not be re-discovered once per point (and
   * once per 5 failures per point): after {@link GLOBAL_FAILURE_THRESHOLD}
   * misses every point short-circuits locally for the cooldown.
   */
  private globalFailures = 0;
  private globalOpenUntil = 0;

  constructor(options: JudgeEngineOptions) {
    this.config = options.config;
    this.resolver = options.resolver;
    this.ledger = options.ledger ?? new JudgeLedger({ logger: options.logger });
    this.breaker = options.breaker ?? new JudgeCircuitBreaker();
    this.logger = options.logger;
    this.freeJev = options.freeJev;
    this.now = options.now ?? (() => Date.now());
  }

  /** Live judge section — the single feature/mode source for hook points. */
  get section(): JudgeSectionConfig {
    return this.config;
  }

  /** Hot-reload support: swap the judge section in place. */
  updateConfig(config: JudgeSectionConfig): void {
    this.config = config;
  }

  /**
   * Effective mode for one point (per-call lookup so reloads apply): an
   * explicit per-point entry wins, then an explicit `modes.default`, then the
   * point's own default (`active`, or `shadow` for SHADOW_BY_DEFAULT).
   */
  modeFor(pointId: string): JudgeMode {
    return resolveJudgeMode(this.config.modes, pointId);
  }

  /** Calibrated gray band for one point (`judge.points.<id>.grayBand`, else the global pair). */
  grayBandFor(pointId: string): GrayBand {
    return this.config.points?.[pointId]?.grayBand ?? DEFAULT_GRAY_BAND;
  }

  /**
   * One judged decision for an optional question subset (shared state).
   * Never rejects.
   */
  async decide(spec: DecisionSpec, input?: DecisionInput, signal?: AbortSignal): Promise<Verdict> {
    const started = this.now();
    const call: JudgeCall = {
      state: input?.state,
      sessionId: input?.sessionId,
      questionIds: input?.questionIds,
    };

    if (this.modeFor(spec.id) === 'off') {
      // Not asked, not ledgered.
      return this.finish(spec, call, started, 'off', {
        source: 'fallback',
        fallbackReason: 'mode-off',
      });
    }

    try {
      const mode = this.modeFor(spec.id);
      if (this.breaker.isOpen(spec.id)) {
        const st = this.breaker.state(spec.id);
        const resumeAt = st.openedAt ? st.openedAt + this.breaker.cooldown : 0;
        this.logger?.warn(
          { pointId: spec.id, consecutiveFailures: st.consecutiveFailures, resumeAt },
          'Judge circuit open — short-circuiting without a provider call',
        );
        return this.finish(spec, call, started, mode, {
          source: 'fallback',
          fallbackReason: 'circuit-open',
        });
      }

      if (this.now() < this.globalOpenUntil) {
        return this.finish(spec, call, started, mode, {
          source: 'fallback',
          fallbackReason: 'circuit-open',
        });
      }

      const chain = this.safeChain(spec.id);
      if (chain.tiers.length === 0) {
        const reason: FallbackReason = chain.noKeyRefs.length > 0 ? 'no-key' : 'unavailable';
        return this.finish(spec, call, started, mode, {
          source: 'fallback',
          fallbackReason: reason,
        });
      }

      // Only now: a point that short-circuits above (mode off, breaker open, no
      // key) never told anyone it was working, so there is nothing in flight to
      // explain on the chat surface.
      this.beginWatch(call, spec.id, mode);

      const run = await this.runCascade(spec, call, started, mode, chain, signal);
      if (run.verdict) {
        // A judged answer proves the endpoint is alive → reopen the shared gate.
        if (run.verdict.source === 'judge') this.globalFailures = 0;
        return run.verdict;
      }

      // Permanent failures never reach the shared counter: they are not the
      // endpoint being down, they are this tier being unusable, and the next
      // attempt would fail identically.
      if (run.serviceFailure && !run.permanentReason) {
        this.globalFailures += 1;
        if (this.globalFailures >= GLOBAL_FAILURE_THRESHOLD && this.now() >= this.globalOpenUntil) {
          this.globalOpenUntil = this.now() + GLOBAL_FAILURE_COOLDOWN_MS;
          this.globalFailures = 0;
          this.logger?.warn(
            { cooldownMs: GLOBAL_FAILURE_COOLDOWN_MS },
            'Judge endpoint looks down — every decision point short-circuits until the cooldown',
          );
        }
      }

      if (run.serviceFailure && !run.permanentReason) {
        // Consecutive-service-failure accounting for the circuit breaker.
        const before = this.breaker.state(spec.id);
        this.breaker.recordFailure(spec.id);
        const after = this.breaker.state(spec.id);
        if (before.state !== 'open' && after.state === 'open') {
          this.logger?.warn(
            { pointId: spec.id, consecutiveFailures: after.consecutiveFailures },
            'Judge circuit opened — blocking calls for the cooldown',
          );
        }
      }
      const reason: FallbackReason = run.aborted
        ? 'aborted'
        : run.permanentReason
          ? run.permanentReason
          : run.serviceFailure
            ? 'unavailable'
            : run.parseRejected
              ? 'parse-rejected'
              : run.suspensionSkipped
                ? 'unavailable' // only free-Jev sunset suspension remained
                : 'gray-zone';
      const verdict = this.finish(spec, call, started, mode, {
        source: 'fallback',
        fallbackReason: reason,
        // Gray escalation discards the answers it rejected; keep the ones that
        // triggered it on the ledger line so the autopilot's gray rate is
        // explainable without digging through the process log.
        ...(reason === 'gray-zone' && run.grayAnswers
          ? { grayAnswers: run.grayAnswers, grayKeys: run.grayKeys }
          : {}),
      });
      if (run.tierFailures.length > 0) verdict.tierErrors = run.tierFailures;
      return verdict;
    } catch (err) {
      this.logger?.warn(
        { err, pointId: spec.id },
        'Judge decide() failed unexpectedly — falling back',
      );
      const mode = this.modeFor(spec.id);
      return this.finish(spec, call, started, mode, {
        source: 'fallback',
        fallbackReason: 'unavailable',
      });
    }
  }

  /** All questions of the spec in ONE classify call — state billed once. */
  async decideMany(
    spec: DecisionSpec,
    input: Pick<DecisionInput, 'state' | 'sessionId'> = { state: null },
    signal?: AbortSignal,
  ): Promise<Verdict> {
    return await this.decide(spec, { ...input }, signal);
  }

  // ─── internals ────────────────────────────────────────────────────────

  private safeChain(pointId: string): ResolvedJudgeChain {
    try {
      return this.resolver(pointId);
    } catch (err) {
      this.logger?.warn({ err, pointId }, 'Judge resolver threw (treated as unavailable)');
      return { tiers: [], noKeyRefs: [], unresolvableRefs: [] };
    }
  }

  private async runCascade(
    spec: DecisionSpec,
    call: JudgeCall,
    started: number,
    mode: JudgeMode,
    chain: ResolvedJudgeChain & { tiers: JudgeTier[] },
    callerSignal?: AbortSignal,
  ): Promise<{
    verdict?: Verdict;
    serviceFailure: boolean;
    parseRejected: boolean;
    gray: boolean;
    /** Last tier's answers that tripped the gray zone (for the ledger). */
    grayAnswers?: JudgeAnswerMap;
    grayKeys?: string[];
    suspensionSkipped: boolean;
    aborted: boolean;
    tierFailures: VerdictTierFailure[];
    /** Set when every usable tier failed permanently (latched, no retry). */
    permanentReason?: FallbackReason;
  }> {
    const questionIds = (call.questionIds ?? Object.keys(spec.questions)).filter(
      (id): id is string => Boolean(id) && id in spec.questions,
    );
    if (questionIds.length === 0) {
      this.logger?.warn({ pointId: spec.id }, 'Judge decide() called with no known question ids');
      return {
        serviceFailure: false,
        parseRejected: true,
        gray: false,
        suspensionSkipped: false,
        aborted: false,
        tierFailures: [],
      };
    }
    const questions: Record<string, JudgeQuestion> = {};
    for (const id of questionIds) {
      questions[id] = spec.questions[id];
    }
    const classifierQuestions = toClassifierQuestions(questions);
    const state: unknown = spec.buildState ? spec.buildState(call) : call.state;

    let serviceFailure = false;
    let parseRejected = false;
    let gray = false;
    let suspensionSkipped = false;
    /** Answers rejected only for landing in the gray zone (last tier tried). */
    let grayAnswers: JudgeAnswerMap | undefined;
    let grayKeys: string[] | undefined;
    /** Per-tier failure details, surfaced on the verdict for the caller (WebUI test). */
    const tierFailures: VerdictTierFailure[] = [];

    let permanentReason: FallbackReason | undefined;
    let attemptedTiers = 0;
    for (const tier of chain.tiers) {
      const latched = this.deadTiers.get(tier.judgeId);
      if (latched) {
        // A latched tier is not retried: the failure cannot heal without a
        // config reload, which rebuilds the engine (and this map).
        permanentReason ??= latched;
        tierFailures.push({ judgeId: tier.judgeId, error: `latched (${latched})` });
        continue;
      }
      attemptedTiers += 1;
      if (this.freeJev && isFreeJevJudgeId(tier.judgeId) && this.freeJev.isSuspendedToday()) {
        // Free-Jev sunset detected earlier today: skip to the next tier.
        suspensionSkipped = true;
        continue;
      }
      let result: ClassifierResult;
      try {
        result = await this.classifyWithTimeout(tier, classifierQuestions, state, callerSignal);
      } catch (err) {
        this.logger?.warn({ err, judgeId: tier.judgeId, pointId: spec.id }, 'Judge classify threw');
        const thrownText = err instanceof Error ? err.message : String(err);
        const permanent = permanentFailureReason(thrownText);
        if (permanent) {
          this.deadTiers.set(tier.judgeId, permanent);
          permanentReason ??= permanent;
        }
        tierFailures.push({ judgeId: tier.judgeId, error: thrownText.slice(0, 300) });
        serviceFailure = true;
        continue;
      }
      if (callerSignal?.aborted) {
        return {
          serviceFailure,
          parseRejected,
          gray,
          ...(grayAnswers ? { grayAnswers, grayKeys } : {}),
          suspensionSkipped,
          aborted: true,
          tierFailures,
        };
      }
      if (this.freeJev) this.freeJev.recordOutcome(tier.judgeId, result);

      if (!result || result.stopReason === 'error' || result.stopReason === 'aborted') {
        // classify() swallows provider failures into result.errorMessage — without
        // this line the real cause (FreeTierError / 401 / timeout) is invisible
        // everywhere: engine only logs thrown errors, ledger keeps the verdict.
        this.logger?.warn(
          {
            judgeId: tier.judgeId,
            pointId: spec.id,
            stopReason: result?.stopReason ?? 'no-result',
            error: result?.errorMessage,
          },
          'Judge classify returned an error result',
        );
        serviceFailure = true;
        const errorText =
          result?.errorMessage ?? `no result (stopReason: ${result?.stopReason ?? 'none'})`;
        const permanent = permanentFailureReason(errorText);
        if (permanent) {
          this.deadTiers.set(tier.judgeId, permanent);
          permanentReason ??= permanent;
          this.logger?.warn(
            { judgeId: tier.judgeId, reason: permanent, error: errorText.slice(0, 200) },
            'Judge tier disabled until the next config reload (permanent failure)',
          );
        }
        tierFailures.push({ judgeId: tier.judgeId, error: errorText.slice(0, 300) });
        continue;
      }

      const rawAnswers = result.answers ?? {};
      const predicted: Record<string, ClassifierAnswer | undefined> = {};
      for (const id of questionIds) {
        predicted[id] = rawAnswers[id];
      }
      const validate = validateAnswers(questions, predicted, this.grayBandFor(spec.id));
      if (Object.keys(validate.valid).length === 0) {
        // Healthy service, unusable output — fail-closed, next tier. NOT a
        // breaker failure (the service is healthy).
        parseRejected = true;
        continue;
      }
      if (validate.anyGray) {
        // Calibrated gray zone → escalate the whole call to the next tier.
        // Gray escalation is invisible in tierErrors, so log it here.
        this.logger?.warn(
          { judgeId: tier.judgeId, pointId: spec.id, answers: predicted },
          'Judge answers in calibrated gray zone — escalating to the next tier',
        );
        gray = true;
        grayAnswers = validate.valid;
        grayKeys = validate.grayKeys;
        continue;
      }

      // ── Judged ──
      if (this.freeJev) this.freeJev.maybeNotice(tier.judgeId, call.sessionId);
      this.breaker.recordSuccess(spec.id);
      const verdict = this.finish(spec, call, started, mode, {
        source: 'judge',
        judgeId: tier.judgeId,
        answers: validate.valid,
        usage: result.usage
          ? { input: result.usage.input, output: result.usage.output }
          : undefined,
      });
      if (tierFailures.length > 0) verdict.tierErrors = tierFailures;
      return {
        verdict,
        serviceFailure,
        parseRejected,
        gray,
        ...(grayAnswers ? { grayAnswers, grayKeys } : {}),
        suspensionSkipped,
        aborted: false,
        tierFailures,
        ...(permanentReason ? { permanentReason } : {}),
      };
    }
    // Every tier was latched (or the chain only held dead tiers): this is a
    // configuration problem, not the endpoint being down.
    if (attemptedTiers === 0 && permanentReason) serviceFailure = true;
    return {
      serviceFailure,
      parseRejected,
      gray,
      ...(grayAnswers ? { grayAnswers, grayKeys } : {}),
      suspensionSkipped,
      aborted: false,
      tierFailures,
      ...(permanentReason ? { permanentReason } : {}),
    };
  }

  /** classify() never rejects, but the injected tier / transport can — belt and braces. */
  private async classifyWithTimeout(
    tier: JudgeTier,
    questions: Record<string, ClassifierQuestion>,
    state: unknown,
    callerSignal?: AbortSignal,
  ): Promise<ClassifierResult> {
    const controller = new AbortController();
    const timeoutMs = this.config.timeoutMs > 0 ? this.config.timeoutMs : 5000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const forward = (): void => controller.abort();
    callerSignal?.addEventListener('abort', forward, { once: true });
    try {
      return await tier.classify(
        { state: state as never, questions },
        { signal: controller.signal, timeoutMs },
      );
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', forward);
    }
  }

  /**
   * Announce the provider round of a call to the session's observers.
   *
   * Display-only and best-effort: sessions with no listener (every IM channel,
   * every background sweep) skip the work, and the engine's behaviour — mode,
   * breaker, ledger, verdict — is identical either way.
   */
  private beginWatch(call: JudgeCall, pointId: string, mode: JudgeMode): void {
    if (!call.sessionId) return;
    call.watching = true;
    notifyJudgeStart(call.sessionId, { pointId, mode });
  }

  /** Build the verdict, apply policy (active + judged only), ledger every non-off call. */
  private finish(
    spec: DecisionSpec,
    call: JudgeCall,
    started: number,
    mode: JudgeMode,
    judgment: {
      source: JudgmentSource;
      judgeId?: string;
      fallbackReason?: FallbackReason;
      answers?: JudgeAnswerMap;
      /** Fallback only: the answers that landed in the gray zone. */
      grayAnswers?: JudgeAnswerMap;
      /** Fallback only: which of those answer keys were gray. */
      grayKeys?: string[];
      usage?: { input: number; output: number };
    },
  ): Verdict {
    const judged = judgment.source === 'judge';
    const answers = judged ? (judgment.answers ?? {}) : {};
    let outcome = spec.fallback;
    /** What a hypothetical ACTIVE mode would decide (autopilot telemetry). */
    let judgedOutcome: DecisionOutcome | undefined;
    if (judged && mode !== 'off') {
      try {
        judgedOutcome = spec.policy
          ? spec.policy(answers, {
              mode: 'active',
              input: { state: call.state, questionIds: call.questionIds },
            })
          : spec.fallback;
      } catch (err) {
        // A broken policy must not crash the turn — fail open to the fallback.
        this.logger?.warn(
          { err, pointId: spec.id },
          'Judge spec.policy threw — using spec.fallback',
        );
        judgedOutcome = spec.fallback;
      }
      if (mode === 'active') outcome = judgedOutcome;
    }

    const verdict: Verdict = {
      pointId: spec.id,
      decisionId: `${spec.id}@v${spec.version}`,
      answers,
      judgeId: judged ? (judgment.judgeId ?? '') : '',
      source: judgment.source,
      fallbackReason: judged ? undefined : judgment.fallbackReason,
      latencyMs: Math.max(0, this.now() - started),
      usage: judgment.usage,
      mode,
      outcome,
      ...(judgment.grayAnswers ? { grayAnswers: judgment.grayAnswers } : {}),
      ...(judgment.grayKeys && judgment.grayKeys.length > 0 ? { grayKeys: judgment.grayKeys } : {}),
    };

    if (call.watching) {
      // Same funnel as the ledger, so the strip and `data/judge-ledger` can
      // never disagree about what was asked or how long it took.
      call.watching = false;
      notifyJudgeEnd(call.sessionId, {
        pointId: spec.id,
        mode,
        source: verdict.source,
        fallbackReason: verdict.fallbackReason,
        latencyMs: verdict.latencyMs,
        action: verdict.outcome.action,
      });
    }

    if (this.ledger && mode !== 'off') {
      // Shadow-flight telemetry (judged entries only): what active would have
      // decided vs the pre-judge floor. The autopilot's promotion gates are
      // computed from this agreement — no human labeling anywhere.
      const agree =
        judged && judgedOutcome ? outcomeEquals(judgedOutcome, spec.fallback) : undefined;
      this.ledger.record({
        ts: new Date(this.now()).toISOString(),
        sessionId: call.sessionId ?? 'unknown',
        pointId: spec.id,
        decisionId: verdict.decisionId,
        mode,
        judgeId: verdict.judgeId,
        source: verdict.source,
        fallbackReason: verdict.fallbackReason,
        answers: verdict.answers,
        ...(verdict.grayAnswers ? { grayAnswers: verdict.grayAnswers } : {}),
        ...(verdict.grayKeys && verdict.grayKeys.length > 0 ? { grayKeys: verdict.grayKeys } : {}),
        ...(agree !== undefined ? { agree, outcome: judgedOutcome, floor: spec.fallback } : {}),
        latencyMs: verdict.latencyMs,
        usage: verdict.usage,
        ...(this.config.recordState && call.state != null
          ? { state: call.state as string | Record<string, unknown> }
          : {}),
      });
    }
    return verdict;
  }
}
