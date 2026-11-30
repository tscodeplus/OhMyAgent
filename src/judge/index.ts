/**
 * Public surface of the judge kernel (`src/judge/`).
 *
 * Consumers: hook points call `JudgeEngine.decide()` / `decideMany()` and must
 * apply only `Verdict.outcome`; bootstrap wires the engine via
 * `AppServices.judge`; WebUI routes read the ledger/breaker surfaces.
 */

export {
  GLOBAL_FAILURE_COOLDOWN_MS,
  GLOBAL_FAILURE_THRESHOLD,
  JudgeEngine,
  permanentFailureReason,
  type JudgeEngineOptions,
} from './engine.js';
export {
  JudgeCircuitBreaker,
  type JudgeBreakerState,
  type JudgeCircuitState,
  type JudgeCircuitBreakerConfig,
} from './circuit-breaker.js';
export { JudgeLedger, type LedgerRecord, type JudgeLedgerOptions } from './ledger.js';
export {
  JudgeResolver,
  getJudgeModels,
  resetJudgeModels,
  parseJudgeRef,
  judgeIdOf,
  JUDGE_PROVIDER_ENV_KEYS,
  type JudgeResolverOptions,
  type ParsedJudgeRef,
} from './judge-resolver.js';
export {
  FreeJevMonitor,
  isFreeJevJudgeId,
  FREE_JEV_MODEL_ID,
  type FreeJevOutcome,
} from './free-jev.js';
export { goldenSampleSpec, GOLDEN_POINT_ID, GOLDEN_SAMPLE_STATE } from './golden-sample.js';
export {
  DECISION_POINTS,
  DECISION_POINT_IDS,
  DECISION_SPECS,
  decisionSpecFor,
  type DecisionPointInfo,
} from './decisions/registry.js';
export {
  foldTestLogBlocks,
  foldMarkerLine,
  type FoldResult,
  type FoldStats,
} from './admission/testlog-fold-rules.js';
export {
  TOOL_ADMISSION_POINT_ID,
  DEFAULT_ADMISSION_KEEP_THRESHOLD,
  MAX_ANNOTATION_OVERHEAD_CHARS,
  chunkToolOutputText,
  admissionMarkerLine,
  applyAdmissionOrder,
  admissionFeatureValues,
  type ToolAdmissionChunk,
  type ToolAdmissionState,
} from './decisions/tool-admission.js';
export {
  SKILLS_DISCLOSURE_POINT_ID,
  judgeSkillsDisclosure,
  type JudgeSkillsDisclosureResult,
} from './decisions/skills-disclosure.js';
export { admitToolResult, type AdmitToolResultInput } from './admission/admission-hook.js';
export { currentJudgeEngine, setJudgeEngineResolver } from './engine-lookup.js';
export {
  MEMORY_CAPTURE_POINT_ID,
  MEMORY_CAPTURE_THRESHOLD,
  createMemoryCaptureSpec,
  memoryCaptureSpec,
  type MemoryCaptureMessage,
  type MemoryCaptureState,
} from './decisions/memory-capture.js';
export {
  MEMORY_WORTH_POINT_ID,
  WORTH_USEFUL_AGAIN,
  WORTH_ONE_OFF,
  WORTH_ALREADY_KNOWN,
  createMemoryWorthSpec,
  memoryWorthSpec,
  type MemoryWorthCandidate,
} from './decisions/memory-worth.js';
export {
  MEMORY_MERGE_POINT_ID,
  judgeMemoryMergeRelation,
  memoryMergeSpec,
  type MemoryMergeRelation,
  type JudgeMemoryMergeResult,
} from './decisions/memory-merge.js';
export {
  MEMORY_INJECT_POINT_ID,
  MEMORY_INJECT_EXCLUDE_PROBABILITY,
  MEMORY_INJECT_MAX_CANDIDATES,
  createMemoryInjectSpec,
  judgeMemoryInjection,
  memoryInjectSpec,
  type JudgeMemoryInjectionInput,
  type JudgeMemoryInjectionResult,
} from './decisions/memory-inject.js';
export {
  CONTEXT_COMPACT_POINT_ID,
  segmentCompressibleMessages,
  createContextCompactSpec,
  contextCompactSpec,
  COMPACT_DROP_PROBABILITY,
  type CompactSegment,
} from './decisions/context-compact.js';
export {
  judgeContextCompactPrune,
  type JudgeContextCompactResult,
} from './hooks/context-compact.js';
export {
  TOOL_RISK_POINT_ID,
  judgeToolRisk,
  toolRiskSpec,
  NOT_ASKED_PROBABILITY,
} from './decisions/tool-risk.js';
export {
  INJECTION_SCREEN_POINT_ID,
  screenToolResultText,
  splitScreenParagraphs,
  applyScreenOutcome,
  applyStaticScreen,
  injectionNoteLine,
  matchesStaticInjectionPattern,
  isExternalContentTool,
  INJECTION_PROBABILITY,
  SCREEN_PARAGRAPH_MAX,
  type ScreenParagraph,
} from './decisions/injection-screen.js';
export { maybeTightenShellApproval, type TightenToolRiskInput } from './hooks/safety-tool-risk.js';
export {
  screenExternalToolResult,
  type ScreenExternalToolResultInput,
} from './hooks/safety-injection-screen.js';
export {
  toClassifierQuestion,
  toClassifierQuestions,
  toJudgeAnswer,
  isGrayAnswer,
  validateAnswers,
} from './protocol-map.js';
export {
  JudgeError,
  choice,
  noul,
  score,
  defineDecision,
  DEFAULT_JUDGE_MODE,
  SHADOW_BY_DEFAULT,
  defaultJudgeModeFor,
  resolveJudgeMode,
  DEFAULT_GRAY_BAND,
} from './types.js';
export type {
  JudgeMode,
  JudgmentSource,
  FallbackReason,
  ChoiceQ,
  NoulQ,
  ScoreQ,
  JudgeQuestion,
  JudgeAnswer,
  JudgeAnswerMap,
  Verdict,
  DecisionInput,
  PolicyContext,
  DecisionOutcome,
  DecisionSpec,
  JudgeTier,
  ResolvedJudgeChain,
  JudgeModelResolver,
  JudgeEntryConfig,
  JudgePointConfig,
  JudgeSectionConfig,
  GrayBand,
} from './types.js';
