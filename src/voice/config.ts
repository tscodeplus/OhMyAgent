import { z } from 'zod';
import { THINKING_POLICIES } from '../agent/reasoning-levels.js';

/**
 * Zod schema for the `voice:` config section (see
 * MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md §11.8).
 *
 * Provider-neutral: `provider` is an opaque adapter id, model/voice/endpoint
 * values come from config, and nothing here hardcodes a vendor or region.
 */
const sttSectionSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string(),
    apiKey: z.string().optional(),
    baseUrl: z.string().optional(),
    region: z.string().optional(),
    language: z.string().optional(),
    /**
     * Finalize (`finish-task`/commit) timeout; cloud ASR finalization can take
     * several seconds. Adapters fall back to their own default when omitted.
     */
    finishTimeoutMs: z.coerce.number().int().positive().optional(),
  })
  // Keep adapter-specific tuning fields (timeouts, maxSentenceSilence, ...)
  // instead of stripping them; provider ids stay opaque strings.
  .passthrough();

const ttsSectionSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().optional(),
    voice: z.string().optional(),
    apiKey: z.string().optional(),
    baseUrl: z.string().optional(),
    region: z.string().optional(),
    sampleRate: z.coerce.number().int().positive().default(24000),
    /** Qwen realtime TTS language hint (Auto | Chinese | English | ...). */
    languageType: z.string().optional(),
  })
  .passthrough();

export const fillerKindsSchema = z.object({
  /** Thinking/reasoning fillers (e.g. "嗯，我想一下"). */
  thinking: z.boolean().default(true),
  /** Tool-start fillers (search/shell/screen/file/memory/media/generic). */
  tool: z.boolean().default(true),
  /** Periodic "still working" progress fillers during tool execution. */
  progress: z.boolean().default(true),
  /** One-time retry filler after a stream retry. */
  retry: z.boolean().default(true),
});

const fillerSectionSchema = z.object({
  enabled: z.boolean().default(true),
  firstDelayMs: z.coerce.number().int().nonnegative().default(500),
  /**
   * Grace period before a retry filler is spoken. A quick upstream 429 retry
   * that succeeds before this window stays silent; answer text cancels the
   * pending filler too.
   */
  retryDelayMs: z.coerce.number().int().nonnegative().default(1500),
  progressIntervalMs: z.coerce.number().int().positive().default(12000),
  maxPerTurn: z.coerce.number().int().nonnegative().default(3),
  /** Per-type switches; all enabled by default. */
  kinds: fillerKindsSchema.default({}),
});

const outputSectionSchema = z.object({
  filler: fillerSectionSchema.default({}),
  /** Hard cap on spoken text per reply; prompt asks for far less, this is the guard. */
  maxSpeakChars: z.coerce.number().int().positive().default(400),
  /**
   * Optional shorter first-clause length for TTS (4–16 chars). The first
   * clause is synthesized first and its length dominates the first-audio
   * latency of a local TTS engine; unset keeps the default clause length.
   */
  firstClauseMaxChars: z.coerce.number().int().positive().optional(),
  speakQuestions: z.boolean().default(true),
  speakApprovalNotice: z.boolean().default(true),
  answerQuestionsByVoice: z.enum(['options', 'all', 'off']).default('options'),
  /**
   * Spoken approval consent is intentionally not implemented: approval cards
   * remain UI-click only. Kept in the schema so the route/status surface can
   * read the configured value instead of silently dropping it.
   */
  voiceApproval: z.boolean().default(false),
});

/**
 * Server-side Silero VAD tuning. Thresholds/min durations are calibrated from
 * recorded replay sets (see `scripts/eval-voice-vad.ts`). Location defaults to
 * `server` so desktop and bundled deployments use Silero; `client` remains the
 * browser/WebView RMS gate. Server mode requires continuous uplink, which is
 * validated below.
 */
