/**
 * VoiceCallSession — state machine for one cascade voice call
 * (listening → thinking → speaking → listening, plus waiting_user for
 * approvals/questions).
 *
 * Coordinates WebSocket protocol v1, streaming STT, output policy, TTS queue
 * and the host's turn runner. It never resolves approvals by voice and never
 * holds global config; all provider/model choices arrive through config.
 */

import {
  isInitialSttError,
  type StreamingSTTCallbacks,
  type StreamingSTTProvider,
  type StreamingSTTSession,
} from '../media-providers/stt/streaming.js';
import type { TTSProvider, TTSStream } from '../media-providers/tts/types.js';
import type { VoiceConfig } from './config.js';
import {
  VoiceOutputPolicy,
  parseVoiceQuestionOptions,
  type VoicePolicyOutput,
} from './output-policy.js';
import { FILLER_CATALOG, resolveFillerLanguage, selectFiller, type FillerKey } from './filler.js';
import { FillerAudioCache, isValidFillerPcm, type FillerClipKey } from './filler-cache.js';
import { classifyVoiceControlIntent } from './control-commands.js';
import { TtsQueue } from './tts-queue.js';
import { voiceTurnKey } from './types.js';
import { adaptVoiceLogger } from './logging.js';
import type { ServerVadSession, VadTransition, VadWorkerStats } from './vad/index.js';
import type {
  AudioIsolationProvider,
  AudioIsolationSession,
  AudioIsolationStats,
} from './isolation/index.js';
import { voiceMetrics, type VoiceMetricsCollector } from './metrics.js';
import {
  assessInterruption,
  countSpokenChars,
  evaluateEndpoint,
  isBackchannel,
  isSummonUtterance,
  type EndpointWaitReason,
} from './turn-detector.js';
import {
  VoiceEvalSampleWriter,
  type VoiceEvalSample,
  type VoiceEvalSampleSink,
} from './eval-samples.js';
import {
  classifySpeculativeFinal,
  evaluateSpeculativePartial,
  evaluateSpeculativePartialTimer,
  normalizeSpeculativeText,
  type SpeculativePartialProgress,
  type SpeculativeTurnConfig,
} from './speculative-turn.js';
import type { VoiceAudioHistoryWriter, VoiceAudioRole } from './audio-history.js';
import { createVoiceDebugRecorder, type VoiceDebugAudioRecorder } from './debug-audio.js';
import { assessWhisperAudio, pcm16RmsDbfs } from './voiceprint/whisper.js';
import type { VoiceprintGateVerdict, VoiceprintJson } from './voiceprint/index.js';
import type {
  AudioFormat,
  VoiceCallState,
  VoiceLogger,
  VoiceServerMessage,
  VoiceSocketLike,
  VoiceTurnHandle,
  VoiceTurnRequest,
  VoiceTurnRunner,
  VoiceTurnTapEvent,
  VoiceUserQuestionOption,
} from './types.js';
import type { AppConfig } from '../app/types.js';
import { DialogueSession } from './dialogue/session.js';
import type {
  DialogueLlm,
  IntentResult,
  NarrationMeta,
  SemanticEvent,
  StatusAnswer,
  TaskDigest,
} from './dialogue/types.js';
import type { WriteDigestResult } from './dialogue/writer.js';

export interface VoiceprintGateCallOptions {
  /** The utterance was classified as a quiet, unvoiced whisper. */
  whisper?: boolean;
}

export interface VoiceCallSessionDeps {
  callId: string;
  projectId: string;
  sessionId: string;
  ws: VoiceSocketLike;
  config: VoiceConfig;
  sttProvider: StreamingSTTProvider;
  ttsProvider: TTSProvider;
  turnRunner: VoiceTurnRunner;
  sttProviderId?: string;
  sttModel?: string;
  logger?: VoiceLogger;
  /** Pre-synthesize the first filler clip in the background (default true). */
  prewarmFiller?: boolean;
  /** Starting filler phrase index; lets separate calls vary first filler. */
  fillerSeed?: number;
  /** Persistent filler clip cache; defaults to `<agent data>/voice-fillers`. */
  fillerCache?: FillerAudioCache;
  /** Optional archive writer for user/reply audio clips shown in WebUI history. */
  audioHistory?: VoiceAudioHistoryWriter;
  /** Optional injected debug recorder (tests); defaults to OMA_VOICE_DEBUG_AUDIO. */
  debugRecorder?: VoiceDebugAudioRecorder;
  /** Notified after a history clip is saved (drives live history refresh). */
  onAudioSaved?: (event: { sessionId: string; turnId: string; role: VoiceAudioRole }) => void;
  /** Server-side Silero VAD session; absent means client RMS VAD mode. */
  vadSession?: ServerVadSession;
  /** Late-created per-call VAD session (shared worker client owns the ONNX session). */
  vadSessionFactory?: () => Promise<ServerVadSession>;
  /** Optional target-speaker isolation provider (Alkove Focus). */
  isolationProvider?: AudioIsolationProvider;
  /** Enrolled owner voiceprint passed to Alkove Focus (`focus.voiceprint`). */
  voiceprint?: VoiceprintJson;
  /**
   * Fallback gate: verify an utterance's captured PCM against the enrolled
   * voiceprint before committing STT. Non-owner speech is dropped; a mixed
   * verdict (`same: true` with `partial: true` + `keepPcm16le`) replays only
   * the owner spans to STT.
   */
  voiceprintGate?: (
    pcm: Buffer,
    sampleRate: number,
    options?: VoiceprintGateCallOptions,
  ) => Promise<VoiceprintGateVerdict>;
  /**
   * True when the gate is configured with an enrolled whisper-domain print.
   * Quiet unvoiced utterances then go through whisper-print verification
   * instead of the acoustic bypass; the bypass remains only as a fallback
   * for deployments without a whisper print.
   */
  voiceprintWhisperAvailable?: boolean;
  /** Metrics collector; defaults to the process-wide collector. */
  metrics?: VoiceMetricsCollector;
  /** Optional eval-sample sink override (requires turnDetection.evalSamplesEnabled). */
  evalSamples?: VoiceEvalSampleSink;
  /**
   * Live app config getter. The foreground dialogue layer uses it to build its
   * own fast/writer LLMs when no LLM is injected; absent means the dialogue
   * layer stays inert even when `voice.dialogue.enabled` is true.
   */
  getAppConfig?: () => AppConfig;
  /** Injected foreground dialogue primary LLM (tests / custom host). */
  dialogueLlm?: DialogueLlm;
  /** Injected spoken-digest writer LLM (tests / custom host). */
  dialogueWriterLlm?: DialogueLlm;
  /** Called once when the session finishes disposing (lets the service drop it). */
  onDisposed?: (reason: string) => void;
}

export const QUESTION_TTL_MS = 5 * 60_000;

const STOP_INTENT_RE =
  /^(?:停(?:下|止|一下)?|别(?:说|讲)了|不要(?:说|讲)了|取消(?:掉)?|算了|stop|cancel)[吧啊呀了。.!！\s]*$/i;
const APPROVAL_CONSENT_RE =
  /^(?:(?:yes|ok|okay|confirm|confirmed|approve|approved|同意|批准|允许|确认)[吧啊呀了。.!！\s]*)$/i;

const DEFAULT_INPUT_FORMAT: AudioFormat = {
  encoding: 'pcm_s16le',
  sampleRate: 16000,
  channels: 1,
};

// ---------------------------------------------------------------------------
// Voice question-option answer mapping (decision ③)
// ---------------------------------------------------------------------------

export type VoiceQuestionMatch =
  | { status: 'matched'; index: number; option: VoiceUserQuestionOption }
  | { status: 'ambiguous'; candidates: VoiceUserQuestionOption[] }
  | { status: 'unmatched' };

export function normalizeVoiceAnswerText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

const CN_DIGITS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseChineseNumber(text: string): number | undefined {
  if (!text) return undefined;
  if (text === '十') return 10;
  if (text.length === 1) return CN_DIGITS[text];
  if (text.startsWith('十')) {
    const ones = CN_DIGITS[text.slice(1)];
    return ones ? 10 + ones : undefined;
  }
  const tenIndex = text.indexOf('十');
  if (tenIndex > 0 && tenIndex === text.length - 2) {
    const tens = CN_DIGITS[text[0]];
    const ones = CN_DIGITS[text[tenIndex + 1]];
    return tens && ones ? tens * 10 + ones : undefined;
  }
  if (text.endsWith('十') && text.length === 2) {
    const tens = CN_DIGITS[text[0]];
    return tens ? tens * 10 : undefined;
  }
  return undefined;
}

const EN_NUMBER_WORDS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

function answerCandidates(normalized: string): string[] {
  const out = new Set<string>();
  if (!normalized) return [];
  out.add(normalized);
  const leadingStripped = normalized.replace(
    /^(?:我)?(?:选择的是|选择|选的是|选|就选|就要|要|是|回答|答案|选项|option|choose|answer)/,
    '',
  );
  if (leadingStripped) out.add(leadingStripped);
  const trailingStripped = leadingStripped.replace(
    /(?:就行|就可以|好了|吧|啊|呀|了|的|谢谢)+$/,
    '',
  );
  if (trailingStripped) out.add(trailingStripped);
  return [...out];
}

function parseOptionIndexFromNormalized(
  normalized: string,
  optionCount: number,
): number | undefined {
  const candidates = answerCandidates(normalized);
  for (const cand of candidates) {
    if (!cand) continue;

    const letter =
      /^(?:选|选项|选择|就选|就要|要|是|就|我选|我选择|回答|答案|option|answer|choice|choose|letter)?([a-z])(?:项|选项|个|号)?$/.exec(
        cand,
      );
    if (letter) {
      const idx = letter[1].charCodeAt(0) - 97;
      if (idx >= 0 && idx < optionCount) return idx;
    }

    const digits =
      /^(?:选|选项|选择|就选|就要|要|是|就|我选|我选择|回答|答案|第|option|number|choice)?(?:第)?([0-9]+)(?:个|项|条|号|选项)?$/.exec(
        cand,
      );
    if (digits) {
      const n = Number.parseInt(digits[1], 10);
      const idx = n - 1;
      if (idx >= 0 && idx < optionCount) return idx;
    }

    const chinese =
      /^(?:选|选项|选择|就选|就要|要|是|就|我选|我选择|回答|答案|第|option|number|choice)?(?:第)?([一二两三四五六七八九十]+)(?:个|项|条|号|选项)?$/.exec(
        cand,
      );
    if (chinese) {
      const n = parseChineseNumber(chinese[1]);
      if (n !== undefined) {
        const idx = n - 1;
        if (idx >= 0 && idx < optionCount) return idx;
      }
    }

    const word = cand.replace(/^(?:the|option|number|choice)/, '');
    const n = EN_NUMBER_WORDS[word];
    if (n !== undefined) {
      const idx = n - 1;
      if (idx >= 0 && idx < optionCount) return idx;
    }
  }
  return undefined;
}

/**
 * Match a voice transcript against a pending question's options.
 * Direct label/value matches win; ambiguous duplicates return `ambiguous`;
 * letters/ordinals ("A", "选 B", "第一个", "第2个", "option 1") map by index.
 */
export function matchQuestionAnswer(
  transcript: string,
  options: readonly VoiceUserQuestionOption[],
): VoiceQuestionMatch {
  if (!options.length) return { status: 'unmatched' };
  const normalized = normalizeVoiceAnswerText(transcript);
  if (!normalized) return { status: 'unmatched' };
  const candidates = answerCandidates(normalized);

  const hits: number[] = [];
  options.forEach((option, index) => {
    const labels = [option.label, option.value]
      .map((value) => normalizeVoiceAnswerText(value))
      .filter(Boolean);
    if (labels.some((label) => candidates.includes(label))) hits.push(index);
  });
  if (hits.length > 0) {
    if (hits.length === 1) {
      return { status: 'matched', index: hits[0], option: options[hits[0]] };
    }
    const uniqueValues = new Set(hits.map((index) => options[index].value));
    if (uniqueValues.size === 1) {
      return { status: 'matched', index: hits[0], option: options[hits[0]] };
    }
    return { status: 'ambiguous', candidates: hits.map((index) => options[index]) };
  }

  const index = parseOptionIndexFromNormalized(normalized, options.length);
  if (index !== undefined) {
    return { status: 'matched', index, option: options[index] };
  }
  return { status: 'unmatched' };
}

/** Ignore sub-quarter-second noise blips when deciding to say "I didn't catch that". */
const NOT_HEARD_MIN_UTTERANCE_MS = 250;

// ---------------------------------------------------------------------------
// UI copy for session-level speech (zh-CN / en)
// ---------------------------------------------------------------------------

interface SessionCopy {
  approvalReminder: string;
  questionExpired: string;
  questionConfirmation: (label: string) => string;
  questionRecorded: string;
  questionAmbiguous: (candidates: VoiceUserQuestionOption[]) => string;
  questionRepeat: (options: VoiceUserQuestionOption[]) => string;
  mutedNotice: string;
  unmutedNotice: string;
  busyNotice: string;
  asrError: string;
  ttsError: string;
  agentError: string;
  retryStillTrying: string;
  notHeardNotice: string;
}

