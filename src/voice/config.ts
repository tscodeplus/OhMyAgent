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
  /** Tool-start fillers (search/shell/screen/generic). */
  tool: z.boolean().default(true),
  /** Periodic "still working" progress fillers during tool execution. */
  progress: z.boolean().default(true),
  /** One-time retry filler after a stream retry. */
  retry: z.boolean().default(true),
});

const fillerSectionSchema = z.object({
  enabled: z.boolean().default(true),
  firstDelayMs: z.coerce.number().int().nonnegative().default(500),
  progressIntervalMs: z.coerce.number().int().positive().default(12000),
  maxPerTurn: z.coerce.number().int().nonnegative().default(3),
  /** Per-type switches; all enabled by default. */
  kinds: fillerKindsSchema.default({}),
});

/**
 * Two-layer timeouts for realtime speech-to-speech provider sessions
 * (OpenAI Realtime, Gemini Live, Doubao realtime, ...). 0 disables a timeout.
 * Session layer: connect / idle / hard max duration.
 * Response layer: first response audio / max response duration.
 */
const realtimeTimeoutsSchema = z
  .object({
    connectMs: z.coerce.number().int().nonnegative().default(10000),
    idleMs: z.coerce.number().int().nonnegative().default(120000),
    maxSessionMs: z.coerce.number().int().nonnegative().default(1800000),
    firstResponseMs: z.coerce.number().int().nonnegative().default(8000),
    responseMs: z.coerce.number().int().nonnegative().default(30000),
  })
  .default({});

const outputSectionSchema = z.object({
  filler: fillerSectionSchema.default({}),
  /** Hard cap on spoken text per reply; prompt asks for far less, this is the guard. */
  maxSpeakChars: z.coerce.number().int().positive().default(400),
  speakQuestions: z.boolean().default(true),
  speakApprovalNotice: z.boolean().default(true),
  answerQuestionsByVoice: z.enum(['options', 'all', 'off']).default('options'),
  voiceApproval: z.boolean().default(false),
});

export const voiceSectionSchema = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(['cascade']).default('cascade'),
  language: z.string().default('zh-CN'),
  endpointSilenceMs: z.coerce.number().int().positive().default(500),
  minSpeechMs: z.coerce.number().int().nonnegative().default(200),
  /** Client-side pre-roll kept in memory and uploaded when speech starts. */
  uplinkPrerollMs: z.coerce.number().int().nonnegative().default(320),
  maxUtteranceMs: z.coerce.number().int().positive().default(60000),
  idleTimeoutSec: z.coerce.number().int().nonnegative().default(120),
  maxCallSeconds: z.coerce.number().int().positive().default(1800),
  onHangup: z.enum(['continue', 'abort']).default('continue'),
  voiceModelRef: z.string().default(''),
  /** Optional thinking policy override for voice turns (e.g. 'low'/'off' for faster first token). */
  reasoningLevel: z.enum(THINKING_POLICIES).optional(),
  stt: sttSectionSchema.optional(),
  tts: ttsSectionSchema.optional(),
  realtimeTimeouts: realtimeTimeoutsSchema,
  output: outputSectionSchema.default({}),
});

export type VoiceConfig = z.infer<typeof voiceSectionSchema>;
export type FillerKindConfig = z.infer<typeof fillerKindsSchema>;