const vadSectionSchema = z
  .object({
    location: z.enum(['server', 'client']).default('server'),
    provider: z.string().min(1).default('silero'),
    model: z.string().min(1).default('silero_vad_v6.onnx'),
    /** Optional absolute/override path for the ONNX model asset. */
    modelPath: z.string().optional(),
    threshold: z.coerce.number().min(0).max(1).default(0.5),
    exitThreshold: z.coerce.number().min(0).max(1).default(0.35),
    minSpeechMs: z.coerce.number().int().nonnegative().default(120),
    endpointSilenceMs: z.coerce.number().int().positive().default(300),
    prerollMs: z.coerce.number().int().nonnegative().default(320),
    bargeInThreshold: z.coerce.number().min(0).max(1).default(0.65),
    bargeInMinSpeechMs: z.coerce.number().int().nonnegative().default(350),
    maxSpeechMs: z.coerce.number().int().positive().default(60000),
  })
  .default({});

/**
 * Semantic endpoint and interruption policy. The semantic layer only delays an
 * acoustic endpoint when the latest ASR partial clearly looks unfinished; it
 * never turns a short backchannel into a real barge-in.
 */
const turnDetectionSectionSchema = z
  .object({
    /** Delay an acoustic endpoint while the ASR partial looks unfinished. */
    semantic: z.boolean().default(true),
    /** Upper bound for waiting on an unfinished sentence before forcing endpoint. */
    maxEndpointSilenceMs: z.coerce.number().int().positive().default(1500),
    /** Minimum spoken characters before an ordinary utterance may finalize. */
    minSpeechChars: z.coerce.number().int().nonnegative().default(2),
    /** Minimum spoken words before an ordinary utterance may finalize. */
    minSpeechWords: z.coerce.number().int().nonnegative().default(1),
    /** Baseline speech duration needed before a transcript counts as a barge-in. */
    interruptionMinDurationMs: z.coerce.number().int().nonnegative().default(350),
    /** Baseline spoken characters needed before a transcript counts as a barge-in. */
    interruptionMinChars: z.coerce.number().int().nonnegative().default(2),
    /** How long a barge-in stays in the false-interruption inspection window. */
    falseInterruptionTimeoutMs: z.coerce.number().int().positive().default(1200),
    /**
     * Opt-in adaptive interruption. Defaults off so existing threshold behavior
     * stays identical; when on, strong substantive speech may pass slightly
     * earlier while filler/background/ambiguous speech and barge-ins shortly
     * after recent false interruptions require longer, stronger evidence.
     */
    adaptiveInterruption: z.boolean().default(false),
    /**
     * Opt-in JSONL sample logging under `data/voice-eval/samples.jsonl` for
     * mis-truncation and false/ignored barge-in tuning. Transcript excerpts
     * only; raw audio is never recorded.
     */
    evalSamplesEnabled: z.boolean().default(false),
    /** Maximum JSONL samples kept in the eval file; `0` disables writes. */
    evalSampleLimit: z.coerce.number().int().nonnegative().default(200),
    /** Maximum transcript characters stored in one eval sample. */
    evalSampleMaxChars: z.coerce.number().int().positive().default(240),
  })
  .default({});

/**
 * Optional target-speaker isolation layer (Alkove Focus) before VAD/STT.
 *
 * Only `provider: 'alkove'` with `location: 'server'` is implemented (the
 * model runs on the gateway). `location: 'client'` is rejected by validation
 * below rather than silently falling back to raw PCM; when isolation is off,
 * the route reports `off`.
 */
/** Optional speaker-diarization refinement for the voiceprint gate. */
const diarizeSectionSchema = z
  .object({
    /** Post utterance PCM to the sherpa sidecar's POST /diarize and anchor
     *  gate windows at speaker-change boundaries instead of a fixed grid. */
    enabled: z.boolean().default(false),
    /** sherpa-voice sidecar base URL (native/sherpa-voice/sherpa-voice-sidecar.c). */
    baseUrl: z.string().min(1).default('http://127.0.0.1:8788'),
    /** Per-request timeout; failures fall back to the fixed window grid. */
    timeoutMs: z.coerce.number().int().min(200).max(15_000).default(2500),
    /** Known speaker count (0 = threshold-based clustering). */
    numSpeakers: z.coerce.number().int().min(0).max(12).default(0),
  })
  .default({});