function sessionCopy(language?: string): SessionCopy {
  if (language?.toLowerCase().startsWith('en')) {
    return {
      approvalReminder: 'Please confirm this action on the screen. Voice approval is not accepted.',
      questionExpired: 'That question has expired.',
      questionConfirmation: (label) => `Okay, ${label}.`,
      questionRecorded: "Okay, I've noted your answer.",
      questionAmbiguous: (candidates) =>
        `I didn't catch that. Do you mean ${candidates
          .slice(0, 4)
          .map((option) => option.label)
          .join(', ')}? Please say an option letter or choose on the screen.`,
      questionRepeat: (options) =>
        options.length > 0
          ? "I didn't catch that. Please say the option letter, or choose it on the screen."
          : 'Please say that again, or enter your answer on the screen.',
      mutedNotice: 'Microphone muted. Say "unmute" to restore it.',
      unmutedNotice: 'Microphone unmuted.',
      busyNotice:
        'Another task is already running in this conversation. Please try again when it finishes, or type instead.',
      asrError: 'Speech recognition is temporarily unavailable. You can type instead.',
      ttsError: 'Audio playback failed; the reply is on the screen.',
      agentError: 'The assistant could not complete this turn.',
      retryStillTrying: "The model ran into an issue — I'm still trying.",
      notHeardNotice: "I didn't catch that. Please say it again.",
    };
  }
  return {
    approvalReminder: '请在屏幕上确认这个操作，语音不能直接批准。',
    questionExpired: '这个问题已经过期了。',
    questionConfirmation: (label) => `好的，选${label}。`,
    questionRecorded: '好的，我记下你的回答了。',
    questionAmbiguous: (candidates) =>
      `我没听清，你是指${candidates
        .slice(0, 4)
        .map((option) => option.label)
        .join('、')}吗？请说选项字母，或者在屏幕上选择。`,
    questionRepeat: (options) =>
      options.length > 0
        ? '我没听清，请说选项字母，或者直接在屏幕上点选。'
        : '请再说一次，或者在屏幕上输入回答。',
    mutedNotice: '麦克风已静音，说“取消静音”可以恢复。',
    unmutedNotice: '麦克风已恢复。',
    busyNotice: '当前有其他任务正在进行，请等它完成后再试，或者直接打字。',
    asrError: '语音识别暂时不可用，稍后可以重试，或者直接打字。',
    ttsError: '语音播放失败了，回复已经放在屏幕上。',
    agentError: '助手没能完成这一轮处理，详情在屏幕上。',
    retryStillTrying: '模型调用遇到点问题，我还在试',
    notHeardNotice: '我没听清，请再说一次。',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only fixed catalog filler phrases may read/write the filler clip cache. */
function isCatalogFillerPhrase(language: string | undefined, text: string): boolean {
  const catalog = FILLER_CATALOG[resolveFillerLanguage(language)];
  return Object.values(catalog).some((phrases) => phrases.includes(text));
}

function fieldString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isSessionBusyError(err: unknown): boolean {
  const rec = isRecord(err) ? err : {};
  const name = typeof rec.name === 'string' ? rec.name : '';
  const code = typeof rec.code === 'string' ? rec.code : '';
  const message = err instanceof Error ? err.message : String(err);
  const text = `${name} ${code} ${message}`.toLowerCase();
  return (
    text.includes('sessionbusy') ||
    text.includes('session_busy') ||
    text.includes('session busy') ||
    code === 'SESSION_BUSY'
  );
}

function isValidAudioFormat(value: unknown): value is AudioFormat {
  if (!isRecord(value)) return false;
  return (
    typeof value.encoding === 'string' &&
    value.encoding.toLowerCase() === 'pcm_s16le' &&
    typeof value.sampleRate === 'number' &&
    Number.isFinite(value.sampleRate) &&
    value.sampleRate > 0 &&
    value.channels === 1
  );
}

interface PendingQuestion {
  requestId: string;
  question: string;
  options: VoiceUserQuestionOption[];
  receivedAt: number;
}

interface CapturedInputAudio {
  pcm16le: Buffer;
  sampleRate: number;
  capturedAt: number;
  /** Share of active (non-silent) audio bytes that Alkove flagged as whisper. */
  whisperRatio: number;
}

interface InputCaptureChunk {
  pcm: Buffer;
  /** Alkove reported `speech.whisper` active when this isolated chunk arrived. */
  whisper: boolean;
}

interface InputPrerollChunk {
  seq: number;
  pcm: Buffer;
  whisper: boolean;
  /** False while the chunk is still queued behind the server VAD chain. */
  processed: boolean;
}

interface ReplyAudioCapture {
  turnKey: string;
  turnId?: string;
  sampleRate: number;
  chunks: Buffer[];
  totalBytes: number;
  saved: boolean;
  scheduled: boolean;
}

interface CurrentTurn {
  turnId: string;
  utteranceId: string;
  turnKey: string;
  done: Promise<void>;
}

interface SpeculativeTurn {
  utteranceId: string;
  transcript: string;
  normalized: string;
  turnKey: string;
  phase: 'starting' | 'active' | 'adopting' | 'adopted' | 'discarded';
  handle?: VoiceTurnHandle;
  bufferedEvents: VoiceTurnTapEvent[];
  startPromise: Promise<void>;
  startedAt: number;
}

interface PendingBargeIn {
  trigger: string;
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Session-side bookkeeping for the single foreground dialogue turn. The
 * DialogueSession owns the semantic/narrator state; this tracks the async
 * spoken-digest lifecycle so turn finish can be deferred until speech is ready.
 */
interface DialogueTurnState {
  turnId: string;
  turnKey?: string;
  /** Bumped per turn and on invalidation so stale writer results are dropped. */
  token: number;
  /** The success `done`/digest path is awaiting a spoken digest completion. */
  expectingDigest: boolean;
  digestSeen: boolean;
  /** Writer/fallback finished (or the turn went terminal); no finish deferral. */
  digestFinalized: boolean;
  /** onTurnFinished ran while the digest was pending; finalize after speech. */
  finishRequested: boolean;
  /** task.failed/task.aborted or an error/aborted tap: no digest is awaited. */
  terminal: boolean;
  startedAt: number;
  userText?: string;
  forceTimer?: ReturnType<typeof setTimeout>;
}

/** What kind of dialogue-owned notice is being spoken (drives chunk metrics). */
type DialogueSpeechKind = 'narration' | 'status' | 'ack';

const MAX_SPECULATIVE_BUFFERED_EVENTS = 4096;

/** Keep a short pre-roll so trimming starts slightly before VAD onset. */
const INPUT_PREROLL_MS = 350;
/** Chunk RMS above this level counts as active audio for the whisper ratio. */
const WHISPER_ACTIVE_RMS_DBFS = -60;
/** Acoustic-bypass ceiling when no whisper print is enrolled (device-relative). */
const WHISPER_BYPASS_MAX_RMS_DBFS = -26;

/** Fail-open timeout for the per-utterance voiceprint verification gate. */
const VOICEPRINT_GATE_TIMEOUT_MS = 8_000;
/**
 * Hard ceiling for frames held while the server VAD chain is still behind.
 * Isolation bursts and slow Termux workers can lag by hundreds of ms; frames
 * awaiting VAD must survive eviction or the utterance start is lost.
 */
const MAX_VAD_BACKLOG_MS = 10_000;
/** Extra allowed duration beyond `maxUtteranceMs` for capture safety. */
const INPUT_CAPTURE_GRACE_MS = 2000;
const MAX_CAPTURED_UTTERANCES = 4;
const STALE_CAPTURED_AUDIO_MS = 60_000;
/** Hard memory ceiling for one reply's archived PCM. */
const MAX_REPLY_AUDIO_BYTES = 24 * 1024 * 1024;
/** Fallback when a playback-ack client never reports audible playback drained. */
const PLAYBACK_IDLE_TIMEOUT_MS = 6000;
/**
 * Two-phase barge-in: how long a pending hold waits for the interrupting
 * transcript before treating the onset as a false interruption and resuming
 * the interrupted reply.
 */
const BARGE_IN_HOLD_TIMEOUT_MS = 8000;
/**
 * Safety net: a deferred agent turn waits for the spoken-digest writer, but if
 * the writer never settles this force-finalizes the answer run so the call does
 * not stay stuck in thinking/speaking forever.
 */
const DIALOGUE_DIGEST_FORCE_MS = 6000;
/**
 * Salvage window for a provider final after `endUtterance()`. A resilient STT
 * reconnect or lost task can otherwise leave the utterance without a final;
 * after this bound the last partial (if any) is routed as the final.
 */
const STT_FINAL_WATCHDOG_MS = 13_000;
/**
 * Bound on server VAD work queued behind slow inference: when this many
 * frames are already pending, new frames skip VAD (preroll/STT still get
 * them) so the chain cannot lag seconds behind realtime audio.
 */
const MAX_VAD_BACKLOG_FRAMES = 12;
/** Upper bound for `isolation.close()` during dispose before abandoning it. */
const ISOLATION_CLOSE_TIMEOUT_MS = 1200;

export class VoiceCallSession {
  private readonly deps: VoiceCallSessionDeps;
  private readonly logger?: VoiceLogger;
  private readonly copy: SessionCopy;
  private readonly ttsQueue: TtsQueue;
  private readonly policy: VoiceOutputPolicy;

  private state: VoiceCallState = 'listening';
  private started = false;
  private disposed = false;
  private disposePromise?: Promise<void>;
  private muted = false;
  /** Current transport socket; swapped on reconnect without resetting call state. */
  private ws: VoiceSocketLike;
  private socketConnected = true;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private lastCaption?: { text: string; final: boolean };

  private inputFormat: AudioFormat = { ...DEFAULT_INPUT_FORMAT };
  private outputFormat: AudioFormat = {
    encoding: 'pcm_s16le',
    sampleRate: 24000,
    channels: 1,
  };
  /** Effective TTS voice for this call (call.start override or config). */
  private ttsVoice?: string;

  private sttSession?: StreamingSTTSession;
  private inputPrerollChunks: InputPrerollChunk[] = [];
  private inputPrerollBytes = 0;
  private inputChunkSeq = 0;
  private inputRecording = false;
  private inputUtteranceChunks: InputCaptureChunk[] = [];
  private inputUtteranceBytes = 0;
  private capturedInputAudios: CapturedInputAudio[] = [];
  private replyAudioCapture?: ReplyAudioCapture;
  private readonly fillerCache: FillerAudioCache;
  private readonly debugRecorder: VoiceDebugAudioRecorder | undefined;
  /** Call-scoped PCM keyed by persistent cache hash (disk hits + prewarmed). */
  private readonly fillerAudioCache = new Map<string, Buffer>();
  private fillerPrewarmStarted = false;
  private fillerPrewarmCancelled = false;
  private fillerPrewarmStream?: TTSStream;
  private fillerCacheLoadPromise?: Promise<void>;
  private currentTurn?: CurrentTurn;
  /** Foreground dialogue brain; undefined when disabled or without runtime LLM. */
  private dialogue?: DialogueSession;
  /** Single current dialogue turn's digest-lifecycle state. */
  private dialogueTurn?: DialogueTurnState;
  private dialogueTokenSeq = 0;
  private pendingDialogueSpeechKind?: DialogueSpeechKind;
  private pendingDialogueSpeechAt?: number;
  private speculativeTurn?: SpeculativeTurn;
  private speculativePartial?: SpeculativePartialProgress;
  private speculativePartialTimer?: ReturnType<typeof setTimeout>;
  private speculativeUtteranceSeq = 0;
  private pendingQuestion?: PendingQuestion;
  private pendingApproval?: { requestId: string };

  // Server VAD / semantic endpoint / PTT state
  private readonly metrics: VoiceMetricsCollector;
  private vadSession?: ServerVadSession;
  private isolationSession?: AudioIsolationSession;
  private isolationStats?: AudioIsolationStats;
  private voiceprintGatePending = false;
  private voiceprintGateToken = 0;
  private voiceprintGateAudio?: CapturedInputAudio;
  private deferredVadSpeechStart?: VadTransition;
  private deferredVadSpeechEnd?: VadTransition;
  private deferredClientSpeechStart = false;
  private deferredClientSpeechEnd = false;
  private deferredPttStart = false;
  private serverVadActive = false;
  private serverSttOpen = false;
  private pttActive = false;
  /** Provider finals auto-emitted during a PTT hold, merged into the release final. */
  private pttHeldText = '';
  private latestSttPartial = '';
  private lastPrefetchText = '';
  private lastPrefetchAt = 0;
  /** `endUtterance()` was sent; waiting for the provider final of that utterance. */
  private awaitingSttFinal = false;
  /** Last non-empty partial captured for the utterance awaiting its final. */
  private awaitingFinalFallbackText = '';
  private awaitingFinalTimer?: ReturnType<typeof setTimeout>;
  /** After partial salvage, ignore a late duplicate provider final for that utterance. */
  private suppressNextProviderFinal = false;
  private semanticEndpointTimer?: ReturnType<typeof setTimeout>;
  private semanticWaitStartedAt?: number;
  private vadChain: Promise<void> = Promise.resolve();
  private vadBacklog = 0;
  private vadBacklogDrops = 0;
  private lastVadBacklogLogAt = 0;
  private vadTransitions = {
    starts: 0,
    ends: 0,
    bargeIns: 0,
    semanticWaits: 0,
    semanticMaxWaits: 0,
  };
  private vadStats?: VadWorkerStats;
  private prefetchCount = 0;
  private pttCount = 0;
  private lastBargeInAt = 0;
  private bargeInDuringTurn = false;
  /** Barge-in onset recorded and TTS paused; awaiting transcript assessment. */
  private pendingBargeIn?: PendingBargeIn;
  /** A barge-in already flushed the interrupted reply; the next route must not flush twice. */
  private bargeInFlushApplied = false;
  /** A queue-idle callback fired while a barge-in hold was pending. */
  private deferredQueueIdle = false;
  /** After a mid-turn barge-in, drop the old turn's remaining text until routed. */
  private suppressTurnSpeech = false;
  /** Client reports `playback.idle`; hold `speaking` until audible playback ends. */
  private playbackAckCapable = false;
  private awaitingPlaybackIdle = false;
  private playbackIdleTimer?: ReturnType<typeof setTimeout>;
  private playbackIdleReceived = false;
  private lastAudioSegmentId?: string;
  private falseInterruptionTimestamps: number[] = [];
  private readonly evalSamples?: VoiceEvalSampleSink;

  private startTimer?: ReturnType<typeof setTimeout>;
  private maxCallTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private utteranceTimer?: ReturnType<typeof setTimeout>;
  private utteranceStartedAt?: number;
  private utteranceSeq = 0;
  /** Provider ids may restart after a reconnect; keep per-call keys unique. */
  private readonly usedUtteranceIds = new Set<string>();
  private systemSeq = 0;

  private routeChain: Promise<void> = Promise.resolve();
  private readonly routeTasks = new Set<Promise<void>>();
  private readonly detachedTasks = new Set<Promise<void>>();

  // Lightweight call telemetry (§11.10) logged once on dispose.
  private readonly callStartedAt: number;
  private speechEndTs?: number;
  private asrFinalTs?: number;
  private turnStartTs?: number;
  private firstTextDeltaTs?: number;
  private firstAudioTs?: number;
  private firstAnswerAudioStartTs?: number;
  private firstAnswerChunkTs?: number;
  private turnTimingLogged = false;
  private bargeInCount = 0;
  private fillerCount = 0;
  private errorCodes: string[] = [];

  constructor(deps: VoiceCallSessionDeps) {
    this.deps = deps;
    this.logger = adaptVoiceLogger(deps.logger);
    this.fillerCache =
      deps.fillerCache ?? new FillerAudioCache({ ...(this.logger ? { logger: this.logger } : {}) });
    this.copy = sessionCopy(deps.config.language);
    this.metrics = deps.metrics ?? voiceMetrics;
    this.ws = deps.ws;
    this.vadSession = deps.vadSession;
    this.callStartedAt = Date.now();
    this.debugRecorder = deps.debugRecorder ?? createVoiceDebugRecorder(deps.callId, this.logger);
    const turnDetection = deps.config.turnDetection;
    this.evalSamples =
      turnDetection.evalSamplesEnabled && turnDetection.evalSampleLimit > 0
        ? (deps.evalSamples ??
          new VoiceEvalSampleWriter({
            limit: turnDetection.evalSampleLimit,
            maxTextChars: turnDetection.evalSampleMaxChars,
            ...(this.logger ? { logger: this.logger } : {}),
          }))
        : undefined;

    const sampleRate = deps.config.tts?.sampleRate ?? 24000;
    this.ttsQueue = new TtsQueue({
      provider: deps.ttsProvider,
      sendJson: (msg) => this.sendJson(msg),
      sendBinary: (chunk) => this.sendBinary(chunk),
      getBufferedAmount: () => {
        try {
          return this.ws.bufferedAmount ?? 0;
        } catch {
          return 0;
        }
      },
      voice: deps.config.tts?.voice,
      sampleRate,
      logger: this.logger,
      onError: (err) => {
        this.logger?.error?.('voice TTS provider error', err);
        if (!this.disposed) this.sendError('tts_error', this.copy.ttsError, true);
      },
      onIdle: () => this.handleQueueIdle(),
      onAudioStart: (item) => {
        // New audio means any previous idle hold/wait is stale: this segment
        // will send its own playback.idle when it drains.
        this.lastAudioSegmentId = item.segmentId;
        this.clearPlaybackIdleWait();
        this.playbackIdleReceived = false;
        if (item.kind === 'answer' && this.firstAnswerAudioStartTs === undefined) {
          this.firstAnswerAudioStartTs = Date.now();
        }
      },
      onFirstAudioChunk: (item) => {
        const now = Date.now();
        if (this.firstAudioTs === undefined) this.firstAudioTs = now;
        if (item.kind === 'answer') {
          if (this.firstAnswerChunkTs === undefined) {
            this.firstAnswerChunkTs = now;
            this.logTurnTiming();
          }
        } else if (item.kind === 'notice' && this.pendingDialogueSpeechKind) {
          // Dialogue-owned notice (narration/status/quick-ack) first audio.
          const speechKind = this.pendingDialogueSpeechKind;
          const startedAt = this.pendingDialogueSpeechAt;
          this.pendingDialogueSpeechKind = undefined;
          this.pendingDialogueSpeechAt = undefined;
          if (startedAt !== undefined) {
            const latencyMs = now - startedAt;
            if (speechKind === 'narration') {
              this.metrics.observe('dialogueNarrationToChunkMs', latencyMs);
            } else if (speechKind === 'ack') {
              this.metrics.observe('dialogueInterjectionAckMs', latencyMs);
            }
          }
        }
      },
      onAudioChunk: (chunk, item) => this.handleTtsAudioChunk(chunk, item),
      onSynthesizedFiller: (item, pcm) => this.handleSynthesizedFiller(item.text, pcm),
    });

    this.policy = new VoiceOutputPolicy({
      output: deps.config.output,
      language: deps.config.language,
      logger: this.logger,
      segmentIdPrefix: `seg-${deps.callId}`,
      fillerSeed: deps.fillerSeed ?? 0,
      sink: (delta) => this.handlePolicyOutput(delta),
    });

    // Foreground dialogue brain (waves 1-3). Inert unless explicitly enabled
    // and a runtime LLM source exists (injected fakes in tests, or the live app
    // config in production). Any init failure degrades to the legacy path.
    const dialogueConfig = deps.config.dialogue;
    const hasDialogueRuntime = Boolean(
      deps.getAppConfig || deps.dialogueLlm || deps.dialogueWriterLlm,
    );
    if (dialogueConfig?.enabled && hasDialogueRuntime) {
      try {
        this.dialogue = new DialogueSession({
          voiceConfig: deps.config,
          language: deps.config.language,
          logger: this.logger,
          ...(deps.getAppConfig ? { getAppConfig: deps.getAppConfig } : {}),
          ...(deps.dialogueLlm ? { llm: deps.dialogueLlm } : {}),
          ...(deps.dialogueWriterLlm ? { writerLlm: deps.dialogueWriterLlm } : {}),
          onNarration: (text, meta) => this.handleDialogueNarration(text, meta),
        });
      } catch (err) {
        this.logger?.warn?.('voice dialogue session init failed; using legacy speech path', err);
        this.dialogue = undefined;
      }
    }

    // A socket that upgrades but never sends call.start must not hold the
    // per-session call slot forever (idle/maxCall timers start only after STT
    // opens). Give the client a bounded window to send call.start.
    this.startTimer = setTimeout(() => {
      this.startTimer = undefined;
      if (!this.started && !this.disposed) this.fireDispose('start_timeout');
    }, 15_000);
    this.startTimer.unref?.();
  }

  getState(): VoiceCallState {
    return this.state;
  }

  /** True while this started call may accept a reattached socket. */
  canReattach(): boolean {
    return this.started && !this.disposed && !this.disposePromise;
  }

  /** Only the currently attached transport may drive or dispose the call. */
  isCurrentSocket(ws: VoiceSocketLike): boolean {
    return this.ws === ws;
  }

  /**
   * Swap the transport socket on a running call. STT/TTS/turn/pending state is
   * untouched; the new client receives a fresh ready/current state and any
   * last caption. Already-sent PCM is never replayed.
   */
  attachSocket(ws: VoiceSocketLike): boolean {
    if (!this.canReattach()) return false;
    this.clearReconnectTimer();
    const previous = this.ws;
    this.ws = ws;
    this.socketConnected = true;
    // A PTT hold that straddled a socket swap has no matching ptt.end; reset
    // it so the new transport's ptt.start/VAD is not permanently ignored.
    this.resetPushToTalkForTransport('socket_attach');
    if (previous && previous !== ws) {
      try {
        previous.close(4001, 'call_reassigned');
      } catch {
        /* old socket already closed */
      }
    }
    // A reattached client has an empty playback queue: audible playback from
    // the previous socket is gone, so unblock any pending `speaking` hold.
    if (this.awaitingPlaybackIdle) this.finishQueueIdle();
    this.sendReady(true);
    this.sendJson({ type: 'state', state: this.state });
    if (this.muted) this.sendJson({ type: 'mute', muted: true });
    if (this.lastCaption) {
      this.sendJson({
        type: 'caption',
        text: this.lastCaption.text,
        final: this.lastCaption.final,
      });
    }
    this.ttsQueue.notifySocketReattached();
    return true;
  }

  /**
   * An attached socket dropped unexpectedly. Keep the call alive for the
   * configured reconnect grace period (unless the call never started or
   * reconnect is disabled), and ignore drops from stale sockets.
   */
  handleSocketDrop(ws: VoiceSocketLike, reason: string): void {
    if (this.disposed || this.disposePromise) return;
    if (ws !== this.ws) return;
    this.socketConnected = false;
    if (!this.started) {
      this.fireDispose(reason);
      return;
    }
    // Drop the held PTT state with the transport: the UI resets its own hold
    // state on reconnect, so a stale server-side pttActive would gate VAD and
    // make every later ptt.start a no-op.
    this.resetPushToTalkForTransport('socket_drop');
    const graceMs = this.deps.config.reconnectGraceMs ?? 0;
    if (!(graceMs > 0)) {
      this.fireDispose(reason);
      return;
    }
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.disposed && !this.socketConnected) this.fireDispose('reconnect_timeout');
    }, graceMs);
    this.reconnectTimer.unref?.();
  }

  // -------------------------------------------------------------------------
  // Public transport entry points
  // -------------------------------------------------------------------------

  async handleJson(msg: unknown): Promise<void> {
    let raw: unknown = msg;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        this.sendError('invalid_message', 'Invalid JSON message', true);
        return;
      }
    }
    if (!isRecord(raw)) {
      this.sendError('invalid_message', 'Message must be a JSON object', true);
      return;
    }
    const type = raw.type;
    if (typeof type !== 'string') {
      this.sendError('invalid_message', 'Message type is required', true);
      return;
    }
    if (this.disposed && type !== 'call.end') return;
    if (type !== 'call.start') this.touchActivity();

    switch (type) {
      case 'call.start':
        await this.handleCallStart(raw);
        return;
      case 'speech.start':
        if (!this.requireStarted()) return;
        if (this.serverVadActive) {
          // In server-VAD mode the gateway owns onset/endpointing; the legacy
          // client hint is accepted but never opens a second STT utterance.
          return;
        }
        if (this.voiceprintGatePending) {
          this.deferredClientSpeechStart = true;
          this.deferredClientSpeechEnd = false;
          return;
        }
        if (this.state === 'speaking') this.handleBargeIn('speech.start');
        this.clearSemanticEndpointTimer();
        if (!this.muted) {
          this.beginInputUtterance();
          this.armUtteranceTimer();
        }
        return;
      case 'speech.end':
        if (!this.requireStarted()) return;
        if (this.serverVadActive) return;
        if (this.voiceprintGatePending) {
          if (this.deferredClientSpeechStart) this.deferredClientSpeechEnd = true;
          return;
        }
        this.speechEndTs = Date.now();
        this.scheduleClientSpeechEnd();
        return;
      case 'ptt.start':
        if (!this.requireStarted()) return;
        this.startPushToTalk();
        return;
      case 'ptt.end': {
        if (!this.requireStarted()) return;
        this.endPushToTalk();
        return;
      }
      case 'barge_in':
        if (this.disposed) return;
        this.handleBargeIn('barge_in');
        return;
      case 'mute': {
        const muted = raw.muted;
        if (typeof muted !== 'boolean') {
          this.sendError('invalid_message', 'mute requires a boolean muted field', true);
          return;
        }
        // Client button state is authoritative; no echo is needed here.
        this.setMutedState(muted, false);
        return;
      }
      case 'playback.state': {
        if (!this.requireStarted()) return;
        if (typeof raw.paused !== 'boolean') {
          this.sendError('invalid_message', 'playback.state requires a boolean paused field', true);
          return;
        }
        if (raw.segmentId !== undefined && typeof raw.segmentId !== 'string') {
          this.sendError('invalid_message', 'playback.state segmentId must be a string', true);
          return;
        }
        if (raw.reason !== undefined && raw.reason !== 'lookahead' && raw.reason !== 'suspended') {
          this.sendError(
            'invalid_message',
            'playback.state reason must be lookahead or suspended',
            true,
          );
          return;
        }
        // Client-side playback lookahead reached its high-water mark (or
        // drained below the low-water mark). Pause/resume the TTS stream
        // instead of truncating long replies or growing browser memory.
        this.ttsQueue.setPlaybackPaused(raw.paused, {
          ...(typeof raw.segmentId === 'string' ? { segmentId: raw.segmentId } : {}),
          ...(raw.reason === 'lookahead' || raw.reason === 'suspended'
            ? { reason: raw.reason }
            : {}),
        });
        return;
      }
      case 'playback.idle': {
        if (!this.requireStarted()) return;
        if (raw.segmentId !== undefined && typeof raw.segmentId !== 'string') {
          this.sendError('invalid_message', 'playback.idle segmentId must be a string', true);
          return;
        }
        this.handlePlaybackIdle(typeof raw.segmentId === 'string' ? raw.segmentId : undefined);
        return;
      }
      case 'text': {
        if (!this.requireStarted()) return;
        const text = typeof raw.text === 'string' ? raw.text.trim() : '';
        if (!text) return;
        const utteranceId = this.allocateUtteranceId(`text-${++this.utteranceSeq}`);
        // Do not await the route chain here: one slow speculative settle/turn
        // call must not stall the socket's audio/control frames behind it.
        this.trackRoute(this.enqueueRoute(text, utteranceId, { source: 'text' }));
        return;
      }
      case 'call.end':
        await this.dispose('client_hangup');
        return;
      default:
        this.sendError('invalid_message', `Unsupported message type: ${type}`, true);
        return;
    }
  }

  handleBinary(frame: Buffer): void {
    if (this.disposed || !this.started || this.muted) return;
    if (!this.sttSession) return;
    const chunk = Buffer.isBuffer(frame) ? frame : Buffer.from(frame);
    if (chunk.length === 0) return;
    this.touchActivity();
    this.debugRecorder?.recordRaw(chunk);
    if (this.isolationSession) {
      try {
        const maybe = this.isolationSession.pushPcm(chunk);
        if (maybe && typeof (maybe as Promise<void>).catch === 'function') {
          (maybe as Promise<void>).catch((err) => {
            this.logger?.warn?.('voice isolation push failed', err);
            this.processIncomingAudio(chunk);
          });
        }
      } catch (err) {
        this.logger?.warn?.('voice isolation push threw', err);
        this.processIncomingAudio(chunk);
      }
      return;
    }
    this.processIncomingAudio(chunk);
  }

  /** Feed one (raw or isolated) PCM16LE chunk into server VAD / STT capture. */
  private processIncomingAudio(chunk: Buffer): void {
    if (this.disposed || !this.started || this.muted) return;
    if (!this.sttSession || chunk.length === 0) return;
    this.debugRecorder?.recordIsolated(chunk);
    if (this.isolationSession) this.metrics.inc('isolationBlocks');
    const whisper = this.isolationSession?.isWhispering?.() === true;
    if (this.serverVadActive) {
      // Keep every frame in the pre-roll ring until the server VAD reports an
      // onset; utterance frames are captured by beginInputUtterance(). Once an
      // utterance (or PTT) is open, live frames also stream to STT.
      const seq = this.captureInputChunk(chunk, Boolean(this.vadSession), whisper);
      if (this.serverSttOpen || this.pttActive) this.pushSttChunk(chunk);
      if (!this.vadSession) return;
      const vad = this.vadSession;
      if (vad.syncInference && vad.pushPcmSync) {
        // Native in-process VAD is ~0.3-1 ms per chunk: process synchronously
        // so isolation output bursts cannot pile up behind an async chain or
        // skip frames before the worker RPC resolves.
        let transitions: VadTransition[] = [];
        try {
          transitions = vad.pushPcmSync(chunk);
        } catch (err) {
          this.logger?.warn?.('voice server VAD push failed', err);
          this.metrics.recordError('vad_error');
        }
        this.markInputChunkProcessed(seq);
        this.trimInputPreroll();
        for (const transition of transitions) this.handleVadTransition(transition);
        return;
      }
      if (this.vadBacklog >= MAX_VAD_BACKLOG_FRAMES) {
        // VAD inference is behind realtime. Skip feeding this frame to VAD so
        // transitions cannot lag seconds behind the audio; the pre-roll ring,
        // utterance capture and STT push above are unaffected by the skip.
        this.markInputChunkProcessed(seq);
        this.trimInputPreroll();
        this.vadBacklogDrops++;
        const now = Date.now();
        if (now - this.lastVadBacklogLogAt >= 1000) {
          this.lastVadBacklogLogAt = now;
          this.logger?.warn?.('voice VAD backlog full; skipping frames for VAD', {
            pending: this.vadBacklog,
            max: MAX_VAD_BACKLOG_FRAMES,
            dropped: this.vadBacklogDrops,
          });
          this.metrics.recordError('vad_backlog_full');
        }
        return;
      }
      this.vadBacklog++;
      const push = this.vadChain.then(async (): Promise<void> => {
        let transitions: VadTransition[] = [];
        try {
          transitions = await vad.pushPcm(chunk);
        } finally {
          // Mark before running transitions so the pre-roll ring is anchored
          // to this chunk's end: frames that arrived while VAD lagged stay in
          // the ring and are flushed with the onset instead of being evicted.
          this.markInputChunkProcessed(seq);
          this.trimInputPreroll();
        }
        for (const transition of transitions) this.handleVadTransition(transition);
      });
      const settled = push.finally(() => {
        this.vadBacklog = Math.max(0, this.vadBacklog - 1);
      });
      // In-process async VAD runs on the event-loop thread. A queued chain of
      // promises resolving through async inference can starve timers and I/O
      // (including the semantic endpoint timer and provider responses); yield
      // to a macrotask between chunks so timers and sockets keep progressing.
      // Remote worker requests already yield via IPC — an extra setImmediate
      // per chunk throttles VAD under heavy isolation CPU load and lets the
      // audio queue fall behind realtime (dropping late utterances on hangup).
      const paced = vad.inProcess
        ? settled.then(() => new Promise<void>((resolve) => setImmediate(resolve)))
        : settled;
      this.vadChain = paced.catch((err) => {
        this.logger?.warn?.('voice server VAD push failed', err);
        this.metrics.recordError('vad_error');
      });
      return;
    }
    this.captureInputChunk(chunk, false, whisper);
    // While the previous utterance's voiceprint gate is pending, keep frames in
    // the pre-roll ring but do not push them to the provider or arm timers.
    if (this.voiceprintGatePending) return;
    this.armUtteranceTimer();
    this.pushSttChunk(chunk);
  }

  async dispose(reason: string): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = this.performDispose(reason).finally(() => {
      try {
        this.deps.onDisposed?.(reason);
      } catch {
        /* cleanup callback must not reject dispose */
      }
    });
    return this.disposePromise;
  }

  // -------------------------------------------------------------------------
  // call.start / STT lifecycle
  // -------------------------------------------------------------------------

  private async handleCallStart(msg: Record<string, unknown>): Promise<void> {
    this.clearStartTimer();
    if (this.started) {
      const requestedCallId = typeof msg.callId === 'string' ? msg.callId : undefined;
      if (requestedCallId && requestedCallId === this.deps.callId) {
        // Reconnect handshake echo after a query-param reattach: the fresh
        // ready/state was already sent when the socket was attached.
        return;
      }
      this.sendError('invalid_message', 'Call already started', true);
      return;
    }
    const validation = this.validateCallStart(msg);
    if (!validation.ok) {
      this.sendError('invalid_message', validation.message, false);
      await this.dispose('invalid_call_start');
      return;
    }
    const ttsSampleRate = this.deps.config.tts?.sampleRate ?? validation.outputFormat.sampleRate;
    this.inputFormat = { ...validation.inputFormat, channels: 1 };
    this.debugRecorder?.setSampleRate(this.inputFormat.sampleRate || 16000);
    this.outputFormat = {
      ...validation.outputFormat,
      encoding: 'pcm_s16le',
      channels: 1,
      sampleRate: ttsSampleRate,
    };
    this.ttsQueue.setSampleRate(ttsSampleRate);
    this.ttsVoice = validation.voice ?? this.deps.config.tts?.voice;
    this.ttsQueue.setVoice(this.ttsVoice);
    // Load already-cached clips in the background before any live synthesis
    // so a warm cache never opens a TTS connection for a filler on this call.
    this.fillerCacheLoadPromise = this.loadCachedFillers();

    const callbacks: StreamingSTTCallbacks = {
      onPartial: (text) => this.onSttPartial(text),
      onFinal: (text, meta) => this.onSttFinal(text, meta),
      onError: (err) => this.onSttError(err),
      onOpen: () => {},
    };
    // Start the provider handshake immediately and in parallel with local
    // VAD/isolation setup so click-to-ready pays one network handshake, not a
    // serial sum of every setup step.
    const sttOpenPromise = Promise.resolve().then(() =>
      this.deps.sttProvider.open(
        {
          model: this.deps.config.stt?.model ?? '',
          language: this.deps.config.stt?.language ?? this.deps.config.language,
          sampleRate: 16000,
          channels: 1,
        },
        callbacks,
      ),
    );
    let sttAwaitOwned = false;
    const closePendingStt = (): void => {
      if (sttAwaitOwned) return;
      sttAwaitOwned = true;
      void sttOpenPromise.then(
        (pendingSession) =>
          Promise.resolve(pendingSession.close()).catch((err) => {
            this.logger?.warn?.('voice STT close after dispose failed', err);
          }),
        (err) => {
          this.logger?.warn?.('voice STT open failed after dispose', err);
        },
      );
    };

    // Local VAD/isolation setup also runs concurrently with the provider
    // handshake: one worst-case setup latency instead of a serial sum.
    const vadSessionFactory = this.deps.vadSessionFactory;
    const vadCreatePromise: Promise<ServerVadSession | undefined> =
      !this.vadSession && vadSessionFactory
        ? Promise.resolve()
            .then(() => vadSessionFactory())
            .catch((err) => {
              this.logger?.warn?.('voice server VAD unavailable; falling back to client VAD', err);
              this.metrics.recordError('vad_unavailable');
              return undefined;
            })
        : Promise.resolve(undefined);
    const isolationProvider = this.deps.isolationProvider;
    const isolationCreatePromise: Promise<AudioIsolationSession | undefined> = isolationProvider
      ? Promise.resolve()
          .then(() =>
            isolationProvider.createSession({
              sampleRate: this.inputFormat.sampleRate || 16000,
              language: this.deps.config.language,
              strength: this.deps.config.isolation.strength,
              whispers: this.deps.config.isolation.whispers,
              quietBypass: this.deps.config.isolation.quietBypass,
              quietBypassThresholdDbfs: this.deps.config.isolation.quietBypassThresholdDbfs,
              quietBypassHangoverMs: this.deps.config.isolation.quietBypassHangoverMs,
              // Degrade bound may be tuned per device via isolation.options.
              ...(Number.isFinite(
                (this.deps.config.isolation.options as Record<string, unknown>).backlogMs,
              )
                ? {
                    backlogMs: Number(
                      (this.deps.config.isolation.options as Record<string, unknown>).backlogMs,
                    ),
                  }
                : {}),
              ...(this.deps.voiceprint
                ? { voiceprint: this.deps.voiceprint as unknown as Record<string, unknown> }
                : {}),
              options: this.deps.config.isolation.options,
              onAudio: (pcm: Buffer) => {
                if (!this.disposed && !this.muted) this.processIncomingAudio(pcm);
              },
              ...(this.logger ? { logger: this.logger } : {}),
            }),
          )
          .catch((err) => {
            this.logger?.warn?.('voice target-speaker isolation unavailable; using raw PCM', err);
            this.metrics.recordError('isolation_unavailable');
            return undefined;
          })
      : Promise.resolve(undefined);

    const [createdVad, createdIsolation] = await Promise.all([
      vadCreatePromise,
      isolationCreatePromise,
    ]);
    if (this.disposed) {
      closePendingStt();
      if (createdVad) {
        try {
          await Promise.resolve(createdVad.close?.());
        } catch (err) {
          this.logger?.warn?.('voice VAD close after dispose failed', err);
        }
      }
      if (createdIsolation) {
        try {
          await createdIsolation.close();
        } catch (err) {
          this.logger?.warn?.('voice isolation close after dispose failed', err);
        }
      }
      return;
    }
    if (createdVad) this.vadSession = createdVad;
    if (createdIsolation) this.isolationSession = createdIsolation;
    this.resetInputCapture();
    this.started = true;
    this.playbackAckCapable = validation.playbackAck === true;
    this.playbackIdleReceived = false;
    this.awaitingPlaybackIdle = false;
    this.muted = false;
    this.state = 'listening';
    this.serverVadActive = Boolean(this.vadSession);
    this.serverSttOpen = false;
    this.pttActive = false;
    this.latestSttPartial = '';
    this.metrics.inc('callsStarted');
    // VAD worker reset/setMode are worker RPCs; run them alongside the
    // provider STT handshake so click-to-ready pays one worst-case latency
    // instead of a serial sum.
    const vadReadyPromise = (async (): Promise<void> => {
      const vad = this.vadSession;
      if (!vad) return;
      try {
        await vad.reset?.();
        if (this.disposed) return;
        await vad.setMode?.('normal');
      } catch (err) {
        this.logger?.warn?.('voice server VAD reset failed', err);
      }
    })();

    let session: StreamingSTTSession;
    try {
      sttAwaitOwned = true;
      [session] = await Promise.all([sttOpenPromise, vadReadyPromise]);
    } catch (err) {
      // Let the concurrent VAD reset/setMode settle before dispose closes the
      // VAD session (it never rejects; failures are logged inside).
      await vadReadyPromise.catch(() => undefined);
      this.logger?.error?.('voice STT open failed', err);
      if (!this.disposed) {
        this.sendError('asr_error', errorMessage(err) || this.copy.asrError, false);
      }
      await this.dispose('stt_open_failed');
      return;
    }
    if (this.disposed) {
      try {
        await session.close();
      } catch (err) {
        this.logger?.warn?.('voice STT close after dispose failed', err);
      }
      return;
    }
    this.sttSession = session;
    this.sendReady(false);
    this.armMaxCallTimer();
    this.armIdleTimer();
    if (this.deps.config.latency?.prewarmRuntime !== false && this.deps.turnRunner.prewarm) {
      this.trackDetached(
        Promise.resolve(
          this.deps.turnRunner.prewarm(this.deps.sessionId, { projectId: this.deps.projectId }),
        ).catch((err) => this.logger?.warn?.('voice runtime prewarm failed', err)),
      );
    }
    if (
      this.deps.prewarmFiller !== false &&
      this.deps.config.output.filler.enabled &&
      this.deps.config.output.filler.maxPerTurn > 0 &&
      this.deps.config.latency?.prewarmFillers !== false
    ) {
      // Warm the two most likely filler categories (thinking when enabled,
      // then the first enabled tool key) so the first filler does not pay a
      // TTS handshake without opening a dozen sockets on every call.
      this.trackDetached(this.prewarmFillers());
    }
  }

  private sendReady(resumed: boolean): void {
    const vadLocation: 'server' | 'client' = this.serverVadActive ? 'server' : 'client';
    // Server VAD owns endpointing and needs every unmuted frame, so it always
    // advertises continuous upload; client VAD keeps local gated upload.
    const uplinkMode: 'continuous' | 'gated' = this.serverVadActive ? 'continuous' : 'gated';
    this.sendJson({
      type: 'ready',
      callId: this.deps.callId,
      state: this.state,
      inputFormat: this.inputFormat,
      outputFormat: this.outputFormat,
      vadLocation,
      uplinkMode,
      ptt: true,
      isolation: this.isolationSession ? 'server' : 'off',
      ...(resumed ? { resumed: true } : {}),
    });
  }

  private fillerCacheEligible(): boolean {
    const filler = this.deps.config.output.filler;
    return filler.enabled && filler.maxPerTurn > 0;
  }

  private enabledFillerKeys(): FillerKey[] {
    const kinds = this.deps.config.output.filler.kinds;
    const keys: FillerKey[] = [];
    if (kinds?.thinking !== false) keys.push('thinking');
    if (kinds?.tool !== false) {
      keys.push(
        'tool_search',
        'tool_shell',
        'tool_screen',
        'tool_file',
        'tool_memory',
        'tool_media',
        'tool_generic',
      );
    }
    if (kinds?.progress !== false) keys.push('progress');
    if (kinds?.retry !== false) keys.push('retry');
    return keys;
  }

  /** Cache identity for one filler phrase under this call's live TTS settings. */
  private fillerClipKey(text: string): FillerClipKey {
    return {
      provider: this.deps.config.tts?.provider ?? this.deps.ttsProvider.id,
      model: this.deps.config.tts?.model,
      voice: this.ttsVoice,
      text,
      format: this.outputFormat.encoding,
      sampleRate: this.outputFormat.sampleRate,
    };
  }

  /**
   * Load every cached catalog phrase of the enabled filler categories from disk
   * into the call's memory cache (bounded per key by the cache API). Runs in
   * the background at call start; corrupt/read failures are ignored (and
   * corrupt files removed by the cache) while missing keys stay absent for
   * prewarm/live synthesis. `getCachedFiller` keeps a synchronous fallback.
   */
  private async loadCachedFillers(): Promise<void> {
    if (!this.fillerCacheEligible()) return;
    const lang = this.deps.config.language;
    const catalog = FILLER_CATALOG[resolveFillerLanguage(lang)];
    for (const key of this.enabledFillerKeys()) {
      if (this.disposed) return;
      try {
        const phrases = catalog[key] ?? [];
        const inputs = phrases.map((text) => this.fillerClipKey(text));
        for (const entry of await this.fillerCache.loadManyAsync(inputs)) {
          if (this.disposed) return;
          this.fillerAudioCache.set(entry.cacheKey, entry.pcm);
        }
      } catch (err) {
        this.logger?.warn?.('voice filler cache preload failed', { key, err });
      }
    }
  }

  /**
   * Resolve cached PCM for one fixed catalog filler phrase, loading it from
   * disk on demand. Non-catalog text (never expected on the filler path) is
   * not served from the filler cache.
   */
  private getCachedFiller(text: string): Buffer | undefined {
    if (!isCatalogFillerPhrase(this.deps.config.language, text)) return undefined;
    try {
      const input = this.fillerClipKey(text);
      const cacheKey = this.fillerCache.cacheKey(input);
      const memory = this.fillerAudioCache.get(cacheKey);
      if (memory) return memory;
      const pcm = this.fillerCache.load(input);
      if (pcm) this.fillerAudioCache.set(cacheKey, pcm);
      return pcm;
    } catch (err) {
      this.logger?.warn?.('voice filler cache lookup failed', { text, err });
      return undefined;
    }
  }

  private async prewarmFillers(): Promise<void> {
    if (this.fillerPrewarmStarted || this.disposed) return;
    this.fillerPrewarmStarted = true;
    // The disk preload runs concurrently with the ready handshake; wait for it
    // so a warm cache counts as a hit and prewarm never re-synthesizes a clip
    // the async loader is about to place in memory.
    try {
      await this.fillerCacheLoadPromise;
    } catch {
      // loadCachedFillers logs per-key failures and never rejects.
    }
    if (this.disposed) return;
    const lang = this.deps.config.language;
    // Only the two most likely categories are prewarmed: thinking (when
    // enabled) and the first enabled tool key, or the first two enabled keys
    // when thinking is off. Other rotated phrases are cached on first live
    // synthesis (see handleSynthesizedFiller).
    const keys = this.enabledFillerKeys().slice(0, 2);
    for (const key of keys) {
      if (this.disposed || this.fillerPrewarmCancelled) return;
      // Match the scheduler's rotation cursor so the prewarmed clip is the
      // phrase this call will actually play first.
      const text = selectFiller(lang, key, undefined, this.deps.fillerSeed);
      if (!text) continue;
      const input = this.fillerClipKey(text);
      const cacheKey = this.fillerCache.cacheKey(input);
      if (this.fillerAudioCache.has(cacheKey)) continue;
      await this.prewarmOneFiller(text, input, cacheKey);
    }
  }

  /** Stop queued filler prewarm work at turn start (in-progress clip finishes). */
  private cancelFillerPrewarm(): void {
    this.fillerPrewarmCancelled = true;
  }

  private async prewarmOneFiller(
    fillerText: string,
    input: FillerClipKey,
    cacheKey: string,
  ): Promise<void> {
    try {
      async function* oneText(): AsyncIterable<string> {
        yield fillerText;
      }
      const stream = await this.deps.ttsProvider.synthesizeStream(oneText(), {
        voice: input.voice,
        sampleRate: input.sampleRate,
        channels: 1,
        format: 'pcm_s16le',
      });
      this.fillerPrewarmStream = stream;
      if (this.disposed) {
        try {
          stream.cancel();
        } catch {
          // already canceled
        }
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of stream.chunks) {
        if (this.disposed) break;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length > 0) chunks.push(buf);
      }
      if (this.disposed || chunks.length === 0) return;
      const pcm = Buffer.concat(chunks);
      if (!isValidFillerPcm(pcm, this.fillerCache.maxClipBytes)) {
        this.logger?.warn?.('voice filler prewarm produced invalid PCM', {
          fillerText,
          bytes: pcm.length,
        });
        return;
      }
      // Keep the clip usable for this call even if the disk write fails.
      this.fillerAudioCache.set(cacheKey, pcm);
      this.fillerCache.store(input, pcm);
    } catch (err) {
      this.logger?.warn?.('voice filler prewarm failed', { fillerText, err });
    } finally {
      this.fillerPrewarmStream = undefined;
    }
  }

  private validateCallStart(msg: Record<string, unknown>):
    | {
        ok: true;
        inputFormat: AudioFormat;
        outputFormat: AudioFormat;
        voice?: string;
        playbackAck?: boolean;
      }
    | { ok: false; message: string } {
    if (msg.protocol !== 1) {
      return { ok: false, message: 'Unsupported protocol version (expected 1)' };
    }
    if (msg.mode !== 'cascade') {
      return { ok: false, message: 'Unsupported voice mode (expected cascade)' };
    }
    if (!isValidAudioFormat(msg.inputFormat)) {
      return { ok: false, message: 'Invalid inputFormat (expected pcm_s16le mono)' };
    }
    if (msg.inputFormat.sampleRate !== 16000) {
      return { ok: false, message: 'Unsupported inputFormat.sampleRate (expected 16000)' };
    }
    if (!isValidAudioFormat(msg.outputFormat)) {
      return { ok: false, message: 'Invalid outputFormat (expected pcm_s16le mono)' };
    }
    if (msg.voice !== undefined && typeof msg.voice !== 'string') {
      return { ok: false, message: 'voice must be a string when provided' };
    }
    if (msg.callId !== undefined && typeof msg.callId !== 'string') {
      return { ok: false, message: 'callId must be a string when provided' };
    }
    if (msg.playbackAck !== undefined && typeof msg.playbackAck !== 'boolean') {
      return { ok: false, message: 'playbackAck must be a boolean when provided' };
    }
    return {
      ok: true,
      inputFormat: msg.inputFormat,
      outputFormat: msg.outputFormat,
      ...(typeof msg.voice === 'string' ? { voice: msg.voice } : {}),
      ...(typeof msg.playbackAck === 'boolean' ? { playbackAck: msg.playbackAck } : {}),
    };
  }

  private requireStarted(): boolean {
    if (this.disposed || !this.started || !this.sttSession) {
      this.sendError('invalid_message', 'call.start is required before this message', true);
      return false;
    }
    return true;
  }

  private onSttPartial(text: string): void {
    if (this.disposed || !this.started) return;
    if (typeof text !== 'string') return;
    this.touchActivity();
    const changed = text !== this.latestSttPartial;
    this.latestSttPartial = text;
    if (this.awaitingSttFinal && !this.serverSttOpen && !this.inputRecording) {
      // Late partial for the utterance whose provider final is still pending:
      // keep the salvage snapshot fresh (a new utterance stops updating it).
      const trimmed = text.trim();
      if (trimmed) this.awaitingFinalFallbackText = trimmed;
    }
    if (changed) {
      this.metrics.inc('asrPartials');
      this.maybePrefetch(text);
      this.sendJson({ type: 'asr.partial', text });
    }
    // Heartbeat partials (same text re-emitted) only advance the speculative
    // stability window; they must not spam captions or prefetch.
    this.observeSpeculativePartial(text);
  }

  private speculativeSettings(): SpeculativeTurnConfig {
    const latency = this.deps.config.latency;
    return {
      // Schema defaults speculative turns off (real tools run before final);
      // stay off unless explicitly enabled in config.
      enabled: latency?.speculativeTurn === true,
      debounceMs: latency?.speculativeDebounceMs ?? 500,
      minChars: latency?.speculativeMinChars ?? 5,
    };
  }

  private canStartSpeculativeTurn(): boolean {
    if (!this.started || this.disposed || this.muted) return false;
    if (this.currentTurn || this.speculativeTurn) return false;
    if (this.pendingQuestion || this.pendingApproval) return false;
    if (this.state !== 'listening') return false;
    return this.speculativeSettings().enabled;
  }

  private clearSpeculativePartialTimer(): void {
    if (this.speculativePartialTimer) {
      clearTimeout(this.speculativePartialTimer);
      this.speculativePartialTimer = undefined;
    }
  }

  private resetSpeculativePartialProgress(): void {
    this.clearSpeculativePartialTimer();
    this.speculativePartial = undefined;
  }

  private observeSpeculativePartial(text: string): void {
    if (!this.canStartSpeculativeTurn()) {
      this.resetSpeculativePartialProgress();
      return;
    }
    const trimmed = typeof text === 'string' ? text.trim() : '';
    const language = this.deps.config.language;
    if (
      trimmed &&
      (classifyVoiceControlIntent(trimmed) !== null ||
        STOP_INTENT_RE.test(trimmed) ||
        isBackchannel(trimmed, language))
    ) {
      this.resetSpeculativePartialProgress();
      return;
    }
    const now = Date.now();
    const decision = evaluateSpeculativePartial({
      text: trimmed,
      now,
      previous: this.speculativePartial,
      config: this.speculativeSettings(),
    });
    if (decision.action === 'ignore') {
      this.resetSpeculativePartialProgress();
      return;
    }
    this.speculativePartial = decision.progress;
    if (decision.action === 'start') {
      this.clearSpeculativePartialTimer();
      this.speculativePartial = undefined;
      this.maybeStartSpeculativeTurn(decision.progress.transcript, decision.progress.normalized);
      return;
    }
    this.clearSpeculativePartialTimer();
    if (decision.timerDelayMs !== undefined) {
      this.speculativePartialTimer = setTimeout(() => {
        this.speculativePartialTimer = undefined;
        if (this.disposed || !this.speculativePartial) return;
        if (!this.canStartSpeculativeTurn()) {
          this.resetSpeculativePartialProgress();
          return;
        }
        const timerDecision = evaluateSpeculativePartialTimer({
          progress: this.speculativePartial,
          now: Date.now(),
          config: this.speculativeSettings(),
        });
        if (timerDecision.action === 'start') {
          const progress = timerDecision.progress;
          this.speculativePartial = undefined;
          this.maybeStartSpeculativeTurn(progress.transcript, progress.normalized);
        }
      }, decision.timerDelayMs);
      this.speculativePartialTimer.unref?.();
    }
  }

  private maybeStartSpeculativeTurn(transcript: string, normalized: string): void {
    if (!this.canStartSpeculativeTurn()) return;
    const utteranceId = this.allocateUtteranceId(`spec-${++this.speculativeUtteranceSeq}`);
    const turnKey = voiceTurnKey(this.deps.callId, utteranceId);
    const spec: SpeculativeTurn = {
      utteranceId,
      transcript,
      normalized,
      turnKey,
      phase: 'starting',
      bufferedEvents: [],
      startedAt: Date.now(),
      startPromise: Promise.resolve(),
    };
    this.speculativeTurn = spec;
    this.turnStartTs = spec.startedAt;
    this.firstTextDeltaTs = undefined;
    this.firstAudioTs = undefined;
    this.firstAnswerAudioStartTs = undefined;
    this.firstAnswerChunkTs = undefined;
    this.turnTimingLogged = false;

    const sttProvider = this.deps.sttProviderId ?? this.deps.config.stt?.provider;
    const sttModel = this.deps.sttModel ?? this.deps.config.stt?.model;
    const req: VoiceTurnRequest = {
      sessionId: this.deps.sessionId,
      projectId: this.deps.projectId,
      callId: this.deps.callId,
      utteranceId,
      transcript,
      onEvent: (evt) => this.handleSpeculativeTapEvent(spec, evt),
      // The turn runner withholds speculative semantic events until adopt and
      // drops them on discard; adopted events flush here in order (task.started
      // first). No session-side speculative buffer is needed.
      onSemanticEvent: (evt) => this.handleSemanticEvent(evt),
      speculative: true,
    };
    if (sttProvider !== undefined) req.sttProvider = sttProvider;
    if (sttModel !== undefined) req.sttModel = sttModel;

    spec.startPromise = (async () => {
      try {
        let busy = false;
        try {
          busy = Boolean(await this.deps.turnRunner.isTurnActive(this.deps.sessionId));
        } catch (err) {
          this.logger?.warn?.('voice speculative isTurnActive failed', err);
          busy = Boolean(this.currentTurn);
        }
        if (this.disposed || spec.phase !== 'starting') return;
        if (busy) {
          spec.phase = 'discarded';
          if (this.speculativeTurn === spec) this.speculativeTurn = undefined;
          if (!this.disposed) this.armIdleTimer();
          return;
        }
        const handle = await this.deps.turnRunner.startTurn(req);
        spec.handle = handle;
        // Prevent an unhandled rejection while the final is still pending; the
        // adoption path attaches its own terminal listener once confirmed.
        void handle.done.catch((err) => {
          this.logger?.debug?.('voice speculative turn rejected', err);
        });
        if (this.disposed || spec.phase !== 'starting') {
          return;
        }
        spec.phase = 'active';
      } catch (err) {
        spec.phase = 'discarded';
        if (this.speculativeTurn === spec) this.speculativeTurn = undefined;
        if (isSessionBusyError(err)) {
          this.logger?.debug?.('voice speculative start busy; waiting for final');
        } else {
          this.logger?.warn?.('voice speculative start failed', err);
        }
        if (!this.disposed) this.armIdleTimer();
      }
    })();
  }

  private handleSpeculativeTapEvent(spec: SpeculativeTurn, evt: VoiceTurnTapEvent): void {
    if (this.speculativeTurn !== spec && spec.phase !== 'adopted') return;
    if (spec.phase === 'discarded') return;
    if (spec.phase === 'adopted') {
      this.handleTurnTapEvent(evt);
      return;
    }
    if (spec.bufferedEvents.length < MAX_SPECULATIVE_BUFFERED_EVENTS) {
      spec.bufferedEvents.push(evt);
    }
  }

  private maybePrefetch(text: string): void {
    if (this.deps.config.latency?.prefetchOnPartial === false) return;
    if (!this.deps.turnRunner.prefetch || this.currentTurn) return;
    if (this.pendingQuestion || this.pendingApproval) return;
    const trimmed = text.trim();
    if (trimmed.length < 5) return;
    if (trimmed === this.lastPrefetchText) return;
    const now = Date.now();
    if (now - this.lastPrefetchAt < 400) return;
    this.lastPrefetchText = trimmed;
    this.lastPrefetchAt = now;
    this.prefetchCount++;
    try {
      const maybe = this.deps.turnRunner.prefetch(this.deps.sessionId, trimmed);
      Promise.resolve(maybe).catch((err) => {
        this.logger?.debug?.('voice partial prefetch failed', err);
      });
    } catch (err) {
      this.logger?.debug?.('voice partial prefetch threw', err);
    }
  }

  private allocateUtteranceId(preferred?: string): string {
    const candidate = preferred && preferred.trim().length > 0 ? preferred : undefined;
    if (candidate && !this.usedUtteranceIds.has(candidate)) {
      this.usedUtteranceIds.add(candidate);
      return candidate;
    }
    let id: string;
    do {
      id = `utt-${++this.utteranceSeq}`;
    } while (this.usedUtteranceIds.has(id));
    this.usedUtteranceIds.add(id);
    return id;
  }

  /**
   * A user turn ended with nothing intelligible or too little speech: say a
   * short notice instead of silently going back to listening. Never fires for
   * backchannels, control/stop phrases, summons, barge-in windows, pending
   * cards, or short noise blips.
   */
  private canPromptNotHeard(finalText: string, durationMs: number | undefined): boolean {
    if (this.disposed || !this.started || this.muted) return false;
    if (this.activeOrPendingBargeIn()) return false;
    if (this.pendingApproval || this.pendingQuestion) return false;
    if (this.currentTurn || this.speculativeTurn) return false;
    if (this.state !== 'listening') return false;
    if (typeof durationMs !== 'number' || durationMs < NOT_HEARD_MIN_UTTERANCE_MS) return false;
    const language = this.deps.config.language;
    const trimmed = finalText.trim();
    if (trimmed) {
      if (isBackchannel(trimmed, language) || isSummonUtterance(trimmed, language)) return false;
      if (STOP_INTENT_RE.test(trimmed)) return false;
      if (classifyVoiceControlIntent(trimmed) !== null) return false;
    }
    return true;
  }

  private onSttFinal(text: string, meta?: { utteranceId?: string }): void {
    if (this.disposed || !this.started) return;
    if (this.suppressNextProviderFinal) {
      if (this.serverSttOpen || this.inputRecording || this.pttActive) {
        // A new utterance is open; its final is not the salvaged one's duplicate.
        this.suppressNextProviderFinal = false;
      } else {
        this.logger?.debug?.('voice ignoring late provider final after partial salvage', {
          utteranceId: meta?.utteranceId,
        });
        return;
      }
    }
    const incoming = (text ?? '').trim();
    // The provider final arrived (or a held PTT final): the awaiting-final
    // watchdog/fallback for this utterance is done.
    this.clearAwaitingFinal();

    // PTT held: the provider emitted an endpoint/final while the user is still
    // holding the talk button. Push-to-talk commits only on release (ptt.end);
    // buffer the confirmed text and keep the utterance/recording open instead
    // of routing a partial agent turn now. The release-triggered final arrives
    // after endPushToTalk() clears pttActive, and merges this buffer below.
    if (this.pttActive) {
      this.handlePttHeldFinal(incoming, meta);
      return;
    }

    this.clearUtteranceTimer();
    this.clearSemanticEndpointTimer();
    // A final ends the partial-stability window; any new utterance starts fresh.
    this.resetSpeculativePartialProgress();
    // Do not clear serverSttOpen here: a late final for the previous utterance
    // can arrive after the next VAD utterance already opened, and that newer
    // utterance must keep streaming until its own endpoint.
    const trimmed = incoming;
    // Merge provider finals that were auto-emitted (silence endpoint or an
    // unsolicited task finish) during a PTT hold and buffered until release.
    let heldPrefix = '';
    if (this.pttHeldText) {
      heldPrefix = this.pttHeldText;
      this.pttHeldText = '';
      this.logger?.info?.('voice PTT flushing buffered provider finals on release', {
        heldChars: heldPrefix.length,
        tailChars: trimmed.length,
        utteranceId: meta?.utteranceId,
      });
    }
    const finalText = heldPrefix ? (trimmed ? `${heldPrefix}${trimmed}` : heldPrefix) : trimmed;
    // Consume the captured audio even for an empty final so the next utterance
    // does not get mismatched to an older clip. During a PTT hold the buffered
    // auto-finals did not take the audio, so this is the whole held clip.
    const audio = this.takeCapturedInputAudio();
    // Always clear the utterance start timestamp on a final — including
    // ignored/empty/punctuation finals that return below — so the next
    // utterance's duration/barge-in metrics do not accumulate this one.
    const durationMs = this.takeUtteranceDuration();
    this.latestSttPartial = '';
    this.lastPrefetchText = '';
    const normalizedFinal = normalizeSpeculativeText(finalText);
    const speculative = this.speculativeTurn;
    if (!finalText) {
      const promptNotHeard = this.canPromptNotHeard(finalText, durationMs);
      this.cancelPendingBargeIn('empty_final');
      this.suppressTurnSpeech = false;
      if (this.serverVadActive) this.metrics.inc('vadFalseStarts');
      if (speculative) {
        this.trackRoute(this.enqueueSpeculativeDiscard(speculative));
      }
      if (promptNotHeard) this.speakSystemNotice(this.copy.notHeardNotice);
      return;
    }
    // Interjection/particle/punctuation-only finals ("嗯", "。！？") normalize
    // to empty for speculative comparison. Ignore them unless a barge-in
    // window or pending approval/question needs to observe the final.
    if (
      !normalizedFinal &&
      !this.activeOrPendingBargeIn() &&
      !this.pendingApproval &&
      !this.pendingQuestion
    ) {
      const promptNotHeard = this.canPromptNotHeard(finalText, durationMs);
      this.cancelPendingBargeIn('particle_final');
      this.suppressTurnSpeech = false;
      if (this.serverVadActive) this.metrics.inc('vadFalseStarts');
      if (speculative) {
        this.trackRoute(this.enqueueSpeculativeDiscard(speculative));
      }
      if (promptNotHeard) this.speakSystemNotice(this.copy.notHeardNotice);
      return;
    }
    this.asrFinalTs = Date.now();
    const match = speculative
      ? classifySpeculativeFinal(speculative.transcript, finalText)
      : undefined;
    const nonTurnFinal =
      classifyVoiceControlIntent(finalText) !== null ||
      STOP_INTENT_RE.test(finalText) ||
      isBackchannel(finalText, this.deps.config.language);
    const adopt = Boolean(speculative && match?.action === 'adopt' && !nonTurnFinal);
    const utteranceId =
      adopt && speculative
        ? speculative.utteranceId
        : this.allocateUtteranceId(
            typeof meta?.utteranceId === 'string' ? meta.utteranceId : undefined,
          );
    this.sendJson({ type: 'asr.final', text: finalText, utteranceId });
    this.touchActivity();
    this.trackRoute(
      this.enqueueSttFinalRoute(
        finalText,
        utteranceId,
        {
          source: 'stt',
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(audio ? { audio } : {}),
        },
        { adopt, speculative },
      ),
    );
  }

  private onSttError(err: unknown): void {
    if (this.disposed) return;
    this.logger?.warn?.('voice STT error', err);
    this.metrics.recordError('asr_error');
    if (isInitialSttError(err)) {
      // The provider resolved `open()` before acknowledging its first session
      // update; a handshake/auth failure is fatal for this call (no reconnect).
      this.sendError('asr_error', errorMessage(err) || this.copy.asrError, false);
      this.fireDispose('stt_open_failed');
      return;
    }
    // The utterance already called endUtterance(); a non-initial runtime error
    // (resilient reconnect in progress, dropped task) would otherwise lose its
    // final silently. Route the last partial as the final exactly once.
    if (this.awaitingSttFinal && this.salvageAwaitingFinal('stt_error')) return;
    this.sendError('asr_error', this.copy.asrError, true);
  }

  /** Arm the bounded wait for the provider final of an ended utterance. */
  private armAwaitingFinal(): void {
    this.clearAwaitingFinal();
    this.awaitingSttFinal = true;
    this.awaitingFinalFallbackText = this.latestSttPartial.trim();
    if (!(STT_FINAL_WATCHDOG_MS > 0)) return;
    const timer = setTimeout(() => {
      if (this.awaitingFinalTimer !== timer) return;
      this.awaitingFinalTimer = undefined;
      if (this.disposed || !this.awaitingSttFinal) return;
      this.salvageAwaitingFinal('final_timeout');
    }, STT_FINAL_WATCHDOG_MS);
    timer.unref?.();
    this.awaitingFinalTimer = timer;
  }

  private clearAwaitingFinal(): void {
    this.awaitingSttFinal = false;
    this.awaitingFinalFallbackText = '';
    if (this.awaitingFinalTimer) {
      clearTimeout(this.awaitingFinalTimer);
      this.awaitingFinalTimer = undefined;
    }
  }

  /**
   * The provider final never arrived (runtime error or watchdog): route the
   * last captured partial as the final once, then clear awaiting state. Returns
   * false when there is no partial to salvage.
   */
  private salvageAwaitingFinal(reason: 'stt_error' | 'final_timeout'): boolean {
    if (!this.awaitingSttFinal) return false;
    const fallback = (this.awaitingFinalFallbackText || this.latestSttPartial).trim();
    this.clearAwaitingFinal();
    if (fallback) {
      this.metrics.inc('asrFallbacks');
      this.logger?.warn?.('voice STT final missing; routing last partial as final', {
        reason,
        chars: fallback.length,
      });
      this.onSttFinal(fallback);
      // A resilient wrapper may still deliver the recovered provider final
      // for this same utterance; never route it as a second turn/steer.
      this.suppressNextProviderFinal = true;
      return true;
    }
    this.latestSttPartial = '';
    this.lastPrefetchText = '';
    this.suppressTurnSpeech = false;
    this.logger?.warn?.('voice STT final missing with no partial to salvage', { reason });
    if (!this.currentTurn && !this.speculativeTurn && this.state !== 'speaking') {
      this.setState('listening');
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Server VAD / PTT / semantic endpoint
  // -------------------------------------------------------------------------

  private handleVadTransition(transition: VadTransition): void {
    if (this.disposed || !this.started) return;
    // PTT is authoritative while held; VAD is reset on release.
    if (this.pttActive) return;
    // A fallback voiceprint verification is settling the previous utterance:
    // do not open a second utterance on the same provider session until it
    // commits or cancels. Audio keeps flowing into the pre-roll ring so a new
    // onset that starts during the short gate is not lost on commit.
    if (this.voiceprintGatePending) {
      if (transition.type === 'speech.start') {
        if (!this.deferredVadSpeechStart) {
          this.deferredVadSpeechStart = transition;
          this.deferredVadSpeechEnd = undefined;
        }
      } else if (this.deferredVadSpeechStart) {
        this.deferredVadSpeechEnd = transition;
      }
      return;
    }
    if (transition.type === 'speech.start') {
      this.vadTransitions.starts++;
      this.metrics.inc('vadSpeechStarts');
      this.touchActivity();
      const alreadyOpen = this.serverSttOpen || this.pttActive;
      if (!this.pttActive && this.hasInterruptibleActivity()) {
        if (!this.pendingBargeIn) this.vadTransitions.bargeIns++;
        this.handleBargeIn('server_vad');
      }
      if (this.muted) return;
      if (!alreadyOpen) {
        this.beginServerUtterance('server-vad', transition);
      } else {
        this.clearSemanticEndpointTimer();
        this.emitSpeechStart('server-vad', transition);
      }
      if (this.serverSttOpen) this.armUtteranceTimer();
      return;
    }
    if (transition.type === 'speech.end') {
      this.vadTransitions.ends++;
      this.metrics.inc('vadSpeechEnds');
      this.speechEndTs = Date.now();
      this.emitSpeechEnd(
        'server-vad',
        transition.timeMs,
        transition.probability,
        transition.reason,
      );
      if (this.pttActive) return;
      this.maybeFinalizeServerUtterance(transition);
    }
  }

  private beginServerUtterance(source: 'server-vad' | 'ptt', transition?: VadTransition): void {
    if (!this.sttSession || this.disposed || this.muted) return;
    if (!this.serverSttOpen) {
      // A new utterance owns its own final: a previous utterance's salvage
      // timer must never fire into this one (it would consume its audio/timer).
      this.clearAwaitingFinal();
      this.suppressNextProviderFinal = false;
      this.latestSttPartial = '';
      this.lastPrefetchText = '';
      this.resetSpeculativePartialProgress();
      // PTT has an explicit onset, so it only needs the newest pre-roll; the
      // server-VAD path consumes the whole retained ring because unprocessed
      // frames may sit after the reported onset.
      const initial = this.beginInputUtterance(source === 'ptt');
      this.serverSttOpen = true;
      this.armUtteranceTimer();
      for (const chunk of initial) this.pushSttChunk(chunk);
    }
    if (transition) {
      this.emitSpeechStart(source, transition);
    } else {
      this.emitSpeechStart(source);
    }
  }

  private pushSttChunk(chunk: Buffer): void {
    if (!this.sttSession || this.disposed) return;
    try {
      this.sttSession.pushPcm(chunk);
    } catch (err) {
      this.logger?.warn?.('voice STT pushPcm failed', err);
      this.metrics.recordError('asr_push_failed');
      this.sendError('asr_error', this.copy.asrError, true);
    }
  }

  private emitSpeechStart(
    source: 'server-vad' | 'ptt' | 'client',
    transition?: VadTransition,
  ): void {
    this.sendJson({
      type: 'speech.start',
      source,
      ...(transition ? { timeMs: transition.timeMs, probability: transition.probability } : {}),
    });
  }

  private emitSpeechEnd(
    source: 'server-vad' | 'ptt' | 'client',
    timeMs?: number,
    probability?: number,
    reason?: string,
  ): void {
    this.sendJson({
      type: 'speech.end',
      source,
      ...(typeof timeMs === 'number' ? { timeMs } : {}),
      ...(typeof probability === 'number' ? { probability } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  private maybeFinalizeServerUtterance(transition: VadTransition): void {
    if (!this.serverSttOpen) return;
    const cfg = this.deps.config;
    const decision = evaluateEndpoint({
      text: this.latestSttPartial,
      silenceMs: cfg.vad.endpointSilenceMs,
      config: cfg.turnDetection,
      language: cfg.language,
      immediate: Boolean(this.pendingQuestion || this.pendingApproval),
      isPartial: true,
    });
    if (decision.action === 'finalize') {
      if (decision.reason === 'max_wait') {
        this.recordSemanticMaxWait({
          text: this.latestSttPartial,
          reason: 'max_wait',
          cause: 'acoustic',
          silenceMs: cfg.vad.endpointSilenceMs,
        });
      }
      this.finalizeServerUtterance(
        decision.reason === 'max_wait' ? 'semantic_max_wait' : (transition.reason ?? 'vad_end'),
      );
      return;
    }
    this.scheduleSemanticWait(decision.reason);
  }

  private scheduleClientSpeechEnd(): void {
    if (this.disposed) return;
    const cfg = this.deps.config;
    const decision = evaluateEndpoint({
      text: this.latestSttPartial,
      silenceMs: cfg.endpointSilenceMs,
      config: cfg.turnDetection,
      language: cfg.language,
      immediate: Boolean(this.pendingQuestion || this.pendingApproval),
      isPartial: true,
    });
    if (decision.action === 'finalize') {
      if (decision.reason === 'max_wait') {
        this.recordSemanticMaxWait({
          text: this.latestSttPartial,
          reason: 'max_wait',
          cause: 'acoustic',
          silenceMs: cfg.endpointSilenceMs,
        });
      }
      this.finalizeClientUtterance();
      return;
    }
    this.scheduleSemanticWait(decision.reason);
  }

  private scheduleSemanticWait(waitReason: EndpointWaitReason): void {
    this.clearSemanticEndpointTimer();
    const cfg = this.deps.config;
    const acousticMs = this.serverVadActive ? cfg.vad.endpointSilenceMs : cfg.endpointSilenceMs;
    const remaining = Math.max(1, cfg.turnDetection.maxEndpointSilenceMs - acousticMs);
    this.vadTransitions.semanticWaits++;
    this.semanticWaitStartedAt = Date.now();
    this.semanticEndpointTimer = setTimeout(() => {
      this.semanticEndpointTimer = undefined;
      if (this.disposed) return;
      const waited = this.semanticWaitStartedAt
        ? Date.now() - this.semanticWaitStartedAt
        : remaining;
      this.semanticWaitStartedAt = undefined;
      this.recordSemanticMaxWait({
        text: this.latestSttPartial,
        reason: waitReason,
        cause: 'timer',
        silenceMs: acousticMs,
        waitedMs: waited,
      });
      if (this.serverVadActive) this.finalizeServerUtterance('semantic_max_wait');
      else this.finalizeClientUtterance();
    }, remaining);
    this.semanticEndpointTimer.unref?.();
  }

  private recordSemanticMaxWait(input: {
    text: string;
    reason: EndpointWaitReason | 'max_wait';
    cause: 'timer' | 'acoustic';
    silenceMs: number;
    waitedMs?: number;
  }): void {
    this.vadTransitions.semanticMaxWaits++;
    this.metrics.inc('semanticMaxWaits');
    if (typeof input.waitedMs === 'number' && input.waitedMs >= 0) {
      this.metrics.observe('semanticEndpointWaitMs', input.waitedMs);
    }
    this.logger?.debug?.('voice semantic max wait', {
      callId: this.deps.callId,
      reason: input.reason,
      cause: input.cause,
      silenceMs: input.silenceMs,
      waitedMs: input.waitedMs,
      textChars: input.text.trim().length,
      vadLocation: this.serverVadActive ? 'server' : 'client',
    });
    this.recordEvalSample({
      kind: 'semantic_max_wait',
      reason: input.reason,
      text: input.text,
      cause: input.cause,
      language: this.deps.config.language,
      vadLocation: this.serverVadActive ? 'server' : 'client',
      silenceMs: input.silenceMs,
      ...(typeof input.waitedMs === 'number' ? { waitedMs: input.waitedMs } : {}),
      maxEndpointSilenceMs: this.deps.config.turnDetection.maxEndpointSilenceMs,
    });
  }

  private recordEvalSample(sample: Omit<VoiceEvalSample, 'version' | 'ts' | 'callId'>): void {
    if (!this.evalSamples) return;
    try {
      const written = this.evalSamples.record({
        version: 1,
        ts: new Date().toISOString(),
        callId: this.deps.callId,
        ...sample,
      });
      if (written !== false) this.metrics.inc('evalSamplesRecorded');
    } catch (err) {
      this.logger?.warn?.('voice eval sample failed', err);
    }
  }

  private clearSemanticEndpointTimer(): void {
    if (this.semanticEndpointTimer) {
      clearTimeout(this.semanticEndpointTimer);
      this.semanticEndpointTimer = undefined;
    }
    this.semanticWaitStartedAt = undefined;
  }

  private finalizeServerUtterance(reason: string): void {
    if (!this.serverSttOpen) return;
    this.clearSemanticEndpointTimer();
    this.serverSttOpen = false;
    this.clearUtteranceTimer();
    this.finishInputUtterance();
    const audio = this.latestCapturedInputAudio();
    if (this.routeUtteranceThroughVoiceprintGate(audio, 'server', reason)) return;
    this.commitServerUtterance(reason);
  }

  private commitServerUtterance(reason: string): void {
    try {
      this.sttSession?.endUtterance();
      if (this.sttSession) this.armAwaitingFinal();
    } catch (err) {
      this.logger?.warn?.('voice STT endUtterance failed', err);
      this.metrics.recordError('asr_end_failed');
      this.sendError('asr_error', this.copy.asrError, true);
    }
    this.logger?.debug?.('voice server utterance finalized', { reason });
  }

  private finalizeClientUtterance(): void {
    this.clearSemanticEndpointTimer();
    this.clearUtteranceTimer();
    this.finishInputUtterance();
    const audio = this.latestCapturedInputAudio();
    if (this.routeUtteranceThroughVoiceprintGate(audio, 'client', 'client-vad')) return;
    this.forceEndUtterance();
  }

  /** The most recently captured utterance audio (does not dequeue it). */
  private latestCapturedInputAudio(): CapturedInputAudio | undefined {
    return this.capturedInputAudios[this.capturedInputAudios.length - 1];
  }

  /** Minimum speech (0.5 s) needed for a meaningful Timbre verification. */
  private isVoiceprintGateEligible(
    audio: CapturedInputAudio | undefined,
  ): audio is CapturedInputAudio {
    if (!audio || audio.pcm16le.length === 0) return false;
    const sampleRate = audio.sampleRate || 16000;
    const durationMs = (audio.pcm16le.length / 2 / sampleRate) * 1000;
    return durationMs >= 500;
  }

  /**
   * Route an utterance either around or through the owner-voiceprint gate.
   * Returns true when the gate was scheduled (caller must pause endpoint
   * finalization), false when the utterance should commit directly.
   *
   * Whispered speech is unvoiced and cannot match the enrolled normal Timbre
   * print. When the gate has a whisper-domain print, unvoiced whispers go
   * through the gate with `whisper: true` regardless of microphone gain so
   * the whisper print verifies them (non-owner whispers are rejected). Only
   * when no whisper print is enrolled does the acoustic bypass remain, and
   * only for quiet unvoiced utterances (<= -26 dBFS) as before; louder
   * unvoiced audio still goes through the normal gate. Alkove's
   * `speech.whisper` diag is logged for diagnostics but is not required: it
   * can lag or stay active across other voices.
   */
  private routeUtteranceThroughVoiceprintGate(
    audio: CapturedInputAudio | undefined,
    mode: 'server' | 'client',
    reason: string,
  ): boolean {
    const gate = this.deps.voiceprintGate;
    if (!gate || !this.isVoiceprintGateEligible(audio)) return false;
    const whisper = this.assessWhisperUtteranceForGate(audio);
    if (whisper && !this.deps.voiceprintWhisperAvailable) {
      if (pcm16RmsDbfs(audio.pcm16le) <= WHISPER_BYPASS_MAX_RMS_DBFS) {
        this.logWhisperGateBypass(audio, whisper, 'no-whisper-print');
        return false;
      }
      this.scheduleVoiceprintGate(audio, mode, reason);
      return true;
    }
    this.scheduleVoiceprintGate(audio, mode, reason, whisper ? { whisper: true } : undefined);
    return true;
  }

  /** Acoustic whisper assessment for unvoiced utterances when whispers are allowed. */
  private assessWhisperUtteranceForGate(
    audio: CapturedInputAudio,
  ): ReturnType<typeof assessWhisperAudio> | undefined {
    if (this.deps.config.isolation.whispers === false) return undefined;
    if (!this.isolationSession) return undefined;
    const assessment = assessWhisperAudio(audio.pcm16le, audio.sampleRate);
    return assessment.likelyWhisper ? assessment : undefined;
  }

  private logWhisperGateBypass(
    audio: CapturedInputAudio,
    assessment: ReturnType<typeof assessWhisperAudio>,
    reason: string,
  ): void {
    const payload = {
      whisperRatio: Math.round(audio.whisperRatio * 100) / 100,
      voicedFraction: Math.round(assessment.voicedFraction * 100) / 100,
      rmsDb: Math.round(assessment.rmsDb * 10) / 10,
      reason,
    };
    this.logger?.debug?.('voice voiceprint gate bypassed for whisper utterance', payload);
    this.debugRecorder?.logEvent({ type: 'gate-bypass-whisper', ...payload });
  }

  private scheduleVoiceprintGate(
    audio: CapturedInputAudio,
    mode: 'server' | 'client',
    reason: string,
    options?: VoiceprintGateCallOptions,
  ): void {
    const gate = this.deps.voiceprintGate;
    if (!gate) return;
    const token = ++this.voiceprintGateToken;
    this.voiceprintGatePending = true;
    this.voiceprintGateAudio = audio;
    this.deferredVadSpeechStart = undefined;
    this.deferredVadSpeechEnd = undefined;
    const run = async (): Promise<void> => {
      let decision: VoiceprintGateVerdict = { same: true, score: 0 };
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        let verdict: Promise<VoiceprintGateVerdict>;
        try {
          verdict = Promise.resolve(gate(audio.pcm16le, audio.sampleRate || 16000, options));
        } catch (err) {
          // Synchronous provider throws must fail open too.
          this.logger?.warn?.('voice voiceprint verify failed; accepting utterance', err);
          verdict = Promise.resolve({ same: true, score: 0 });
        }
        verdict = verdict.catch((err) => {
          // Model/API failure must never drop the user's speech; fail open.
          this.logger?.warn?.('voice voiceprint verify failed; accepting utterance', err);
          return { same: true, score: 0 };
        });
        const timeout = new Promise<VoiceprintGateVerdict>((resolve) => {
          timeoutId = setTimeout(() => {
            this.logger?.warn?.('voice voiceprint verify timed out; accepting utterance');
            resolve({ same: true, score: 0 });
          }, VOICEPRINT_GATE_TIMEOUT_MS);
          timeoutId.unref?.();
        });
        decision = await Promise.race([verdict, timeout]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
      if (this.disposed || token !== this.voiceprintGateToken) return;
      this.voiceprintGatePending = false;
      this.voiceprintGateAudio = undefined;
      if (decision.windows && decision.windows.length > 0) {
        for (const window of decision.windows) {
          this.metrics.inc(window.same ? 'voiceprintWindowsKept' : 'voiceprintWindowsCut');
        }
      }
      try {
        if (!decision.same) {
          this.rejectVoiceprintedUtterance(audio, decision.score, mode);
        } else if (
          decision.partial &&
          decision.keepPcm16le &&
          decision.keepPcm16le.length > 0 &&
          decision.keepPcm16le.length < audio.pcm16le.length
        ) {
          this.replayVoiceprintFilteredUtterance(audio, decision, mode, reason);
        } else {
          if (mode === 'server') this.commitServerUtterance(reason);
          else this.forceEndUtterance();
        }
        this.resumeAfterVoiceprintGate();
      } catch (err) {
        this.logger?.warn?.('voice voiceprint gate follow-up failed', err);
      }
    };
    void run().catch((err) => {
      this.logger?.warn?.('voice voiceprint gate failed unexpectedly', err);
    });
  }

  /** Drop an utterance whose voiceprint does not match the enrolled owner. */
  private rejectVoiceprintedUtterance(
    audio: CapturedInputAudio,
    score: number,
    mode: 'server' | 'client',
  ): void {
    try {
      this.sttSession?.cancelUtterance();
    } catch (err) {
      this.logger?.warn?.('voice STT cancel after voiceprint rejection failed', err);
    }
    this.clearAwaitingFinal();
    this.suppressNextProviderFinal = false;
    this.resetSpeculativePartialProgress();
    const speculative = this.speculativeTurn;
    if (speculative) {
      this.trackRoute(this.enqueueSpeculativeDiscard(speculative));
    }
    const index = this.capturedInputAudios.indexOf(audio);
    if (index >= 0) this.capturedInputAudios.splice(index, 1);
    if (this.latestSttPartial) {
      this.latestSttPartial = '';
      this.sendJson({ type: 'asr.partial', text: '' });
    }
    this.lastPrefetchText = '';
    this.cancelPendingBargeIn('voiceprint_rejected');
    if (mode === 'server') this.metrics.inc('vadFalseStarts');
    this.metrics.recordError('voiceprint_rejected');
    const durationMs = Math.round((audio.pcm16le.length / 2 / (audio.sampleRate || 16000)) * 1000);
    this.logger?.warn?.('voice voiceprint gate rejected utterance', {
      score: Math.round(score * 1000) / 1000,
      durationMs,
      mode,
    });
    this.debugRecorder?.logEvent({
      type: 'gate-reject',
      score: Math.round(score * 1000) / 1000,
      durationMs,
      mode,
    });
    if (!this.currentTurn && this.state !== 'speaking') {
      this.setState('listening');
      this.armIdleTimer();
    }
  }

  /**
   * Mixed-utterance verdict from the voiceprint gate: the isolated stream
   * already carried interloper audio to STT in realtime, so the in-flight
   * utterance is cancelled and only the verified owner spans are replayed as
   * a fresh utterance (replay is faster than realtime, so the added latency
   * is one STT decode, not the utterance length).
   */
  private replayVoiceprintFilteredUtterance(
    audio: CapturedInputAudio,
    decision: VoiceprintGateVerdict,
    mode: 'server' | 'client',
    reason: string,
  ): void {
    const keep = decision.keepPcm16le!;
    try {
      this.sttSession?.cancelUtterance();
    } catch (err) {
      this.logger?.warn?.('voice STT cancel before voiceprint replay failed', err);
    }
    this.clearAwaitingFinal();
    this.suppressNextProviderFinal = false;
    this.resetSpeculativePartialProgress();
    const speculative = this.speculativeTurn;
    if (speculative) {
      this.trackRoute(this.enqueueSpeculativeDiscard(speculative));
    }
    if (this.latestSttPartial) {
      this.latestSttPartial = '';
      this.sendJson({ type: 'asr.partial', text: '' });
    }
    this.lastPrefetchText = '';
    this.cancelPendingBargeIn('voiceprint_replay');
    const cutMs = Math.max(
      0,
      Math.round(((audio.pcm16le.length - keep.length) / 2 / (audio.sampleRate || 16000)) * 1000),
    );
    // The archive/history should carry what was actually transcribed.
    audio.pcm16le = keep;

    // Replay at the STT interface's expected ~100 ms frame granularity.
    const frameBytes = Math.max(64, Math.round(((audio.sampleRate || 16000) * 2) / 10));
    const frames: Buffer[] = [];
    for (let offset = 0; offset < keep.length; offset += frameBytes) {
      frames.push(keep.subarray(offset, Math.min(offset + frameBytes, keep.length)));
    }
    try {
      for (const frame of frames) this.pushSttChunk(frame);
      if (mode === 'server') {
        this.serverSttOpen = false;
        this.commitServerUtterance(reason);
      } else {
        this.forceEndUtterance();
      }
    } catch (err) {
      this.logger?.warn?.('voice voiceprint replay failed', err);
      this.metrics.recordError('asr_push_failed');
    }
    this.metrics.inc('voiceprintReplays');
    const durationMs = Math.round((keep.length / 2 / (audio.sampleRate || 16000)) * 1000);
    this.logger?.info?.('voice voiceprint gate replayed owner spans', {
      score: Math.round(decision.score * 1000) / 1000,
      keptMs: durationMs,
      mode,
      reason,
      windows: decision.windows?.length ?? 0,
      ...(cutMs ? { cutMs } : {}),
    });
  }

  /** Resume an onset/PTT that arrived while the previous utterance was gated. */
  private resumeAfterVoiceprintGate(): void {
    const start = this.deferredVadSpeechStart;
    const end = this.deferredVadSpeechEnd;
    this.deferredVadSpeechStart = undefined;
    this.deferredVadSpeechEnd = undefined;
    if (start) {
      if (end) {
        // The whole next phrase started and ended inside the short gate
        // window; reset the VAD so a fresh onset is emitted for the next one.
        this.inputPrerollChunks = [];
        this.inputPrerollBytes = 0;
        const vad = this.vadSession;
        if (vad) {
          this.vadChain = this.vadChain
            .then(async () => {
              await vad.reset?.();
              await vad.setMode?.('normal');
            })
            .catch(() => undefined);
        }
      } else if (!this.disposed && !this.muted && !this.pttActive && !this.serverSttOpen) {
        // Replay through the normal transition path so barge-in, metrics and
        // utterance setup stay identical to an un-gated onset.
        this.handleVadTransition(start);
      }
    }
    const clientStart = this.deferredClientSpeechStart;
    const clientEnd = this.deferredClientSpeechEnd;
    this.deferredClientSpeechStart = false;
    this.deferredClientSpeechEnd = false;
    if (clientStart && !this.disposed && !this.muted && !this.pttActive && !this.serverVadActive) {
      this.touchActivity();
      if (this.state === 'speaking') this.handleBargeIn('speech.start');
      this.clearSemanticEndpointTimer();
      // The previous utterance was committed just before resuming this one;
      // its partial (and final) are still in flight and must not satisfy this
      // utterance's endpoint evaluation.
      if (this.latestSttPartial) {
        this.latestSttPartial = '';
        this.lastPrefetchText = '';
        this.sendJson({ type: 'asr.partial', text: '' });
      }
      const initial = this.beginInputUtterance();
      for (const chunk of initial) this.pushSttChunk(chunk);
      this.armUtteranceTimer();
      if (clientEnd) {
        this.speechEndTs = Date.now();
        this.scheduleClientSpeechEnd();
      }
    }
    if (this.deferredPttStart) {
      this.deferredPttStart = false;
      if (!this.disposed && !this.muted && !this.pttActive) this.startPushToTalk();
    }
  }

  private cancelVoiceprintGatePending(): void {
    const audio = this.voiceprintGateAudio;
    const wasPending = this.voiceprintGatePending;
    this.voiceprintGateAudio = undefined;
    this.voiceprintGateToken++;
    this.voiceprintGatePending = false;
    this.deferredVadSpeechStart = undefined;
    this.deferredVadSpeechEnd = undefined;
    this.deferredClientSpeechStart = false;
    this.deferredClientSpeechEnd = false;
    this.deferredPttStart = false;
    if (wasPending && audio) {
      const index = this.capturedInputAudios.indexOf(audio);
      if (index >= 0) this.capturedInputAudios.splice(index, 1);
      try {
        this.sttSession?.cancelUtterance();
      } catch (err) {
        this.logger?.warn?.('voice STT cancel after voiceprint gate reset failed', err);
      }
    }
  }

  /**
   * A provider STT final arrived while PTT is still held (provider-side silence
   * endpoint or an unsolicited task finish). PTT commits on release, so never
   * route this as an agent turn yet: accumulate the confirmed text, discard
   * any speculative turn and keep the recording open. The held text is merged
   * into the release final in onSttFinal().
   */
  private handlePttHeldFinal(text: string, meta?: { utteranceId?: string }): void {
    if (text) this.pttHeldText = this.pttHeldText ? `${this.pttHeldText}${text}` : text;
    this.latestSttPartial = '';
    this.lastPrefetchText = '';
    this.resetSpeculativePartialProgress();
    const speculative = this.speculativeTurn;
    if (speculative) {
      this.trackRoute(this.enqueueSpeculativeDiscard(speculative));
    }
    this.logger?.warn?.('voice PTT provider final while held; buffered until release', {
      heldChars: text.length,
      bufferedChars: this.pttHeldText.length,
      state: this.state,
      serverSttOpen: this.serverSttOpen,
      serverVad: this.serverVadActive,
      utteranceId: meta?.utteranceId,
    });
  }

  private startPushToTalk(): void {
    if (this.disposed || !this.started || this.muted || this.pttActive) return;
    if (this.voiceprintGatePending) {
      this.deferredPttStart = true;
      return;
    }
    this.pttActive = true;
    this.pttHeldText = '';
    this.pttCount++;
    this.metrics.inc('pttUtterances');
    this.touchActivity();
    // A previous utterance's awaited-final salvage must not fire into this PTT
    // utterance and consume its capture/timer.
    this.clearAwaitingFinal();
    // Discard any normal/VAD utterance timer armed before the hold: free talk
    // may already have serverSttOpen plus a 60s timer running. Without this,
    // armUtteranceTimer() below no-ops on the existing timer and the held PTT
    // would still be force-released at the free-talk cap. Reset the start
    // timestamp too so the PTT budget counts from the press, not the VAD onset.
    this.clearUtteranceTimer();
    this.utteranceStartedAt = undefined;
    this.logger?.debug?.('voice PTT start', {
      serverVad: this.serverVadActive,
      state: this.state,
    });
    if (this.pendingBargeIn) this.commitPendingBargeIn('ptt');
    else if (this.state === 'speaking') this.startImmediateBargeIn('ptt');
    this.clearSemanticEndpointTimer();
    if (this.serverVadActive) {
      if (!this.serverSttOpen) this.beginServerUtterance('ptt');
    } else {
      this.latestSttPartial = '';
      this.lastPrefetchText = '';
      this.beginInputUtterance();
      this.armUtteranceTimer();
      this.emitSpeechStart('ptt');
    }
    this.armUtteranceTimer();
  }

  private endPushToTalk(): void {
    if (!this.pttActive) {
      // A press deferred behind a pending voiceprint gate must not survive its
      // release, or it would start a held PTT utterance after the gate clears.
      this.deferredPttStart = false;
      return;
    }
    this.pttActive = false;
    this.speechEndTs = Date.now();
    if (this.serverVadActive) {
      this.finalizeServerUtterance('ptt');
      this.emitSpeechEnd('ptt');
      const vad = this.vadSession;
      if (vad) {
        const reset = async (): Promise<void> => {
          try {
            await vad.reset?.();
            await vad.setMode?.('normal');
          } catch (err) {
            this.logger?.warn?.('voice server VAD reset after PTT failed', err);
          }
        };
        this.vadChain = this.vadChain.then(reset).catch(() => undefined);
      }
      return;
    }
    this.finalizeClientUtterance();
    this.emitSpeechEnd('ptt');
  }

  /**
   * Transport loss (socket drop/reattach) has no matching `ptt.end`: cancel
   * the held PTT utterance and clear pttActive/serverSttOpen without routing a
   * ghost final turn while disconnected. The UI resets its own PTT hold state.
   */
  private resetPushToTalkForTransport(reason: string): void {
    if (!this.pttActive) {
      // Drop a PTT press that arrived during voiceprint gating; the old
      // transport's release will never arrive.
      this.deferredPttStart = false;
      return;
    }
    this.pttActive = false;
    this.pttHeldText = '';
    this.speechEndTs = Date.now();
    this.clearSemanticEndpointTimer();
    this.cancelVoiceprintGatePending();
    const hadUtterance = this.serverSttOpen || this.inputRecording;
    this.serverSttOpen = false;
    if (hadUtterance) {
      try {
        this.sttSession?.cancelUtterance();
      } catch (err) {
        this.logger?.warn?.('voice STT cancel on transport reset failed', err);
      }
      this.clearAwaitingFinal();
      this.clearUtteranceTimer();
      this.utteranceStartedAt = undefined;
      this.resetInputCapture();
      if (this.vadSession) {
        const vad = this.vadSession;
        this.vadChain = this.vadChain
          .then(async () => {
            await vad.reset?.();
            await vad.setMode?.('normal');
          })
          .catch(() => undefined);
      }
    }
    this.logger?.warn?.('voice push-to-talk reset on transport change', { reason });
  }

  private setVadMode(mode: 'normal' | 'bargeIn'): void {
    const vad = this.vadSession;
    if (!vad) return;
    try {
      const maybe = vad.setMode(mode);
      if (maybe && typeof (maybe as Promise<void>).catch === 'function') {
        (maybe as Promise<void>).catch((err) => {
          this.logger?.warn?.('voice VAD setMode failed', err);
        });
      }
    } catch (err) {
      this.logger?.warn?.('voice VAD setMode failed', err);
    }
  }

  private forceEndUtterance(): void {
    if (this.disposed || !this.sttSession) return;
    try {
      this.sttSession.endUtterance();
      this.armAwaitingFinal();
    } catch (err) {
      this.logger?.warn?.('voice STT endUtterance failed', err);
      this.sendError('asr_error', this.copy.asrError, true);
    }
  }

  // -------------------------------------------------------------------------
  // Barge-in / mute / state helpers
  // -------------------------------------------------------------------------

  private hasInterruptibleActivity(): boolean {
    return Boolean(
      this.currentTurn ||
      this.state === 'speaking' ||
      this.ttsQueue.isActive() ||
      this.speculativeTurn,
    );
  }

  /**
   * Two-phase barge-in, phase 1: record the interruption and pause TTS output
   * while the transcript is assessed. The reply stays intact so a rejected
   * false interruption can resume it (`barge_in.hold` -> `barge_in.cancel`).
   * Nothing is flushed, splitter-reset or suppressed until the interruption is
   * accepted.
   */
  private handleBargeIn(trigger: string): void {
    if (this.disposed) return;
    if (this.pendingBargeIn) return;
    if (!this.hasInterruptibleActivity()) return;
    const now = Date.now();
    this.bargeInCount++;
    this.lastBargeInAt = now;
    // A barge-in while the turn is still running or during the TTS tail after
    // the turn finished both start a false-interruption window.
    this.bargeInDuringTurn =
      Boolean(this.currentTurn) || this.state === 'speaking' || this.ttsQueue.isActive();
    this.metrics.inc('bargeIns');
    this.logger?.debug?.('voice barge-in hold', { trigger });
    this.ttsQueue.pauseForBargeIn();
    this.sendJson({ type: 'barge_in.hold' });
    const timer = setTimeout(() => {
      if (this.pendingBargeIn?.timer !== timer) return;
      this.pendingBargeIn = undefined;
      const deferredIdle = this.deferredQueueIdle;
      this.deferredQueueIdle = false;
      this.bargeInFlushApplied = false;
      this.bargeInDuringTurn = false;
      this.logger?.warn?.('voice pending barge-in timed out; resuming reply', { trigger });
      this.ttsQueue.resumeFromBargeIn();
      if (this.started && !this.disposed) this.sendJson({ type: 'barge_in.cancel' });
      if (deferredIdle && this.state === 'speaking' && !this.ttsQueue.isActive()) {
        this.handleQueueIdle();
      }
    }, BARGE_IN_HOLD_TIMEOUT_MS);
    timer.unref?.();
    this.pendingBargeIn = { trigger, startedAt: now, timer };
  }

  /**
   * Phase 2 (accepted): clear the hold and drop the interrupted reply so the
   * accepted steer/new turn owns playback and the old turn's remaining text.
   */
  private commitPendingBargeIn(trigger: string): boolean {
    const pending = this.pendingBargeIn;
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingBargeIn = undefined;
    this.deferredQueueIdle = false;
    this.lastCaption = undefined;
    this.logger?.debug?.('voice pending barge-in committed', {
      trigger,
      source: pending.trigger,
      holdMs: Date.now() - pending.startedAt,
    });
    this.policy.onBargeIn();
    this.ttsQueue.flush();
    this.bargeInFlushApplied = true;
    // Mid-turn: silence the old turn's remaining text deltas until the new
    // utterance is routed (steer/new turn) or rejected as a backchannel.
    this.suppressTurnSpeech = Boolean(this.currentTurn);
    this.setState('listening');
    return true;
  }

  /** Phase 2 (rejected/cancelled): resume the paused interrupted reply. */
  private cancelPendingBargeIn(reason: string): void {
    // A cancelled/rejected hold never committed the interrupted reply's flush,
    // and any older committed flag must not leak into a later turn route.
    this.bargeInFlushApplied = false;
    const pending = this.pendingBargeIn;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingBargeIn = undefined;
    this.bargeInFlushApplied = false;
    this.logger?.debug?.('voice pending barge-in cancelled', {
      trigger: pending.trigger,
      reason,
      holdMs: Date.now() - pending.startedAt,
    });
    this.ttsQueue.resumeFromBargeIn();
    if (this.started && !this.disposed) this.sendJson({ type: 'barge_in.cancel' });
    if (this.deferredQueueIdle) {
      this.deferredQueueIdle = false;
      if (this.state === 'speaking' && !this.ttsQueue.isActive()) this.handleQueueIdle();
    }
  }

  /** Drop a pending hold without touching TTS (a flush/dispose follows). */
  private clearPendingBargeIn(reason: string): void {
    this.bargeInFlushApplied = false;
    const pending = this.pendingBargeIn;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingBargeIn = undefined;
    this.deferredQueueIdle = false;
    this.bargeInFlushApplied = false;
    this.logger?.debug?.('voice pending barge-in cleared', { trigger: pending.trigger, reason });
  }

  /** Immediate single-phase barge-in (PTT start owns an explicit onset). */
  private startImmediateBargeIn(trigger: string): void {
    if (this.disposed) return;
    this.clearPendingBargeIn('immediate');
    this.bargeInCount++;
    this.lastBargeInAt = Date.now();
    this.lastCaption = undefined;
    this.bargeInDuringTurn =
      Boolean(this.currentTurn) || this.state === 'speaking' || this.ttsQueue.isActive();
    this.metrics.inc('bargeIns');
    this.logger?.debug?.('voice barge-in', { trigger });
    this.policy.onBargeIn();
    this.ttsQueue.flush();
    this.bargeInFlushApplied = true;
    this.suppressTurnSpeech = Boolean(this.currentTurn);
    this.setState('listening');
    // barge-in never aborts the Agent turn; it only stops playback.
  }

  private setState(next: VoiceCallState): void {
    if (this.state === next) return;
    this.state = next;
    if (next !== 'speaking') this.clearPlaybackIdleWait();
    if (this.started && !this.disposed) {
      this.sendJson({ type: 'state', state: next });
    }
    if (this.serverVadActive) {
      this.setVadMode(next === 'speaking' ? 'bargeIn' : 'normal');
    }
  }

  private setMutedState(next: boolean, notifyClient: boolean): void {
    const changed = this.muted !== next;
    this.muted = next;
    if (next && changed) {
      this.cancelPendingBargeIn('mute');
      this.cancelVoiceprintGatePending();
      this.clearAwaitingFinal();
      this.suppressNextProviderFinal = false;
      this.resetSpeculativePartialProgress();
      const spec = this.speculativeTurn;
      // Serialize with the route chain so a final arriving right after mute
      // waits for the speculative discard/cleanup instead of racing it.
      if (spec) this.trackRoute(this.enqueueSpeculativeDiscard(spec));
    }
    if (next && changed && this.started && !this.disposed) {
      // Muting abandons any in-flight utterance without emitting a final.
      this.clearSemanticEndpointTimer();
      const hadUtterance = this.serverSttOpen || this.pttActive || this.inputRecording;
      this.pttActive = false;
      this.pttHeldText = '';
      this.serverSttOpen = false;
      if (hadUtterance) {
        try {
          this.sttSession?.cancelUtterance();
        } catch (err) {
          this.logger?.warn?.('voice STT cancel on mute failed', err);
        }
        this.clearUtteranceTimer();
        this.utteranceStartedAt = undefined;
        this.resetInputCapture();
        this.emitSpeechEnd('server-vad', undefined, undefined, 'muted');
        if (this.vadSession) {
          const vad = this.vadSession;
          this.vadChain = this.vadChain
            .then(async () => {
              await vad.reset?.();
              await vad.setMode?.('normal');
            })
            .catch(() => undefined);
        }
      }
    }
    if (notifyClient && this.started && !this.disposed && changed) {
      this.sendJson({ type: 'mute', muted: next });
    }
  }

  // -------------------------------------------------------------------------
  // Transcript routing
  // -------------------------------------------------------------------------

  private enqueueRoute(
    text: string,
    utteranceId: string,
    meta: { source: 'stt' | 'text'; durationMs?: number; audio?: CapturedInputAudio },
  ): Promise<void> {
    const run = this.routeChain.then(() => this.routeTranscript(text, utteranceId, meta));
    this.routeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private handleRouteFailure(promise: Promise<void>): Promise<void> {
    return promise.catch((err) => {
      try {
        this.logger?.error?.('voice route task failed', err);
      } catch {
        // ignore logger failure
      }
      if (!this.disposed) {
        this.sendError('agent_error', this.copy.agentError, true);
      }
    });
  }

  private trackRoute(promise: Promise<void>): void {
    const tracked = this.handleRouteFailure(promise).finally(() => {
      this.routeTasks.delete(tracked);
    });
    this.routeTasks.add(tracked);
  }

  private trackDetached(promise: Promise<void>): void {
    const tracked = promise
      .catch((err) => {
        try {
          this.logger?.error?.('voice background task failed', err);
        } catch {
          // ignore logger failure
        }
      })
      .finally(() => {
        this.detachedTasks.delete(tracked);
      });
    this.detachedTasks.add(tracked);
  }

  private enqueueSpeculativeDiscard(spec: SpeculativeTurn): Promise<void> {
    const run = this.routeChain.then(async () => {
      if (this.speculativeTurn === spec) await this.discardSpeculativeTurn(spec);
    });
    this.routeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private enqueueSttFinalRoute(
    text: string,
    utteranceId: string,
    meta: { source: 'stt'; durationMs?: number; audio?: CapturedInputAudio },
    opts: { adopt: boolean; speculative?: SpeculativeTurn },
  ): Promise<void> {
    const run = this.routeChain.then(() =>
      this.resolveSttFinalRoute(text, utteranceId, meta, opts),
    );
    this.routeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async resolveSttFinalRoute(
    text: string,
    utteranceId: string,
    meta: { source: 'stt'; durationMs?: number; audio?: CapturedInputAudio },
    opts: { adopt: boolean; speculative?: SpeculativeTurn },
  ): Promise<void> {
    if (this.disposed) return;
    const current = this.speculativeTurn;
    let discardedSpeculative = false;
    if (current) {
      if (opts.adopt && current === opts.speculative) {
        const adopted = await this.adoptSpeculativeTurn(current, text, meta.audio);
        if (adopted) {
          // The final confirmed the speculative turn itself; a barge-in hold
          // recorded for its onset is not an interruption of an audible reply.
          this.cancelPendingBargeIn('speculative_adopted');
          return;
        }
        if (this.disposed) return;
      } else {
        await this.discardSpeculativeTurn(current);
        discardedSpeculative = true;
      }
    }
    if (this.disposed) return;
    const trimmed = text.trim();
    if (!trimmed) {
      this.cancelPendingBargeIn('empty_route');
      return;
    }
    if (
      meta.source === 'stt' &&
      countSpokenChars(trimmed) < Math.max(1, this.deps.config.turnDetection.minSpeechChars ?? 2) &&
      this.canPromptNotHeard(trimmed, meta.durationMs)
    ) {
      this.speakSystemNotice(this.copy.notHeardNotice);
      return;
    }
    if (discardedSpeculative) {
      if (STOP_INTENT_RE.test(trimmed)) {
        this.pendingApproval = undefined;
        this.pendingQuestion = undefined;
        this.bargeInDuringTurn = false;
        this.clearPendingBargeIn('stop');
        this.ttsQueue.flush();
        this.setState('listening');
        this.armIdleTimer();
        return;
      }
      if (
        classifyVoiceControlIntent(trimmed) === null &&
        isBackchannel(trimmed, this.deps.config.language)
      ) {
        // During an active barge-in window let routeTranscript score the
        // backchannel (false-barge metric/eval sample) and ignore it; outside
        // that window a pure backchannel must not start a new Agent turn.
        if (this.activeOrPendingBargeIn()) {
          await this.routeTranscript(trimmed, utteranceId, meta);
          return;
        }
        this.cancelPendingBargeIn('backchannel');
        this.setState('listening');
        this.armIdleTimer();
        return;
      }
    }
    await this.routeTranscript(trimmed, utteranceId, meta);
  }

  private async adoptSpeculativeTurn(
    spec: SpeculativeTurn,
    finalText: string,
    audio?: CapturedInputAudio,
  ): Promise<boolean> {
    if (this.speculativeTurn !== spec) return false;
    if (spec.phase === 'starting') {
      try {
        await spec.startPromise;
      } catch {
        /* start failure handled in startPromise */
      }
    }
    if (
      this.disposed ||
      this.speculativeTurn !== spec ||
      spec.phase === 'discarded' ||
      !spec.handle
    ) {
      if (this.speculativeTurn === spec) this.speculativeTurn = undefined;
      spec.phase = 'discarded';
      spec.bufferedEvents.length = 0;
      if (!this.disposed) this.armIdleTimer();
      return false;
    }
    const handle = spec.handle;
    spec.phase = 'adopting';
    this.scheduleSaveHistoryAudio('user', spec.turnKey, audio);
    if (this.disposed) return false;
    let confirmed: boolean | void = undefined;
    try {
      confirmed = await Promise.resolve(handle.confirmSpeculative?.(finalText));
    } catch (err) {
      this.logger?.warn?.('voice speculative confirm failed', err);
    }
    if (this.disposed) return false;
    if (confirmed === false) {
      // The runner could not adopt this handle (e.g. it lost a session-busy
      // race): drop it quietly and route the final through the normal path.
      spec.phase = 'discarded';
      if (this.speculativeTurn === spec) this.speculativeTurn = undefined;
      spec.bufferedEvents.length = 0;
      this.armIdleTimer();
      return false;
    }

    spec.phase = 'adopted';
    this.speculativeTurn = undefined;
    this.suppressTurnSpeech = false;
    this.cancelFillerPrewarm();
    this.currentTurn = {
      turnId: handle.turnId,
      utteranceId: spec.utteranceId,
      turnKey: spec.turnKey,
      done: handle.done,
    };
    this.beginReplyAudioCapture(spec.turnKey, handle.turnId);
    this.clearIdleTimer();
    this.setState('thinking');
    this.sendJson({ type: 'turn.start', turnId: handle.turnId, utteranceId: spec.utteranceId });
    const buffered = spec.bufferedEvents.splice(0);
    for (const evt of buffered) this.handleTurnTapEvent(evt);
    this.attachTurnCompletion(handle, handle.turnId);
    return true;
  }

  private async discardSpeculativeTurn(spec: SpeculativeTurn): Promise<void> {
    if (spec.phase === 'discarded') return;
    const wasStarting = spec.phase === 'starting';
    spec.phase = 'discarded';
    if (this.speculativeTurn === spec) this.speculativeTurn = undefined;
    spec.bufferedEvents.length = 0;
    if (wasStarting) {
      try {
        await spec.startPromise;
      } catch {
        /* start failure already handled */
      }
    }
    const handle = spec.handle;
    if (handle) {
      if (handle.discardSpeculative) {
        // Runner discard owns marking cancellation before the abort and the
        // settle/cleanup rollback, so the final route queues behind it.
        try {
          await Promise.resolve(handle.discardSpeculative());
        } catch (err) {
          this.logger?.warn?.('voice speculative discard cleanup failed', err);
        }
      } else {
        try {
          await this.deps.turnRunner.abort(this.deps.sessionId);
        } catch (err) {
          this.logger?.warn?.('voice speculative abort failed', err);
        }
      }
    }
    if (!this.disposed) this.armIdleTimer();
  }

  private async routeTranscript(
    text: string,
    utteranceId: string,
    meta: { source: 'stt' | 'text'; durationMs?: number; audio?: CapturedInputAudio },
  ): Promise<void> {
    if (this.disposed) return;
    const trimmed = text.trim();
    if (!trimmed) {
      this.cancelPendingBargeIn('empty_route');
      this.bargeInFlushApplied = false;
      this.suppressTurnSpeech = false;
      return;
    }
    this.touchActivity();
    const language = this.deps.config.language;

    // Typed input (steer/stop/control) supersedes an unconfirmed speculative
    // voice turn for the utterance it was started from.
    const speculative = meta.source === 'text' ? this.speculativeTurn : undefined;
    if (speculative) {
      await this.discardSpeculativeTurn(speculative);
      if (this.disposed) return;
    }

    const control = classifyVoiceControlIntent(trimmed);
    if (control === 'exit') {
      // Fire-and-forget: dispose waits for routeTasks, so awaiting it here
      // would deadlock on the current route task. call.end follows immediately.
      this.fireDispose('voice_command');
      return;
    }
    if (control === 'mute' || control === 'unmute') {
      const nextMuted = control === 'mute';
      // A control command is not a steer/new turn: cancel any pending hold so
      // the interrupted reply resumes (mute flushes it right below).
      this.cancelPendingBargeIn('control');
      this.bargeInFlushApplied = false;
      this.suppressTurnSpeech = false;
      this.setMutedState(nextMuted, true);
      if (nextMuted) this.ttsQueue.flush();
      this.speakSystemNotice(nextMuted ? this.copy.mutedNotice : this.copy.unmutedNotice);
      return;
    }

    let active = false;
    try {
      active = Boolean(await this.deps.turnRunner.isTurnActive(this.deps.sessionId));
    } catch (err) {
      this.logger?.warn?.('voice isTurnActive failed', err);
      active = Boolean(this.currentTurn);
    }
    if (this.disposed) return;

    // Foreground dialogue intent (abort/status/backchannel/steer). Classified
    // once; the physical barge-in thresholds below still decide accept/reject
    // for steer, while abort/status/backchannel choose their semantic action.
    let dialogueIntent: IntentResult | undefined;
    if (this.dialogue) {
      try {
        dialogueIntent = this.dialogue.classifyInterruption(trimmed, {
          pendingQuestion: Boolean(this.pendingQuestion),
          pendingApproval: Boolean(this.pendingApproval),
        });
      } catch (err) {
        this.logger?.warn?.('dialogue intent classification failed', err);
      }
    }
    const stopRegexMatched = STOP_INTENT_RE.test(trimmed);
    const abortIntentMatched = dialogueIntent?.intent === 'abort';

    // A whole-utterance stop command (legacy regex OR the dialogue abort intent)
    // wins even while a question/approval is pending (e.g. "取消"/"别弄了"
    // aborts the paused turn and rejects its cards).
    if ((active || speculative) && (stopRegexMatched || abortIntentMatched)) {
      if (active) {
        try {
          await this.deps.turnRunner.abort(this.deps.sessionId);
        } catch (err) {
          this.logger?.error?.('voice abort failed', err);
          if (!this.disposed) this.sendError('agent_error', this.copy.agentError, true);
        }
      }
      this.pendingApproval = undefined;
      this.pendingQuestion = undefined;
      this.bargeInDuringTurn = false;
      this.suppressTurnSpeech = false;
      this.clearPendingBargeIn('stop');
      this.bargeInFlushApplied = false;
      this.ttsQueue.flush();
      this.setState('listening');
      this.armIdleTimer();
      if (
        this.dialogue &&
        this.dialogue.microAckEnabled &&
        this.dialogue.microAckMaxDelayMs > 0 &&
        !this.pendingApproval &&
        !this.pendingQuestion
      ) {
        this.dialogue.suppressNarrations(1800);
        this.speakDialogueNotice(this.dialogue.quickAckText('abort'), 'ack');
        this.metrics.inc('dialogueMicroAcks');
      }
      return;
    }

    // Approvals are never resolved by voice; swallow consent-like phrases and
    // pure backchannels while an approval card is pending so neither can steer
    // a paused turn into rejecting it.
    if (
      this.pendingApproval &&
      (APPROVAL_CONSENT_RE.test(trimmed) || isBackchannel(trimmed, language))
    ) {
      this.cancelPendingBargeIn('approval_reminder');
      this.bargeInFlushApplied = false;
      this.suppressTurnSpeech = false;
      this.speakSystemNotice(this.copy.approvalReminder);
      return;
    }

    const answerMode = this.deps.config.output.answerQuestionsByVoice;
    if (this.pendingQuestion && answerMode !== 'off') {
      this.cancelPendingBargeIn('question_answer');
      this.bargeInFlushApplied = false;
      this.suppressTurnSpeech = false;
      await this.handlePendingQuestionAnswer(trimmed);
      return;
    }

    // Foreground dialogue semantic actions that never steer or start a turn.
    // Approval/question deterministic handling above stays ahead of these; the
    // physical barge-in assessment + steer/new-turn path below still owns steer
    // and all other intents. Card-pending turns are left to the card flow.
    if (
      this.dialogue &&
      !this.pendingApproval &&
      !this.pendingQuestion &&
      (active || this.currentTurn || this.dialogue.isTaskActive())
    ) {
      const intent = dialogueIntent?.intent;
      if (intent === 'queryStatus') {
        await this.handleDialogueStatusQuery(trimmed);
        return;
      }
      if (intent === 'backchannel') {
        this.handleDialogueBackchannel();
        return;
      }
      // steer / abort(when not active-or-speculative) / other fall through.
    }

    // Idle presence summon ("在吗/喂/你好"): a pure hail gets the fixed local
    // presence ack and never starts an Agent turn. Active-turn status/backchannel
    // acks are handled by the block above; approval/question cards own theirs.
    // Whole-utterance only (isSummonUtterance), so compound requests fall through.
    if (
      this.dialogue &&
      this.dialogue.microAckEnabled &&
      this.dialogue.microAckMaxDelayMs > 0 &&
      !this.pendingApproval &&
      !this.pendingQuestion &&
      !active &&
      !speculative &&
      !this.currentTurn &&
      !this.dialogue.isTaskActive() &&
      isSummonUtterance(trimmed, language)
    ) {
      this.bargeInFlushApplied = false;
      this.suppressTurnSpeech = false;
      this.dialogue.suppressNarrations(1500);
      this.speakDialogueNotice(this.dialogue.quickAckText('backchannel'), 'ack');
      this.metrics.inc('dialogueMicroAcks');
      return;
    }

    if (this.activeOrPendingBargeIn()) {
      const recentFalseInterruptions = this.recentFalseInterruptionCount();
      const assessment = assessInterruption({
        text: trimmed,
        ...(typeof meta.durationMs === 'number' ? { speechDurationMs: meta.durationMs } : {}),
        config: this.deps.config.turnDetection,
        language,
        recentFalseInterruptions,
      });
      const sampleBase = {
        text: trimmed,
        language,
        vadLocation: this.serverVadActive ? ('server' as const) : ('client' as const),
        ...(typeof meta.durationMs === 'number' ? { speechDurationMs: meta.durationMs } : {}),
        spokenChars: assessment.spokenChars,
        spokenWords: assessment.spokenWords,
        substantiveChars: assessment.substantiveChars,
        contentStrength: assessment.contentStrength,
        requiredDurationMs: assessment.requiredDurationMs,
        requiredChars: assessment.requiredChars,
        adaptive: assessment.adaptive,
        recentFalseInterruptions: assessment.recentFalseInterruptions,
        backchannel: assessment.backchannel,
        fillerOnly: assessment.fillerOnly,
        backgroundLikely: assessment.backgroundLikely,
      };
      if (!assessment.accepted) {
        this.cancelPendingBargeIn('rejected');
        this.bargeInFlushApplied = false;
        this.noteFalseInterruption();
        this.bargeInDuringTurn = false;
        // A false interruption (backchannel/filler) must not mute the rest of
        // the still-running old reply.
        this.suppressTurnSpeech = false;
        this.metrics.inc('falseBargeIns');
        this.logger?.debug?.('voice ignored non-interruption during barge-in', {
          utteranceId,
          reason: assessment.reason,
          durationMs: meta.durationMs,
          adaptive: assessment.adaptive,
          contentStrength: assessment.contentStrength,
          recentFalseInterruptions,
        });
        this.recordEvalSample({
          kind: 'barge_in_ignored',
          outcome: 'ignored',
          reason: assessment.reason,
          ...sampleBase,
        });
        return;
      }
      this.logger?.debug?.('voice barge-in accepted', {
        utteranceId,
        durationMs: meta.durationMs,
        adaptive: assessment.adaptive,
        contentStrength: assessment.contentStrength,
        recentFalseInterruptions,
      });
      this.recordEvalSample({
        kind: 'barge_in_accepted',
        outcome: 'accepted',
        reason: 'accepted',
        ...sampleBase,
      });
      // Accepted interruption: commit the hold (reset splitter/filler state,
      // flush old TTS, suppress remaining old-turn text until routed).
      this.commitPendingBargeIn('accepted');
    }

    // The accepted barge-in route (or an immediate PTT barge-in) already
    // flushed the old reply; do not emit a duplicate audio.flush while the
    // canceled pump is still settling.
    const skipBargeInFlush = this.bargeInFlushApplied;
    this.bargeInFlushApplied = false;

    if (active) {
      const clientMsgId = voiceTurnKey(this.deps.callId, utteranceId);
      this.scheduleSaveHistoryAudio('user', clientMsgId, meta.audio);
      const steerMetadata = this.voiceMessageMetadata(utteranceId, meta.durationMs);
      let steered = false;
      try {
        steered = Boolean(
          await this.deps.turnRunner.steer(
            this.deps.sessionId,
            trimmed,
            clientMsgId,
            steerMetadata,
          ),
        );
      } catch (err) {
        this.logger?.warn?.('voice steer failed', err);
        this.bargeInDuringTurn = false;
        this.suppressTurnSpeech = false;
        if (!this.disposed) this.sendError('agent_error', this.copy.agentError, true);
        return;
      }
      if (this.disposed) return;
      if (!steered) {
        // The active turn belongs to another channel/tab and cannot be
        // steered from voice: surface it audibly and restore listening.
        this.bargeInDuringTurn = false;
        this.suppressTurnSpeech = false;
        this.policy.onAborted();
        this.sendError('busy', 'Unable to steer the active turn', true);
        this.setState('listening');
        this.armIdleTimer();
        this.speakSystemNotice(this.copy.busyNotice);
        return;
      }
      this.bargeInDuringTurn = false;
      this.suppressTurnSpeech = false;
      // The accepted new input interrupts any previous reply audio still
      // playing (typed steers never sent a barge_in).
      if (!skipBargeInFlush && (this.ttsQueue.isActive() || this.state === 'speaking')) {
        this.ttsQueue.flush();
      }
      // The steered turn keeps streaming into a fresh answer run; pre-open its
      // TTS connection while the steer is acknowledged/processed.
      this.ttsQueue.prewarm();
      if (this.state === 'listening' || this.state === 'speaking') this.setState('thinking');
      this.armIdleTimer();
      if (
        this.dialogue &&
        this.dialogue.microAckEnabled &&
        this.dialogue.microAckMaxDelayMs > 0 &&
        !this.pendingApproval &&
        !this.pendingQuestion
      ) {
        this.dialogue.suppressNarrations(1500);
        this.speakDialogueNotice(this.dialogue.quickAckText('steer'), 'ack');
        this.metrics.inc('dialogueMicroAcks');
      }
      return;
    }

    // A valid interruption (or a fresh text turn) has been accepted: clear the
    // false-interruption window so backchannels in the new turn are judged on
    // their own turn, not against the previous barge-in timestamp.
    this.bargeInDuringTurn = false;
    await this.startAgentTurn(trimmed, utteranceId, meta, skipBargeInFlush);
  }

  private activeOrPendingBargeIn(): boolean {
    if (this.pendingBargeIn) return true;
    if (!this.bargeInDuringTurn) return false;
    const windowMs = this.deps.config.turnDetection.falseInterruptionTimeoutMs;
    return this.lastBargeInAt > 0 && Date.now() - this.lastBargeInAt <= windowMs;
  }

  private noteFalseInterruption(): void {
    this.falseInterruptionTimestamps.push(Date.now());
    if (this.falseInterruptionTimestamps.length > 16) {
      this.falseInterruptionTimestamps.shift();
    }
  }

  private recentFalseInterruptionCount(): number {
    const windowMs = Math.max(5_000, this.deps.config.turnDetection.falseInterruptionTimeoutMs * 4);
    const cutoff = Date.now() - windowMs;
    this.falseInterruptionTimestamps = this.falseInterruptionTimestamps.filter(
      (timestamp) => timestamp >= cutoff,
    );
    return this.falseInterruptionTimestamps.length;
  }

  private voiceMessageMetadata(utteranceId: string, durationMs?: number): Record<string, unknown> {
    const sttProvider = this.deps.sttProviderId ?? this.deps.config.stt?.provider;
    const sttModel = this.deps.sttModel ?? this.deps.config.stt?.model;
    return {
      modality: 'voice',
      voiceTurnId: voiceTurnKey(this.deps.callId, utteranceId),
      voiceCallId: this.deps.callId,
      utteranceId,
      ...(sttProvider ? { sttProvider } : {}),
      ...(sttModel ? { sttModel } : {}),
      ...(typeof durationMs === 'number' ? { durationMs } : {}),
    };
  }

  private async startAgentTurn(
    transcript: string,
    utteranceId: string,
    meta: { source: 'stt' | 'text'; durationMs?: number; audio?: CapturedInputAudio },
    skipBargeInFlush = false,
  ): Promise<void> {
    if (this.disposed) return;
    if (this.currentTurn) {
      this.sendError('busy', 'A turn is already active', true);
      return;
    }
    this.suppressTurnSpeech = false;
    this.cancelFillerPrewarm();
    // A new turn's reply interrupts the previous reply: flush any still-queued
    // or streaming old TTS and tell the client to drop its buffered tail.
    if (!skipBargeInFlush && (this.ttsQueue.isActive() || this.state === 'speaking')) {
      this.ttsQueue.flush();
    }
    // Open the answer TTS handshake now so it overlaps LLM TTFT instead of
    // serializing after the first clause (L1).
    this.ttsQueue.prewarm();
    const turnKey = voiceTurnKey(this.deps.callId, utteranceId);
    // Persist the user's clip off the turn-start critical path: the WAV encode
    // is synchronous and can take tens of ms for long clips. The deferred save
    // still logs failures and fires `onAudioSaved` when it completes.
    this.scheduleSaveHistoryAudio('user', turnKey, meta.audio);
    if (this.disposed) return;
    this.clearIdleTimer();
    this.turnStartTs = Date.now();
    this.firstTextDeltaTs = undefined;
    this.firstAudioTs = undefined;
    this.firstAnswerAudioStartTs = undefined;
    this.firstAnswerChunkTs = undefined;
    this.turnTimingLogged = false;
    this.setState('thinking');
    // Output policy starts on the dispatcher's `turn_start` tap event, not
    // here: calling onTurnStart twice (pre-start + tap) reset the sanitizer and
    // splitter mid-stream, dropping buffered clauses on a steer.

    const sttProvider = this.deps.sttProviderId ?? this.deps.config.stt?.provider;
    const sttModel = this.deps.sttModel ?? this.deps.config.stt?.model;
    const req: VoiceTurnRequest = {
      sessionId: this.deps.sessionId,
      projectId: this.deps.projectId,
      callId: this.deps.callId,
      utteranceId,
      transcript,
      onEvent: (evt) => this.handleTurnTapEvent(evt),
      onSemanticEvent: (evt) => this.handleSemanticEvent(evt),
    };
    if (sttProvider !== undefined) req.sttProvider = sttProvider;
    if (sttModel !== undefined) req.sttModel = sttModel;
    if (meta.durationMs !== undefined) req.durationMs = meta.durationMs;

    let handle: VoiceTurnHandle;
    try {
      handle = await this.deps.turnRunner.startTurn(req);
    } catch (err) {
      if (this.disposed) return;
      if (isSessionBusyError(err)) {
        const clientMsgId = turnKey;
        let steered = false;
        try {
          steered = Boolean(
            await this.deps.turnRunner.steer(
              this.deps.sessionId,
              transcript,
              clientMsgId,
              this.voiceMessageMetadata(utteranceId, meta.durationMs),
            ),
          );
        } catch (steerErr) {
          this.logger?.warn?.('voice busy fallback steer failed', steerErr);
        }
        if (steered) {
          this.setState('thinking');
          this.armIdleTimer();
          return;
        }
        this.policy.onAborted();
        this.sendError('busy', 'A turn is already active', true);
        this.setState('listening');
        this.armIdleTimer();
        this.speakSystemNotice(this.copy.busyNotice);
        return;
      }
      this.logger?.error?.('voice startTurn failed', err);
      this.policy.onAborted();
      this.sendError('agent_error', errorMessage(err) || this.copy.agentError, true);
      this.setState('listening');
      this.armIdleTimer();
      return;
    }

    if (this.disposed) {
      if (this.deps.config.onHangup === 'abort') {
        try {
          await this.deps.turnRunner.abort(this.deps.sessionId);
        } catch (err) {
          this.logger?.warn?.('voice abort after hangup failed', err);
        }
      }
      return;
    }

    this.currentTurn = {
      turnId: handle.turnId,
      utteranceId,
      turnKey,
      done: handle.done,
    };
    this.beginReplyAudioCapture(turnKey, handle.turnId);
    this.clearIdleTimer();
    this.sendJson({ type: 'turn.start', turnId: handle.turnId, utteranceId });
    this.attachTurnCompletion(handle, handle.turnId);
  }

  private attachTurnCompletion(handle: VoiceTurnHandle, turnId: string): void {
    const doneTask = handle.done.then(
      () => {
        try {
          this.onTurnFinished(turnId);
        } catch (err) {
          this.logger?.warn?.('voice onTurnFinished failed', err);
        }
      },
      (err) => {
        this.logger?.error?.('voice turn failed', err);
        if (!this.disposed) {
          this.policy.onAborted();
          this.sendError('agent_error', errorMessage(err) || this.copy.agentError, true);
          try {
            this.onTurnFinished(turnId);
          } catch (finishErr) {
            this.logger?.warn?.('voice onTurnFinished failed', finishErr);
          }
        }
      },
    );
    this.trackDetached(doneTask);
  }

  // -------------------------------------------------------------------------
  // Pending user_question voice answer mapping
  // -------------------------------------------------------------------------

  private async resolveUserQuestion(requestId: string, answer: string): Promise<boolean> {
    const resolver = this.deps.turnRunner.resolveUserQuestion;
    if (typeof resolver !== 'function') {
      this.logger?.warn?.('voice turnRunner has no resolveUserQuestion');
      return false;
    }
    try {
      return Boolean(
        await resolver.call(this.deps.turnRunner, this.deps.sessionId, requestId, answer),
      );
    } catch (err) {
      this.logger?.warn?.('voice resolveUserQuestion failed', err);
      return false;
    }
  }

  private async handlePendingQuestionAnswer(text: string): Promise<void> {
    const pending = this.pendingQuestion;
    if (!pending) return;
    if (Date.now() - pending.receivedAt > QUESTION_TTL_MS) {
      this.pendingQuestion = undefined;
      this.speakSystemNotice(this.copy.questionExpired);
      return;
    }

    const match = matchQuestionAnswer(text, pending.options);
    if (match.status === 'matched') {
      const resolved = await this.resolveUserQuestion(pending.requestId, match.option.value);
      if (this.disposed) return;
      this.pendingQuestion = undefined;
      this.speakSystemNotice(
        resolved ? this.copy.questionConfirmation(match.option.label) : this.copy.questionExpired,
      );
      return;
    }

    const mode = this.deps.config.output.answerQuestionsByVoice;
    if (mode === 'all' && pending.options.length === 0 && text.trim()) {
      const resolved = await this.resolveUserQuestion(pending.requestId, text.trim());
      if (this.disposed) return;
      this.pendingQuestion = undefined;
      this.speakSystemNotice(resolved ? this.copy.questionRecorded : this.copy.questionExpired);
      return;
    }

    // Ambiguous / unmatched: speak a short prompt, stay on the question, and
    // never start a new agent turn for a failed answer.
    if (this.disposed) return;
    this.speakSystemNotice(
      match.status === 'ambiguous'
        ? this.copy.questionAmbiguous(match.candidates)
        : this.copy.questionRepeat(pending.options),
    );
  }

  private speakSystemNotice(text: string): void {
    const trimmed = text.trim();
    if (!trimmed || this.disposed) return;
    this.setState('speaking');
    this.lastCaption = { text: trimmed, final: true };
    this.sendJson({ type: 'caption', text: trimmed, final: true });
    this.ttsQueue.enqueue({ kind: 'notice', text: trimmed });
  }

  // -------------------------------------------------------------------------
  // Turn tap → output policy → TTS queue
  // -------------------------------------------------------------------------

  private handleTurnTapEvent(evt: VoiceTurnTapEvent): void {
    if (this.disposed || !evt || typeof evt.type !== 'string') return;
    // Foreground dialogue brain: when active it owns answer text/done and
    // suppresses legacy tool/progress/retry fillers. Events it does not fully
    // handle (turn lifecycle, cards, error/abort) fall through to the exact
    // legacy path below. With no dialogue this branch is inert.
    if (this.dialogue && this.handleDialogueTapIntercept(evt)) {
      return;
    }
    // Mid-turn barge-in: the old turn keeps streaming while the user is still
    // talking; drop its remaining answer text until the utterance is routed or
    // ignored so the interrupted reply does not start speaking again.
    const suppressed = this.suppressTurnSpeech && evt.type === 'text_delta';
    if (!suppressed) this.policy.onEvent(evt);
    if (this.disposed) return;

    // `policy.onEvent('done')` flushes remaining sanitizer/splitter text into
    // the open answer stream synchronously before we close its text source.
    if (evt.type === 'done' || evt.type === 'aborted' || evt.type === 'error') {
      this.ttsQueue.endAnswer();
      this.ttsQueue.cancelPrewarm();
    }

    switch (evt.type) {
      case 'turn_start': {
        // A new turn starts a new answer run; close any previous run so the
        // old reply's text cannot merge into the new reply's TTS stream.
        this.suppressTurnSpeech = false;
        this.cancelFillerPrewarm();
        this.ttsQueue.endAnswer();
        // Overlap the TTS handshake with the first LLM token (idempotent if
        // startAgentTurn already pre-opened this turn's answer stream).
        this.ttsQueue.prewarm();
        this.pendingApproval = undefined;
        this.pendingQuestion = undefined;
        this.lastCaption = undefined;
        break;
      }
      case 'approval_required': {
        const requestId = fieldString(evt, 'requestId', 'approvalId', 'approval_id') ?? 'approval';
        this.pendingApproval = { requestId };
        this.setState('waiting_user');
        break;
      }
      case 'approval_resolved': {
        const requestId = fieldString(evt, 'requestId', 'approvalId', 'approval_id');
        if (!this.pendingApproval || !requestId || this.pendingApproval.requestId === requestId) {
          this.pendingApproval = undefined;
        }
        if (!this.pendingApproval && !this.pendingQuestion) {
          this.suppressTurnSpeech = false;
          this.setState(this.currentTurn ? 'thinking' : 'listening');
        }
        break;
      }
      case 'user_question': {
        const requestId = fieldString(evt, 'requestId', 'request_id') ?? '';
        const question = fieldString(evt, 'question') ?? '';
        this.pendingQuestion = {
          requestId,
          question,
          options: parseVoiceQuestionOptions(evt.options),
          receivedAt: Date.now(),
        };
        this.setState('waiting_user');
        break;
      }
      case 'user_question_resolved': {
        const requestId = fieldString(evt, 'requestId', 'request_id');
        if (!this.pendingQuestion || !requestId || this.pendingQuestion.requestId === requestId) {
          this.pendingQuestion = undefined;
        }
        if (!this.pendingApproval && !this.pendingQuestion) {
          this.suppressTurnSpeech = false;
          this.setState(this.currentTurn ? 'thinking' : 'listening');
        }
        break;
      }
      case 'aborted': {
        this.pendingApproval = undefined;
        this.pendingQuestion = undefined;
        this.suppressTurnSpeech = false;
        this.clearPendingBargeIn('turn_aborted');
        this.ttsQueue.flush();
        this.setState('listening');
        break;
      }
      case 'error': {
        const errText = fieldString(evt, 'error', 'message') ?? '';
        if (/^aborted$/i.test(errText.trim())) {
          this.pendingApproval = undefined;
          this.pendingQuestion = undefined;
          this.suppressTurnSpeech = false;
          this.clearPendingBargeIn('turn_aborted');
          this.ttsQueue.flush();
          this.setState('listening');
        }
        break;
      }
      case 'done': {
        this.suppressTurnSpeech = false;
        break;
      }
      default:
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Foreground dialogue brain: tap intercept, semantic digest lifecycle,
  // narration/status/ack speech and interruption routing.
  // -------------------------------------------------------------------------

  /**
   * Dialogue-active tap routing. Returns `true` when the event was fully
   * handled and the legacy policy/TTS path must be skipped; `false` when the
   * legacy path should also run (turn lifecycle, cards, error/abort). With no
   * dialogue session the caller skips this entirely.
   */
  private handleDialogueTapIntercept(evt: VoiceTurnTapEvent): boolean {
    const dialogue = this.dialogue;
    if (!dialogue) return false;
    switch (evt.type) {
      case 'text_delta': {
        // Stale old-turn deltas after a committed barge-in stay dropped.
        if (this.suppressTurnSpeech) return true;
        // The semantic tracker buffers screen text and the digest writer speaks
        // later, so raw markdown deltas never reach policy/TTS. Time first text.
        if (this.firstTextDeltaTs === undefined) this.firstTextDeltaTs = Date.now();
        return true;
      }
      case 'done': {
        this.suppressTurnSpeech = false;
        const state = this.dialogueTurn;
        if (state && !state.digestFinalized && !state.terminal) {
          state.expectingDigest = true;
        }
        // Do not forward to policy and do not endAnswer/cancelPrewarm here:
        // completeDialogueDigest (or its fallback) closes the answer run.
        return true;
      }
      case 'phase':
      case 'reasoning':
      case 'reasoning_delta':
      case 'thinking':
      case 'tool_call_start':
      case 'tool_call_end':
      case 'tool_progress':
        // Suppress legacy canned tool/progress fillers; semantic events drive
        // grounded narration instead. `turn_start` still reaches policy so its
        // L0 thinking filler may play. stream_retry has its own local, model-
        // independent reassurance branch below.
        return true;
      case 'stream_retry': {
        // The semantic narrator normally owns progress speech, but during a
        // provider retry/fallback it shares the same throttled model and can
        // stay silent for the whole backoff. Play one local retry line through
        // the policy/scheduler gating (delay, once-per-turn, answer cancel),
        // then keep the generic policy event suppressed to avoid a double.
        const data = (evt as { data?: unknown }).data;
        const payload = data !== undefined && data !== null ? data : evt;
        this.policy.notifyDialogueRetry(payload, this.copy.retryStillTrying);
        return true;
      }
      case 'approval_required':
      case 'user_question':
        // Deterministic card/question speech owns the next moments; mute any
        // in-flight narrator line so it cannot talk over the notice.
        dialogue.suppressNarrations(4000);
        return false;
      case 'error':
      case 'aborted': {
        // Invalidate any in-flight digest for this turn; the legacy path below
        // performs the existing endAnswer/cancelPrewarm/flush/listening work.
        this.invalidateDialogueTurn(evt.type === 'aborted' ? 'aborted' : 'error');
        return false;
      }
      default:
        return false;
    }
  }

  /**
   * Semantic event sink for the foreground dialogue layer. Fed by the turn
   * runner's semantic tracker (normal turns immediately; adopted speculative
   * turns as an ordered post-adopt flush).
   */
  private handleSemanticEvent(evt: SemanticEvent): void {
    if (this.disposed || !this.dialogue) return;
    try {
      this.dialogue.handleEvent(evt);
    } catch (err) {
      this.logger?.warn?.('dialogue handleEvent failed', err);
    }

    switch (evt.type) {
      case 'task.started': {
        this.startDialogueTurn(evt.turnId, evt.userText);
        // Overlap the notice TTS handshake with the first narrator LLM call.
        this.ttsQueue.prewarmNotice();
        break;
      }
      case 'tool.started':
      case 'tool.progress':
      case 'phase.changed': {
        this.ensureDialogueTurn(evt.turnId);
        this.ttsQueue.prewarmNotice();
        break;
      }
      case 'task.digest': {
        const state = this.dialogueTurn;
        const digest = evt.digest;
        if (!state || !digest || state.turnId !== digest.turnId) break;
        state.digestSeen = true;
        if (state.terminal) break;
        const screenText = typeof evt.screenText === 'string' ? evt.screenText : '';
        if (digest.status === 'success' && screenText.trim()) {
          // The done tap may already have set this; the speculative adopt flush
          // can deliver the digest before the buffered done tap replays.
          state.expectingDigest = true;
          this.ttsQueue.prewarm();
          this.trackDetached(this.completeDialogueDigest(state, digest, screenText));
        } else {
          // Non-success or empty final text: nothing to generate/speak. The
          // error/aborted tap (or onTurnFinished) owns endAnswer/state.
          state.expectingDigest = false;
          state.digestFinalized = true;
          this.clearDialogueForceTimer(state);
          try {
            this.ttsQueue.endAnswer();
            this.ttsQueue.cancelPrewarm('answer');
          } catch {
            /* queue disposed */
          }
          if (state.finishRequested) this.finalizeTurnAfterSpeech(state.turnId, state.turnKey);
        }
        break;
      }
      case 'task.failed':
      case 'task.aborted': {
        const state = this.dialogueTurn;
        if (state && state.turnId === evt.turnId) {
          state.terminal = true;
          state.expectingDigest = false;
          state.digestFinalized = true;
          this.clearDialogueForceTimer(state);
        }
        break;
      }
      default:
        break;
    }
  }

  private startDialogueTurn(turnId: string, userText?: string): void {
    const id = typeof turnId === 'string' ? turnId : '';
    if (!id) return;
    const existing = this.dialogueTurn;
    if (existing && existing.turnId === id && !existing.terminal) {
      if (userText && !existing.userText) existing.userText = userText;
      return;
    }
    this.clearDialogueForceTimer(existing);
    this.dialogueTurn = {
      turnId: id,
      token: ++this.dialogueTokenSeq,
      expectingDigest: false,
      digestSeen: false,
      digestFinalized: false,
      finishRequested: false,
      terminal: false,
      startedAt: Date.now(),
      ...(userText ? { userText } : {}),
    };
  }

  private ensureDialogueTurn(turnId?: string): void {
    if (this.dialogueTurn) return;
    // Defensive: tool/phase events normally follow task.started. Only create a
    // minimal state when the event carries a usable turn id.
    if (typeof turnId === 'string' && turnId) this.startDialogueTurn(turnId);
  }

  /** Invalidate in-flight digest work for the current turn (error/abort tap). */
  private invalidateDialogueTurn(reason: string): void {
    const state = this.dialogueTurn;
    if (!state) return;
    state.terminal = true;
    state.expectingDigest = false;
    state.digestFinalized = true;
    state.finishRequested = false;
    state.token += 1; // drop any in-flight writer result for this turn object
    this.clearDialogueForceTimer(state);
    this.logger?.debug?.('dialogue turn digest invalidated', { reason, turnId: state.turnId });
  }

  /**
   * Generate and speak the grounded spoken digest for a successful task, with
   * a safe legacy replay fallback. Always settles the digest lifecycle and,
   * when turn finish was deferred, runs the post-speech finalize sequence.
   * Never rejects: the writer/fallback errors are caught and logged.
   */
  private async completeDialogueDigest(
    state: DialogueTurnState,
    digest: TaskDigest,
    screenText: string,
  ): Promise<void> {
    const dialogue = this.dialogue;
    if (!dialogue || this.disposed) return;
    const token = state.token;
    this.ttsQueue.prewarm();
    const t0 = Date.now();

    let result: WriteDigestResult | null = null;
    let writerThrew = false;
    try {
      result = await dialogue.writeDigest({
        digest,
        screenText,
        userText: state.userText ?? '',
      });
    } catch (err) {
      writerThrew = true;
      this.logger?.warn?.('dialogue digest writer failed; replaying legacy speech', err);
    }
    this.metrics.observe('dialogueDigestMs', Date.now() - t0);

    // Stale/disposed/aborted guard: a newer turn, invalidation or hangup wins.
    if (this.disposed) return;
    if (this.dialogueTurn !== state || state.token !== token || state.terminal) return;

    const spoken =
      !writerThrew && result && typeof result.spoken === 'string' ? result.spoken.trim() : '';

    if (spoken) {
      const followUp = typeof result?.followUp === 'string' ? result.followUp.trim() : '';
      const combined = followUp ? `${spoken} ${followUp}` : spoken;
      this.metrics.inc('dialogueDigests');
      try {
        // Digest text is already clean plain speech with its own budget; speak
        // it via the prepared path (no raw-answer truncation notice), then let
        // `done` flush clauses and close the answer run.
        this.policy.speakPrepared(combined);
        this.policy.onEvent({ type: 'done' });
      } catch (err) {
        this.logger?.warn?.('dialogue digest policy replay failed', err);
      }
      this.ttsQueue.endAnswer();
    } else if (this.deps.config.dialogue?.digest?.requireSpoken !== false) {
      // requireSpoken=true (default): writer disabled / null / empty / threw,
      // so replay the buffered final screen text through the normal speech
      // policy (sanitize + truncate), guaranteeing a spoken reply.
      this.metrics.inc('dialogueDigestFallbacks');
      if (!writerThrew) {
        // The thrown case was already logged with its error in the catch above.
        // This covers the silent null outcomes: writer/model timeout (the
        // dialogue LLM client logs the model timeout), empty/unparseable or
        // fact-rejected digest, or writer disabled / no writer LLM.
        this.logger?.warn?.(
          'dialogue digest unavailable; replaying buffered answer via legacy speech path',
          { turnId: state.turnId, status: digest.status },
        );
      }
      try {
        if (screenText.trim()) {
          this.policy.onEvent({ type: 'text_delta', data: screenText });
        }
        this.policy.onEvent({ type: 'done' });
      } catch (err) {
        this.logger?.warn?.('dialogue digest fallback replay failed', err);
      }
      this.ttsQueue.endAnswer();
    } else {
      // requireSpoken=false: a missing spoken digest does not replay the raw
      // screen text; only close the answer run (screen text stays in the UI).
      this.logger?.debug?.('dialogue digest unavailable; spoken fallback disabled', {
        turnId: state.turnId,
        status: digest.status,
      });
      try {
        this.policy.onEvent({ type: 'done' });
      } catch (err) {
        this.logger?.warn?.('dialogue digest answer close failed', err);
      }
      this.ttsQueue.endAnswer();
    }

    state.digestFinalized = true;
    state.expectingDigest = false;
    this.clearDialogueForceTimer(state);
    if (state.finishRequested) {
      this.finalizeTurnAfterSpeech(state.turnId, state.turnKey);
    }
  }

  private armDialogueForceTimer(state: DialogueTurnState, turnId: string, turnKey?: string): void {
    this.clearDialogueForceTimer(state);
    // Outer bound for the whole writeDigest/fallback settlement. The dialogue
    // LLM client aborts the digest call at digest.timeoutMs (default 10s); this
    // only fires if the promise never settles, so it must stay above that. The
    // old fixed 6s sat below the client timeout and could finalize while a slow
    // writer was still in flight, then speak the late result over the next turn.
    const digestTimeoutMs = this.deps.config.dialogue?.digest?.timeoutMs ?? 10_000;
    const forceMs = Math.max(DIALOGUE_DIGEST_FORCE_MS, digestTimeoutMs + 5_000);
    const timer = setTimeout(() => {
      if (this.disposed || this.dialogueTurn !== state || state.digestFinalized) return;
      this.logger?.warn?.('dialogue digest writer timeout; force-finalizing turn', { turnId });
      // Invalidate any writer result that settles after force-finalize so the
      // late continuation in completeDialogueDigest cannot speak/fallback over
      // the next turn (its stale guard checks token + terminal).
      state.token += 1;
      state.terminal = true;
      state.digestFinalized = true;
      state.expectingDigest = false;
      try {
        this.ttsQueue.endAnswer();
        this.ttsQueue.cancelPrewarm('answer');
      } catch {
        /* queue disposed */
      }
      if (state.finishRequested) {
        state.finishRequested = false;
        this.finalizeTurnAfterSpeech(turnId, turnKey);
      } else {
        this.armIdleTimer();
        if (!this.pendingApproval && !this.pendingQuestion) this.setState('listening');
      }
    }, forceMs);
    timer.unref?.();
    state.forceTimer = timer;
  }

  private clearDialogueForceTimer(state?: DialogueTurnState): void {
    const target = state ?? this.dialogueTurn;
    if (target?.forceTimer) {
      clearTimeout(target.forceTimer);
      target.forceTimer = undefined;
    }
  }

  /**
   * Speak a dialogue-owned notice (narration / status answer / quick ack).
   * Mirrors the policy notice output path: mark real speech (cancels the L0
   * filler), set speaking, send a final caption and enqueue a notice item.
   */
  private speakDialogueNotice(text: string, kind: DialogueSpeechKind): void {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed || this.disposed || !this.dialogue) return;
    // Deterministic approval/question card flow owns speech while a card is up.
    // (The approval reminder itself goes through speakSystemNotice, not here.)
    if (this.pendingApproval || this.pendingQuestion) return;
    this.policy.markSpokenText();
    this.ttsQueue.prewarmNotice();
    this.setState('speaking');
    this.lastCaption = { text: trimmed, final: true };
    this.sendJson({ type: 'caption', text: trimmed, final: true });
    this.ttsQueue.enqueue({ kind: 'notice', text: trimmed });
    this.pendingDialogueSpeechKind = kind;
    this.pendingDialogueSpeechAt = Date.now();
  }

  private handleDialogueNarration(text: string, meta: NarrationMeta): void {
    if (this.disposed || !this.dialogue) return;
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) return;
    if (this.suppressTurnSpeech || this.pendingApproval || this.pendingQuestion) {
      this.metrics.inc('dialogueNarrationSkipped');
      return;
    }
    this.logger?.debug?.('dialogue narration', {
      reason: meta.reason,
      source: meta.source,
      grounded: meta.grounded,
    });
    this.metrics.inc('dialogueNarrations');
    this.speakDialogueNotice(trimmed, 'narration');
  }

  /**
   * Status query ("怎么样了"): stop/flush audible speech but keep the agent
   * turn running, answer from live task status, and never steer/start a turn.
   */
  private async handleDialogueStatusQuery(text: string): Promise<void> {
    const dialogue = this.dialogue;
    if (!dialogue || this.disposed) return;

    const hadPendingHold = Boolean(this.pendingBargeIn);
    if (hadPendingHold) {
      // Accepted-barge-in commit: policy reset + flush + suppress old text.
      this.commitPendingBargeIn('dialogue_status');
    } else if (this.state === 'speaking' || this.ttsQueue.isActive()) {
      this.policy.onBargeIn();
      this.ttsQueue.flush();
      this.suppressTurnSpeech = Boolean(this.currentTurn);
    }
    // This route returns without a steer, so there is no later flush to dedupe.
    this.bargeInFlushApplied = false;

    dialogue.suppressNarrations(2000);
    this.ttsQueue.prewarmNotice();

    const microAck = dialogue.microAckEnabled && dialogue.microAckMaxDelayMs > 0;
    const idle = !this.ttsQueue.isActive() && this.state !== 'speaking';
    if (microAck && idle && !this.pendingApproval && !this.pendingQuestion) {
      this.speakDialogueNotice(dialogue.quickAckText('status'), 'ack');
      dialogue.suppressNarrations(1800);
      this.metrics.inc('dialogueMicroAcks');
    }

    this.metrics.inc('dialogueStatusQueries');
    const t0 = Date.now();
    let ans: StatusAnswer;
    try {
      ans = await dialogue.answerStatusQuery(text);
    } catch (err) {
      this.logger?.warn?.('dialogue status answer failed', err);
      return;
    }
    this.metrics.observe('dialogueStatusAnswerMs', Date.now() - t0);
    if (this.disposed) return;
    // A card/approval or newer interruption may have taken over while awaiting.
    if (this.pendingApproval || this.pendingQuestion) return;
    this.speakDialogueNotice(ans.text, 'status');
  }

  /**
   * Backchannel ("嗯"): reject a held barge-in (resume the interrupted reply)
   * without steering; when nothing is audible and no card owns speech, offer a
   * brief ack. Ongoing/resumed audio is itself the response (no ack).
   */
  private handleDialogueBackchannel(): void {
    const dialogue = this.dialogue;
    if (!dialogue || this.disposed) return;

    if (this.pendingBargeIn) {
      this.cancelPendingBargeIn('dialogue_backchannel');
      this.bargeInFlushApplied = false;
      this.suppressTurnSpeech = false;
      return;
    }

    const microAck = dialogue.microAckEnabled && dialogue.microAckMaxDelayMs > 0;
    const idle = !this.ttsQueue.isActive() && this.state !== 'speaking';
    if (microAck && idle && !this.pendingApproval && !this.pendingQuestion) {
      dialogue.suppressNarrations(1500);
      this.speakDialogueNotice(dialogue.quickAckText('backchannel'), 'ack');
      this.metrics.inc('dialogueMicroAcks');
    }
    // Never steer or start a turn for a whole-utterance backchannel.
  }

  private handlePolicyOutput(delta: VoicePolicyOutput): void {
    if (this.disposed) return;
    // Scheduler timers can still fire after a mid-turn barge-in; never let
    // them restart old-reply audio while the new utterance is being routed.
    if (this.suppressTurnSpeech && (delta.kind === 'speak' || delta.kind === 'filler')) return;
    switch (delta.kind) {
      case 'speak': {
        const text = delta.text.trim();
        if (!text) return;
        if (this.firstTextDeltaTs === undefined) this.firstTextDeltaTs = Date.now();
        this.setState('speaking');
        this.lastCaption = { text, final: delta.finalChunk ?? false };
        this.sendJson({ type: 'caption', text, final: delta.finalChunk ?? false });
        this.ttsQueue.enqueueAnswer({ text, segmentId: delta.segmentId });
        break;
      }
      case 'notice': {
        const text = delta.text.trim();
        if (!text) return;
        this.setState('speaking');
        this.lastCaption = { text, final: true };
        this.sendJson({ type: 'caption', text, final: true });
        this.ttsQueue.enqueue({ kind: 'notice', text, segmentId: delta.segmentId });
        break;
      }
      case 'filler': {
        const text = delta.text.trim();
        if (!text) return;
        this.fillerCount++;
        this.setState('speaking');
        const cached = this.getCachedFiller(text);
        this.ttsQueue.enqueue({ kind: 'filler', text, ...(cached ? { pcm: cached } : {}) });
        break;
      }
      case 'waitUser':
        // State is set to waiting_user by the tap event handler; nothing to play.
        break;
      default:
        break;
    }
  }

  private handleQueueIdle(): void {
    if (this.disposed) return;
    if (this.pendingBargeIn) {
      // The hold paused TTS output; decide idle only after the interruption is
      // committed/cancelled instead of letting the paused call end early.
      this.deferredQueueIdle = true;
      return;
    }
    if (this.state !== 'speaking') return;
    if (this.pendingApproval || this.pendingQuestion) {
      this.setState('waiting_user');
      return;
    }
    if (this.playbackAckCapable && !this.playbackIdleReceived) {
      // The server finished sending, but the client may still be audibly
      // playing buffered lookahead. Hold `speaking` until `playback.idle` so
      // barge-in/state match what the user actually hears.
      if (!this.awaitingPlaybackIdle) {
        this.awaitingPlaybackIdle = true;
        this.playbackIdleTimer = setTimeout(() => {
          this.playbackIdleTimer = undefined;
          this.finishQueueIdle();
        }, PLAYBACK_IDLE_TIMEOUT_MS);
        this.playbackIdleTimer.unref?.();
      }
      return;
    }
    this.finishQueueIdle();
  }

  private handlePlaybackIdle(segmentId?: string): void {
    if (this.disposed) return;
    // While a barge-in hold is pending the client may have paused playback and
    // reported idle; that does not mean the interrupted reply has drained.
    if (this.pendingBargeIn) return;
    // Ignore a stale idle from an earlier segment: it raced with the start of
    // a newer reply and must not mark the new reply as audibly drained.
    if (
      segmentId !== undefined &&
      this.lastAudioSegmentId !== undefined &&
      segmentId !== this.lastAudioSegmentId
    ) {
      return;
    }
    this.playbackIdleReceived = true;
    if (this.awaitingPlaybackIdle) this.finishQueueIdle();
  }

  private finishQueueIdle(): void {
    if (this.disposed) return;
    if (this.pendingBargeIn) return;
    this.clearPlaybackIdleWait();
    this.playbackIdleReceived = false;
    if (this.state !== 'speaking') return;
    if (this.pendingApproval || this.pendingQuestion) {
      this.setState('waiting_user');
      return;
    }
    this.setState(this.currentTurn ? 'thinking' : 'listening');
  }

  private clearPlaybackIdleWait(): void {
    this.awaitingPlaybackIdle = false;
    if (this.playbackIdleTimer) {
      clearTimeout(this.playbackIdleTimer);
      this.playbackIdleTimer = undefined;
    }
  }

  private onTurnFinished(turnId: string): void {
    const matchesCurrent = this.currentTurn?.turnId === turnId;
    const finishedTurnKey = matchesCurrent ? this.currentTurn?.turnKey : undefined;
    if (matchesCurrent) {
      this.currentTurn = undefined;
      this.bargeInDuringTurn = false;
      this.suppressTurnSpeech = false;
    }
    if (this.disposed) return;

    // Foreground dialogue digest deferral: on a successful turn the spoken
    // digest is generated asynchronously after `done`. If it has not finalized
    // yet, hold the post-turn finalize sequence until the writer/fallback
    // completes (completeDialogueDigest -> finalizeTurnAfterSpeech). Error,
    // abort, non-success and no-digest turns take the immediate legacy path.
    const dState = this.dialogueTurn;
    if (
      this.dialogue &&
      matchesCurrent &&
      dState &&
      dState.turnId === turnId &&
      dState.expectingDigest &&
      !dState.digestFinalized &&
      !dState.terminal
    ) {
      dState.finishRequested = true;
      if (finishedTurnKey) dState.turnKey = finishedTurnKey;
      this.armDialogueForceTimer(dState, turnId, finishedTurnKey);
      return;
    }

    this.finalizeTurnAfterSpeech(turnId, finishedTurnKey);
  }

  /**
   * The post-turn tail formerly inlined in onTurnFinished: close the answer
   * run, persist the reply clip, arm the idle timer and settle the call state.
   * Shared by the immediate legacy path and the deferred digest completion.
   */
  private finalizeTurnAfterSpeech(turnId: string, turnKey?: string): void {
    this.clearDialogueForceTimer();
    this.ttsQueue.endAnswer();
    const capture = this.replyAudioCapture;
    if (turnKey && capture && capture.turnKey === turnKey) {
      capture.turnId = turnId;
      this.scheduleReplyAudioSave(capture);
    }
    this.armIdleTimer();
    if (this.pendingApproval || this.pendingQuestion) {
      this.setState('waiting_user');
      return;
    }
    if (this.state === 'speaking' && (this.ttsQueue.isActive() || this.awaitingPlaybackIdle)) {
      // Let the queue's idle callback (or the client's playback.idle) move the
      // state once audible audio finishes.
      return;
    }
    this.setState('listening');
  }

  // -------------------------------------------------------------------------
  // History audio capture (user clip + spoken reply clip)
  // -------------------------------------------------------------------------

  private resetInputCapture(): void {
    this.inputPrerollChunks = [];
    this.inputPrerollBytes = 0;
    this.inputRecording = false;
    this.inputUtteranceChunks = [];
    this.inputUtteranceBytes = 0;
    this.capturedInputAudios = [];
  }

  private maxInputCaptureBytes(): number {
    const sampleRate = this.inputFormat.sampleRate || 16000;
    // While PTT is held the utterance may run to the long PTT budget; size the
    // capture/history buffer for that so a long hold is not truncated at the
    // free-talk 60s cap. Normal VAD utterances keep the shorter limit.
    const activeCapMs = this.pttActive
      ? Math.max(this.deps.config.maxUtteranceMs, this.deps.config.pttMaxUtteranceMs)
      : this.deps.config.maxUtteranceMs;
    const ms = Math.max(0, activeCapMs) + INPUT_CAPTURE_GRACE_MS;
    return Math.max(1, Math.round((ms / 1000) * sampleRate * 2));
  }

  private maxPrerollBytes(): number {
    const sampleRate = this.inputFormat.sampleRate || 16000;
    const prerollMs = this.serverVadActive ? this.deps.config.vad.prerollMs : INPUT_PREROLL_MS;
    return Math.max(0, Math.round((prerollMs / 1000) * sampleRate * 2));
  }

  private maxPrerollBacklogBytes(): number {
    const sampleRate = this.inputFormat.sampleRate || 16000;
    return Math.max(1, Math.round((MAX_VAD_BACKLOG_MS / 1000) * sampleRate * 2));
  }

  private captureInputChunk(chunk: Buffer, awaitingVad = false, whisper = false): number {
    const seq = ++this.inputChunkSeq;
    if (this.inputRecording) {
      if (this.inputUtteranceBytes >= this.maxInputCaptureBytes()) return seq;
      const room = this.maxInputCaptureBytes() - this.inputUtteranceBytes;
      const piece =
        chunk.length <= room ? Buffer.from(chunk) : Buffer.from(chunk.subarray(0, room));
      if (piece.length === 0) return seq;
      this.inputUtteranceChunks.push({ pcm: piece, whisper });
      this.inputUtteranceBytes += piece.length;
      return seq;
    }
    this.inputPrerollChunks.push({
      seq,
      pcm: Buffer.from(chunk),
      whisper,
      processed: !awaitingVad,
    });
    this.inputPrerollBytes += chunk.length;
    this.trimInputPreroll();
    return seq;
  }

  private markInputChunkProcessed(seq: number): void {
    for (const entry of this.inputPrerollChunks) {
      if (entry.seq === seq) {
        entry.processed = true;
        return;
      }
    }
  }

  /**
   * Keep the configured pre-roll window ending at the newest VAD-processed
   * chunk, plus every chunk still waiting behind the async VAD chain. Without
   * retaining those unprocessed chunks a burst (isolation output) or slow VAD
   * worker lets newer frames evict the true onset before it is reported.
   */
  private trimInputPreroll(): void {
    const entries = this.inputPrerollChunks;
    if (entries.length === 0) {
      this.inputPrerollBytes = 0;
      return;
    }
    const normalLimit = this.maxPrerollBytes();
    // While voiceprint verification holds the next utterance back, retain the
    // full VAD backlog window so its onset is not trimmed to the low-latency
    // pre-roll before the gate resolves.
    const limit = this.voiceprintGatePending
      ? Math.max(normalLimit, this.maxPrerollBacklogBytes())
      : normalLimit;
    let firstPending = entries.findIndex((entry) => !entry.processed);
    if (firstPending < 0) firstPending = entries.length;

    let keepFrom = firstPending;
    let processedBytes = 0;
    if (firstPending > 0) {
      if (limit <= 0) {
        // No pre-roll history, but keep the newest processed frame: it becomes
        // the onset frame when the server VAD reports speech on this chunk.
        keepFrom = firstPending - 1;
        processedBytes = entries[keepFrom]!.pcm.length;
      } else {
        for (let i = firstPending - 1; i >= 0; i -= 1) {
          if (processedBytes >= limit) break;
          const entry = entries[i]!;
          keepFrom = i;
          processedBytes += entry.pcm.length;
        }
      }
    }
    let pendingBytes = 0;
    for (let i = firstPending; i < entries.length; i += 1) {
      pendingBytes += entries[i]!.pcm.length;
    }
    const excess = limit > 0 && processedBytes > limit ? processedBytes - limit : 0;
    if (excess > 0 && keepFrom < firstPending) {
      const first = entries[keepFrom]!;
      first.pcm = first.pcm.subarray(excess);
      processedBytes -= excess;
    }

    const kept = entries.slice(keepFrom);
    let totalBytes = processedBytes + pendingBytes;
    const maxTotal = Math.max(limit, processedBytes) + this.maxPrerollBacklogBytes();
    let drop = 0;
    while (drop < kept.length && totalBytes > maxTotal) {
      totalBytes -= kept[drop]!.pcm.length;
      drop += 1;
    }
    this.inputPrerollChunks = drop > 0 ? kept.slice(drop) : kept;
    this.inputPrerollBytes = totalBytes;
  }

  private beginInputUtterance(tailOnly = false): Buffer[] {
    if (this.inputRecording) return [];
    // New utterance: drop any previous utterance's awaited-final watchdog so
    // it cannot fire mid-utterance and consume this utterance's capture/timer.
    this.clearAwaitingFinal();
    this.suppressNextProviderFinal = false;
    this.resetSpeculativePartialProgress();
    this.utteranceStartedAt = Date.now();
    this.inputRecording = true;
    const selected = tailOnly
      ? this.takeInputPrerollTail(this.inputPrerollChunks)
      : this.inputPrerollChunks;
    const initial = selected.map((entry) => entry.pcm);
    this.inputUtteranceChunks = selected.map((entry) => ({
      pcm: entry.pcm,
      whisper: entry.whisper,
    }));
    this.inputUtteranceBytes = initial.reduce((total, chunk) => total + chunk.length, 0);
    this.inputPrerollChunks = [];
    this.inputPrerollBytes = 0;
    return initial;
  }

  /** Select the configured pre-roll window from the newest arrived chunk. */
  private takeInputPrerollTail(entries: InputPrerollChunk[]): InputPrerollChunk[] {
    if (entries.length <= 1) return entries;
    const limit = this.maxPrerollBytes();
    if (limit <= 0) return entries.slice(-1);
    let start = entries.length;
    let bytes = 0;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (bytes >= limit) break;
      const entry = entries[i]!;
      start = i;
      bytes += entry.pcm.length;
    }
    const selected = entries.slice(start);
    const excess = bytes - limit;
    if (excess > 0 && selected[0]) {
      selected[0] = {
        ...selected[0],
        pcm: selected[0].pcm.subarray(excess),
      };
    }
    return selected;
  }

  private finishInputUtterance(): void {
    if (!this.inputRecording) return;
    this.inputRecording = false;
    const chunks = this.inputUtteranceChunks;
    const bytes = this.inputUtteranceBytes;
    this.inputUtteranceChunks = [];
    this.inputUtteranceBytes = 0;
    if (bytes <= 0) return;
    const pcm16le = Buffer.concat(
      chunks.map((chunk) => chunk.pcm),
      bytes,
    );
    let activeBytes = 0;
    let whisperActiveBytes = 0;
    for (const chunk of chunks) {
      if (pcm16RmsDbfs(chunk.pcm) <= WHISPER_ACTIVE_RMS_DBFS) continue;
      activeBytes += chunk.pcm.length;
      if (chunk.whisper) whisperActiveBytes += chunk.pcm.length;
    }
    const sampleRate = this.inputFormat.sampleRate || 16000;
    const whisperRatio = activeBytes > 0 ? whisperActiveBytes / activeBytes : 0;
    this.capturedInputAudios.push({
      pcm16le,
      sampleRate,
      capturedAt: Date.now(),
      whisperRatio,
    });
    this.debugRecorder?.saveUtterance({
      pcm16le,
      sampleRate,
      whisperRatio,
      whisperDiag: this.isolationSession?.isWhispering?.() === true,
    });
    while (this.capturedInputAudios.length > MAX_CAPTURED_UTTERANCES) {
      this.capturedInputAudios.shift();
    }
  }

  private takeCapturedInputAudio(): CapturedInputAudio | undefined {
    // A late STT final for an earlier utterance (notably a voiceprint replay)
    // can arrive after the next VAD utterance already started recording. That
    // final belongs to the older queued clip; never flush the active capture
    // early, or the new utterance's history/debug clip is truncated. Flush
    // the active recording only when no completed clip is waiting.
    if (this.capturedInputAudios.length === 0 && this.inputRecording) {
      this.finishInputUtterance();
    }
    const audio = this.capturedInputAudios.shift();
    if (!audio) return undefined;
    if (Date.now() - audio.capturedAt > STALE_CAPTURED_AUDIO_MS) return undefined;
    return audio;
  }

  private beginReplyAudioCapture(turnKey: string, turnId?: string): void {
    if (this.replyAudioCapture) this.finalizeReplyAudioCapture(this.replyAudioCapture);
    this.replyAudioCapture = {
      turnKey,
      ...(turnId ? { turnId } : {}),
      sampleRate: this.outputFormat.sampleRate || 24000,
      chunks: [],
      totalBytes: 0,
      saved: false,
      scheduled: false,
    };
  }

  private handleSynthesizedFiller(text: string, pcm: Buffer): void {
    if (this.disposed || !this.fillerCacheEligible()) return;
    if (!isCatalogFillerPhrase(this.deps.config.language, text)) return;
    try {
      if (!isValidFillerPcm(pcm, this.fillerCache.maxClipBytes)) return;
      const input = this.fillerClipKey(text);
      const cacheKey = this.fillerCache.cacheKey(input);
      this.fillerAudioCache.set(cacheKey, pcm);
      this.fillerCache.store(input, pcm);
    } catch (err) {
      this.logger?.warn?.('voice filler cache store failed', { text, err });
    }
  }

  private handleTtsAudioChunk(chunk: Buffer, item: { kind: string }): void {
    if (item.kind === 'filler') return;
    const capture = this.replyAudioCapture;
    if (!capture || capture.saved) return;
    if (capture.totalBytes + chunk.length > MAX_REPLY_AUDIO_BYTES) return;
    const copy = Buffer.from(chunk);
    capture.chunks.push(copy);
    capture.totalBytes += copy.length;
  }

  private scheduleReplyAudioSave(capture: ReplyAudioCapture): void {
    if (capture.saved || capture.scheduled) return;
    capture.scheduled = true;
    this.trackDetached(
      (async () => {
        try {
          await this.ttsQueue.drain();
        } catch {
          /* drain must not block saving what was already sent */
        }
        this.finalizeReplyAudioCapture(capture);
      })(),
    );
  }

  private finalizeReplyAudioCapture(capture: ReplyAudioCapture): void {
    if (capture.saved) return;
    capture.saved = true;
    if (this.replyAudioCapture === capture) this.replyAudioCapture = undefined;
    if (capture.totalBytes <= 0) return;
    const pcm16le = Buffer.concat(capture.chunks, capture.totalBytes);
    this.trackDetached(
      this.saveHistoryAudio('assistant', capture.turnKey, {
        pcm16le,
        sampleRate: capture.sampleRate,
      }),
    );
  }

  private scheduleSaveHistoryAudio(
    role: VoiceAudioRole,
    turnId: string,
    clip?: { pcm16le: Buffer; sampleRate: number },
  ): void {
    if (!this.deps.audioHistory || !clip || clip.pcm16le.length < 2) return;
    const task = new Promise<void>((resolve) => {
      setImmediate(() => {
        // saveHistoryAudio never throws; resolve either way so the tracked
        // detached task always settles and errors are logged there.
        this.saveHistoryAudio(role, turnId, clip).then(
          () => resolve(),
          () => resolve(),
        );
      });
    });
    this.trackDetached(task);
  }

  private async saveHistoryAudio(
    role: VoiceAudioRole,
    turnId: string,
    clip?: { pcm16le: Buffer; sampleRate: number },
  ): Promise<void> {
    const store = this.deps.audioHistory;
    if (!store || !clip || clip.pcm16le.length < 2) return;
    try {
      await store.save({
        sessionId: this.deps.sessionId,
        turnId,
        role,
        pcm16le: clip.pcm16le,
        sampleRate: clip.sampleRate,
        channels: 1,
      });
      try {
        this.deps.onAudioSaved?.({
          sessionId: this.deps.sessionId,
          turnId,
          role,
        });
      } catch (err) {
        this.logger?.warn?.('voice audio-saved callback failed', err);
      }
    } catch (err) {
      this.logger?.warn?.('voice history audio save failed', err);
    }
  }

  // -------------------------------------------------------------------------
  // Timers & lifecycle
  // -------------------------------------------------------------------------

  private touchActivity(): void {
    this.armIdleTimer();
  }

  private armMaxCallTimer(): void {
    this.clearMaxCallTimer();
    const seconds = this.deps.config.maxCallSeconds;
    if (!(seconds > 0) || this.disposed) return;
    this.maxCallTimer = setTimeout(() => {
      this.maxCallTimer = undefined;
      this.fireDispose('max_call_seconds');
    }, seconds * 1000);
    this.maxCallTimer.unref?.();
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const seconds = this.deps.config.idleTimeoutSec;
    if (
      !(seconds > 0) ||
      this.disposed ||
      !this.started ||
      this.currentTurn ||
      this.speculativeTurn
    ) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.fireDispose('idle_timeout');
    }, seconds * 1000);
    this.idleTimer.unref?.();
  }

  private armUtteranceTimer(): void {
    if (this.disposed || !this.started) return;
    if (this.utteranceStartedAt === undefined) this.utteranceStartedAt = Date.now();
    if (this.utteranceTimer) return;
    // A held PTT turn gets its own long budget (default 30 min, matching the
    // max call length); free-talk/server-VAD utterances keep the short
    // maxUtteranceMs safety cap. pttActive is already true when the PTT onset
    // arms this timer, including the re-arm after startPushToTalk resets it.
    const ms = this.pttActive
      ? this.deps.config.pttMaxUtteranceMs
      : this.deps.config.maxUtteranceMs;
    if (!(ms > 0)) return;
    this.utteranceTimer = setTimeout(() => {
      this.utteranceTimer = undefined;
      const heldMs = this.utteranceStartedAt ? Date.now() - this.utteranceStartedAt : undefined;
      this.logger?.warn?.(
        'voice max utterance reached; finalizing' +
          (this.pttActive ? ' (PTT held, force release)' : ''),
        {
          maxUtteranceMs: ms,
          heldMs,
          pttActive: this.pttActive,
          serverVad: this.serverVadActive,
        },
      );
      if (this.pttActive) {
        // A held PTT must be released too, otherwise the next VAD/PTT onset
        // stays gated by pttActive. endPushToTalk emits speech.end so the
        // client can release its held button/UI state as well.
        this.endPushToTalk();
        return;
      }
      if (this.serverVadActive) {
        // Server VAD finalization owns serverSttOpen, capture, timer and VAD
        // state; a raw endUtterance() would leave the utterance half-open.
        this.resetSpeculativePartialProgress();
        if (this.serverSttOpen) this.finalizeServerUtterance('max_utterance');
        return;
      }
      this.finalizeClientUtterance();
    }, ms);
    this.utteranceTimer.unref?.();
  }

  private takeUtteranceDuration(): number | undefined {
    if (this.utteranceStartedAt === undefined) return undefined;
    const durationMs = Math.max(0, Date.now() - this.utteranceStartedAt);
    this.utteranceStartedAt = undefined;
    return durationMs;
  }

  private clearUtteranceTimer(): void {
    if (this.utteranceTimer) {
      clearTimeout(this.utteranceTimer);
      this.utteranceTimer = undefined;
    }
  }

  private clearStartTimer(): void {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private clearMaxCallTimer(): void {
    if (this.maxCallTimer) {
      clearTimeout(this.maxCallTimer);
      this.maxCallTimer = undefined;
    }
  }

  private fireDispose(reason: string): void {
    this.trackDetached(this.dispose(reason));
  }

  private async performDispose(reason: string): Promise<void> {
    this.debugRecorder?.close();
    this.clearStartTimer();
    this.clearReconnectTimer();
    this.clearMaxCallTimer();
    this.clearIdleTimer();
    this.clearUtteranceTimer();
    this.clearSemanticEndpointTimer();
    this.clearPlaybackIdleWait();
    this.clearPendingBargeIn('dispose');
    this.clearDialogueForceTimer();
    this.dialogueTurn = undefined;
    this.pendingDialogueSpeechKind = undefined;
    this.pendingDialogueSpeechAt = undefined;
    this.cancelVoiceprintGatePending();
    this.clearAwaitingFinal();
    this.suppressNextProviderFinal = false;
    this.fillerPrewarmCancelled = true;
    this.suppressTurnSpeech = false;
    this.resetSpeculativePartialProgress();
    const speculative = this.speculativeTurn;
    if (speculative) {
      try {
        await this.discardSpeculativeTurn(speculative);
      } catch (err) {
        this.logger?.warn?.('voice speculative discard on dispose failed', err);
      }
    }
    // Keep whatever reply audio was actually sent before the call ended.
    if (this.replyAudioCapture) {
      this.finalizeReplyAudioCapture(this.replyAudioCapture);
    }
    this.resetInputCapture();
    try {
      this.dialogue?.dispose();
      this.dialogue = undefined;
    } catch (err) {
      this.logger?.warn?.('voice dialogue dispose failed', err);
    }
    try {
      this.policy.dispose();
    } catch (err) {
      this.logger?.warn?.('voice policy dispose failed', err);
    }
    try {
      // Flush/dispose below cancels the answer slot; drop the notice prewarm too.
      this.ttsQueue.cancelPrewarm('notice');
    } catch {
      /* queue already disposed */
    }
    try {
      this.ttsQueue.dispose();
    } catch (err) {
      this.logger?.warn?.('voice TTS queue dispose failed', err);
    }
    try {
      this.fillerPrewarmStream?.cancel();
    } catch {
      // already canceled / completed
    }
    this.fillerPrewarmStream = undefined;

    const isolation = this.isolationSession;
    this.isolationSession = undefined;
    if (isolation) {
      try {
        this.isolationStats = isolation.getStats?.();
      } catch (err) {
        this.logger?.warn?.('voice isolation stats failed', err);
      }
      try {
        await this.closeIsolationWithTimeout(isolation);
      } catch (err) {
        this.logger?.warn?.('voice isolation close failed', err);
      }
    }

    const stt = this.sttSession;
    this.sttSession = undefined;
    if (stt) {
      try {
        await stt.close();
      } catch (err) {
        this.logger?.warn?.('voice STT close failed', err);
      }
    }

    const vad = this.vadSession;
    if (vad) {
      try {
        const stats = await Promise.resolve(vad.getStats?.());
        if (stats) this.vadStats = stats;
      } catch (err) {
        this.logger?.warn?.('voice VAD stats failed', err);
      }
      try {
        await Promise.resolve(vad.close?.());
      } catch (err) {
        this.logger?.warn?.('voice VAD close failed', err);
      }
    }

    if (this.deps.config.onHangup === 'abort' && reason !== 'server_shutdown') {
      try {
        const active = this.currentTurn || (await this.safeIsTurnActive());
        if (active) {
          await this.deps.turnRunner.abort(this.deps.sessionId);
        }
      } catch (err) {
        this.logger?.warn?.('voice abort on hangup failed', err);
      }
    }

    // call.end must precede ws.close so the client knows why the call stopped.
    if (this.socketConnected) {
      try {
        this.ws.send(JSON.stringify({ type: 'call.end', reason }));
      } catch (err) {
        this.logger?.warn?.('voice call.end send failed', err);
      }
      try {
        this.ws.close(1000, reason.slice(0, 120));
      } catch (err) {
        this.logger?.warn?.('voice socket close failed', err);
      }
    }
    this.socketConnected = false;

    await Promise.allSettled([...this.routeTasks]);
    this.logSummary(reason);
  }

  /**
   * `isolation.close()` waits on its input consumer, which can stall on an SDK
   * that never finishes after input close. Bound the wait so hangup/dispose is
   * never blocked; Promise.race attaches handlers so a late rejection is not
   * unhandled.
   */
  private async closeIsolationWithTimeout(
    isolation: AudioIsolationSession,
    timeoutMs: number = ISOLATION_CLOSE_TIMEOUT_MS,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([
        Promise.resolve()
          .then(() => isolation.close())
          .then(() => 'closed' as const),
        timeout,
      ]);
      if (outcome === 'timeout') {
        this.logger?.warn?.('voice isolation close timed out; continuing dispose', {
          timeoutMs,
        });
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async safeIsTurnActive(): Promise<boolean> {
    try {
      return Boolean(await this.deps.turnRunner.isTurnActive(this.deps.sessionId));
    } catch (err) {
      this.logger?.warn?.('voice isTurnActive during dispose failed', err);
      return false;
    }
  }

  private logTurnTiming(): void {
    if (this.turnTimingLogged) return;
    this.turnTimingLogged = true;
    const base = this.speechEndTs ?? this.turnStartTs;
    const timing = {
      callId: this.deps.callId,
      sessionId: this.deps.sessionId,
      speechEndToAsrFinalMs:
        this.speechEndTs && this.asrFinalTs ? this.asrFinalTs - this.speechEndTs : undefined,
      asrFinalToTurnStartMs:
        this.asrFinalTs && this.turnStartTs ? this.turnStartTs - this.asrFinalTs : undefined,
      turnStartToFirstTextMs:
        this.turnStartTs && this.firstTextDeltaTs
          ? this.firstTextDeltaTs - this.turnStartTs
          : undefined,
      turnStartToFirstAnswerAudioStartMs:
        this.turnStartTs && this.firstAnswerAudioStartTs
          ? this.firstAnswerAudioStartTs - this.turnStartTs
          : undefined,
      turnStartToFirstAnswerChunkMs:
        this.turnStartTs && this.firstAnswerChunkTs
          ? this.firstAnswerChunkTs - this.turnStartTs
          : undefined,
      speechEndToFirstAnswerChunkMs:
        base && this.firstAnswerChunkTs ? this.firstAnswerChunkTs - base : undefined,
    };
    const observe = (
      key: Parameters<VoiceMetricsCollector['observe']>[0],
      value: number | undefined,
    ): void => {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        this.metrics.observe(key, value);
      }
    };
    observe('speechEndToAsrFinalMs', timing.speechEndToAsrFinalMs);
    observe('asrFinalToTurnStartMs', timing.asrFinalToTurnStartMs);
    observe('turnStartToFirstTextMs', timing.turnStartToFirstTextMs);
    observe('turnStartToFirstAnswerAudioStartMs', timing.turnStartToFirstAnswerAudioStartMs);
    observe('turnStartToFirstAnswerChunkMs', timing.turnStartToFirstAnswerChunkMs);
    observe('speechEndToFirstAnswerChunkMs', timing.speechEndToFirstAnswerChunkMs);
    this.sampleVadInferenceForTiming();
    try {
      // Single-string payload so pino/Fastify loggers expose the timing fields.
      this.logger?.info?.('voice turn timing ' + JSON.stringify(timing));
    } catch {
      // ignore logger failure
    }
  }

  /**
   * Record the current VAD average inference time in the turn-timing histogram.
   * `vadStats` used to be captured only during dispose, so turn timing could
   * not observe it and `vadFrameInferenceMs.count` stayed at zero. Native
   * in-process sessions return stats synchronously; worker sessions resolve
   * through `getStats()` and are observed when the promise settles.
   */
  private sampleVadInferenceForTiming(): void {
    const vad = this.vadSession;
    if (!vad?.getStats) return;
    let stats: VadWorkerStats | Promise<VadWorkerStats> | undefined;
    try {
      stats = vad.getStats();
    } catch (err) {
      this.logger?.debug?.('voice VAD stats sample failed', err);
      return;
    }
    if (!stats) return;
    if (typeof (stats as Promise<VadWorkerStats>).then === 'function') {
      void Promise.resolve(stats).then(
        (resolved) => this.recordVadInferenceForTiming(resolved),
        (err) => {
          this.logger?.debug?.('voice VAD stats sample failed', err);
        },
      );
      return;
    }
    this.recordVadInferenceForTiming(stats as VadWorkerStats);
  }

  private recordVadInferenceForTiming(stats: VadWorkerStats): void {
    if (!stats || !Number.isFinite(stats.avgInferenceMs) || stats.frames <= 0) return;
    this.vadStats = stats;
    this.metrics.observe('vadFrameInferenceMs', stats.avgInferenceMs);
  }

  private logSummary(reason: string): void {
    const summary = {
      callId: this.deps.callId,
      sessionId: this.deps.sessionId,
      reason,
      durationMs: Date.now() - this.callStartedAt,
      speechEndTs: this.speechEndTs,
      asrFinalTs: this.asrFinalTs,
      turnStartTs: this.turnStartTs,
      firstTextDeltaTs: this.firstTextDeltaTs,
      firstAudioTs: this.firstAudioTs,
      firstAnswerChunkTs: this.firstAnswerChunkTs,
      bargeInCount: this.bargeInCount,
      fillerCount: this.fillerCount,
      errorCodes: this.errorCodes,
      vadLocation: this.vadSession ? 'server' : 'client',
      vadTransitions: this.vadTransitions,
      prefetchCount: this.prefetchCount,
      pttCount: this.pttCount,
      vadStats: this.vadStats,
      isolationStats: this.isolationStats,
      vadBacklogDrops: this.vadBacklogDrops,
    };
    this.metrics.inc('callsEnded');
    if (this.errorCodes.length > 0) this.metrics.inc('callsFailed');
    try {
      // Single-string payload so pino/Fastify loggers expose the summary fields.
      this.logger?.info?.('voice call ended ' + JSON.stringify(summary));
      this.logger?.info?.('voice metrics ' + JSON.stringify(this.metrics.snapshot()));
    } catch {
      // ignore logger failure
    }
  }

  // -------------------------------------------------------------------------
  // Socket send helpers
  // -------------------------------------------------------------------------

  private sendJson(msg: VoiceServerMessage): void {
    if (
      (this.disposed && msg.type !== 'call.end') ||
      (!this.socketConnected && msg.type !== 'call.end')
    ) {
      return;
    }
    try {
      this.ws.send(JSON.stringify(msg));
    } catch (err) {
      this.logger?.warn?.('voice ws send failed', err);
    }
  }

  private sendBinary(chunk: Buffer): void {
    if (this.disposed || !this.socketConnected) return;
    try {
      this.ws.send(chunk);
    } catch (err) {
      this.logger?.warn?.('voice ws binary send failed', err);
    }
  }

  private sendError(code: string, message: string, recoverable: boolean): void {
    this.errorCodes.push(code);
    if (this.errorCodes.length > 20) this.errorCodes.shift();
    this.metrics.recordError(code);
    this.sendJson({ type: 'error', code, message, recoverable });
  }
}
