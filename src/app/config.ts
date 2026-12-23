import { z } from 'zod';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { config as dotenvConfig } from 'dotenv';
import type { AppConfig } from './types.js';
import { loadYamlFile, yamlToAppConfigRaw } from './config-loader.js';
import {
  BODY_MAX_DEFAULT,
  BODY_MAX_MAX,
  BODY_MAX_MIN,
  MAX_NOTES_DEFAULT,
  SESSION_ROWS_DEFAULT,
  SESSION_ROWS_MAX,
  SESSION_ROWS_MIN,
} from '../notes/output-budget.js';
import { DEFAULT_MCP_SECTION, MCP_SERVER_NAME_PATTERN } from '../mcp/config.js';
import { voiceSectionSchema } from '../voice/config.js';
import { envBool } from '../shared/env.js';
import { ConfigError } from '../shared/errors.js';
import { THINKING_POLICIES } from '../agent/reasoning-levels.js';
import { baseChannel, isValidBotChannelKey } from '../channel/channel-accounts.js';

/** Accepts comma-separated string or string array, normalizes to string array. */
function strListSchema(defaultVal: string) {
  return z
    .string()
    .or(z.array(z.string()))
    .default(defaultVal)
    .transform((v) => {
      if (Array.isArray(v)) return v.map((s) => s.trim()).filter(Boolean);
      return v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    });
}

const MEMORY_OUTPUT_LANGUAGE_ALIASES: Record<string, string> = {
  auto: 'Auto',
  english: 'English',
  en: 'English',
  'simplified chinese': 'Simplified Chinese',
  'zh-cn': 'Simplified Chinese',
  zh: 'Simplified Chinese',
  'traditional chinese': 'Traditional Chinese',
  'zh-tw': 'Traditional Chinese',
  'zh-hk': 'Traditional Chinese',
  spanish: 'Spanish',
  es: 'Spanish',
  japanese: 'Japanese',
  ja: 'Japanese',
  french: 'French',
  fr: 'French',
  german: 'German',
  de: 'German',
};

/**
 * Resolve "Auto" output language based on UI language.
 * This ensures the memory summarizer, persona distiller, and other LLM-based
 * memory components produce output in the user's preferred language even when
 * the MEMORY_OUTPUT_LANGUAGE config is left at its default ("Auto").
 */
export function resolveAutoOutputLanguage(uiLanguage: 'zh-CN' | 'en'): string {
  switch (uiLanguage) {
    case 'zh-CN':
      return 'Simplified Chinese';
    case 'en':
      return 'English';
    default:
      return 'English';
  }
}

function normalizeMemoryOutputLanguage(val: string | undefined): string {
  const normalized = val?.trim();
  if (!normalized) return 'Auto';

  const aliasKey = normalized.toLowerCase();
  const mapped = MEMORY_OUTPUT_LANGUAGE_ALIASES[aliasKey];
  if (!mapped) {
    throw new ConfigError(
      `Invalid MEMORY_OUTPUT_LANGUAGE: ${normalized}. Expected one of Auto, English, Simplified Chinese, Traditional Chinese, Spanish, Japanese, French, German.`,
    );
  }
  return mapped;
}

// ---------------------------------------------------------------------------
// mcp: section (§5.2)
// ---------------------------------------------------------------------------
//
// Unlike every other section, this one is validated *after* normalisation:
// `config-loader.ts` runs the raw `mcp:` YAML through `normaliseMcpSection()`
// first, because a malformed server must be skipped with a log instead of
// blocking startup. The strict per-server schema (unknown keys such as the
// unsupported legacy `sse` are an error there) lives in `src/mcp/config.ts`.

const mcpOAuthConfigSchema = z
  .object({
    clientId: z.string(),
    clientSecret: z.string(),
    callbackPort: z.number().int().min(0),
    callbackUrl: z.string(),
    scope: z.string(),
    clientName: z.string(),
    authServerMetadataUrl: z.string(),
  })
  .strict();

const mcpServerCommonShape = {
  name: z.string().regex(MCP_SERVER_NAME_PATTERN),
  enabled: z.boolean(),
  exposure: z.enum(['direct', 'deferred', 'hidden']),
  toolExposure: z.record(z.enum(['direct', 'deferred', 'hidden'])),
  /** Per-tool on/off, keyed by the raw server tool name; always present after normalisation. */
  toolEnabled: z.record(z.boolean()),
  /** Server-level trust override for unannotated tools (§8.1). */
  trust: z.enum(['read_only', 'normal', 'high_risk']).optional(),
  timeoutSec: z.number().positive().optional(),
  description: z.string(),
  oauth: mcpOAuthConfigSchema.optional(),
};

const mcpServerConfigSchema = z.union([
  z
    .object({
      ...mcpServerCommonShape,
      transport: z.literal('stdio'),
      command: z.string().min(1),
      args: z.array(z.string()),
      env: z.record(z.string()),
      cwd: z.string(),
    })
    .strict(),
  z
    .object({
      ...mcpServerCommonShape,
      transport: z.literal('http'),
      url: z.string().min(1),
      headers: z.record(z.string()),
    })
    .strict(),
]);

/**
 * The normalised `mcp:` section. Defaults mirror
 * {@link DEFAULT_MCP_SECTION} so the two cannot drift apart.
 */
export const mcpSectionSchema = z.object({
  enabled: z.boolean().default(DEFAULT_MCP_SECTION.enabled),
  connectTimeoutSec: z.number().int().positive().default(DEFAULT_MCP_SECTION.connectTimeoutSec),
  requestTimeoutSec: z.number().int().positive().default(DEFAULT_MCP_SECTION.requestTimeoutSec),
  maxOutputBytes: z.number().int().positive().default(DEFAULT_MCP_SECTION.maxOutputBytes),
  maxConcurrentConnects: z
    .number()
    .int()
    .positive()
    .default(DEFAULT_MCP_SECTION.maxConcurrentConnects),
  injectSystemPrompt: z.boolean().default(DEFAULT_MCP_SECTION.injectSystemPrompt),
  allowServers: z.array(z.string()).default([]),
  denyServers: z.array(z.string()).default([]),
  servers: z.record(z.string().regex(MCP_SERVER_NAME_PATTERN), mcpServerConfigSchema),
});

// ---------------------------------------------------------------------------
// judge: section (Jev judgment kernel — MyDocs/JEV_JUDGE_KERNEL_PLAN.md §8.1)
// ---------------------------------------------------------------------------

/** Custom judge entry — only an env-var NAME may reference a key, never the key itself. */
const judgeEntrySchema = z
  .object({
    type: z.enum(['typesafe', 'http']),
    baseUrl: z.string().optional(),
    /** Inline key (config.yaml `provider_keys` precedent) — hot-reload pick-up. */
    apiKey: z.string().min(1).optional(),
    apiKeyEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .optional(),
    /** System One model id the relay serves. Default: 'jev-latest' (resolver). */
    model: z.string().optional(),
  })
  .strict()
  .refine(
    (entry) =>
      !Object.keys(entry).some(
        (key) =>
          key !== 'apiKey' &&
          /^(apiKey|api_key|key|token|secret|authorization|password)$/i.test(key),
      ),
    {
      message:
        'inline API keys are not allowed in judge.judges — use `apiKey` or set apiKeyEnv to an env var name',
    },
  );

/**
 * The `archive:` section — housekeeping for the WebUI 归档 shelf.
 *
 * `auto` is the only knob today: a maintenance job flags conversations whose
 * last activity is older than `days` as archived. Archiving is list-visibility
 * only (memory, search, notes and IM delivery ignore `archived_at`), so the
 * worst case of a too-aggressive threshold is tidier sidebars, not lost context.
 *
 * Default OFF: turning it on mass-moves the existing backlog on the first tick,
 * which is a decision the operator has to make deliberately (the settings card
 * shows the count first). `days` is a NUMBER OF DAYS SINCE LAST ACTIVITY, not
 * since creation — a conversation that is still in use never qualifies.
 */
export const archiveSectionSchema = z.object({
  auto: z
    .object({
      enabled: z.boolean().default(false),
      days: z.coerce.number().int().positive().max(3650).default(30),
    })
    .default({}),
});

/**
 * One point's measured gray band: `[low, high]` probabilities in 0..1.
 * `low < high` is enforced — an inverted or empty band would silently turn
 * every answer into a gray-zone fallback.
 */
const grayBandSchema = z
  .tuple([z.coerce.number().min(0).max(1), z.coerce.number().min(0).max(1)])
  .refine(([low, high]) => low < high, {
    message: 'grayBand must be [low, high] with low < high',
  });

/**
 * The `judge:` section. Defaults exist so `judge: {}` is a valid no-op
 * (kernel disabled; with no `modes` entry every point falls back to
 * `defaultJudgeModeFor()` — `off`). Numeric strings stay accepted
 * (`z.coerce`) so `${ENV}` interpolation works.
 */
export const judgeSectionSchema = z.object({
  enabled: z.boolean().default(false),
  /** Explicit primary judge — no env-detection chain. */
  provider: z.string().optional(),
  modelRef: z.string().optional(),
  fallbackTiers: z.array(z.string()).optional(),
  /** Full ordered chain the WebUI writes (may contain bare provider ids = model-less groups). */
  chain: z.array(z.string()).optional(),
  routes: z.record(z.string(), z.array(z.string())).optional(),
  /**
   * Per-point modes. An absent entry means the point's own default: `active`,
   * except the ids in SHADOW_BY_DEFAULT (record-only, never applied).
   */
  modes: z.record(z.string(), z.enum(['active', 'shadow', 'off'])).default({}),
  /**
   * Per-point measured knobs (`points.<id>.grayBand`). The numbers are meant to
   * come from each point's answer distribution; an absent band inherits the
   * global 0.25/0.75 pair.
   */
  points: z
    .record(z.string(), z.object({ grayBand: grayBandSchema.optional() }).strict())
    .default({}),
  /**
   * Automatic promotion/demotion over the shadow ledger. Retired control loop:
   * the gate math in src/judge/autopilot.ts stays as a diagnostic, but nothing
   * writes judge.modes on its own — `enabled` defaults to false.
   */
  autopilot: z.object({ enabled: z.boolean().default(false) }).default({}),
  judges: z.record(z.string(), judgeEntrySchema).optional(),
  features: z
    .object({
      testLogFold: z.enum(['off', 'rules']).default('off'),
      admission: z
        .object({
          chunkSizeChars: z.coerce.number().int().positive().default(2000),
          keepThreshold: z.coerce.number().min(0).max(1).default(0.5),
        })
        .default({}),
      /** context.compact: 'judged' enables pre-compaction pruning (kernel M2); 'llm' is the current behavior. */
      compact: z.enum(['llm', 'judged']).default('llm'),
    })
    .default({}),
  timeoutMs: z.coerce.number().int().positive().default(5000),
  recordState: z.boolean().default(false),
});

/**
 * The `notes:` section (MyDocs/NOTES_LAYER_PLAN.md §9).
 *
 * Notes are distilled from a conversation on demand and reviewed by a human;
 * this block decides whether the layer runs and how much of a conversation one
 * capture reads. Every key has a default, and an *absent* YAML section is on with
 * those defaults — the opposite of `mcp` and `judge`, which stay off until a section
 * appears. Notes are part of the WebUI people already have, so "off unless you write
 * a section" only meant a fresh install opened the notes tab onto a stopped layer;
 * `notes.enabled: false` is the off switch. See `buildNotesSection` in
 * `config-loader.ts` for the full reasoning.
 *
 * What is deliberately not configurable: the review gate. `origin='agent'` is
 * always `draft`, and no key can make distillation land straight in the library.
 * `capture.auto` (turn-end capture) is likewise absent: an entry point nobody
 * asked for is a switch with no reader, so it gets added with the feature.
 */