const isolationSectionSchema = z
  .object({
    enabled: z.boolean().default(false),
    provider: z.string().min(1).default('alkove'),
    /** Only `server` (gateway Alkove) is implemented; `client` is rejected. */
    location: z.enum(['client', 'server']).default('server'),
    /** Alkove's own default is 1 (full separation); anything less leaks others. */
    strength: z.coerce.number().min(0).max(1).default(1),
    /**
     * Owner voiceprint recognition (off by default). When enabled with an
     * enrolled profile, the gateway injects `focus.voiceprint` into Alkove
     * Focus and verifies utterances before committing STT.
     */
    voiceprint: z.boolean().default(false),
    /**
     * Let whispered speech through the Alkove Focus chain. Without this a
     * whisper is treated as noise and dropped before VAD/STT; with it a whisper
     * of ≥0.5 s passes as raw microphone audio until the user speaks aloud again.
     */
    whispers: z.boolean().default(true),
    /** Skip Alkove inference for clearly quiet/silent frames (raw PCM passthrough). */
    quietBypass: z.boolean().default(true),
    /** Conservative dBFS threshold; normal/quiet speech stays above this. */
    quietBypassThresholdDbfs: z.coerce.number().min(-100).max(0).default(-55),
    /** Silence kept on the model after any non-quiet frame before bypass resumes. */
    quietBypassHangoverMs: z.coerce.number().int().nonnegative().default(400),
    /**
     * Fallback gate: when an owner voiceprint is enrolled, verify each VAD
     * utterance against it before committing STT and drop non-owner speech
     * (covers Focus model load failure / overloaded raw-PCM degradation).
     */
    voiceprintVerify: z.boolean().default(true),
    /** Alkove Timbre verify threshold preset used by the fallback gate. */
    voiceprintVerifyLevel: z.enum(['lenient', 'balanced', 'strict']).default('balanced'),
    /**
     * Sliding-window verification for the fallback gate (ms; 0 verifies the
     * whole utterance at once). Mixed utterances (owner + interloper) keep
     * only the windows that match the owner print instead of being dropped
     * or accepted whole.
     */
    voiceprintVerifyWindowMs: z.coerce.number().int().min(0).max(10_000).default(1000),
    /** Optional diarization refinement of the gate window anchors. */
    diarize: diarizeSectionSchema,
    /** Keep `any` so new SDK/voiceprint options can be passed through config. */
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .default({});

/** Per-IP / global call admission limits (checked before opening a call). */
const rateLimitSectionSchema = z
  .object({
    maxConcurrentCalls: z.coerce.number().int().positive().default(8),
    maxAttemptsPerIp: z.coerce.number().int().positive().default(30),
    attemptWindowSec: z.coerce.number().int().positive().default(60),
    maxCallsPerIp: z.coerce.number().int().positive().default(20),
    callWindowSec: z.coerce.number().int().positive().default(600),
  })
  .default({});

/** Runtime warming/prefetch switches for latency-sensitive voice turns. */
const latencySectionSchema = z
  .object({
    prewarmRuntime: z.boolean().default(true),
    prefetchOnPartial: z.boolean().default(true),
    prewarmFillers: z.boolean().default(true),
    /**
     * Start a speculative Agent turn from a stable ASR partial before final.
     *
     * WARNING: a speculative turn runs real Agent tools before the ASR final is
     * known; discarding it only removes its message rows and rolls back the
     * runtime context, not external side effects (shell/file/network/tool
     * effects). Defaults OFF; enable only for trusted, read-safe workloads.
     */
    speculativeTurn: z.boolean().default(false),
    /** Same normalized partial must repeat over this window before speculating. */
    speculativeDebounceMs: z.coerce.number().int().positive().default(500),
    /** Minimum normalized partial length (punctuation/whitespace excluded). */
    speculativeMinChars: z.coerce.number().int().positive().default(5),
  })
  .default({});

const dialogueWriterSectionSchema = z.object({
  enabled: z.boolean().default(true),
  /** Empty reuses `voice.dialogue.modelRef` (then `voice.voiceModelRef`). */
  modelRef: z.string().default(''),
});

const dialogueMicroAckSectionSchema = z.object({
  enabled: z.boolean().default(true),
  maxDelayMs: z.coerce.number().int().positive().default(400),
});

const dialogueNarrationSectionSchema = z.object({
  enabled: z.boolean().default(true),
  minIntervalMs: z.coerce.number().int().positive().default(5000),
  maxPerTurn: z.coerce.number().int().nonnegative().default(6),
  requireGrounding: z.boolean().default(true),
  allowPrediction: z.boolean().default(false),
});

const dialogueDigestSectionSchema = z.object({
  /**
   * When true (default), the reply must still be spoken if the spoken digest
   * writer fails: the buffered final answer text is replayed through the
   * normal speech policy. When false, a missing digest stays silent (screen
   * text only).
   */
  requireSpoken: z.boolean().default(true),
  /** Safety cap for generated spoken digests. */
  maxSpeakChars: z.coerce.number().int().positive().default(400),
  /**
   * Timeout for the post-answer digest writer LLM call. The shared dialogue
   * LLM client defaults to 4s (tuned for fast narrations/acks); the digest
   * rewrites the whole answer and may need longer on a slow/provider-saturated
   * route. The voice force-finalize timer stays above this (timeout + buffer).
   */
  timeoutMs: z.coerce.number().int().positive().default(10_000),
});

/**
 * Foreground dialogue-brain settings (`voice.dialogue`). Provider-neutral: model
 * refs are opaque strings resolved by the runtime, never vendor constants.
 */
export const DIALOGUE_STYLES = ['conversational', 'concise', 'warm', 'formal'] as const;
export type DialogueStyle = (typeof DIALOGUE_STYLES)[number];

export const dialogueSectionSchema = z.object({
  enabled: z.boolean().default(true),
  modelRef: z.string().default(''),
  style: z.enum(DIALOGUE_STYLES).default('conversational'),
  writer: dialogueWriterSectionSchema.default({}),
  microAck: dialogueMicroAckSectionSchema.default({}),
  narration: dialogueNarrationSectionSchema.default({}),
  digest: dialogueDigestSectionSchema.default({}),
});

const voiceSectionObjectSchema = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(['cascade']).default('cascade'),
    language: z.string().default('zh-CN'),
    endpointSilenceMs: z.coerce.number().int().positive().default(500),
    minSpeechMs: z.coerce.number().int().nonnegative().default(200),
    /** Pre-roll kept for utterance start (client buffer in client mode, server ring in server mode). */
    uplinkPrerollMs: z.coerce.number().int().nonnegative().default(320),
    /**
     * `continuous` uploads all unmuted audio in server VAD mode; `gated` keeps
     * local RMS gating. Server VAD requires `continuous` (validated below).
     */
    uplinkMode: z.enum(['continuous', 'gated']).default('continuous'),
    maxUtteranceMs: z.coerce.number().int().positive().default(60000),
    /**
     * Independent hard cap for a held push-to-talk turn. While PTT is held,
     * VAD endpointing is suppressed, so the short free-talk `maxUtteranceMs`
     * safety cap would otherwise force-release a long hold at ~60s. Defaults
     * to 30 min, aligned with `maxCallSeconds` (the whole call's hard ceiling).
     */
    pttMaxUtteranceMs: z.coerce.number().int().positive().default(1_800_000),
    idleTimeoutSec: z.coerce.number().int().nonnegative().default(120),
    maxCallSeconds: z.coerce.number().int().positive().default(1800),
    /**
     * How long a call stays alive after the WebSocket drops unexpectedly so the
     * same client can reattach with its `callId`. `0` disables reconnect and
     * disposes immediately on socket close.
     */
    reconnectGraceMs: z.coerce.number().int().nonnegative().default(20_000),
    onHangup: z.enum(['continue', 'abort']).default('continue'),
    voiceModelRef: z.string().default(''),
    /** Optional thinking policy override for voice turns (e.g. 'low'/'off' for faster first token). */
    reasoningLevel: z.enum(THINKING_POLICIES).optional(),
    stt: sttSectionSchema.optional(),
    /** Optional backup provider tried once after the primary STT fails. */
    sttFallback: sttSectionSchema.optional(),
    tts: ttsSectionSchema.optional(),
    /** Optional backup provider tried once after the primary TTS fails. */
    ttsFallback: ttsSectionSchema.optional(),
    vad: vadSectionSchema,
    turnDetection: turnDetectionSectionSchema,
    isolation: isolationSectionSchema,
    rateLimit: rateLimitSectionSchema,
    latency: latencySectionSchema,
    output: outputSectionSchema.default({}),
    dialogue: dialogueSectionSchema.default({}),
  })
  .superRefine((value, ctx) => {
    if (value.vad.location === 'server' && value.uplinkMode === 'gated') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['uplinkMode'],
        message:
          'voice.uplinkMode "gated" is incompatible with voice.vad.location "server": ' +
          'server VAD requires continuous audio upload (use voice.uplinkMode: continuous).',
      });
    }
    if (value.vad.provider !== 'silero') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['vad', 'provider'],
        message:
          `voice.vad.provider "${value.vad.provider}" is not supported; ` +
          'only "silero" is implemented by the server VAD.',
      });
    }
    if (value.isolation.provider !== 'alkove') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['isolation', 'provider'],
        message:
          `voice.isolation.provider "${value.isolation.provider}" is not supported; ` +
          'only "alkove" is implemented.',
      });
    }
    if (value.isolation.location === 'client') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['isolation', 'location'],
        message:
          'voice.isolation.location "client" is not implemented; ' +
          'use "server" (Alkove runs on the gateway) or disable isolation.',
      });
    }
    const vad = value.vad;
    if (vad.exitThreshold > vad.threshold) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['vad', 'exitThreshold'],
        message:
          `voice.vad.exitThreshold (${vad.exitThreshold}) must be <= ` +
          `voice.vad.threshold (${vad.threshold}).`,
      });
    }
    if (vad.bargeInThreshold < vad.threshold) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['vad', 'bargeInThreshold'],
        message:
          `voice.vad.bargeInThreshold (${vad.bargeInThreshold}) must be >= ` +
          `voice.vad.threshold (${vad.threshold}).`,
      });
    }
    const maxAcousticSilenceMs = Math.max(value.endpointSilenceMs, vad.endpointSilenceMs);
    if (value.turnDetection.maxEndpointSilenceMs <= maxAcousticSilenceMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['turnDetection', 'maxEndpointSilenceMs'],
        message:
          `voice.turnDetection.maxEndpointSilenceMs (${value.turnDetection.maxEndpointSilenceMs}) ` +
          'must be greater than both voice.endpointSilenceMs ' +
          `(${value.endpointSilenceMs}) and voice.vad.endpointSilenceMs ` +
          `(${vad.endpointSilenceMs}) so the semantic wait budget can delay an endpoint.`,
      });
    }
  });