export const notesSectionSchema = z
  .object({
    /** Master switch: false = no routes, no capture, no distillation. */
    enabled: z.boolean().default(true),
    capture: z
      .object({
        /** Distillation model; empty = reuse `memory_aux_models`. */
        modelRef: z.string().default(''),
        /** Upper bound on drafts one capture may produce. */
        maxNotesPerCapture: z.coerce.number().int().nonnegative().default(MAX_NOTES_DEFAULT),
        /**
         * Hard cap on rows a `session` capture reads (`notes.capture.sessionRows`).
         *
         * The only bound on a `session` read since the window token budget was removed.
         * A session with more rows is not silently cut to its tail: the loader keeps a
         * head sample plus the newest rows, inserts an omission marker between them, and
         * counts the omitted middle into `droppedMessages` so the reply says what was
         * read. 2000 rows of mostly-short IM messages is comfortably inside any modern
         * model's window; raise it only against a measured capture, not a guess.
         */
        sessionRows: z.coerce
          .number()
          .int()
          .min(SESSION_ROWS_MIN)
          .max(SESSION_ROWS_MAX)
          .default(SESSION_ROWS_DEFAULT),
        /** `args` adds one line per tool call (no results). Off = conclusions only. */
        includeTools: z.enum(['off', 'args']).default('off'),
        /**
         * Whether the distillation call may think. `inherit` follows
         * `memory_aux_models.thinking` (the notes chain is built on the aux chain, so
         * the deployment already has an opinion); `auto`/`off` override it for this
         * call only.
         *
         * Heat-read per capture, unlike `modelRef`: it changes the request body, not
         * the client, so it does not need a restart.
         */
        thinking: z.enum(['inherit', 'auto', 'off']).default('inherit'),
        /**
         * Sampling temperature for the distillation call (the repair retry halves it).
         *
         * Low on purpose: extraction wants a consistent answer, not variety. Exposed
         * because a model that pads fields may need nudging, and because a deployment
         * on a model that rejects `temperature` can rely on the capability check that
         * drops the field instead of guessing why every capture fails.
         */
        temperature: z.coerce.number().min(0).max(2).default(0.2),
        /** Redact credential-shaped spans before the model sees them. */
        redact: z.boolean().default(true),
        /**
         * Body cap per note, in characters. Raised from the original 600 once a
         * capture stopped splitting one subject into several notes: a single note
         * now has to hold the aspects that used to become separate rows.
         *
         * There is deliberately no "0 = unlimited": the real ceiling is the model's
         * output budget, so "unlimited" would be a promise only the truncation path
         * could break — and it breaks as `invalid_json`, which reads as a model bug.
         */
        bodyMaxChars: z.coerce
          .number()
          .int()
          .min(BODY_MAX_MIN)
          .max(BODY_MAX_MAX)
          .default(BODY_MAX_DEFAULT),
        /**
         * A hard output cap for one distillation call. Unset by default, and unset
         * means the request carries no `max_tokens` at all — the gateway applies its
         * own limit, which is the only number that knows the model.
         *
         * It used to be derived from `bodyMaxChars` x `maxNotesPerCapture`, and that
         * arithmetic was wrong in a direction nobody could predict: the response is
         * not only bodies, and a reasoning model spends from the same pool before it
         * writes a character. A too-small value does not shorten the notes — it cuts
         * the JSON mid-object, which comes back as `invalid_json`.
         */
        maxOutputTokens: z.coerce.number().int().positive().optional(),
      })
      .default({}),
    /**
     * The floating ball on conversation pages.
     *
     * A UI preference that lives server-side on purpose. Per-browser localStorage
     * made "hide the ball" a device-local decision nobody could undo from another
     * device, and the only way back was a small button on the notes page that
     * vanished in narrow layouts. `config.yaml` is where both the settings page and
     * the ball's own menu write it, so hiding it is one decision for the deployment.
     */
    ball: z
      .object({
        /** Show the ball on conversation pages. */
        show: z.boolean().default(true),
      })
      .default({}),
    /** `note_events` retention in days. 0 = keep forever (grows with writes). */
    logRetentionDays: z.coerce.number().int().nonnegative().default(90),
  })
  .default({});

/**
 * The `conversation_search:` section — episodic retrieval over `messages`.
 *
 * `autoInjectMaxItems` bounds the automatic `recent_conversation` context block;
 * 0 disables that injection without disabling the tool.
 */
export const conversationSearchSectionSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Items injected per turn. 0 = no automatic injection (the tool still works). */
    autoInjectMaxItems: z.coerce.number().int().nonnegative().default(2),
  })
  .default({});

// ---------------------------------------------------------------------------
// bots: + workers: sections (MyDocs/BOT_FEATURE_PLAN.md §5.1)
// ---------------------------------------------------------------------------
//
// Both keys are snake_case inside AppConfig, the shortcut
// `memory.provenance_backfill` already takes: the loader hands the YAML node
// through as written and zod owns the defaults, so a hand-written file, a WebUI
// save and this schema cannot disagree about spelling. The TypeScript shapes live
// in types.ts (`BotsSectionConfig`, `WorkerConfig`) — `loadConfig`'s `AppConfig`
// return type makes an out-of-sync interface a typecheck error, not a runtime
// surprise.

/** One chat a bot answers on (`bot_bindings` is keyed by exactly this pair). */
export const botChannelSchema = z
  .object({
    channel: z.string().min(1).refine(isValidBotChannelKey, {
      message:
        'invalid channel: use feishu/telegram/wechat/qq/webui or an account-scoped key <type>:<accountId>',
    }),
    chat: z.string().min(1),
  })
  .strict()
  // The `*` wildcard means "every chat on this channel". The WebUI settings
  // may create one for any channel (an operator ticking "all chats" on purpose),
  // but a config FILE may only spell it for WebUI: a `feishu`/`qq` binding
  // written as `chat: "*"` would silently route every chat in that workspace to
  // one bot — the most dangerous typo this layer can absorb, and zod is the only
  // place that can refuse it before it becomes a live route.
  .superRefine((value, ctx) => {
    if (value.chat === '*' && baseChannel(value.channel) !== 'webui') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['chat'],
        message: `chat: "*" is only allowed for the webui channel (${value.channel} needs an explicit chat id)`,
      });
    }
  });

/**
 * The bot's circuit-breaker budget (§15.4). Every default is the plan's: four
 * limits whose purpose is to stop and report rather than to prompt. Approval
 * is the global `policy.mode` gate's job, not a per-bot setting.
 *
 * `z.coerce` on the numbers keeps `${ENV}` interpolation working.
 */
export const botPolicySchema = z
  .object({
    /**
     * Tool names this bot may never call, checked before every other policy
     * rule and removed from the turn's tool list.
     *
     * This is how an operator makes the worker plane the only path (e.g.
     * `deny_tools: [shell]`): `shell` plus a readable SSH key is otherwise a
     * complete bypass of audit, budget and `/bot kill`. Denying a `worker_*`
     * tool makes the bot unable to dispatch — use it to park a bot without
     * deleting its bindings.
     */
    deny_tools: z.array(z.string()).default([]),
    max_concurrency: z.coerce.number().int().positive().default(2),
    max_jobs_per_hour: z.coerce.number().int().positive().default(10),
    max_wall_clock_ms: z.coerce.number().int().positive().default(1_800_000),
    /**
     * How long a dispatched job may stay completely silent before the plane kills
     * it.
     *
     * `max_wall_clock_ms` bounds a job that is *working*; this bounds a job that
     * is stuck with nothing to show for it — a harness blocked on a login prompt,
     * a broken OAuth token, a CLI waiting on stdin. Without it a dead harness
     * burns the whole wall clock before anything is reported: a codex run with an
     * expired token sat silent for 7 minutes and was then cancelled, and the chat
     * only learned "no output" after the fact.
     *
     * Measured from the dispatch, not from the last line: every harness that
     * works emits its first event within seconds, and a job that is merely slow
     * keeps writing. 0 disables the watchdog.
     */
    first_output_timeout_ms: z.coerce.number().int().nonnegative().default(120_000),
    /**
     * Kill the job the moment its output admits it cannot authenticate.
     *
     * A 401 from the provider is retried by the harness with exponential backoff —
     * claude's `api_retry` and codex's `Failed to refresh token` both do — so the
     * plane otherwise waits minutes for a failure that is already known and that
     * no amount of waiting can fix. The job is reported as `error` with the reason
     * in its log, which is what tells the dispatching agent to pick another
     * harness instead of the same one again.
     */
    abort_on_auth_failure: z.boolean().default(true),
    /**
     * Wake the dispatching conversation when a job settles (§16.3).
     *
     * On by default because polling is what the alternative costs: one five-minute
     * scan was followed with 60 `worker_status` calls — 60 model rounds on a
     * 50-round budget — and the same bot cancelled a healthy job because a status
     * read could not tell "working" from "hung". Off means the chat still gets the
     * result card and the job is ended by hand or by a later turn's poll.
     */
    wake_on_completion: z.boolean().default(true),
    /**
     * How long a harness gets to exit after *saying* it finished.
     *
     * A codex run on Windows printed its full answer and then held the ssh channel
     * open for minutes — the CLI was done, but a grandchild it spawned still owned
     * the inherited stdout pipe, so the transport never saw `close` and the job read
     * as "running, silent" until it was cancelled by hand (job_113ea4d096a5: 305 s
     * with the answer already delivered). The adapter's `final` event is the
     * harness saying "I am done"; after this long with nothing further, the plane
     * ends the process and records the job as `success` with no exit code of its
     * own. 0 disables the watchdog, which is what a harness that only emits its
     * final event at exit does not need.
     */
    final_grace_ms: z.coerce.number().int().nonnegative().default(5_000),
    /**
     * Allow `worker_exec` to run as the worker's administrator.
     *
     * Off by default: an elevated job runs with a token that can change the
     * machine, and the bridge that executes it cannot prompt. Turning it on for a
     * bot is an explicit operator decision, not something a dispatch can request.
     */
    allow_elevated: z.boolean().default(false),
    max_output_bytes: z.coerce.number().int().positive().default(8_388_608),
  })
  .strict()
  .default({});

export const botItemSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    /** An `agents:` entry id — persona, model and tool profile are inherited. */
    agent: z.string().min(1),
    persona_append: z.string().default(''),
    channels: z.array(botChannelSchema).default([]),
    /** Memory scope this bot reads and writes, e.g. `bot:dev`. */
    memory_scope: z.string().min(1),
    /** Worker ids; each one must exist in `workers:` (checked below). */
    workers: z.array(z.string()).default([]),
    policy: botPolicySchema,
  })
  .strict();

/**
 * The `bots:` section.
 *
 * An OBJECT rather than a bare array, because §17.1 has to tell "no section"
 * (layer does not exist) from `enabled: false` (exists but off, WebUI keeps the
 * onboarding entry). `bots: {}` is a valid no-op, exactly like `judge: {}`.
 */
export const botsSectionSchema = z
  .object({
    enabled: z.boolean().default(false),
    items: z.array(botItemSchema).default([]),
  })
  // Strict like every nested bot object: a typo (`enabld: true`) must join the
  // startup aggregate error instead of validating clean and silently leaving the
  // layer off.
  .strict();

/**
 * One `workers[]` entry. `host_key_checking` mirrors `SSHPool`'s two modes
 * (`accept-new` is TOFU) — those are the only two the pool implements, so `no` is
 * not offered. `port` defaults to 8022, the reference sshd's port: §1.2 is explicit
 * that a worker is NOT on 22, and a silent 22 would fail as an SSH timeout rather
 * than as a config error. `os` reuses the repo's platform vocabulary (`win32` is
 * spelled `windows` here, the way `config.yaml` writes it).
 */
export const workerSectionSchema = z
  .object({
    id: z.string().min(1),
    host: z.string().min(1),
    port: z.coerce.number().int().positive().max(65535).default(8022),
    user: z.string().min(1),
    key_path: z.string().min(1),
    host_key_checking: z.enum(['accept-new', 'strict']).default('accept-new'),
    os: z.enum(['windows', 'linux', 'darwin']).default('windows'),
    runner: z.string().min(1),
    shell: z.string().min(1).default('node'),
    /**
     * Interpreter for `exec` scripts (§7.4). `powershell` is the default and the
     * only one the elevation bridge speaks; `bash` is what a Linux/macOS worker
     * normally wants (pwsh is not usually installed there). The WebUI fills it
     * from `os` on create and still lets the operator override it.
     */
    exec_shell: z.enum(['powershell', 'bash']).default('powershell'),
    harnesses: z.array(z.enum(['codex', 'claude', 'pi', 'dsh', 'exec'])).default([]),
    workspace_roots: z.array(z.string().min(1)).default([]),
    /** `<jobId>.log` / `<jobId>.json` on the worker — see `WorkerConfig.state_dir`. */
    state_dir: z.string().min(1).optional(),
    /** Elevation bridge root on the worker — see `WorkerConfig.elevated_root`. */
    elevated_root: z.string().min(1).optional(),
  })
  .strict();

export const workersSectionSchema = z.array(workerSectionSchema);

export type NotesSectionConfig = z.infer<typeof notesSectionSchema>;
export type ConversationSearchSectionConfig = z.infer<typeof conversationSearchSectionSchema>;

// ─── Multi-account channel account schemas ───
// Per-account credentials/options. The channel-level section keeps the master
// `enabled` switch and the per-channel reply-detail toggles. Account ids are
// unique within a channel and become part of the channel key
// (`<type>:<id>`), so they must not contain `:`.

const accountIdSchema = z
  .string()
  .min(1)
  .regex(
    /^[A-Za-z0-9._-]+$/,
    'account id may only contain letters, digits, dot, underscore and hyphen',
  );

function uniqueAccountIds(accounts: Array<{ id: string }> | undefined, ctx: z.RefinementCtx): void {
  if (!accounts) return;
  const seen = new Set<string>();
  accounts.forEach((account, index) => {
    if (seen.has(account.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, 'id'],
        message: `Duplicate account id "${account.id}"`,
      });
    }
    seen.add(account.id);
  });
}

const feishuAccountSchema = z
  .object({
    id: accountIdSchema,
    name: z.string().default(''),
    enabled: z.boolean().default(true),
    appId: z.string().default(''),
    appSecret: z.string().default(''),
    botName: z.string().default(''),
    verificationToken: z.string().default(''),
    encryptKey: z.string().default(''),
    wsEnabled: z.boolean().default(true),
    region: z.enum(['feishu', 'lark']).default('feishu'),
    allowedUsers: strListSchema(''),
  })
  .strict();

const telegramAccountSchema = z
  .object({
    id: accountIdSchema,
    name: z.string().default(''),
    enabled: z.boolean().default(true),
    botToken: z.string().default(''),
    botName: z.string().default(''),
    mode: z.enum(['polling', 'webhook']).default('polling'),
    webhookUrl: z.string().optional(),
    webhookPort: z.coerce.number().int().positive().default(8443),
    webhookSecret: z.string().optional(),
    allowedUsers: strListSchema(''),
    allowedGroups: strListSchema(''),
    proxyUrl: z.string().optional(),
    streamMode: z.enum(['edit', 'send']).default('edit'),
    textLimit: z.coerce.number().int().positive().default(4096),
    streamIntervalMs: z.coerce.number().int().min(200).max(2000).default(500),
  })
  .strict();

const wechatAccountSchema = z
  .object({
    id: accountIdSchema,
    name: z.string().default(''),
    enabled: z.boolean().default(true),
    botToken: z.string().optional(),
    apiBase: z.string().default('https://ilinkai.weixin.qq.com'),
    cursorDir: z.string().optional(),
    textLimit: z.coerce.number().int().positive().default(2048),
    aesKey: z.string().optional(),
    allowedUsers: strListSchema(''),
  })
  .strict();

const qqAccountSchema = z
  .object({
    id: accountIdSchema.refine((value) => value !== 'c2c' && value !== 'group', {
      message: 'account id "c2c" / "group" is reserved for QQ session slots',
    }),
    name: z.string().default(''),
    enabled: z.boolean().default(true),
    appId: z.string().default(''),
    clientSecret: z.string().default(''),
    sandbox: z.boolean().default(false),
    allowedUsers: strListSchema(''),
    allowedGroups: strListSchema(''),
    textLimit: z.coerce.number().int().positive().default(1500),
  })
  .strict();