/**
 * Preserve the old local-RMS mode for legacy gated uplink configs.
 *
 * `uplinkMode: gated` predates `vad.location`, so existing configs can contain
 * it without an explicit VAD location. Defaulting those implicit configs to
 * server would hit the server-VAD continuous-uplink validation and prevent
 * startup. Only inject the legacy client location when it is implicit; an
 * explicit `vad.location: server` with gated remains a validation error.
 */
function migrateLegacyGatedUplink(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const voice = input as Record<string, unknown>;
  if (voice.uplinkMode !== 'gated') return input;

  const vad = voice.vad;
  if (vad !== undefined && (typeof vad !== 'object' || vad === null || Array.isArray(vad))) {
    return input;
  }

  const vadObject = (vad ?? {}) as Record<string, unknown>;
  if (vadObject.location !== undefined && vadObject.location !== null) return input;

  return {
    ...voice,
    vad: {
      ...vadObject,
      location: 'client',
    },
  };
}

export const voiceSectionSchema = z.preprocess(migrateLegacyGatedUplink, voiceSectionObjectSchema);

export type VoiceConfig = z.infer<typeof voiceSectionSchema>;
export type VadConfig = z.infer<typeof vadSectionSchema>;
export type TurnDetectionConfig = z.infer<typeof turnDetectionSectionSchema>;
export type IsolationConfig = z.infer<typeof isolationSectionSchema>;
export type VoiceRateLimitConfig = z.infer<typeof rateLimitSectionSchema>;
export type VoiceLatencyConfig = z.infer<typeof latencySectionSchema>;
export type FillerKindConfig = z.infer<typeof fillerKindsSchema>;
export type DialogueConfig = z.infer<typeof dialogueSectionSchema>;
export type DialogueWriterConfig = z.infer<typeof dialogueWriterSectionSchema>;
export type DialogueMicroAckConfig = z.infer<typeof dialogueMicroAckSectionSchema>;
export type DialogueNarrationConfig = z.infer<typeof dialogueNarrationSectionSchema>;
export type DialogueDigestConfig = z.infer<typeof dialogueDigestSectionSchema>;