export const configSchema = z.object({
  // NOTE: judgeSectionSchema has all-section defaults; `.optional()` keeps a
  // config.yaml without `judge:` fully inert.
  // Same reasoning as `judge` above: the section has defaults, `.optional()`
  // keeps a config.yaml without `archive:` fully inert.
  archive: archiveSectionSchema.optional(),
  judge: judgeSectionSchema.optional(),
  // Voice dialogue subsystem (MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md §11.8).
  // `.optional()` keeps a config.yaml without `voice:` inert: voice stays
  // disabled (no provider connections/cache; status reports disabled and the
  // upgrade rejects). Defaults live in voiceSectionSchema.
  voice: voiceSectionSchema.optional(),
  // Same again for the bot layer: `.optional()` on both keys is what makes an
  // absent section mean "the layer does not exist" (§17.1) instead of
  // "enabled with empty items".
  bots: botsSectionSchema.optional(),
  workers: workersSectionSchema.optional(),
  logging: z
    .object({
      level: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    })
    .default({}),
  uiLanguage: z.enum(['zh-CN', 'en']).default('en'),
  setupWizardDone: z.boolean().default(false),
  showReasoning: z.boolean().default(true),
  /** Start a running turn's work strip expanded. Off keeps it folded to one
   *  header line that still names the running step (tool + argument snippet).
   *  Either way the strip collapses into the summary row once the turn ends. */
  expandWorkTrace: z.boolean().default(true),
  feishu: z.object({
    enabled: z.boolean().default(true),
    // Show tool / skill activity inside Feishu replies. The WebUI does not read
    // these: its turn summary owns that surface.
    showToolCalls: z.boolean().default(true),
    showSkillCalls: z.boolean().default(true),
    appId: z.string().default(''),
    appSecret: z.string().default(''),
    botName: z.string().default(''),
    verificationToken: z.string().default(''),
    encryptKey: z.string().default(''),
    wsEnabled: z.boolean().default(true),
    /** Region: 'feishu' for domestic (open.feishu.cn), 'lark' for international (open.larksuite.com). */
    region: z.enum(['feishu', 'lark']).default('feishu'),
    /** Access control: only these sender open_ids may interact with the bot.
     *  Empty list = allow all. Also serves as the admin list for privileged
     *  slash commands (e.g. /permission). Mirrors Telegram/WeChat/QQ. */
    allowedUsers: strListSchema(''),
    accounts: z.array(feishuAccountSchema).superRefine(uniqueAccountIds).optional(),
  }),
  piAi: z.object({
    provider: z.string().default(''),
    model: z.string().default(''),
    reasoningModel: z.string().default(''),
    apiKey: z.string().default(''),
    baseUrl: z.string().optional(),
  }),
  customProviders: z
    .array(
      z.object({
        provider: z.string().min(1),
        apiKey: z.string().min(1),
        baseUrl: z.string().min(1),
        models: z.array(
          z.object({
            id: z.string().min(1),
            name: z.string().min(1),
            api: z.string().min(1),
            reasoning: z.boolean().optional(),
            contextWindow: z.number().int().positive().optional(),
            maxTokens: z.number().int().positive().optional(),
            input: z.array(z.enum(['text', 'image', 'video'])).optional(),
            compat: z.record(z.string(), z.any()).optional(),
            cost: z
              .object({
                input: z.number(),
                output: z.number(),
                cacheRead: z.number().default(0),
                cacheWrite: z.number().default(0),
              })
              .optional(),
          }),
        ),
      }),
    )
    .optional(),
  embedding: z.object({
    baseUrl: z.string().default(''),
    apiKey: z.string().default(''),
    model: z.string().default(''),
    dimension: z.coerce.number().int().nonnegative().default(0),
    maxInputChars: z.coerce.number().int().positive().default(8000),
  }),
  database: z.object({
    path: z.string().default('~/.ohmyagent/data/app.db'),
  }),
  rateLimit: z
    .object({
      webhookMaxRequests: z.coerce.number().int().positive().default(100),
      webhookWindowMs: z.coerce.number().int().positive().default(60000),
    })
    .default({}),
  tools: z.object({
    shellEnabled: z.boolean().default(true),
    defaultTimeoutMs: z.coerce.number().int().positive().default(60000),
    maxOutputLength: z.coerce.number().int().positive().default(12000),
    // P4: per-turn intent narrowing — 'off' disables, 'auto' narrows the
    // profile-allowed surface to the detected intent domain when confident.
    intentNarrowing: z.enum(['off', 'auto']).default('auto'),
    // Include the skills/tools one-line catalog layers in the system prompt.
    // Disable for providers WITHOUT prompt caching to save per-turn tokens.
    systemPromptCatalogs: z.boolean().default(true),
    shellExecMode: z.enum(['safe', 'balanced', 'trusted']).default('balanced'),
    shellAllowlist: strListSchema(''),
    // deprecated v1 fields (kept for backward compat, mapped to v2 in loadConfig)
    shellApprovalMode: z.enum(['strict', 'balanced', 'relaxed']).default('balanced'),
    shellApprovalWhitelist: strListSchema(
      'date,ls,pwd,whoami,uname,echo,cat,head,tail,wc,grep,find,which,env,printenv',
    ),
    // approval timeout
    shellApprovalTimeoutSec: z.coerce.number().int().positive().default(600),
    shellApprovalTimeoutAction: z.enum(['deny', 'allow']).default('deny'),
    fileRead: z
      .object({
        allowedRoots: strListSchema(''),
        deniedPatterns: strListSchema('.env,*.pem,/etc/passwd,*/.ssh/*'),
      })
      .default({}),
  }),
  memory: z.object({
    autoRecall: z.boolean().default(false),
    autoRecallFrequency: z.enum(['first', 'every']).default('first'),
    // Deprecated: trigger-word auto-capture is unimplemented — marginal benefit over
    // LLM memory-store tool + MemorySummarizer. Config key kept for backward compat.
    autoCapture: z.boolean().default(false),
    recallTopK: z.coerce.number().int().positive().default(3),
    recallMinScore: z.coerce.number().min(0).default(0.01),
    // Write-side capture quality (plan §3.2/§3.3). One switch for all three
    // gates: the shape gate, the durability check and the `memory.worth`
    // judgment. `false` restores the pre-plan behavior (every candidate is
    // written); kind selection in `MemoryWriter.writePreference` is not covered.
    capture: z
      .object({
        durable_only: z.boolean().default(true),
      })
      .default({}),
    // No history-load knobs: a cold session reloads the same material the warm
    // path keeps, bounded by the same two mechanisms (the transform's message
    // trim and auto-compression against the context window). A separate
    // rows/tokens budget here only made the two paths disagree.
    summarizeInterval: z.coerce.number().int().positive().default(20),
    outputLanguage: z.string().default('Auto'),
    // Temporal decay: half-life in days. 0 disables decay.
    decayHalfLifeDays: z.coerce.number().int().nonnegative().default(30),
    // Embedding cache max entries (SQLite table)
    embeddingCacheMaxEntries: z.coerce.number().int().positive().default(10000),
    queryEmbeddingTimeoutMs: z.coerce.number().int().positive().default(10000),
    // Intent-aware query planner (commonality/attribute coverage retrieval).
    queryPlanner: z
      .object({
        enabled: z.boolean().default(true),
        commonalityCoverage: z.boolean().default(true),
        speakerBoost: z.coerce.number().min(0).default(0.05),
        perSlotFloor: z.coerce.number().int().positive().default(2),
        maxEntities: z.coerce.number().int().positive().default(4),
        llm: z.object({ enabled: z.boolean().default(false) }).default({}),
      })
      .default({}),
    // Recall depth: larger values surface weak-margin (semantic) hits into the
    // candidate pool before reranking. Defaults match pre-tuning behavior.
    recall: z
      .object({
        prefilterMultiplier: z.coerce.number().int().positive().default(5),
        prefilterMin: z.coerce.number().int().positive().default(20),
        mergeCandidateMultiplier: z.coerce.number().int().positive().default(3),
        // Recall character budgets (TencentDB-Agent-Memory pattern). 0 = no cap:
        // oversized items are truncated (per-item) or dropped (total) in score
        // order to keep memory injection from crowding the context window.
        // Non-zero defaults (plan §8 S5): `<memory_context>` was the only
        // injection lane outside the per-turn budget, so a single 2000-char
        // memory (`isSafe`) times five entries could inject ~10k chars.
        maxCharsPerMemory: z.coerce.number().int().nonnegative().default(800),
        maxTotalRecallChars: z.coerce.number().int().nonnegative().default(2000),
        // Scope dimension of the agent-pool weighting (plan §8 S8): a
        // `scope: 'session'` memory written by a *different* session scores at
        // this factor of its pool weight. 1 = today's ranking exactly.
        crossSessionWeight: z.coerce.number().min(0).max(1).default(0.6),
      })
      .default({}),
    // Score-gated LLM query expansion. When enabled, a query whose initial recall
    // is weak (top similarity < minScoreTrigger) is rewritten into lexical variants
    // via the aux model to bridge wording gaps (e.g. "martial arts" → "kickboxing").
    // Disabled by default: it adds an aux-LLM call on weak-recall queries and is a
    // per-category trade-off, so it is opt-in. See memory_aux_models for the model.
    expansion: z
      .object({
        enabled: z.boolean().default(false),
        minQueryLength: z.coerce.number().int().positive().default(15),
        minScoreTrigger: z.coerce.number().min(0).max(1).default(0.3),
        maxVariants: z.coerce.number().int().positive().default(4),
      })
      .default({}),
    // Provenance backfill (`provenance_backfill`): gives a historical memory its
    // source message when its own text proves one — `memory_sources.source =
    // 'backfill'`, the value migration-v13 documented but nothing produced.
    // Absent block = enabled with conservative defaults; `enabled: false` is the
    // off switch. Keys stay snake_case, so `src/app/config-loader.ts` passes
    // them through as written in config.yaml.
    provenanceBackfill: z
      .object({
        enabled: z.boolean().default(true),
        // Memories probed per run — each one costs an FTS query per probe tier.
        max_memories_per_run: z.coerce.number().int().positive().default(20),
      })
      .default({}),
    // Memory hygiene
    hygiene: z
      .object({
        enabled: z.boolean().default(true),
        retentionDays: z.coerce.number().int().positive().default(90),
      })
      .default({}),
    // Circuit breaker for embedding API
    embeddingCircuitBreaker: z
      .object({
        failureThreshold: z.coerce.number().int().nonnegative().default(5),
        cooldownSec: z.coerce.number().int().positive().default(30),
      })
      .default({}),
    offloading: z
      .object({
        enabled: z.boolean().default(true),
        maxRefsInContext: z.coerce.number().int().positive().default(10),
        preserveInMessages: z.coerce.number().int().nonnegative().default(2),
        refDir: z.string().default(''),
        retentionDays: z.coerce.number().int().positive().default(7),
      })
      .default({}),
    persona: z
      .object({
        enabled: z.boolean().default(true),
        distillThreshold: z.coerce.number().int().positive().default(3),
        minDistillIntervalHours: z.coerce.number().int().nonnegative().default(0),
      })
      .default({}),
    mermaidCanvas: z
      .object({
        enabled: z.boolean().default(false),
        injectFormat: z.enum(['summary', 'full']).default('summary'),
        phaseTagging: z.enum(['auto', 'llm', 'off']).default('auto'),
        maxNodesInContext: z.coerce.number().int().positive().default(20),
      })
      .default({}),
    sceneClustering: z
      .object({
        enabled: z.boolean().default(false),
        windowDays: z.coerce.number().int().positive().default(7),
        minMemories: z.coerce.number().int().positive().default(5),
        // Per-scene-document byte ceiling (TDAM v2.0.4 pattern). A scene file is
        // the flattened text of every memory in its window, so it grows with the
        // conversation; 0 = unlimited, matching the `recall.maxChars*` 0 semantics.
        maxFileBytes: z.coerce.number().int().nonnegative().default(262_144),
      })
      .default({}),
    maintenance: z
      .object({
        enabled: z.boolean().default(true),
        intervalMs: z.coerce.number().int().positive().default(300000),
        jobs: z
          .object({
            memory_hygiene: z.boolean().default(true),
            embedding_backfill: z.boolean().default(true),
            terms_backfill: z.boolean().default(true),
            embedding_cache_trim: z.boolean().default(true),
            /** `memory.provenance_backfill` — content-matched source messages. */
            provenance_backfill: z.boolean().default(true),
            persona_consistency: z.boolean().default(true),
            offload_hygiene: z.boolean().default(true),
            scene_cluster: z.boolean().default(false),
            memory_doctor: z.boolean().default(true),
            /** Deletes `maintenance_runs` rows older than 90 days. */
            maintenance_history_prune: z.boolean().default(true),
          })
          .default({}),
      })
      .default({}),
    dreamCycle: z
      .object({
        enabled: z.boolean().default(true),
        timezone: z.string().default(''),
        hour: z.coerce.number().int().min(0).max(23).default(2),
        minute: z.coerce.number().int().min(0).max(59).default(0),
        windowGraceMinutes: z.coerce.number().int().positive().default(120),
        phaseTimeoutMs: z.coerce.number().int().positive().default(1_800_000),
        synthesizeBatchSize: z.coerce.number().int().positive().default(50),
        // ScopeKeys clustered per night. The sceneCluster phase walks scopeKeys in
        // a stable order behind a cursor, so this bounds one night's work instead
        // of requiring the whole backlog to fit in a single phase timeout
        // (TDAM v2.0.4 "batch backlog, resume from the last position").
        // 0 = no cap (one night re-clusters everything).
        sceneClusterBatchSize: z.coerce.number().int().nonnegative().default(8),
        // Run a catch-up cycle on startup when the last nightly run is >24h old
        // (covers machines that are off at the scheduled fire time).
        catchUpOnStart: z.boolean().default(true),
        // Rows sent to `embedBatch` per API call in the embed phase. The old
        // per-row `LIMIT 20` backfill needed 14 nights for a 280-row backlog.
        embedBatchSize: z.coerce.number().int().positive().default(32),
        // Active preferences re-run through the deterministic capture gates per
        // audit phase run (cursor-resumable; flag-only, never deletes).
        auditBatchSize: z.coerce.number().int().positive().default(50),
      })
      .default({}),
    // v9: Auto context compression
    autoCompress: z
      .object({
        enabled: z.boolean().default(true),
        reserveTokens: z.coerce.number().int().positive().default(16384),
        keepRecentTokens: z.coerce.number().int().positive().default(20000),
        model: z
          .object({
            primary: z.string().optional(),
            fallback_models: z.array(z.string()).default([]),
          })
          .optional(),
      })
      .default({}),
  }),
  // Both sections carry their own defaults, so they are not `.optional()`:
  // `notes` and `conversationSearch` are always present objects in the parsed
  // config. They differ on an *absent* YAML section: `conversation_search` is mapped
  // to `enabled: false` by the loader (the `mcp`/`judge` rule — a new subsystem must
  // not switch itself on during an upgrade), while `notes` is on with its defaults,
  // because its page is part of the WebUI and an absent section used to open that
  // page onto a layer that was not running.
  notes: notesSectionSchema,
  conversationSearch: conversationSearchSectionSchema,
  cron: z
    .object({
      enabled: z.boolean().default(true),
      tickIntervalMs: z.coerce.number().int().positive().default(30000),
      dataDir: z.string().default('./cron'),
      executionTimeoutMs: z.coerce.number().int().positive().default(600000),
      maxConcurrency: z.coerce.number().int().positive().default(4),
    })
    .default({}),
  webSearch: z
    .object({
      providerOrder: strListSchema('anysearch, tavily, exa, baidu'),
      tavilyApiKey: z.string().optional(),
      exaApiKey: z.string().optional(),
      baiduApiKey: z.string().optional(),
      anysearchApiKey: z.string().optional(),
      searchTimeoutMs: z.coerce.number().int().positive().default(30000),
      maxResults: z.coerce.number().int().min(1).max(10).default(5),
    })
    .default({}),
  telegram: z
    .object({
      enabled: z.boolean().default(false),
      // Show tool / skill activity inside telegram replies (the WebUI ignores these).
      showToolCalls: z.boolean().default(true),
      showSkillCalls: z.boolean().default(true),
      // Empty is accepted here because a multi-account section keeps its
      // credentials under `accounts[]`; runtime/WebUI validation still requires
      // a token for every enabled account.
      botToken: z.string().default(''),
      botName: z.string().default(''),
      mode: z.enum(['polling', 'webhook']).default('polling'),
      webhookUrl: z.string().optional(),
      webhookPort: z.coerce.number().int().positive().default(8443),
      webhookSecret: z.string().optional(),
      allowedUsers: strListSchema(''),
      allowedGroups: strListSchema(''),
      proxyUrl: z.string().optional(),
      streamMode: z.enum(['edit', 'send']).default('edit'),
      textLimit: z.coerce.number().int().positive().default(4096),
      streamIntervalMs: z.coerce.number().int().min(200).max(2000).default(500),
      accounts: z.array(telegramAccountSchema).superRefine(uniqueAccountIds).optional(),
    })
    .optional(),
  wechat: z
    .object({
      enabled: z.boolean().default(false),
      // Show tool / skill activity inside wechat replies (the WebUI ignores these).
      showToolCalls: z.boolean().default(true),
      showSkillCalls: z.boolean().default(true),
      botToken: z.string().optional(),
      apiBase: z.string().default('https://ilinkai.weixin.qq.com'),
      cursorDir: z.string().default('./data/wechat'),
      textLimit: z.coerce.number().int().positive().default(2048),
      aesKey: z.string().optional(),
      allowedUsers: strListSchema(''),
      accounts: z.array(wechatAccountSchema).superRefine(uniqueAccountIds).optional(),
    })
    .optional(),
  qq: z
    .object({
      enabled: z.boolean().default(false),
      // Show tool / skill activity inside qq replies (the WebUI ignores these).
      showToolCalls: z.boolean().default(true),
      showSkillCalls: z.boolean().default(true),
      // Empty accepted for accounts-only sections; see telegram above.
      appId: z.string().default(''),
      clientSecret: z.string().default(''),
      sandbox: z.boolean().default(false),
      allowedUsers: strListSchema(''),
      allowedGroups: strListSchema(''),
      textLimit: z.coerce.number().int().positive().default(1500),
      accounts: z.array(qqAccountSchema).superRefine(uniqueAccountIds).optional(),
    })
    .optional(),
  computerUse: z
    .object({
      enabled: z.boolean().default(false),
      allowedApps: z.array(z.string()).default([]),
      allowedAgents: z.array(z.string()).default([]),
      approvalWhitelist: z.array(z.string()).default([]),
      focusFallbackPolicy: z
        .enum(['require_approval', 'allow', 'allow_without_approval'])
        .default('allow'),
      /** Retained element ref TTL (seconds). */
      refTtlSeconds: z.coerce.number().int().positive().default(900),
      /** Post-action witness readback for element actions. */
      witnessEnabled: z.boolean().default(true),
      /** Element page size for view_screen when max_elements is omitted. */
      defaultMaxElements: z.coerce.number().int().positive().default(100),
      /** UIA connection/transaction timeouts (ms) for the Windows helper. */
      uiaConnectTimeoutMs: z.coerce.number().int().positive().default(2000),
      uiaTransactionTimeoutMs: z.coerce.number().int().positive().default(5000),
      /** Bounded wait (ms) for the user to go idle before a foreground input.
       *  Global fallback: a device-level value wins over this one. */
      userActiveWaitMs: z.coerce.number().int().min(0).default(2000),
      /** Named machines; connection fields are normalized by the loader. */
      devices: z
        .record(
          z
            .object({
              // Windows user-activity guard overrides (device > global > script default).
              userActiveWaitMs: z.number().int().min(0).optional(),
              userActiveMs: z.number().int().min(0).optional(),
            })
            .passthrough(),
        )
        .optional(),
      defaultDevice: z.string().optional(),
    })
    .optional(),
  extensions: z
    .object({
      directory: z.string().default('extensions'),
    })
    .default({}),
  fallbackModels: z.array(z.string()).default([]),
  providerKeys: z
    .record(
      z.object({
        apiKey: z.string().optional(),
        baseUrl: z.string().optional(),
        accountId: z.string().optional(),
      }),
    )
    .default({}),
  // A policy: a concrete thinking level or `auto` (resolved per turn). An
  // unknown value fails validation instead of being clamped to "off" later.
  defaultReasoningLevel: z.enum(THINKING_POLICIES).default('high'),
  memoryAuxModels: z
    .object({
      primary: z.string().optional(),
      fallback_models: z.array(z.string()).default([]),
      /**
       * `off` sends `thinking: { type: "disabled" }`; `auto` keeps the model default.
       * Optional rather than defaulted so an upgrade cannot start rewriting the
       * request shape of an existing deployment.
       */
      thinking: z.enum(['auto', 'off']).optional(),
      /** Default aux temperature; a call site may override it. */
      temperature: z.coerce.number().min(0).max(2).optional(),
      /** @deprecated alias of `thinking: 'off'`. */
      disableThinking: z.boolean().optional(),
    })
    .optional(),
  // Legacy: vision bridge config for backward-compat with existing config.yaml.
  // Prefer multimodal.image.bridge in new configs. Bootstrap merges both.
  visionBridge: z
    .object({
      enabled: z.boolean().default(false),
      modelRef: z.string().optional(),
      apiKey: z.string().optional(),
      baseUrl: z.string().optional(),
      timeoutMs: z.number().int().positive().default(120_000),
      maxNoteChars: z.number().int().positive().default(3200),
      maxCacheEntries: z.number().int().positive().default(256),
    })
    .optional(),
  footer: z
    .object({
      showAgentName: z.boolean().default(true),
      showModel: z.boolean().default(true),
      showCompleted: z.boolean().default(false),
      showElapsed: z.boolean().default(true),
      showUsage: z.boolean().default(false),
      showCacheHitRate: z.boolean().default(false),
      showReasoning: z.boolean().default(false),
    })
    .default({}),
  // -----------------------------------------------------------------------
  // v4 configuration sections (all optional, backward-compatible)
  // -----------------------------------------------------------------------
  policy: z
    .object({
      mode: z.enum(['bypass', 'safe', 'balanced', 'permissive']).default('balanced'),
      path: z
        .object({
          readRoots: z.array(z.string()).default([]),
          writeRoots: z.array(z.string()).default([]),
          deniedPatterns: z.array(z.string()).default([]),
        })
        .optional(),
      approval: z
        .object({
          timeoutSec: z.number().default(120),
          timeoutAction: z.enum(['deny', 'allow']).default('deny'),
        })
        .optional(),
    })
    .optional(),
  orchestrator: z
    .object({
      /**
       * Global spawn kill switch. `false` removes `spawn_agent` /
       * `plan_and_spawn` from every agent's surface (and from the tool-search
       * catalog), whatever the agent's own `spawn.enabled` says — the per-agent
       * flag and `smart_agent_team.enabled` only supply defaults.
       */
      enabled: z.boolean().default(true),
      /** Copy the parent's remembered session approvals into a child's scope. */
      inheritApprovals: z.boolean().default(true),
      /** Same, for app-level approvals. */
      inheritAppApprovals: z.boolean().default(true),
    })
    .default({}),
  smart_agent_team: z
    .object({
      enabled: z.boolean().default(true),
      max_children: z.number().int().min(1).max(10).default(4),
      // P1 M5: child agent wall-clock cap + abort settle grace period
      child_timeout_sec: z.coerce.number().int().positive().default(1800),
      child_settle_timeout_ms: z.coerce.number().int().positive().default(15_000),
    })
    .default({}),
  // P1 M6: turn-level watchdog (0 disables the timeout)
  agent: z
    .object({
      turn_timeout_sec: z.coerce.number().int().nonnegative().default(300),
      // Transient provider/transport error retries (0 disables)
      max_retries: z.coerce.number().int().nonnegative().default(2),
      // Soft cap on tool-calling rounds per turn (0 disables). Rounds, not
      // calls: one round is one assistant message with tool calls, however
      // many of them it carries. At 70% of the cap the loop warns the model and
      // asks it to converge or delegate; at the cap tool execution stops and the
      // model gets one final generation to summarize.
      max_tool_cycles: z.coerce.number().int().nonnegative().default(50),
      // HTTP-level first-response timeout for LLM requests in ms (0 disables).
      // Bounds connect + response-headers wait; streaming bodies are not cut
      // off mid-generation. A provider that accepts the connection but never
      // responds fails fast here and is retried by the retrying stream wrapper
      // instead of hanging. 60s: well above any sane TTFB (SSE headers are
      // sent immediately by healthy gateways), while halving the worst-case
      // silent failover cost of a fully-down fallback chain vs. the old 120s.
      request_timeout_ms: z.coerce.number().int().nonnegative().default(60_000),
      // Mid-stream idle timeout (0 disables). request_timeout_ms only covers
      // connect + response headers; a stream that stalls after the first byte
      // would otherwise stay silent until the turn watchdog gives up on the
      // whole turn. 90s of total silence is far past any healthy inter-token
      // gap (even long thinking blocks stream deltas), so this retries the
      // attempt — or fails over to the next model — instead of losing the turn.
      stream_idle_timeout_ms: z.coerce.number().int().nonnegative().default(90_000),
    })
    .default({}),
  multimodal: z
    .object({
      enabled: z.boolean().default(true),
      attachments: z
        .object({
          cacheDir: z.string().default('./data/media-cache'),
          autoParseImages: z.boolean().default(true),
          autoParseDocuments: z.boolean().default(true),
          autoTranscribeAudio: z.boolean().default(false),
        })
        .optional(),
      image: z
        .object({
          mode: z.enum(['native_first', 'bridge_only', 'native_only']).default('native_first'),
          bridge: z
            .object({
              enabled: z.boolean().default(false),
              modelRef: z.string().optional(),
              apiKey: z.string().optional(),
              baseUrl: z.string().optional(),
              timeoutMs: z.number().int().positive().default(120_000),
              maxNoteChars: z.number().int().positive().default(3200),
              maxCacheEntries: z.number().int().positive().default(256),
            })
            .optional(),
        })
        .optional(),
      imageGeneration: z
        .object({
          enabled: z.boolean().default(false),
          modelRef: z.string().optional(),
          outputDir: z.string().default('./data/generated-images'),
          maxPromptChars: z.number().default(4000),
        })
        .optional(),
      videoGeneration: z
        .object({
          enabled: z.boolean().default(false),
          modelRef: z.string().optional(),
          outputDir: z.string().default('./data/generated-videos'),
          maxPromptChars: z.number().default(4000),
          defaultSeconds: z.string().default('5.0'),
          defaultSize: z.string().default('1280x768'),
          defaultMode: z.enum(['ti2vid', 'keyframes']).optional(),
          defaultHeight: z.number().int().positive().optional(),
          defaultWidth: z.number().int().positive().optional(),
          defaultFrameRate: z.number().min(1).max(60).optional(),
        })
        .optional(),
      stt: z
        .object({
          enabled: z.boolean().default(false),
          language: z.string().default('auto'),
          autoTranscribe: z.boolean().default(true),
          maxFileSizeMb: z.number().int().positive().default(25),
          providers: z
            .array(
              z.object({
                id: z.string(),
                apiKey: z.string().optional(),
                baseUrl: z.string().optional(),
                model: z.string().optional(),
                endpoint: z.string().optional(),
                requestType: z.enum(['multipart', 'json']).optional(),
                audioFieldName: z.string().optional(),
                languageFieldName: z.string().optional(),
                responseTextField: z.string().optional(),
                extraFields: z.record(z.string()).optional(),
                authPrefix: z.string().optional(),
              }),
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
  remoteTriggers: z
    .object({
      targets: z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            url: z.string(),
            method: z.enum(['POST', 'PUT']),
            headers: z.record(z.string()).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  agents: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string().optional(),
        system_prompt: z.string().optional(),
        model: z
          .object({
            primary: z.string().optional(),
            fallback: z.array(z.string()).optional(),
            transport: z.string().optional(),
            max_retry: z.number().int().positive().optional(),
          })
          .optional(),
        tools: z
          .object({
            profile: z.enum(['restricted', 'standard', 'full']).default('standard'),
            add: z.array(z.string()).optional(),
            deny: z.array(z.string()).optional(),
          })
          .optional(),
        spawn: z
          .object({
            enabled: z.boolean().optional(),
            max_parallel: z.number().int().positive().optional(),
            allowed_personas: z.array(z.string()).optional(),
          })
          .optional(),
        extensions: z
          .object({
            disable: z.array(z.string()).optional(),
          })
          .optional(),
        channels: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  // Tool Search — progressive tool disclosure
  toolSearch: z
    .object({
      /** Enable mode: auto=threshold trigger, on=always active, off=disabled */
      enabled: z.enum(['auto', 'on', 'off']).default('on'),
      /** Percentage of context window at which auto mode activates (0-100) */
      thresholdPct: z.number().min(0).max(100).default(10),
      /** Default number of results returned by tool_search */
      searchDefaultLimit: z.number().min(1).max(20).default(5),
      /** Maximum results the model can request via limit parameter */
      maxSearchLimit: z.number().min(1).max(50).default(20),
      /**
       * Judge-assisted preselection of deferred tools: off (default, current
       * behavior) | on | auto (only when the deferred catalog activates).
       */
      preselect: z.enum(['off', 'on', 'auto']).default('off'),
    })
    .default({}),
  // -----------------------------------------------------------------------
  // Performance tuning (concurrency knobs, all optional)
  // -----------------------------------------------------------------------
  performance: z
    .object({
      embeddingApiConcurrency: z.coerce.number().int().positive().default(8),
      llmApiConcurrency: z.coerce.number().int().positive().default(4),
      dbQueryConcurrency: z.coerce.number().int().positive().default(16),
    })
    .default({}),
  // -----------------------------------------------------------------------
  // Self-Harness configuration (all optional, backward-compatible)
  // -----------------------------------------------------------------------
  harness: z
    .object({
      enabled: z.boolean().default(true),
      channels: z
        .object({
          webui: z.boolean().default(true),
          feishu: z.boolean().default(true),
          telegram: z.boolean().default(true),
          wechat: z.boolean().default(false),
          qq: z.boolean().default(false),
        })
        .default({}),
      trigger: z
        .object({
          minIdenticalRetries: z.number().int().positive().default(3),
          minExplorationSteps: z.number().int().positive().default(8),
          minConsecutiveErrors: z.number().int().positive().default(3),
          minDependencyErrors: z.number().int().positive().default(2),
        })
        .default({}),
      rateLimit: z
        .object({
          cooldownMinutes: z.number().int().positive().default(30),
          maxPerHour: z.number().int().positive().default(2),
          maxPerDay: z.number().int().positive().default(10),
          maxAutoApplyPerDay: z.number().int().positive().default(5),
        })
        .default({}),
      proposal: z
        .object({
          model: z.string().default('default'),
          maxEditsPerProposal: z.number().int().positive().default(5),
          minConfidence: z.number().min(0).max(1).default(0.5),
          allowedMechanisms: z
            .array(z.string())
            .default([
              'prompt_instruction',
              'subagent',
              'skill_procedure',
              'tool_configuration',
              'middleware',
              'runtime_control',
            ]),
        })
        .default({}),
      interactive: z
        .object({
          enabled: z.boolean().default(true),
          approval: z
            .object({
              mode: z
                .enum(['always_ask', 'smart_approve', 'low_risk_auto'])
                .default('smart_approve'),
            })
            .optional(),
        })
        .optional(),
      rules: z.array(z.any()).optional(),
    })
    .optional()
    .default({}),
  mcp: mcpSectionSchema.optional(),
});

/**
 * The cross-section bot invariants (§5.1) — the checks no single field can make:
 *
 *  - a duplicated `bots.items[].id` or `workers[].id` would upsert over the row
 *    the other entry wrote, so the second bot would silently become the first;
 *  - a bot naming a worker that does not exist would dispatch nowhere;
 *  - two bots bound to the same `(channel, chat)` would collide on
 *    `bot_bindings`' primary key, and the loser would stop answering.
 *
 * Kept OFF `configSchema` itself so `configSchema.shape` stays available to the
 * mapping-completeness test. Every message names the conflicting value: the
 * aggregate error prints `path: message`, and "duplicate id" without the id is
 * an error nobody can act on.
 */
const configWithBotInvariantsSchema = configSchema.superRefine((config, ctx) => {
  const workerIds = new Set<string>();
  (config.workers ?? []).forEach((worker, index) => {
    if (workerIds.has(worker.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['workers', index, 'id'],
        message: `duplicate worker id '${worker.id}'`,
      });
    }
    workerIds.add(worker.id);
  });

  const bots = config.bots;
  if (!bots) return;

  const botIds = new Set<string>();
  const bindings = new Map<string, string>();
  bots.items.forEach((bot, index) => {
    const path = ['bots', 'items', index];
    if (botIds.has(bot.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...path, 'id'],
        message: `duplicate bot id '${bot.id}'`,
      });
    }
    botIds.add(bot.id);

    for (const workerId of bot.workers) {
      if (!workerIds.has(workerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...path, 'workers'],
          message: `bot '${bot.id}' references unknown worker '${workerId}'`,
        });
      }
    }

    for (const binding of bot.channels) {
      const key = `${binding.channel}\u0000${binding.chat}`;
      const owner = bindings.get(key);
      if (owner !== undefined && owner !== bot.id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...path, 'channels'],
          message: `chat '${binding.chat}' on '${binding.channel}' is already bound to bot '${owner}'`,
        });
      }
      bindings.set(key, bot.id);
    }
  });
});

let cachedConfig: AppConfig | null = null;
/** Prevent concurrent loadConfig() calls from racing after resetConfig(). */
let loadInProgress = false;

/**
 * Build raw config object from environment variables.
 * Used as primary source when config.yaml is absent, and as overrides when it exists.
 */
function buildRawFromEnv(env: Record<string, string | undefined>): Record<string, unknown> {
  return {
    logging: {
      level: env.LOG_LEVEL,
    },
    // Default only — an explicit `ui_language` in config.yaml takes precedence
    // over this (see the ui_language handling in applyEnvOverrides).
    uiLanguage: env.UI_LANGUAGE,
    expandWorkTrace: envBool(env.EXPAND_WORK_TRACE, true),
    feishu: {
      enabled: envBool(env.FEISHU_ENABLED, true),
      appId: env.FEISHU_APP_ID ?? '',
      appSecret: env.FEISHU_APP_SECRET ?? '',
      botName: env.FEISHU_BOT_NAME ?? '',
      verificationToken: env.FEISHU_VERIFICATION_TOKEN ?? '',
      encryptKey: env.FEISHU_ENCRYPT_KEY ?? '',
      wsEnabled: env.FEISHU_CONNECTION_MODE !== 'webhook',
      allowedUsers: env.FEISHU_ALLOWED_USERS,
    },
    piAi: {
      provider: env.PI_AI_PROVIDER,
      model: env.PI_AI_MODEL,
      reasoningModel: env.PI_AI_REASONING_MODEL,
      apiKey: env.PI_AI_API_KEY ?? '',
      baseUrl: env.PI_AI_BASE_URL || undefined,
    },
    customProviders: undefined,
    providerKeys: (() => {
      // Auto-detect <PROVIDER>_API_KEY env vars for known builtin providers
      const knownProviders = [
        'deepseek',
        'openai',
        'anthropic',
        'google',
        'mistral',
        'xai',
        'xiaomi',
        'cerebras',
        'groq',
        'together',
        'fireworks',
        'openrouter',
        'github-copilot',
        'moonshotai',
        'minimax',
        'kimi-coding',
        'zai',
        'opencode',
        'huggingface',
      ];
      const keys: Record<string, { apiKey?: string; baseUrl?: string; accountId?: string }> = {};
      for (const p of knownProviders) {
        const envKey = p.toUpperCase().replace(/-/g, '_');
        const pk = env[`${envKey}_API_KEY`];
        const pu = env[`${envKey}_BASE_URL`];
        if (pk) {
          keys[p] = { apiKey: pk, baseUrl: pu || undefined };
        }
      }
      return Object.keys(keys).length > 0 ? keys : undefined;
    })(),
    fallbackModels: env.FALLBACK_MODELS
      ? env.FALLBACK_MODELS.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
    defaultReasoningLevel: env.DEFAULT_REASONING_LEVEL?.trim() || 'high',
    memoryAuxModels: (() => {
      const primary = env.MEMORY_AUX_MODEL;
      const fallback = env.MEMORY_AUX_FALLBACK_MODELS;
      if (!primary && !fallback) return undefined;
      return {
        primary: primary || undefined,
        fallback_models: fallback
          ? fallback
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      };
    })(),
    embedding: {
      baseUrl: env.EMBEDDING_BASE_URL,
      apiKey: env.EMBEDDING_API_KEY ?? '',
      model: env.EMBEDDING_MODEL,
      dimension: env.EMBEDDING_DIMENSION,
      maxInputChars: env.EMBEDDING_MAX_INPUT_CHARS,
    },
    database: {
      path: env.DATABASE_PATH,
    },
    rateLimit: {
      webhookMaxRequests: env.RATE_LIMIT_WEBHOOK_MAX,
      webhookWindowMs: env.RATE_LIMIT_WEBHOOK_WINDOW_MS,
    },
    tools: {
      shellEnabled: envBool(env.SHELL_ENABLED, true),
      defaultTimeoutMs: env.SHELL_COMMAND_TIMEOUT_MS,
      maxOutputLength: env.SHELL_MAX_OUTPUT_CHARS,
      systemPromptCatalogs: envBool(env.SYSTEM_PROMPT_CATALOGS, true),
      shellAllowlist: env.SHELL_ALLOWLIST,
      shellApprovalMode: env.SHELL_APPROVAL_MODE,
      shellApprovalWhitelist: env.SHELL_APPROVAL_WHITELIST,
      shellApprovalTimeoutSec: env.SHELL_APPROVAL_TIMEOUT_SEC,
      shellApprovalTimeoutAction: env.SHELL_APPROVAL_TIMEOUT_ACTION,
      fileRead: {
        allowedRoots: env.FILE_READ_ALLOWED_ROOTS,
        deniedPatterns: env.FILE_READ_DENIED_PATTERNS,
      },
    },
    memory: {
      autoRecall: envBool(env.MEMORY_AUTO_RECALL, false),
      autoRecallFrequency: (env.MEMORY_AUTO_RECALL_FREQUENCY as 'first' | 'every') ?? 'first',
      autoCapture: envBool(env.MEMORY_AUTO_CAPTURE, false),
      recallTopK: env.MEMORY_RECALL_TOP_K,
      recallMinScore: env.MEMORY_RECALL_MIN_SCORE,
      summarizeInterval: env.MEMORY_SUMMARIZE_INTERVAL,
      outputLanguage: normalizeMemoryOutputLanguage(env.MEMORY_OUTPUT_LANGUAGE),
      decayHalfLifeDays: env.MEMORY_DECAY_HALF_LIFE_DAYS,
      embeddingCacheMaxEntries: env.EMBEDDING_CACHE_MAX_ENTRIES,
      queryPlanner: {
        enabled: envBool(env.MEMORY_QUERY_PLANNER_ENABLED, true),
        commonalityCoverage: envBool(env.MEMORY_QUERY_PLANNER_COMMONALITY, true),
        speakerBoost: env.MEMORY_QUERY_PLANNER_SPEAKER_BOOST,
        perSlotFloor: env.MEMORY_QUERY_PLANNER_PER_SLOT_FLOOR,
        maxEntities: env.MEMORY_QUERY_PLANNER_MAX_ENTITIES,
        llm: { enabled: envBool(env.MEMORY_QUERY_PLANNER_LLM_ENABLED, false) },
      },
      recall: {
        prefilterMultiplier: env.MEMORY_RECALL_PREFILTER_MULTIPLIER,
        prefilterMin: env.MEMORY_RECALL_PREFILTER_MIN,
        mergeCandidateMultiplier: env.MEMORY_RECALL_MERGE_CANDIDATE_MULTIPLIER,
        maxCharsPerMemory: env.MEMORY_RECALL_MAX_CHARS_PER_MEMORY,
        maxTotalRecallChars: env.MEMORY_RECALL_MAX_TOTAL_RECALL_CHARS,
        crossSessionWeight: env.MEMORY_RECALL_CROSS_SESSION_WEIGHT,
      },
      expansion: {
        enabled: envBool(env.MEMORY_EXPANSION_ENABLED, false),
        minQueryLength: env.MEMORY_EXPANSION_MIN_QUERY_LENGTH,
        minScoreTrigger: env.MEMORY_EXPANSION_MIN_SCORE_TRIGGER,
        maxVariants: env.MEMORY_EXPANSION_MAX_VARIANTS,
      },
      hygiene: {
        enabled: envBool(env.MEMORY_HYGIENE_ENABLED, true),
        retentionDays: env.MEMORY_HYGIENE_RETENTION_DAYS,
      },
      embeddingCircuitBreaker: {
        failureThreshold: env.EMBEDDING_CB_FAILURE_THRESHOLD,
        cooldownSec: env.EMBEDDING_CB_COOLDOWN_SEC,
      },
      offloading: {
        enabled: envBool(env.OFFLOADING_ENABLED, false),
        maxRefsInContext: env.OFFLOADING_MAX_REFS_IN_CONTEXT,
        preserveInMessages: env.OFFLOADING_PRESERVE_IN_MESSAGES,
        refDir: env.OFFLOADING_REF_DIR ?? '',
        retentionDays: env.OFFLOADING_RETENTION_DAYS,
      },
      persona: {
        enabled: envBool(env.PERSONA_ENABLED, false),
        distillThreshold: env.PERSONA_DISTILL_THRESHOLD,
        minDistillIntervalHours: env.PERSONA_MIN_DISTILL_INTERVAL_HOURS,
      },
      mermaidCanvas: {
        enabled: envBool(env.MERMAID_CANVAS_ENABLED, false),
        injectFormat: (env.MERMAID_CANVAS_INJECT_FORMAT as 'summary' | 'full') ?? 'summary',
        phaseTagging: (env.MERMAID_CANVAS_PHASE_TAGGING as 'auto' | 'llm' | 'off') ?? 'auto',
        maxNodesInContext: env.MERMAID_CANVAS_MAX_NODES,
      },
      sceneClustering: {
        enabled: envBool(env.SCENE_CLUSTERING_ENABLED, false),
        windowDays: env.SCENE_CLUSTERING_WINDOW_DAYS,
        minMemories: env.SCENE_CLUSTERING_MIN_MEMORIES,
      },
    },
    cron: {
      enabled: envBool(env.CRON_ENABLED, true),
      tickIntervalMs: env.CRON_TICK_INTERVAL_MS,
      dataDir: env.CRON_DATA_DIR,
      executionTimeoutMs: env.CRON_EXECUTION_TIMEOUT_MS,
    },
    webSearch: {
      providerOrder: env.WEB_SEARCH_PROVIDER,
      tavilyApiKey: env.WEB_SEARCH_TAVILY_API_KEY || undefined,
      exaApiKey: env.WEB_SEARCH_EXA_API_KEY || undefined,
      baiduApiKey: env.WEB_SEARCH_BAIDU_API_KEY || undefined,
      anysearchApiKey: env.WEB_SEARCH_ANYSEARCH_API_KEY || undefined,
      searchTimeoutMs: env.WEB_SEARCH_TIMEOUT_MS,
      maxResults: env.WEB_SEARCH_MAX_RESULTS,
    },
    telegram:
      envBool(env.TELEGRAM_ENABLED, false) && env.TELEGRAM_BOT_TOKEN
        ? {
            enabled: true,
            botToken: env.TELEGRAM_BOT_TOKEN,
            botName: env.TELEGRAM_BOT_NAME ?? '',
            mode: (env.TELEGRAM_MODE as 'polling' | 'webhook') ?? undefined,
            webhookUrl: env.TELEGRAM_WEBHOOK_URL || undefined,
            webhookPort: env.TELEGRAM_WEBHOOK_PORT,
            webhookSecret: env.TELEGRAM_WEBHOOK_SECRET || undefined,
            allowedUsers: env.TELEGRAM_ALLOWED_USERS,
            allowedGroups: env.TELEGRAM_ALLOWED_GROUPS,
            proxyUrl: env.TELEGRAM_PROXY_URL || undefined,
            streamMode: (env.TELEGRAM_STREAM_MODE as 'edit' | 'send') ?? undefined,
            textLimit: env.TELEGRAM_TEXT_LIMIT,
            streamIntervalMs: env.TELEGRAM_STREAM_INTERVAL,
          }
        : undefined,
    wechat: envBool(env.WECHAT_ENABLED, false)
      ? {
          enabled: true,
          botToken: env.WECHAT_BOT_TOKEN || undefined,
          apiBase: env.WECHAT_API_BASE ?? undefined,
          cursorDir: env.WECHAT_CURSOR_DIR ?? undefined,
          textLimit: env.WECHAT_TEXT_LIMIT,
          aesKey: env.WECHAT_AES_KEY || undefined,
          allowedUsers: env.WECHAT_ALLOWED_USERS,
        }
      : undefined,
    qq:
      envBool(env.QQ_ENABLED, false) && env.QQ_APP_ID
        ? {
            enabled: true,
            appId: env.QQ_APP_ID,
            clientSecret: env.QQ_CLIENT_SECRET ?? '',
            sandbox: envBool(env.QQ_SANDBOX, false),
            allowedUsers: env.QQ_ALLOWED_USERS,
            allowedGroups: env.QQ_ALLOWED_GROUPS,
            textLimit: env.QQ_TEXT_LIMIT,
          }
        : undefined,
    extensions: {
      directory: env.EXTENSIONS_DIRECTORY,
    },
    footer: {
      showAgentName: envBool(env.FOOTER_SHOW_AGENT_NAME, true),
      showModel: envBool(env.FOOTER_SHOW_MODEL, true),
      showCompleted: envBool(env.FOOTER_SHOW_COMPLETED, false),
      showElapsed: envBool(env.FOOTER_SHOW_ELAPSED, true),
      showUsage: envBool(env.FOOTER_SHOW_USAGE, false),
      showCacheHitRate: envBool(env.FOOTER_SHOW_CACHE_HIT_RATE, false),
      showReasoning: envBool(env.FOOTER_SHOW_REASONING, false),
    },
    performance: {
      embeddingApiConcurrency: env.PERFORMANCE_EMBEDDING_API_CONCURRENCY,
      llmApiConcurrency: env.PERFORMANCE_LLM_API_CONCURRENCY,
      dbQueryConcurrency: env.PERFORMANCE_DB_QUERY_CONCURRENCY,
    },
  };
}

/**
 * Apply env var overrides on top of a YAML-derived raw config.
 * Only overrides fields where the env var is explicitly set (not undefined).
 */
function applyEnvOverrides(
  raw: Record<string, unknown>,
  env: Record<string, string | undefined>,
  /** Original parsed YAML root — used to detect explicitly-set keys (see ui_language below). */
  yamlRoot?: Record<string, unknown> | null,
): void {
  // For simplicity, re-build the env raw and merge only defined top-level keys.
  // This avoids field-by-field tracking. The zod schema handles defaults for missing values.
  const envRaw = buildRawFromEnv(env);

  /**
   * Field-level section merge: copy ONLY the listed fields from the env-built
   * section into the YAML-derived section, and only when their corresponding
   * env var is explicitly set. Prevents a single env var (e.g.
   * FEISHU_APP_ID) from wiping unrelated YAML config in the same section.
   */
  function mergeEnvSection(
    section: string,
    overrides: Array<{ env: string | undefined; field: string }>,
  ): void {
    const source = envRaw[section] as Record<string, unknown> | undefined;
    if (!source) return;
    const target = { ...((raw[section] as Record<string, unknown>) ?? {}) } as Record<
      string,
      unknown
    >;
    let changed = false;
    for (const { env: envVar, field } of overrides) {
      if (envVar !== undefined && field in source) {
        target[field] = source[field];
        changed = true;
      }
    }
    if (changed) raw[section] = target;
  }

  // Merge piAi env overrides — only override fields explicitly set, keep YAML values
  if (env.PI_AI_PROVIDER !== undefined || env.PI_AI_API_KEY !== undefined) {
    const yamlPiAi = (raw.piAi ?? {}) as Record<string, unknown>;
    const envPiAi = envRaw.piAi as Record<string, unknown>;
    if (env.PI_AI_PROVIDER !== undefined) yamlPiAi.provider = envPiAi.provider;
    if (env.PI_AI_MODEL !== undefined) yamlPiAi.model = envPiAi.model;
    if (env.PI_AI_REASONING_MODEL !== undefined) yamlPiAi.reasoningModel = envPiAi.reasoningModel;
    if (env.PI_AI_API_KEY !== undefined) yamlPiAi.apiKey = envPiAi.apiKey;
    if (env.PI_AI_BASE_URL !== undefined) yamlPiAi.baseUrl = envPiAi.baseUrl;
    raw.piAi = yamlPiAi;
  }

  // Feishu — field-level so e.g. FEISHU_APP_ID doesn't wipe other feishu YAML settings
  mergeEnvSection('feishu', [
    { env: env.FEISHU_ENABLED, field: 'enabled' },
    { env: env.FEISHU_APP_ID, field: 'appId' },
    { env: env.FEISHU_APP_SECRET, field: 'appSecret' },
    { env: env.FEISHU_BOT_NAME, field: 'botName' },
    { env: env.FEISHU_VERIFICATION_TOKEN, field: 'verificationToken' },
    { env: env.FEISHU_ENCRYPT_KEY, field: 'encryptKey' },
    { env: env.FEISHU_CONNECTION_MODE, field: 'wsEnabled' },
    { env: env.FEISHU_ALLOWED_USERS, field: 'allowedUsers' },
  ]);

  // Fallback models
  if (env.FALLBACK_MODELS !== undefined) {
    raw.fallbackModels = envRaw.fallbackModels;
  }

  // Provider keys: only auto-detect from env when YAML has no explicit provider_keys.
  // Once managed via WebUI (YAML), env auto-detection is disabled to prevent deleted entries from reappearing.
  if (
    envRaw.providerKeys &&
    Object.keys(envRaw.providerKeys as Record<string, unknown>).length > 0
  ) {
    if (raw.providerKeys === undefined) {
      raw.providerKeys = envRaw.providerKeys;
    }
  }

  // Default reasoning level
  if (env.DEFAULT_REASONING_LEVEL !== undefined) {
    raw.defaultReasoningLevel = envRaw.defaultReasoningLevel;
  }

  // Memory aux models
  if (env.MEMORY_AUX_MODEL !== undefined || env.MEMORY_AUX_FALLBACK_MODELS !== undefined) {
    raw.memoryAuxModels = envRaw.memoryAuxModels;
  }

  // Embedding — merge individual fields to avoid wiping YAML config
  if (
    env.EMBEDDING_API_KEY !== undefined ||
    env.EMBEDDING_BASE_URL !== undefined ||
    env.EMBEDDING_MODEL !== undefined ||
    env.EMBEDDING_DIMENSION !== undefined
  ) {
    const yamlEmb = (raw.embedding ?? {}) as Record<string, unknown>;
    const envEmb = envRaw.embedding as Record<string, unknown>;
    if (env.EMBEDDING_BASE_URL !== undefined) yamlEmb.baseUrl = envEmb.baseUrl;
    if (env.EMBEDDING_API_KEY !== undefined) yamlEmb.apiKey = envEmb.apiKey;
    if (env.EMBEDDING_MODEL !== undefined) yamlEmb.model = envEmb.model;
    if (env.EMBEDDING_DIMENSION !== undefined) yamlEmb.dimension = envEmb.dimension;
    if (env.EMBEDDING_MAX_INPUT_CHARS !== undefined) yamlEmb.maxInputChars = envEmb.maxInputChars;
    raw.embedding = yamlEmb;
  }

  // Judge kernel: JUDGE_MODE overrides modes.default (one-shot experiment knob).
  if (env.JUDGE_MODE !== undefined) {
    const yj = { ...((raw.judge as Record<string, unknown>) ?? {}) };
    const modes = { ...((yj.modes as Record<string, unknown>) ?? {}) };
    modes.default = env.JUDGE_MODE;
    yj.modes = modes;
    raw.judge = yj;
  }

  // Database
  if (env.DATABASE_PATH !== undefined) {
    raw.database = envRaw.database;
  }

  // Rate limit
  mergeEnvSection('rateLimit', [
    { env: env.RATE_LIMIT_WEBHOOK_MAX, field: 'webhookMaxRequests' },
    { env: env.RATE_LIMIT_WEBHOOK_WINDOW_MS, field: 'webhookWindowMs' },
  ]);

  // Tools (field-level)
  mergeEnvSection('tools', [
    { env: env.SHELL_ENABLED, field: 'shellEnabled' },
    { env: env.SHELL_COMMAND_TIMEOUT_MS, field: 'defaultTimeoutMs' },
    { env: env.SHELL_MAX_OUTPUT_CHARS, field: 'maxOutputLength' },
    { env: env.SYSTEM_PROMPT_CATALOGS, field: 'systemPromptCatalogs' },
    { env: env.SHELL_EXEC_MODE, field: 'shellExecMode' },
    { env: env.SHELL_ALLOWLIST, field: 'shellAllowlist' },
    { env: env.SHELL_APPROVAL_MODE, field: 'shellApprovalMode' },
    { env: env.SHELL_APPROVAL_WHITELIST, field: 'shellApprovalWhitelist' },
    { env: env.SHELL_APPROVAL_TIMEOUT_SEC, field: 'shellApprovalTimeoutSec' },
    { env: env.SHELL_APPROVAL_TIMEOUT_ACTION, field: 'shellApprovalTimeoutAction' },
    ...(env.FILE_READ_ALLOWED_ROOTS !== undefined || env.FILE_READ_DENIED_PATTERNS !== undefined
      ? [{ env: '1', field: 'fileRead' }]
      : []),
  ]);

  // Memory (field-level; nested groups merge as a unit when any of their vars is set)
  mergeEnvSection('memory', [
    { env: env.MEMORY_AUTO_RECALL, field: 'autoRecall' },
    { env: env.MEMORY_AUTO_RECALL_FREQUENCY, field: 'autoRecallFrequency' },
    { env: env.MEMORY_AUTO_CAPTURE, field: 'autoCapture' },
    { env: env.MEMORY_RECALL_TOP_K, field: 'recallTopK' },
    { env: env.MEMORY_RECALL_MIN_SCORE, field: 'recallMinScore' },
    { env: env.MEMORY_SUMMARIZE_INTERVAL, field: 'summarizeInterval' },
    { env: env.MEMORY_OUTPUT_LANGUAGE, field: 'outputLanguage' },
    { env: env.MEMORY_DECAY_HALF_LIFE_DAYS, field: 'decayHalfLifeDays' },
    { env: env.EMBEDDING_CACHE_MAX_ENTRIES, field: 'embeddingCacheMaxEntries' },
    ...(env.MEMORY_QUERY_PLANNER_ENABLED !== undefined ||
    env.MEMORY_QUERY_PLANNER_COMMONALITY !== undefined ||
    env.MEMORY_QUERY_PLANNER_SPEAKER_BOOST !== undefined ||
    env.MEMORY_QUERY_PLANNER_PER_SLOT_FLOOR !== undefined ||
    env.MEMORY_QUERY_PLANNER_MAX_ENTITIES !== undefined ||
    env.MEMORY_QUERY_PLANNER_LLM_ENABLED !== undefined
      ? [{ env: '1', field: 'queryPlanner' }]
      : []),
    ...(env.MEMORY_RECALL_PREFILTER_MULTIPLIER !== undefined ||
    env.MEMORY_RECALL_PREFILTER_MIN !== undefined ||
    env.MEMORY_RECALL_MERGE_CANDIDATE_MULTIPLIER !== undefined ||
    env.MEMORY_RECALL_MAX_CHARS_PER_MEMORY !== undefined ||
    env.MEMORY_RECALL_MAX_TOTAL_RECALL_CHARS !== undefined ||
    env.MEMORY_RECALL_CROSS_SESSION_WEIGHT !== undefined
      ? [{ env: '1', field: 'recall' }]
      : []),
    ...(env.MEMORY_EXPANSION_ENABLED !== undefined ||
    env.MEMORY_EXPANSION_MIN_QUERY_LENGTH !== undefined ||
    env.MEMORY_EXPANSION_MIN_SCORE_TRIGGER !== undefined ||
    env.MEMORY_EXPANSION_MAX_VARIANTS !== undefined
      ? [{ env: '1', field: 'expansion' }]
      : []),
    ...(env.MEMORY_HYGIENE_ENABLED !== undefined || env.MEMORY_HYGIENE_RETENTION_DAYS !== undefined
      ? [{ env: '1', field: 'hygiene' }]
      : []),
    ...(env.EMBEDDING_CB_FAILURE_THRESHOLD !== undefined ||
    env.EMBEDDING_CB_COOLDOWN_SEC !== undefined
      ? [{ env: '1', field: 'embeddingCircuitBreaker' }]
      : []),
    ...(env.OFFLOADING_ENABLED !== undefined ||
    env.OFFLOADING_MAX_REFS_IN_CONTEXT !== undefined ||
    env.OFFLOADING_PRESERVE_IN_MESSAGES !== undefined ||
    env.OFFLOADING_REF_DIR !== undefined ||
    env.OFFLOADING_RETENTION_DAYS !== undefined
      ? [{ env: '1', field: 'offloading' }]
      : []),
    ...(env.PERSONA_ENABLED !== undefined ||
    env.PERSONA_DISTILL_THRESHOLD !== undefined ||
    env.PERSONA_MIN_DISTILL_INTERVAL_HOURS !== undefined
      ? [{ env: '1', field: 'persona' }]
      : []),
    ...(env.MERMAID_CANVAS_ENABLED !== undefined ||
    env.MERMAID_CANVAS_INJECT_FORMAT !== undefined ||
    env.MERMAID_CANVAS_PHASE_TAGGING !== undefined ||
    env.MERMAID_CANVAS_MAX_NODES !== undefined
      ? [{ env: '1', field: 'mermaidCanvas' }]
      : []),
    ...(env.SCENE_CLUSTERING_ENABLED !== undefined ||
    env.SCENE_CLUSTERING_WINDOW_DAYS !== undefined ||
    env.SCENE_CLUSTERING_MIN_MEMORIES !== undefined
      ? [{ env: '1', field: 'sceneClustering' }]
      : []),
  ]);

  // Cron
  mergeEnvSection('cron', [
    { env: env.CRON_ENABLED, field: 'enabled' },
    { env: env.CRON_TICK_INTERVAL_MS, field: 'tickIntervalMs' },
    { env: env.CRON_DATA_DIR, field: 'dataDir' },
    { env: env.CRON_EXECUTION_TIMEOUT_MS, field: 'executionTimeoutMs' },
  ]);

  // Web search
  mergeEnvSection('webSearch', [
    { env: env.WEB_SEARCH_PROVIDER, field: 'providerOrder' },
    { env: env.WEB_SEARCH_TAVILY_API_KEY, field: 'tavilyApiKey' },
    { env: env.WEB_SEARCH_EXA_API_KEY, field: 'exaApiKey' },
    { env: env.WEB_SEARCH_BAIDU_API_KEY, field: 'baiduApiKey' },
    { env: env.WEB_SEARCH_ANYSEARCH_API_KEY, field: 'anysearchApiKey' },
    { env: env.WEB_SEARCH_TIMEOUT_MS, field: 'searchTimeoutMs' },
    { env: env.WEB_SEARCH_MAX_RESULTS, field: 'maxResults' },
  ]);

  // Channels — field-level merges. Channel-level "enabling" flags and tokens:
  // token-only env vars are for ${VAR} interpolation in config.yaml, not overrides.
  mergeEnvSection('telegram', [
    { env: env.TELEGRAM_ENABLED ?? env.TELEGRAM_MODE ?? env.TELEGRAM_PROXY_URL, field: 'enabled' },
    ...(env.TELEGRAM_BOT_TOKEN === undefined ? [] : [{ env: '1', field: 'botToken' }]),
    { env: env.TELEGRAM_BOT_NAME, field: 'botName' },
    { env: env.TELEGRAM_MODE, field: 'mode' },
    { env: env.TELEGRAM_WEBHOOK_URL, field: 'webhookUrl' },
    { env: env.TELEGRAM_WEBHOOK_PORT, field: 'webhookPort' },
    { env: env.TELEGRAM_WEBHOOK_SECRET, field: 'webhookSecret' },
    { env: env.TELEGRAM_ALLOWED_USERS, field: 'allowedUsers' },
    { env: env.TELEGRAM_ALLOWED_GROUPS, field: 'allowedGroups' },
    { env: env.TELEGRAM_PROXY_URL, field: 'proxyUrl' },
    { env: env.TELEGRAM_STREAM_MODE, field: 'streamMode' },
    { env: env.TELEGRAM_TEXT_LIMIT, field: 'textLimit' },
    { env: env.TELEGRAM_STREAM_INTERVAL, field: 'streamIntervalMs' },
  ]);
  mergeEnvSection('wechat', [
    { env: env.WECHAT_ENABLED, field: 'enabled' },
    ...(env.WECHAT_BOT_TOKEN === undefined ? [] : [{ env: '1', field: 'botToken' }]),
    { env: env.WECHAT_API_BASE, field: 'apiBase' },
    { env: env.WECHAT_CURSOR_DIR, field: 'cursorDir' },
    { env: env.WECHAT_TEXT_LIMIT, field: 'textLimit' },
    { env: env.WECHAT_AES_KEY, field: 'aesKey' },
    { env: env.WECHAT_ALLOWED_USERS, field: 'allowedUsers' },
  ]);
  mergeEnvSection('qq', [
    { env: env.QQ_ENABLED ?? env.QQ_APP_ID, field: 'enabled' },
    ...(env.QQ_APP_ID === undefined ? [] : [{ env: '1', field: 'appId' }]),
    ...(env.QQ_CLIENT_SECRET === undefined ? [] : [{ env: '1', field: 'clientSecret' }]),
    { env: env.QQ_SANDBOX, field: 'sandbox' },
    { env: env.QQ_ALLOWED_USERS, field: 'allowedUsers' },
    { env: env.QQ_ALLOWED_GROUPS, field: 'allowedGroups' },
    { env: env.QQ_TEXT_LIMIT, field: 'textLimit' },
  ]);

  // Extensions
  if (env.EXTENSIONS_DIRECTORY !== undefined) {
    raw.extensions = envRaw.extensions;
  }

  // Misc
  if (env.LOG_LEVEL !== undefined) {
    (raw.logging as Record<string, unknown>).level = (
      envRaw.logging as Record<string, unknown>
    ).level;
  }
  if (env.UI_LANGUAGE !== undefined) {
    // ui_language is the ONE exception to "env overrides YAML": the env var only
    // fills the default when config.yaml does not set it explicitly. The WebUI
    // language sync writes ui_language into config.yaml at runtime; if .env
    // could override that, every language switch would be silently undone on
    // deployments that keep UI_LANGUAGE in their environment (Termux/desktop).
    const yamlSetsUiLanguage =
      yamlRoot != null && Object.prototype.hasOwnProperty.call(yamlRoot, 'ui_language');
    if (!yamlSetsUiLanguage) {
      raw.uiLanguage = envRaw.uiLanguage;
    }
  }
  if (env.EXPAND_WORK_TRACE !== undefined) {
    raw.expandWorkTrace = envRaw.expandWorkTrace;
  }
  if (
    env.FOOTER_SHOW_AGENT_NAME !== undefined ||
    env.FOOTER_SHOW_MODEL !== undefined ||
    env.FOOTER_SHOW_COMPLETED !== undefined ||
    env.FOOTER_SHOW_ELAPSED !== undefined ||
    env.FOOTER_SHOW_USAGE !== undefined ||
    env.FOOTER_SHOW_CACHE_HIT_RATE !== undefined ||
    env.FOOTER_SHOW_REASONING !== undefined
  ) {
    raw.footer = envRaw.footer;
  }

  // Performance — merge if any performance env var is explicitly set
  if (
    env.PERFORMANCE_EMBEDDING_API_CONCURRENCY !== undefined ||
    env.PERFORMANCE_LLM_API_CONCURRENCY !== undefined ||
    env.PERFORMANCE_DB_QUERY_CONCURRENCY !== undefined
  ) {
    raw.performance = envRaw.performance;
  }
}
/**
 * Load and validate configuration.
 *
 * Priority: process.env > config.yaml > defaults
 *
 * 1. If config.yaml exists, it's the base config.
 * 2. Environment variables override config.yaml values — EXCEPT ui_language,
 *    where an explicit YAML value wins and the env var only supplies a default
 *    (the WebUI language sync writes it at runtime; see applyEnvOverrides).
 * 3. If config.yaml doesn't exist, falls back to environment variables (backward compat).
 *
 * Result is cached — subsequent calls return the same instance.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  configPath?: string,
): AppConfig {
  if (cachedConfig) return cachedConfig;

  // Guard against concurrent loads after resetConfig().
  // Since loadConfig() is synchronous (no await points), the only way this
  // could fire is if resetConfig() + loadConfig() were called from within
  // loadConfig itself (e.g. recursive loadYamlFile → resetConfig → loadConfig).
  // Still, the explicit guard makes the invariant clear.
  if (loadInProgress) {
    throw new ConfigError('Config load already in progress — recursive loadConfig() call detected');
  }
  loadInProgress = true;
  try {
    // Determine YAML config path: explicit arg > env > process.env > default
    // Empty string explicitly disables YAML config loading.
    const yamlPath = configPath ?? env.CONFIG_FILE ?? process.env.CONFIG_FILE ?? './config.yaml';
    const yamlConfig = yamlPath ? loadYamlFile(yamlPath, env) : null;

    let raw: Record<string, unknown>;

    if (yamlConfig) {
      raw = yamlToAppConfigRaw(yamlConfig);
      applyEnvOverrides(raw, env, yamlConfig);
    } else {
      raw = buildRawFromEnv(env);
    }

    const result = configWithBotInvariantsSchema.safeParse(raw);
    if (!result.success) {
      const errors = result.error.issues
        .map((i) => `  ${i.path.join('.')}: ${i.message}`)
        .join('\n');
      throw new ConfigError(`Configuration validation failed:\n${errors}`);
    }

    // Resolve Auto → concrete language based on uiLanguage
    if (result.data.memory.outputLanguage === 'Auto') {
      result.data.memory.outputLanguage = resolveAutoOutputLanguage(result.data.uiLanguage);
    }

    cachedConfig = result.data;
    return cachedConfig;
  } finally {
    loadInProgress = false;
  }
}

/**
 * Reset cached config (for testing and hot reload).
 */
export function resetConfig(): void {
  cachedConfig = null;
}

// ─── Hot reload ───

export type ConfigReloadFn = (newConfig: AppConfig) => void | Promise<void>;

let configWatcher: FSWatcher | null = null;
let reloadTimer: ReturnType<typeof setTimeout> | undefined;
let _watcherLogger: { error: (...args: any[]) => void } | undefined;

export function setWatcherLogger(logger: { error: (...args: any[]) => void }): void {
  _watcherLogger = logger;
}

/**
 * Watch config.yaml for changes and invoke `onReload` with the new config.
 * Debounces by 500ms to avoid double-fires from editors doing atomic-save.
 */
export function startConfigWatcher(configPath: string, onReload: ConfigReloadFn): void {
  if (configWatcher) return;
  if (!configPath || !existsSync(configPath)) return;

  configWatcher = watch(configPath, (_eventType) => {
    // Debounce: editors may trigger multiple events per save
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      try {
        resetConfig();
        const newConfig = loadConfig(process.env, configPath);
        void onReload(newConfig);
      } catch (err: unknown) {
        // Log but don't crash — keep running with old config
        const msg = err instanceof Error ? err.message : String(err);
        _watcherLogger?.error('[config-watcher] Failed to reload config:', msg);
      }
    }, 500);
  });

  configWatcher.on('error', (err: unknown) => {
    // The reload try/catch above handles invalid config; this handles the
    // underlying watcher handle. On Windows an atomic save/delete can fail the
    // directory watch with EPERM; without an 'error' listener that becomes an
    // uncaught exception and fails the process. Drop the dead handle so a later
    // startConfigWatcher() call can re-arm it.
    const msg = err instanceof Error ? err.message : String(err);
    _watcherLogger?.error('[config-watcher] Watcher error:', msg);
    if (configWatcher) {
      configWatcher.close();
      configWatcher = null;
    }
  });

  reloadTimer?.unref();
}

/**
 * Stop the config file watcher.
 */
export function stopConfigWatcher(): void {
  if (configWatcher) {
    configWatcher.close();
    configWatcher = null;
  }
  if (reloadTimer) {
    clearTimeout(reloadTimer);
    reloadTimer = undefined;
  }
}

// ─── .env hot reload ───

let envWatcher: FSWatcher | null = null;
let envReloadTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Watch .env for changes and invoke `onReload` with the new config.
 * Re-reads .env into process.env before reloading, so API keys and other
 * env-only settings take effect without a restart.
 */
export function startEnvWatcher(
  envPath: string,
  configPath: string,
  onReload: ConfigReloadFn,
): void {
  if (envWatcher) return;
  if (!envPath || !existsSync(envPath)) return;

  envWatcher = watch(envPath, (_eventType) => {
    if (envReloadTimer) clearTimeout(envReloadTimer);
    envReloadTimer = setTimeout(() => {
      try {
        // Re-read .env into process.env, overriding existing values
        dotenvConfig({ path: envPath, override: true });
        resetConfig();
        const newConfig = loadConfig(process.env, configPath);
        void onReload(newConfig);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        _watcherLogger?.error('[env-watcher] Failed to reload config:', msg);
      }
    }, 500);
  });

  envWatcher.on('error', (err: unknown) => {
    // Same Windows atomic-replace/delete watcher failure as the config watcher.
    const msg = err instanceof Error ? err.message : String(err);
    _watcherLogger?.error('[env-watcher] Watcher error:', msg);
    if (envWatcher) {
      envWatcher.close();
      envWatcher = null;
    }
  });

  envReloadTimer?.unref();
}

/**
 * Stop the .env file watcher.
 */
export function stopEnvWatcher(): void {
  if (envWatcher) {
    envWatcher.close();
    envWatcher = null;
  }
  if (envReloadTimer) {
    clearTimeout(envReloadTimer);
    envReloadTimer = undefined;
  }
}
