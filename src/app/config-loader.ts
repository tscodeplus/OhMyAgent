import { readFileSync, existsSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type { CustomProviderConfig, CustomModelConfig, ToolProfileId } from './types.js';
import type { McpSectionConfig } from '../mcp/types.js';
import { normaliseMcpSection } from '../mcp/config.js';
import { SESSION_ROWS_DEFAULT } from '../notes/output-budget.js';
import type { AgentConfig } from '../agent/config-types.js';

// ─── Env interpolation ───

const ENV_INTERP_RE = /\$\{(\w+)\}/g;

type EnvMap = Record<string, string | undefined>;

/**
 * Recursively replace ${VAR_NAME} placeholders in strings.
 * Looks up values from `env` first, then falls back to process.env.
 *
 * Exported so a caller that holds *raw* config values — e.g. the MCP dry
 * connect (`POST /api/mcp/test`) — resolves them exactly the way the loader
 * would, instead of sending the literal `${VAR}` to a live server.
 */
export function interpolateEnv(obj: unknown, env?: EnvMap): unknown {
  if (typeof obj === 'string') {
    return obj.replace(
      ENV_INTERP_RE,
      (_match, name: string) => env?.[name] ?? process.env[name] ?? '',
    );
  }
  if (Array.isArray(obj)) return obj.map((v) => interpolateEnv(v, env));
  if (obj && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      result[key] = interpolateEnv(value, env);
    }
    return result;
  }
  return obj;
}

// ─── YAML load ───

type YamlNode = Record<string, any> | undefined;

export function loadYamlFile(path: string, env?: EnvMap): Record<string, any> | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, 'utf-8');
  const parsed = parseYaml(raw);
  return interpolateEnv(parsed, env) as Record<string, unknown>;
}

// ─── Helpers ───

function parseModelRef(ref: string): { provider: string; model: string } {
  const idx = ref.indexOf('/');
  if (idx === -1) {
    throw new Error(`Invalid model reference format: "${ref}". Expected "provider/model-id".`);
  }
  return { provider: ref.slice(0, idx), model: ref.slice(idx + 1) };
}

// ─── Strict scalar coercion (fail-fast) ───
//
// A config typo must surface as a startup error, not silently become a
// default (previously `port: 91O1` quietly became the default port and
// `show_reasoning: "false"` quietly became `true`). Rules:
//
//   - missing (undefined/null)  → default (normal absence)
//   - correct scalar type       → used as-is
//   - numeric string for num()  → accepted (env interpolation ${VAR} always
//                                 yields strings)
//   - anything else             → recorded as an issue; yamlToAppConfigRaw
//                                 throws an aggregate error listing every
//                                 offending key at the end of the pass

interface ConfigIssue {
  key: string;
  message: string;
}

const configIssues: ConfigIssue[] = [];

function describeValue(val: unknown): string {
  const t = val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val;
  let rendered: string;
  try {
    rendered = JSON.stringify(val) ?? String(val);
  } catch {
    rendered = String(val);
  }
  if (rendered.length > 60) rendered = rendered.slice(0, 57) + '...';
  return `${t} ${rendered}`;
}

function recordIssue(key: string, expected: string, val: unknown): void {
  configIssues.push({
    key: key || '(unlabeled config key)',
    message: `expected ${expected}, got ${describeValue(val)}`,
  });
}

/**
 * Local node variable → config.yaml path, so error messages point at the key
 * the user actually wrote instead of an internal identifier (vbCfg.enabled →
 * vision_bridge.enabled). Variables not listed here fall through as-is.
 */
const nodeVarToYamlKey: Record<string, string> = {
  root: '',
  channels: 'channels',
  provider: 'provider',
  feishu: 'channels.feishu',
  telegram: 'channels.telegram',
  wechat: 'channels.wechat',
  qq: 'channels.qq',
  toolsCfg: 'tools',
  shellCfg: 'tools.shell',
  fileReadCfg: 'tools.file_read',
  memCfg: 'memory',
  vbCfg: 'vision_bridge',
  wsCfg: 'web_search',
  rlCfg: 'rate_limit',
  cronCfg: 'cron',
  embCfg: 'embedding',
  dbCfg: 'database',
  extCfg: 'extensions',
  memAuxCfg: 'memory_aux_models',
  cuCfg: 'computer_use',
  mcpCfg: 'mcp',
  jgCfg: 'judge',
  csCfg: 'conversation_search',
};

function yamlKeyFromLabel(label: string): string {
  return label
    .split('??')
    .map((part) => {
      const segs = part.trim().split(/\?\?\.|\./);
      const mapped = nodeVarToYamlKey[segs[0]];
      if (mapped === undefined) return part.trim();
      return [mapped, ...segs.slice(1)].filter(Boolean).join('.');
    })
    .filter(Boolean)
    .join(' | ');
}

function str(val: unknown, defaultVal: string, key = ''): string {
  if (val === undefined || val === null) return defaultVal;
  if (typeof val === 'string') return val;
  // number/boolean → string is a benign YAML type slip (`app_id: 12345`)
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  recordIssue(key, 'a string', val);
  return defaultVal;
}

function num(val: unknown, defaultVal: number, key = ''): number {
  if (val === undefined || val === null) return defaultVal;
  if (typeof val === 'number') return val;
  if (typeof val === 'string' && val.trim() !== '' && !isNaN(Number(val))) return Number(val);
  recordIssue(key, 'a number', val);
  return defaultVal;
}

function strList(val: unknown, defaultVal: string, key = ''): string[] {
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (val === undefined || val === null) {
    return defaultVal
      ? defaultVal
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  }
  if (typeof val === 'string') {
    return val
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  recordIssue(key, 'a string or list of strings', val);
  return defaultVal
    ? defaultVal
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
}

/**
 * Strict boolean for YAML values. Unlike shared/env.ts envBool (which is
 * lenient because env vars are always strings), an unrecognized YAML value
 * here is a typo — e.g. `enabled: "yes"` previously fell back to the default
 * silently, which could be the opposite of what was written.
 */
function yamlBool(val: unknown, defaultVal: boolean, key = ''): boolean {
  if (val === undefined || val === null) return defaultVal;
  if (typeof val === 'boolean') return val;
  if (val === 'true' || val === '1') return true;
  if (val === 'false' || val === '0') return false;
  recordIssue(key, 'a boolean', val);
  return defaultVal;
}

// ─── Declarative leaf mappings ───
//
// The two mappers in this file are inverses written by hand, one field at a
// time, in two different styles (a giant object literal forward, a switch with
// nested merges backward). Adding one config option therefore means editing
// four places, and forgetting one is silent: the value is accepted and then
// replaced by the schema default.
//
// A leaf listed in CONFIG_LEAVES is mapped in both directions by the loops
// below: `yaml` is the canonical YAML path (snake_case, what a hand-edited file
// and the WebUI writer both use) and `js` is the AppConfig path. `read` lists
// extra YAML spellings accepted on read (camelCase saves from older WebUI
// versions, legacy keys) in the exact priority order the old hand-written code
// used -- the order differed per field, so it cannot be a global convention.
// Structural cases -- a section that only exists when enabled, a value derived
// from two others, array-of-model providers -- cannot be a path pair and stay
// hand-written.

interface ConfigLeafBase {
  /** Canonical YAML path, e.g. 'channels.feishu.app_id'. */
  yaml: string;
  /** AppConfig path, e.g. 'feishu.appId'. */
  js: string;
  /**
   * Every YAML spelling accepted on read, highest priority first. Defaults to
   * `[yaml]`; include `yaml` itself when adding legacy spellings.
   */
  read?: string[];
  /** Skip the JS key when the YAML value is falsy (the `x ? ... : undefined` idiom). */
  omitWhenFalsy?: boolean;
  /** Error label. Defaults to the YAML path, the key the user actually wrote. */
  label?: string;
}

/**
 * `kind` and `fallback` are one union so a wrong default type (a boolean on a
 * string leaf) is a compile error instead of a cast that lies at runtime.
 */
type ConfigLeaf =
  | (ConfigLeafBase & { kind: 'string'; fallback?: string })
  | (ConfigLeafBase & { kind: 'number'; fallback?: number })
  | (ConfigLeafBase & { kind: 'boolean'; fallback?: boolean })
  | (ConfigLeafBase & { kind: 'stringList'; fallback?: string });

/** Read a dotted path, treating null like a missing key (the old `??` chains). */
function readPath(root: unknown, path: string): unknown {
  let node: unknown = root;
  for (const part of path.split('.')) {
    if (node == null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node ?? undefined;
}

/** Whether a dotted path exists, even when its value is undefined. */
function hasPath(root: unknown, path: string): boolean {
  let node: unknown = root;
  for (const part of path.split('.')) {
    if (node == null || typeof node !== 'object' || !(part in node)) return false;
    node = (node as Record<string, unknown>)[part];
  }
  return true;
}

/** Write a dotted path, creating objects on the way. */
function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let node = target;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (next == null || typeof next !== 'object') node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts[parts.length - 1]!] = value;
}

/**
 * Write a dotted path while keeping everything the current YAML already has.
 *
 * The reverse mapper is a partial update: it receives only the changed JS keys
 * but must not drop unrelated YAML keys (a save from the WebUI wrote one
 * section). Each level is merged -- existing YAML first, then anything already
 * written into `target` by an earlier case -- so a later leaf never erases an
 * earlier one.
 */
function mergePath(
  target: Record<string, unknown>,
  path: string,
  value: unknown,
  existing?: Record<string, unknown>,
): void {
  const parts = path.split('.');
  let node = target;
  let source: unknown = existing;
  for (const part of parts.slice(0, -1)) {
    const src =
      source != null && typeof source === 'object'
        ? (source as Record<string, unknown>)[part]
        : undefined;
    const written = node[part];
    const merged = {
      ...(src != null && typeof src === 'object' ? src : {}),
      ...(written != null && typeof written === 'object' ? written : {}),
    };
    node[part] = merged;
    node = merged;
    source = src;
  }
  node[parts[parts.length - 1]!] = value;
}

/** The first spelling present in the YAML, in the leaf's declared order. */
function readLeaf(root: Record<string, unknown>, leaf: ConfigLeaf): unknown {
  for (const path of leaf.read ?? [leaf.yaml]) {
    const value = readPath(root, path);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Coerce one YAML value exactly like the hand-written call it replaced. */
function coerceLeaf(leaf: ConfigLeaf, value: unknown): unknown {
  // The YAML path by default: it is the key the user actually wrote, and the
  // error printer passes it through `yamlKeyFromLabel` untouched.
  const label = leaf.label ?? leaf.yaml;
  switch (leaf.kind) {
    case 'string':
      return str(value, leaf.fallback ?? '', label);
    case 'number':
      return num(value, leaf.fallback ?? 0, label);
    case 'boolean':
      return yamlBool(value, leaf.fallback ?? false, label);
    case 'stringList':
      return strList(value, leaf.fallback ?? '', label);
  }
}

/** Forward half: write every table leaf into the raw AppConfig shape. */
function applyConfigLeaves(root: Record<string, unknown>, raw: Record<string, unknown>): void {
  for (const leaf of CONFIG_LEAVES) {
    // The two conventions coexist while the migration is in progress. A leaf
    // that is already in the raw object means the hand-written mapper still
    // sets it: the two definitions would drift silently, so fail loudly and
    // make the author delete the old line.
    if (hasPath(raw, leaf.js)) {
      throw new Error(
        `config-loader: '${leaf.js}' is mapped twice (hand-written and CONFIG_LEAVES)`,
      );
    }
    const value = readLeaf(root, leaf);
    if (leaf.omitWhenFalsy && !value) continue;
    setPath(raw, leaf.js, coerceLeaf(leaf, value));
  }
}

/** Reverse half: write every defined JS leaf back to its YAML path. */
function writeConfigLeaves(
  jsConfig: Record<string, unknown>,
  yaml: Record<string, unknown>,
  existingYaml: Record<string, unknown>,
): void {
  for (const leaf of CONFIG_LEAVES) {
    const value = readPath(jsConfig, leaf.js);
    if (value === undefined) continue;
    mergePath(yaml, leaf.yaml, value, existingYaml);
  }
}

/**
 * The leaves both mappers share. Grouped by section; a field with a condition,
 * a derived value or a custom shape stays in the hand-written code instead.
 */
const CONFIG_LEAVES: readonly ConfigLeaf[] = [
  // ── Top level ──
  { yaml: 'log_level', js: 'logging.level', kind: 'string', fallback: 'info' },
  { yaml: 'ui_language', js: 'uiLanguage', kind: 'string', fallback: 'en' },
  { yaml: 'show_reasoning', js: 'showReasoning', kind: 'boolean', fallback: true },
  { yaml: 'expand_work_trace', js: 'expandWorkTrace', kind: 'boolean', fallback: true },
  { yaml: 'fallback_models', js: 'fallbackModels', kind: 'stringList', fallback: '' },
  {
    yaml: 'default_reasoning_level',
    js: 'defaultReasoningLevel',
    kind: 'string',
    fallback: 'high',
  },

  // ── embedding ──
  { yaml: 'embedding.base_url', js: 'embedding.baseUrl', kind: 'string', fallback: '' },
  { yaml: 'embedding.api_key', js: 'embedding.apiKey', kind: 'string', fallback: '' },
  { yaml: 'embedding.model', js: 'embedding.model', kind: 'string', fallback: '' },
  { yaml: 'embedding.dimension', js: 'embedding.dimension', kind: 'number', fallback: 0 },
  {
    yaml: 'embedding.max_input_chars',
    js: 'embedding.maxInputChars',
    kind: 'number',
    fallback: 8000,
  },

  // ── database / rate_limit / extensions ──
  {
    yaml: 'database.path',
    js: 'database.path',
    kind: 'string',
    fallback: '~/.ohmyagent/data/app.db',
  },
  {
    yaml: 'rate_limit.webhook_max',
    js: 'rateLimit.webhookMaxRequests',
    kind: 'number',
    fallback: 100,
  },
  {
    yaml: 'rate_limit.webhook_window_ms',
    js: 'rateLimit.webhookWindowMs',
    kind: 'number',
    fallback: 60000,
  },
  {
    yaml: 'extensions.directory',
    js: 'extensions.directory',
    kind: 'string',
    fallback: 'extensions',
  },

  // ── cron ──
  { yaml: 'cron.enabled', js: 'cron.enabled', kind: 'boolean', fallback: true },
  { yaml: 'cron.tick_interval_ms', js: 'cron.tickIntervalMs', kind: 'number', fallback: 30000 },
  { yaml: 'cron.data_dir', js: 'cron.dataDir', kind: 'string', fallback: './cron' },
  {
    yaml: 'cron.execution_timeout_ms',
    js: 'cron.executionTimeoutMs',
    kind: 'number',
    fallback: 600_000,
  },
  { yaml: 'cron.max_concurrency', js: 'cron.maxConcurrency', kind: 'number', fallback: 4 },

  // ── footer ──
  { yaml: 'footer.show_agent_name', js: 'footer.showAgentName', kind: 'boolean', fallback: true },
  { yaml: 'footer.show_model', js: 'footer.showModel', kind: 'boolean', fallback: true },
  { yaml: 'footer.show_completed', js: 'footer.showCompleted', kind: 'boolean', fallback: false },
  { yaml: 'footer.show_elapsed', js: 'footer.showElapsed', kind: 'boolean', fallback: true },
  { yaml: 'footer.show_usage', js: 'footer.showUsage', kind: 'boolean', fallback: false },
  {
    yaml: 'footer.show_cache_hit_rate',
    js: 'footer.showCacheHitRate',
    kind: 'boolean',
    fallback: false,
  },
  { yaml: 'footer.show_reasoning', js: 'footer.showReasoning', kind: 'boolean', fallback: false },

  // ── tools.file_read ──
  {
    yaml: 'tools.file_read.allowed_roots',
    js: 'tools.fileRead.allowedRoots',
    kind: 'stringList',
    fallback: '',
  },
  {
    yaml: 'tools.file_read.denied_patterns',
    js: 'tools.fileRead.deniedPatterns',
    kind: 'stringList',
    fallback: '.env,*.pem,/etc/passwd,*/.ssh/*',
  },

  // ── tools.shell (scalars; enabled has a legacy sibling key) ──
  {
    yaml: 'tools.shell.enabled',
    read: ['tools.shell.enabled', 'tools.shell_enabled'],
    js: 'tools.shellEnabled',
    kind: 'boolean',
    fallback: true,
  },
  {
    yaml: 'tools.shell.command_timeout_ms',
    js: 'tools.defaultTimeoutMs',
    kind: 'number',
    fallback: 60000,
  },
  {
    yaml: 'tools.shell.max_output_chars',
    js: 'tools.maxOutputLength',
    kind: 'number',
    fallback: 12000,
  },
  {
    yaml: 'tools.shell.exec_mode',
    js: 'tools.shellExecMode',
    kind: 'string',
    fallback: 'balanced',
  },
  {
    yaml: 'tools.shell.allowlist',
    js: 'tools.shellAllowlist',
    kind: 'stringList',
    fallback: '',
  },
  {
    yaml: 'tools.shell.approval_mode',
    js: 'tools.shellApprovalMode',
    kind: 'string',
    fallback: 'balanced',
  },
  {
    yaml: 'tools.shell.approval_whitelist',
    js: 'tools.shellApprovalWhitelist',
    kind: 'stringList',
    fallback: 'date,ls,pwd,whoami,uname,echo,cat,head,tail,wc,grep,find,which,env,printenv',
  },
  {
    yaml: 'tools.shell.approval_timeout_sec',
    read: ['tools.shellApprovalTimeoutSec', 'tools.shell.approval_timeout_sec'],
    js: 'tools.shellApprovalTimeoutSec',
    kind: 'number',
    fallback: 600,
  },
  {
    yaml: 'tools.shell.approval_timeout_action',
    js: 'tools.shellApprovalTimeoutAction',
    kind: 'string',
    fallback: 'deny',
  },

  // ── web_search ──
  {
    yaml: 'web_search.provider_order',
    js: 'webSearch.providerOrder',
    kind: 'stringList',
    fallback: 'anysearch, tavily, exa, baidu',
  },
  {
    yaml: 'web_search.tavily_api_key',
    js: 'webSearch.tavilyApiKey',
    kind: 'string',
    omitWhenFalsy: true,
  },
  {
    yaml: 'web_search.exa_api_key',
    js: 'webSearch.exaApiKey',
    kind: 'string',
    omitWhenFalsy: true,
  },
  {
    yaml: 'web_search.baidu_api_key',
    js: 'webSearch.baiduApiKey',
    kind: 'string',
    omitWhenFalsy: true,
  },
  {
    yaml: 'web_search.anysearch_api_key',
    js: 'webSearch.anysearchApiKey',
    kind: 'string',
    omitWhenFalsy: true,
  },
  {
    yaml: 'web_search.timeout_ms',
    js: 'webSearch.searchTimeoutMs',
    kind: 'number',
    fallback: 30000,
  },
  { yaml: 'web_search.max_results', js: 'webSearch.maxResults', kind: 'number', fallback: 5 },

  // ── memory (top-level scalars; nested sections stay in buildMemorySection) ──
  { yaml: 'memory.auto_recall', js: 'memory.autoRecall', kind: 'boolean', fallback: false },
  {
    yaml: 'memory.auto_recall_frequency',
    js: 'memory.autoRecallFrequency',
    kind: 'string',
    fallback: 'first',
  },
  { yaml: 'memory.auto_capture', js: 'memory.autoCapture', kind: 'boolean', fallback: false },
  { yaml: 'memory.recall_top_k', js: 'memory.recallTopK', kind: 'number', fallback: 3 },
  { yaml: 'memory.recall_min_score', js: 'memory.recallMinScore', kind: 'number', fallback: 0.01 },
  {
    yaml: 'memory.capture.durable_only',
    js: 'memory.capture.durable_only',
    kind: 'boolean',
    fallback: true,
  },
  {
    yaml: 'memory.summarize_interval',
    js: 'memory.summarizeInterval',
    kind: 'number',
    fallback: 20,
  },
  {
    yaml: 'memory.output_language',
    js: 'memory.outputLanguage',
    kind: 'string',
    fallback: 'Auto',
  },
  {
    yaml: 'memory.decay_half_life_days',
    js: 'memory.decayHalfLifeDays',
    kind: 'number',
    fallback: 30,
  },
  {
    yaml: 'memory.embedding_cache_max_entries',
    js: 'memory.embeddingCacheMaxEntries',
    kind: 'number',
    fallback: 10000,
  },
  {
    yaml: 'memory.query_embedding_timeout_ms',
    js: 'memory.queryEmbeddingTimeoutMs',
    kind: 'number',
    fallback: 10_000,
  },
];

/** Top-level AppConfig keys the table owns; the reverse default branch skips them. */
const TABLE_TOP_KEYS = new Set(CONFIG_LEAVES.map((leaf) => leaf.js.split('.')[0]!));

// ─── YAML → AppConfig raw object ───

// ── Section builders (extracted from yamlToAppConfigRaw) ──

function buildMemorySection(memCfg: YamlNode): Record<string, unknown> {
  const hygieneCfg = memCfg?.hygiene as YamlNode;
  const cbCfg = memCfg?.embedding_circuit_breaker as YamlNode;
  const offloadCfg = memCfg?.offloading as YamlNode;
  const mermaidCfg = memCfg?.mermaid_canvas as YamlNode;
  const personaCfg = memCfg?.persona as YamlNode;
  const sceneCfg = memCfg?.scene_clustering as YamlNode;
  const provenanceBackfillCfg = memCfg?.provenance_backfill as YamlNode;
  const compressCfg = memCfg?.auto_compress as YamlNode;
  const compressModelCfg = compressCfg?.model as YamlNode;

  return {
    queryPlanner: {
      enabled: yamlBool(memCfg?.query_planner?.enabled, true, 'memCfg?.query_planner?.enabled'),
      commonalityCoverage: yamlBool(
        memCfg?.query_planner?.commonality_coverage,
        true,
        'memCfg?.query_planner?.commonality_coverage',
      ),
      speakerBoost: num(
        memCfg?.query_planner?.speaker_boost,
        0.05,
        'memCfg?.query_planner?.speaker_boost',
      ),
      perSlotFloor: num(
        memCfg?.query_planner?.per_slot_floor,
        2,
        'memCfg?.query_planner?.per_slot_floor',
      ),
      maxEntities: num(
        memCfg?.query_planner?.max_entities,
        4,
        'memCfg?.query_planner?.max_entities',
      ),
      llm: {
        enabled: yamlBool(
          memCfg?.query_planner?.llm?.enabled,
          false,
          'memCfg?.query_planner?.llm?.enabled',
        ),
      },
    },
    recall: {
      prefilterMultiplier: num(
        memCfg?.recall?.prefilter_multiplier,
        5,
        'memCfg?.recall?.prefilter_multiplier',
      ),
      prefilterMin: num(memCfg?.recall?.prefilter_min, 20, 'memCfg?.recall?.prefilter_min'),
      mergeCandidateMultiplier: num(
        memCfg?.recall?.merge_candidate_multiplier,
        3,
        'memCfg?.recall?.merge_candidate_multiplier',
      ),
      // The memory lane's own char budget (plan §8 S5) and the cross-session
      // re-weighting of `scope: 'session'` memories (plan §8 S8). Both are read
      // here rather than left to the zod defaults so `config.yaml` can actually
      // set them — an unwired key looks settable and silently is not.
      maxCharsPerMemory: num(
        memCfg?.recall?.max_chars_per_memory,
        800,
        'memCfg?.recall?.max_chars_per_memory',
      ),
      maxTotalRecallChars: num(
        memCfg?.recall?.max_total_chars,
        2000,
        'memCfg?.recall?.max_total_chars',
      ),
      crossSessionWeight: num(
        memCfg?.recall?.cross_session_weight,
        0.6,
        'memCfg?.recall?.cross_session_weight',
      ),
    },
    expansion: {
      enabled: yamlBool(memCfg?.expansion?.enabled, false, 'memCfg?.expansion?.enabled'),
      minQueryLength: num(
        memCfg?.expansion?.min_query_length,
        15,
        'memCfg?.expansion?.min_query_length',
      ),
      minScoreTrigger: num(
        memCfg?.expansion?.min_score_trigger,
        0.3,
        'memCfg?.expansion?.min_score_trigger',
      ),
      maxVariants: num(memCfg?.expansion?.max_variants, 4, 'memCfg?.expansion?.max_variants'),
    },
    hygiene: {
      enabled: yamlBool(hygieneCfg?.enabled, true, 'hygieneCfg?.enabled'),
      retentionDays: num(hygieneCfg?.retention_days, 90, 'hygieneCfg?.retention_days'),
    },
    embeddingCircuitBreaker: {
      failureThreshold: num(cbCfg?.failure_threshold, 5, 'cbCfg?.failure_threshold'),
      cooldownSec: num(cbCfg?.cooldown_sec, 30, 'cbCfg?.cooldown_sec'),
    },
    offloading: {
      enabled: yamlBool(offloadCfg?.enabled, true, 'offloadCfg?.enabled'),
      maxRefsInContext: num(offloadCfg?.max_refs_in_context, 10, 'offloadCfg?.max_refs_in_context'),
      preserveInMessages: num(
        offloadCfg?.preserve_in_messages,
        2,
        'offloadCfg?.preserve_in_messages',
      ),
      refDir: offloadCfg?.ref_dir ? str(offloadCfg.ref_dir, '', 'offloadCfg.ref_dir') : '',
      retentionDays: num(offloadCfg?.retention_days, 7, 'offloadCfg?.retention_days'),
    },
    mermaidCanvas: {
      enabled: yamlBool(mermaidCfg?.enabled, false, 'mermaidCfg?.enabled'),
      injectFormat: str(mermaidCfg?.inject_format, 'summary', 'mermaidCfg?.inject_format'),
      phaseTagging: str(mermaidCfg?.phase_tagging, 'auto', 'mermaidCfg?.phase_tagging'),
      maxNodesInContext: num(
        mermaidCfg?.max_nodes_in_context,
        20,
        'mermaidCfg?.max_nodes_in_context',
      ),
    },
    persona: {
      enabled: yamlBool(personaCfg?.enabled, true, 'personaCfg?.enabled'),
      distillThreshold: num(personaCfg?.distill_threshold, 3, 'personaCfg?.distill_threshold'),
      minDistillIntervalHours: num(
        personaCfg?.min_distill_interval_hours,
        0,
        'personaCfg?.min_distill_interval_hours',
      ),
    },
    sceneClustering: {
      enabled: yamlBool(sceneCfg?.enabled, false, 'sceneCfg?.enabled'),
      windowDays: num(sceneCfg?.window_days, 7, 'sceneCfg?.window_days'),
      minMemories: num(sceneCfg?.min_memories, 5, 'sceneCfg?.min_memories'),
    },
    // Provenance backfill (`provenance_backfill`). Snake_case inner keys: the
    // YAML spelling is what the job's config schema declares, and camelCasing it
    // here would silently fall back to the defaults — the failure mode this
    // section already hit once.
    provenanceBackfill: {
      enabled: yamlBool(provenanceBackfillCfg?.enabled, true, 'memCfg.provenance_backfill.enabled'),
      max_memories_per_run: num(
        provenanceBackfillCfg?.max_memories_per_run,
        20,
        'memCfg.provenance_backfill.max_memories_per_run',
      ),
    },
    autoCompress: {
      enabled: yamlBool(compressCfg?.enabled, true, 'compressCfg?.enabled'),
      reserveTokens: num(compressCfg?.reserve_tokens, 16384, 'compressCfg?.reserve_tokens'),
      keepRecentTokens: num(
        compressCfg?.keep_recent_tokens,
        20000,
        'compressCfg?.keep_recent_tokens',
      ),
      model: compressModelCfg
        ? {
            primary: compressModelCfg.primary
              ? str(compressModelCfg.primary, '', 'compressModelCfg.primary')
              : undefined,
            fallback_models: strList(
              compressModelCfg.fallback_models,
              '',
              'compressModelCfg.fallback_models',
            ),
          }
        : undefined,
    },
    maintenance: {
      enabled: yamlBool(memCfg?.maintenance?.enabled, true, 'memCfg?.maintenance?.enabled'),
      intervalMs: num(memCfg?.maintenance?.interval_ms, 300000, 'memCfg?.maintenance?.interval_ms'),
      jobs: {
        memory_hygiene: yamlBool(
          memCfg?.maintenance?.jobs?.memory_hygiene,
          true,
          'memCfg?.maintenance?.jobs?.memory_hygiene',
        ),
        embedding_backfill: yamlBool(
          memCfg?.maintenance?.jobs?.embedding_backfill,
          true,
          'memCfg?.maintenance?.jobs?.embedding_backfill',
        ),
        embedding_cache_trim: yamlBool(
          memCfg?.maintenance?.jobs?.embedding_cache_trim,
          true,
          'memCfg?.maintenance?.jobs?.embedding_cache_trim',
        ),
        provenance_backfill: yamlBool(
          memCfg?.maintenance?.jobs?.provenance_backfill,
          true,
          'memCfg?.maintenance?.jobs?.provenance_backfill',
        ),
        persona_consistency: yamlBool(
          memCfg?.maintenance?.jobs?.persona_consistency,
          true,
          'memCfg?.maintenance?.jobs?.persona_consistency',
        ),
        offload_hygiene: yamlBool(
          memCfg?.maintenance?.jobs?.offload_hygiene,
          true,
          'memCfg?.maintenance?.jobs?.offload_hygiene',
        ),
        scene_cluster: yamlBool(
          memCfg?.maintenance?.jobs?.scene_cluster,
          false,
          'memCfg?.maintenance?.jobs?.scene_cluster',
        ),
        memory_doctor: yamlBool(
          memCfg?.maintenance?.jobs?.memory_doctor,
          true,
          'memCfg?.maintenance?.jobs?.memory_doctor',
        ),
        maintenance_history_prune: yamlBool(
          memCfg?.maintenance?.jobs?.maintenance_history_prune,
          true,
          'memCfg?.maintenance?.jobs?.maintenance_history_prune',
        ),
        terms_backfill: yamlBool(
          memCfg?.maintenance?.jobs?.terms_backfill,
          true,
          'memCfg?.maintenance?.jobs?.terms_backfill',
        ),
      },
    },
  };
}

/**
 * Map the raw `mcp:` YAML node into a fully-defaulted `McpSectionConfig`.
 *
 * An absent section stays absent (`undefined`) so a config without `mcp:`
 * behaves exactly as before MCP support existed.
 *
 * Failure handling follows §5.2: a malformed *server* is logged and dropped,
 * while a type-invalid *scalar* is pushed into `configIssues` and therefore
 * fails startup with the aggregate error at the end of this file.
 */
function buildMcpSection(mcpCfg: YamlNode): McpSectionConfig | undefined {
  if (!mcpCfg) return undefined;
  return normaliseMcpSection(mcpCfg, {
    onScalarError: (key, expected, val) => recordIssue(key, expected, val),
    onServerError: (serverName, message) => {
      // `loadYamlFile()` runs before bootstrap's `createLogger()`, so no pino
      // logger exists yet — the console is the only sink available here.
      console.warn(`[mcp] skipping server "${serverName}": ${message}`);
    },
  });
}

/**
 * Map the `archive:` YAML section. Both spellings of the day threshold are
 * accepted (`days` in hand-written YAML and in WebUI saves; `auto_archive_days`
 * is the snake_case form a hand editor is likely to reach for).
 */
function buildArchiveSection(archiveCfg: YamlNode): Record<string, unknown> | undefined {
  if (!archiveCfg) return undefined;
  const autoNode = archiveCfg.auto as YamlNode;
  if (!autoNode) return {};
  return {
    auto: {
      enabled: yamlBool(autoNode.enabled, false, 'archive?.auto?.enabled'),
      days: num(
        autoNode.days ?? autoNode.auto_archive_days,
        30,
        'archive?.auto?.days??archive?.auto?.auto_archive_days',
      ),
    },
  };
}

/**
 * Map the `judge:` YAML section (MyDocs/JEV_JUDGE_KERNEL_PLAN.md §8.1) into
 * the camelCase shape the `judgeSectionSchema` expects. Values accepted in
 * both snake_case (hand-edited YAML) and camelCase (WebUI saves); defaults
 * are filled by the Zod schema. Absent section stays absent.
 */
function buildJudgeSection(jgCfg: YamlNode): Record<string, unknown> | undefined {
  if (!jgCfg) return undefined;
  const judgesNode = jgCfg.judges as YamlNode;
  const judges: Record<string, { type: string; baseUrl?: string; apiKeyEnv?: string }> | undefined =
    judgesNode
      ? Object.fromEntries(
          Object.entries(judgesNode as unknown as Record<string, YamlNode>).map(([name, entry]) => [
            name,
            {
              type: str(entry?.type, 'typesafe', `jgCfg?.judges?.${name}?.type`),
              ...(entry?.baseUrl || entry?.base_url
                ? {
                    baseUrl: str(
                      entry?.baseUrl ?? entry?.base_url,
                      '',
                      `jgCfg?.judges?.${name}?.baseUrl`,
                    ),
                  }
                : {}),
              ...(entry?.apiKey || entry?.api_key
                ? {
                    apiKey: str(
                      entry?.apiKey ?? entry?.api_key,
                      '',
                      `jgCfg?.judges?.${name}?.apiKey`,
                    ),
                  }
                : {}),
              ...(entry?.apiKeyEnv || entry?.api_key_env
                ? {
                    apiKeyEnv: str(
                      entry?.apiKeyEnv ?? entry?.api_key_env,
                      '',
                      `jgCfg?.judges?.${name}?.apiKeyEnv`,
                    ),
                  }
                : {}),
              ...(entry?.model
                ? { model: str(entry.model, '', `jgCfg?.judges?.${name}?.model`) }
                : {}),
            },
          ]),
        )
      : undefined;

  const featuresNode = jgCfg.features as YamlNode;
  const admissionNode = featuresNode?.admission as YamlNode;

  const modes: Record<string, string> = {};
  const modesNode = jgCfg.modes as YamlNode | undefined;
  if (modesNode) {
    for (const [key, value] of Object.entries(modesNode as Record<string, unknown>)) {
      if (value === 'active' || value === 'shadow' || value === 'off') {
        modes[key] = value;
      } else {
        // Wrong STRING values pass str()'s typeof check silently; judge modes
        // must fail fast naming the key (plan §8.1), like type errors do.
        recordIssue(`jgCfg?.modes?.${key}`, "'active' | 'shadow' | 'off'", value);
      }
    }
  }

  const routesNode = jgCfg.routes as YamlNode | undefined;
  const routes: Record<string, string[]> | undefined = routesNode
    ? Object.fromEntries(
        Object.entries(routesNode as Record<string, unknown>).map(([key, value]) => [
          key,
          strList(value, '', `jgCfg?.routes?.${key}`),
        ]),
      )
    : undefined;

  const fallbackTiersNode = jgCfg.fallback_tiers ?? jgCfg.fallbackTiers;
  const chainNode = jgCfg.chain;

  /**
   * `judge.points.<id>.grayBand: [low, high]` — per-point calibrated gray band.
   * A malformed band is a config issue (fatal at load, like a bad mode value):
   * a wrong band changes which answers escalate, so it must not load silently.
   */
  const pointsNode = jgCfg.points as YamlNode | undefined;
  const points: Record<string, { grayBand?: [number, number] }> = {};
  if (pointsNode) {
    for (const [pointId, pointNode] of Object.entries(
      pointsNode as unknown as Record<string, YamlNode>,
    )) {
      const bandNode = pointNode?.grayBand ?? pointNode?.gray_band;
      if (bandNode === undefined || bandNode === null) continue;
      const key = `jgCfg?.points?.${pointId}?.grayBand`;
      if (!Array.isArray(bandNode) || bandNode.length !== 2) {
        recordIssue(key, '[low, high]', bandNode);
        continue;
      }
      const low = num(bandNode[0], Number.NaN, key);
      const high = num(bandNode[1], Number.NaN, key);
      if (!(low >= 0 && low <= 1 && high >= 0 && high <= 1) || !(low < high)) {
        recordIssue(key, 'two numbers in 0..1 with low < high', bandNode);
        continue;
      }
      points[pointId] = { grayBand: [low, high] };
    }
  }

  const autopilotNode = jgCfg.autopilot as YamlNode | undefined;

  // `jev` was the judged fold pass: removed, because the pure rule layer is
  // what actually paid. A config that still says `jev` must not fail startup —
  // coerce it to `rules` (the same folding, no judge call) and say so once.
  const rawTestLogFold = featuresNode
    ? str(
        featuresNode?.testLogFold ?? featuresNode?.test_log_fold,
        'off',
        'jgCfg?.features?.testLogFold',
      )
    : 'off';
  if (rawTestLogFold === 'jev') {
    // No pino logger exists yet at load time (see the mcp branch above).
    console.warn(
      "[judge] judge.features.test_log_fold: 'jev' is no longer supported — using 'rules'.",
    );
  }
  const testLogFold = rawTestLogFold === 'jev' ? 'rules' : rawTestLogFold;

  return {
    enabled: yamlBool(jgCfg.enabled, false, 'jgCfg?.enabled'),
    ...(jgCfg.provider ? { provider: str(jgCfg.provider, '', 'jgCfg?.provider') } : {}),
    ...(jgCfg.model_ref || jgCfg.modelRef
      ? {
          modelRef: str(jgCfg.model_ref ?? jgCfg.modelRef, '', 'jgCfg?.model_ref??jgCfg?.modelRef'),
        }
      : {}),
    ...(fallbackTiersNode
      ? { fallbackTiers: strList(fallbackTiersNode, '', 'jgCfg?.fallback_tiers') }
      : {}),
    ...(chainNode ? { chain: strList(chainNode, '', 'jgCfg?.chain') } : {}),
    ...(routesNode ? { routes } : {}),
    ...(jgCfg.modes ? { modes } : {}),
    ...(pointsNode ? { points } : {}),
    ...(autopilotNode
      ? {
          autopilot: {
            enabled: yamlBool(autopilotNode.enabled, false, 'jgCfg?.autopilot?.enabled'),
          },
        }
      : {}),
    ...(judgesNode ? { judges } : {}),
    ...(featuresNode
      ? {
          features: {
            testLogFold,
            admission: admissionNode
              ? {
                  chunkSizeChars: num(
                    admissionNode?.chunkSizeChars ?? admissionNode?.chunk_size_chars,
                    2000,
                    'jgCfg?.features?.admission?.chunkSizeChars',
                  ),
                  keepThreshold: num(
                    admissionNode?.keepThreshold ?? admissionNode?.keep_threshold,
                    0.75,
                    'jgCfg?.features?.admission?.keepThreshold',
                  ),
                }
              : {},
          },
        }
      : {}),
    ...(jgCfg.timeout_ms || jgCfg.timeoutMs
      ? { timeoutMs: num(jgCfg.timeout_ms ?? jgCfg.timeoutMs, 5000, 'jgCfg?.timeout_ms') }
      : {}),
    ...(jgCfg.record_state
      ? { recordState: yamlBool(jgCfg.record_state, false, 'jgCfg?.record_state') }
      : {}),
    ...(jgCfg.recordState
      ? { recordState: yamlBool(jgCfg.recordState, false, 'jgCfg?.recordState') }
      : {}),
  };
}

/**
 * Map the `memory_aux_models:` section.
 *
 * `thinking` is the real key; `disable_thinking` is the legacy boolean and resolves
 * to the same `'off'`. The legacy spelling used to be the *only* key, and the old
 * mapping dropped it entirely, so a hand-written `disable_thinking: true` validated
 * and then did nothing. Both stay in the loaded shape because a downgrade reads the
 * old one, but `buildAuxModelConfig` prefers `thinking`.
 *
 * An absent key stays absent (rather than defaulting to `'auto'`) so a hot reload of
 * a file that never mentioned thinking cannot rewrite the request shape.
 */
function buildMemoryAuxModels(memAuxCfg: YamlNode): Record<string, unknown> | undefined {
  if (!memAuxCfg) return undefined;
  const legacy =
    memAuxCfg.disable_thinking !== undefined || memAuxCfg.disableThinking !== undefined;
  const legacyOff = legacy
    ? yamlBool(
        memAuxCfg.disable_thinking ?? memAuxCfg.disableThinking,
        false,
        'memAuxCfg.disable_thinking',
      )
    : undefined;
  const legacyThinking: 'auto' | 'off' | undefined =
    legacyOff === undefined ? undefined : legacyOff ? 'off' : 'auto';
  return {
    primary: memAuxCfg.primary ? str(memAuxCfg.primary, '', 'memAuxCfg.primary') : undefined,
    fallback_models: strList(memAuxCfg.fallback_models, '', 'memAuxCfg.fallback_models'),
    thinking:
      memAuxCfg.thinking !== undefined
        ? str(memAuxCfg.thinking, 'auto', 'memAuxCfg.thinking')
        : legacyThinking,
    temperature:
      memAuxCfg.temperature === undefined
        ? undefined
        : num(memAuxCfg.temperature, 0.3, 'memAuxCfg.temperature'),
    disableThinking: legacyOff,
  };
}

/**
 * Map the `notes:` YAML section (MyDocs/NOTES_LAYER_PLAN.md §9).
 *
 * An *absent* section is **on**, with the schema's conservative defaults — the
 * opposite of `mcp` and `judge`, and the exception is deliberate. Those two switch on
 * an external integration that needs credentials, so "off until configured" is the
 * honest default. Notes ship with the WebUI, whose tab sits in the sidebar for every
 * deployment: "off until you write a section" therefore meant that a fresh install
 * opened the notes page onto a layer that was not running, which reads as a broken
 * page rather than a subsystem waiting to be configured. Silence now means the same
 * thing as an empty block.
 *
 * `enabled: false` remains the documented off switch (and the WebUI's settings tab
 * writes it), and the review gate is unaffected: an absent section turns on
 * *storage*, never auto-approval, so agent-distilled notes still land as drafts.
 * Both spellings of every key are accepted so a hand-edited YAML and a WebUI save
 * load identically.
 */
function buildNotesSection(notesCfg: YamlNode): Record<string, unknown> {
  // `notes:` with nothing under it parses as null, which is an absent section — the
  // schema then fills in `enabled: true`, `capture.*` and `ball.show`.
  if (notesCfg == null) return {};
  const captureCfg = notesCfg.capture as YamlNode;
  return {
    enabled: yamlBool(notesCfg.enabled, true, 'notesCfg.enabled'),
    capture: {
      modelRef: str(
        captureCfg?.model_ref ?? captureCfg?.modelRef,
        '',
        'notesCfg.capture.model_ref',
      ),
      maxNotesPerCapture: num(
        captureCfg?.max_notes_per_capture ?? captureCfg?.maxNotesPerCapture,
        3,
        'notesCfg.capture.max_notes_per_capture',
      ),
      sessionRows: num(
        captureCfg?.session_rows ?? captureCfg?.sessionRows,
        SESSION_ROWS_DEFAULT,
        'notesCfg.capture.session_rows',
      ),
      includeTools: str(
        captureCfg?.include_tools ?? captureCfg?.includeTools,
        'off',
        'notesCfg.capture.include_tools',
      ),
      // Both knobs are hot (read per capture), so they are plain scalars here rather
      // than part of the construction-time model ref.
      thinking: str(captureCfg?.thinking, 'inherit', 'notesCfg.capture.thinking'),
      temperature: num(captureCfg?.temperature, 0.2, 'notesCfg.capture.temperature'),
      redact: yamlBool(captureCfg?.redact, true, 'notesCfg.capture.redact'),
      bodyMaxChars: num(
        captureCfg?.body_max_chars ?? captureCfg?.bodyMaxChars,
        1200,
        'notesCfg.capture.body_max_chars',
      ),
      // Unset means "no max_tokens on the request at all" — the gateway applies its
      // own limit (see notes/output-budget.ts). Passed through only when the file
      // actually says it, so the field stays absent from the request by default.
      ...((captureCfg?.max_output_tokens ?? captureCfg?.maxOutputTokens) != null
        ? {
            maxOutputTokens: num(
              captureCfg?.max_output_tokens ?? captureCfg?.maxOutputTokens,
              0,
              'notesCfg.capture.max_output_tokens',
            ),
          }
        : {}),
    },
    // The ball's visibility is deployment state, not browser state: it is written
    // here by both the settings page and the ball's own menu, so every device agrees.
    ball: {
      show: yamlBool((notesCfg.ball as YamlNode)?.show, true, 'notesCfg.ball.show'),
    },
    logRetentionDays: num(
      notesCfg.log_retention_days ?? notesCfg.logRetentionDays,
      90,
      'notesCfg.log_retention_days',
    ),
  };
}

/**
 * Map the `conversation_search:` section.
 *
 * Both spellings are accepted on every key — snake_case from a hand-edited YAML,
 * camelCase from a WebUI save — because either file can reach this function. A
 * *missing* section means the layer stays off, not that it gets the schema's
 * `enabled: true` default: a new subsystem must not switch itself on during an
 * upgrade, which is why `mcp:` and `judge:` are inert while their section is
 * absent.
 */
function buildConversationSearchSection(csCfg: YamlNode): Record<string, unknown> {
  if (csCfg == null) return { enabled: false };
  return {
    enabled: yamlBool(csCfg.enabled, true, 'csCfg.enabled'),
    autoInjectMaxItems: num(
      csCfg.auto_inject_max_items ?? csCfg.autoInjectMaxItems,
      2,
      'csCfg.auto_inject_max_items',
    ),
  };
}

/**
 * Policy fields this build no longer implements, accepted once more and dropped.
 *
 * They were removed because nothing ever read them (approval is the global
 * `policy.mode` gate's job), but a deployed `config.yaml` still carries them -
 * failing startup on an upgrade would be worse than ignoring a setting that was
 * already ignored. The warning is the console's (no pino logger exists yet at
 * load time, like the MCP branch above).
 */
const RETIRED_BOT_POLICY_KEYS = [
  'require_approval',
  'confirm_irreversible',
  'undo_window_ms',
  'allow_chat_commands',
] as const;

/**
 * Map the `bots:` section (MyDocs/BOT_FEATURE_PLAN.md §5.1).
 *
 * Passed through as written: AppConfig keeps this section's keys snake_case (the
 * same shortcut `memory.provenance_backfill` takes), and `botsSectionSchema` owns
 * every default and every rejection, so there is no field-by-field table here to
 * fall out of date. The absence distinction §17.1 depends on is preserved:
 * `undefined` = no section = the layer does not exist, while an empty `bots:`
 * (YAML null) becomes `{}` = present but disabled.
 *
 * The one exception is the retired policy fields above: strictly validating
 * them would make an otherwise healthy install unable to boot after an upgrade.
 */
function buildBotsSection(botsCfg: unknown): unknown {
  if (botsCfg === undefined) return undefined;
  if (botsCfg === null) return {};
  if (typeof botsCfg !== 'object') return botsCfg;
  const section = botsCfg as { items?: unknown };
  if (!Array.isArray(section.items)) return botsCfg;

  // Copy rather than mutate: the parsed YAML root is still the caller's object.
  const items = section.items.map((item) => {
    if (typeof item !== 'object' || item === null) return item;
    const policy = (item as { policy?: unknown }).policy;
    if (typeof policy !== 'object' || policy === null) return item;
    const dropped = RETIRED_BOT_POLICY_KEYS.filter((key) => key in policy);
    if (dropped.length === 0) return item;
    const nextPolicy: Record<string, unknown> = { ...(policy as Record<string, unknown>) };
    for (const key of dropped) delete nextPolicy[key];
    console.warn(
      `[bots] ignoring retired policy field(s) ${dropped.join(', ')} on bot '${(item as { id?: string }).id ?? '?'}' - approval is governed by the global policy.mode gate`,
    );
    return { ...item, policy: nextPolicy };
  });
  return { ...section, items };
}

/**
 * Map the `workers:` section. Same pass-through as `bots:`; a non-array value is
 * handed to zod unchanged so the startup error names `workers` instead of being
 * swallowed here.
 */
function buildWorkersSection(workersCfg: unknown): unknown {
  if (workersCfg === undefined || workersCfg === null) return undefined;
  return workersCfg;
}

/**
 * Map `channels.<type>.accounts` from YAML into the raw camelCase account list.
 *
 * Returns undefined when the key is absent so the legacy single-account fields
 * stay the effective configuration (and the loader's raw shape stays identical
 * for existing single-account files).
 */
function mapFeishuAccounts(raw: unknown): unknown[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((entry, i) => {
    const a = (entry ?? {}) as Record<string, unknown>;
    const label = `feishu?.accounts[${i}]`;
    return {
      id: str(a.id, '', `${label}?.id`),
      name: str(a.name, '', `${label}?.name`),
      enabled: yamlBool(a.enabled, true, `${label}?.enabled`),
      appId: str(a.appId ?? a.app_id, '', `${label}?.appId??a.app_id`),
      appSecret: str(a.appSecret ?? a.app_secret, '', `${label}?.appSecret??a.app_secret`),
      botName: str(a.botName ?? a.bot_name, '', `${label}?.botName??a.bot_name`),
      verificationToken: str(
        a.verificationToken ?? a.verification_token,
        '',
        `${label}?.verificationToken??a.verification_token`,
      ),
      encryptKey: str(a.encryptKey ?? a.encrypt_key, '', `${label}?.encryptKey??a.encrypt_key`),
      wsEnabled:
        a.wsEnabled !== undefined || a.ws_enabled !== undefined
          ? yamlBool(a.wsEnabled ?? a.ws_enabled, true, `${label}?.wsEnabled`)
          : str(a.connection_mode ?? 'websocket', 'websocket') !== 'webhook',
      region: str(a.region, 'feishu', `${label}?.region`),
      allowedUsers: strList(a.allowedUsers ?? a.allowed_users, '', `${label}?.allowedUsers`),
    };
  });
}

function mapTelegramAccounts(raw: unknown): unknown[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((entry, i) => {
    const a = (entry ?? {}) as Record<string, unknown>;
    const label = `telegram?.accounts[${i}]`;
    return {
      id: str(a.id, '', `${label}?.id`),
      name: str(a.name, '', `${label}?.name`),
      enabled: yamlBool(a.enabled, true, `${label}?.enabled`),
      botToken: str(a.botToken ?? a.bot_token, '', `${label}?.botToken`),
      botName: str(a.botName ?? a.bot_name, '', `${label}?.botName`),
      mode: str(a.mode, 'polling', `${label}?.mode`),
      webhookUrl:
        (a.webhookUrl ?? a.webhook_url)
          ? str(a.webhookUrl ?? a.webhook_url, '', `${label}?.webhookUrl`)
          : undefined,
      webhookPort: num(a.webhookPort ?? a.webhook_port, 8443, `${label}?.webhookPort`),
      webhookSecret:
        (a.webhookSecret ?? a.webhook_secret)
          ? str(a.webhookSecret ?? a.webhook_secret, '', `${label}?.webhookSecret`)
          : undefined,
      allowedUsers: strList(a.allowedUsers ?? a.allowed_users, '', `${label}?.allowedUsers`),
      allowedGroups: strList(a.allowedGroups ?? a.allowed_groups, '', `${label}?.allowedGroups`),
      proxyUrl:
        (a.proxyUrl ?? a.proxy_url)
          ? str(a.proxyUrl ?? a.proxy_url, '', `${label}?.proxyUrl`)
          : undefined,
      streamMode: str(a.streamMode ?? a.stream_mode, 'edit', `${label}?.streamMode`),
      textLimit: num(a.textLimit ?? a.text_limit, 4096, `${label}?.textLimit`),
      streamIntervalMs: num(
        a.streamIntervalMs ?? a.stream_interval,
        500,
        `${label}?.streamIntervalMs`,
      ),
    };
  });
}

function mapWechatAccounts(raw: unknown): unknown[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((entry, i) => {
    const a = (entry ?? {}) as Record<string, unknown>;
    const label = `wechat?.accounts[${i}]`;
    return {
      id: str(a.id, '', `${label}?.id`),
      name: str(a.name, '', `${label}?.name`),
      enabled: yamlBool(a.enabled, true, `${label}?.enabled`),
      botToken:
        (a.botToken ?? a.bot_token)
          ? str(a.botToken ?? a.bot_token, '', `${label}?.botToken`)
          : undefined,
      apiBase:
        str(a.apiBase ?? a.api_base, 'https://ilinkai.weixin.qq.com', `${label}?.apiBase`).trim() ||
        'https://ilinkai.weixin.qq.com',
      cursorDir:
        (a.cursorDir ?? a.cursor_dir)
          ? str(a.cursorDir ?? a.cursor_dir, '', `${label}?.cursorDir`)
          : undefined,
      textLimit: num(a.textLimit ?? a.text_limit, 2048, `${label}?.textLimit`),
      aesKey:
        (a.aesKey ?? a.aes_key) ? str(a.aesKey ?? a.aes_key, '', `${label}?.aesKey`) : undefined,
      allowedUsers: strList(a.allowedUsers ?? a.allowed_users, '', `${label}?.allowedUsers`),
    };
  });
}

function mapQQAccounts(raw: unknown): unknown[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((entry, i) => {
    const a = (entry ?? {}) as Record<string, unknown>;
    const label = `qq?.accounts[${i}]`;
    return {
      id: str(a.id, '', `${label}?.id`),
      name: str(a.name, '', `${label}?.name`),
      enabled: yamlBool(a.enabled, true, `${label}?.enabled`),
      appId: str(a.appId ?? a.app_id, '', `${label}?.appId`),
      clientSecret: str(a.clientSecret ?? a.client_secret, '', `${label}?.clientSecret`),
      sandbox: yamlBool(a.sandbox, false, `${label}?.sandbox`),
      allowedUsers: strList(a.allowedUsers ?? a.allowed_users, '', `${label}?.allowedUsers`),
      allowedGroups: strList(a.allowedGroups ?? a.allowed_groups, '', `${label}?.allowedGroups`),
      textLimit: num(a.textLimit ?? a.text_limit, 1500, `${label}?.textLimit`),
    };
  });
}

/**
 * Convert a parsed config.yaml object into the raw shape expected by configSchema.
 * Defaults are handled by the Zod schema — this function only maps keys.
 */
export function yamlToAppConfigRaw(root: Record<string, any>): Record<string, unknown> {
  configIssues.length = 0;

  // Provider
  const provider = root.provider as YamlNode;
  const primaryRef = str(provider?.primary, '', 'provider?.primary');
  const { provider: piProvider, model: piModel } = primaryRef
    ? parseModelRef(primaryRef)
    : { provider: '', model: '' };
  const reasoningRef = str(provider?.reasoning, '', 'provider?.reasoning');
  const reasoningModel = reasoningRef.includes('/') ? parseModelRef(reasoningRef).model : '';

  // Channels
  const channels = root.channels as YamlNode;
  const feishu = channels?.feishu as YamlNode;
  const telegram = channels?.telegram as YamlNode;
  const wechat = channels?.wechat as YamlNode;
  const qq = channels?.qq as YamlNode;
  const feishuAccounts = mapFeishuAccounts(feishu?.accounts);
  const telegramAccounts = mapTelegramAccounts(telegram?.accounts);
  const wechatAccounts = mapWechatAccounts(wechat?.accounts);
  const qqAccounts = mapQQAccounts(qq?.accounts);

  // Memory (section builder extracted to buildMemorySection)
  const memCfg = root.memory as YamlNode;

  // Sub-configs
  const vbCfg = root.vision_bridge as YamlNode;
  const memAuxCfg = root.memory_aux_models as YamlNode;
  const cuCfg = root.computer_use as YamlNode;
  const mcpCfg = root.mcp as YamlNode;
  const cuDevices = cuCfg?.devices;

  const raw: Record<string, unknown> = {
    setupWizardDone: root.setup_wizard_done === true,

    feishu: {
      enabled: yamlBool(feishu?.enabled, false, 'feishu?.enabled'),
      // Tool / skill activity inside Feishu replies — independent of the WebUI,
      // whose turn summary owns that surface. Missing → shown (the old global
      // default), so an existing config keeps its behaviour.
      showToolCalls: yamlBool(
        feishu?.showToolCalls ?? feishu?.show_tool_calls,
        true,
        'feishu?.showToolCalls??feishu?.show_tool_calls',
      ),
      showSkillCalls: yamlBool(
        feishu?.showSkillCalls ?? feishu?.show_skill_calls,
        true,
        'feishu?.showSkillCalls??feishu?.show_skill_calls',
      ),
      // Accept both camelCase (from WebUI save) and snake_case (from manual YAML edit)
      appId: str(feishu?.appId ?? feishu?.app_id, '', 'feishu?.appId??feishu?.app_id'),
      appSecret: str(
        feishu?.appSecret ?? feishu?.app_secret,
        '',
        'feishu?.appSecret??feishu?.app_secret',
      ),
      botName: str(feishu?.botName ?? feishu?.bot_name, '', 'feishu?.botName??feishu?.bot_name'),
      region: str(feishu?.region, 'feishu', 'feishu?.region'),
      verificationToken: str(
        feishu?.verificationToken ?? feishu?.verification_token,
        '',
        'feishu?.verificationToken??feishu?.verification_token',
      ),
      encryptKey: str(
        feishu?.encryptKey ?? feishu?.encrypt_key,
        '',
        'feishu?.encryptKey??feishu?.encrypt_key',
      ),
      wsEnabled:
        str(feishu?.wsEnabled ?? feishu?.connection_mode ?? 'websocket', 'websocket') !== 'webhook',
      ...(feishuAccounts !== undefined ? { accounts: feishuAccounts } : {}),
    },

    piAi: {
      provider: piProvider,
      model: piModel,
      reasoningModel: reasoningModel || '',
      apiKey: str(provider?.api_key, '', 'provider?.api_key'),
      baseUrl: str(provider?.base_url, '', 'provider?.base_url') || undefined,
    },

    customProviders: mapCustomProviders(root.custom_providers),

    providerKeys:
      root.provider_keys || root.providerKeys
        ? mapProviderKeys(root.provider_keys || root.providerKeys)
        : undefined,

    memoryAuxModels: buildMemoryAuxModels(memAuxCfg),

    // v5: Pass multimodal config through (keys match zod schema directly)
    multimodal: root.multimodal,

    // Both are consumed at runtime (remote-trigger tool, tool-search assembly)
    // but had no mapping at all, so a value written in config.yaml -- or saved by
    // the WebUI through jsConfigToYaml, which passes them through -- was silently
    // dropped on the way back in and the defaults applied instead.
    toolSearch: root.tool_search ?? root.toolSearch,
    remoteTriggers: root.remote_triggers ?? root.remoteTriggers,

    // Legacy: kept for backward-compat; prefer multimodal.image.bridge
    visionBridge: vbCfg
      ? {
          enabled: yamlBool(vbCfg.enabled, false, 'vbCfg.enabled'),
          modelRef: vbCfg.model_ref ? str(vbCfg.model_ref, '', 'vbCfg.model_ref') : undefined,
          apiKey: vbCfg.api_key ? str(vbCfg.api_key, '', 'vbCfg.api_key') : undefined,
          baseUrl: vbCfg.base_url ? str(vbCfg.base_url, '', 'vbCfg.base_url') : undefined,
          timeoutMs: num(vbCfg.timeout_ms, 120_000, 'vbCfg.timeout_ms'),
          maxNoteChars: num(vbCfg.max_note_chars, 3200, 'vbCfg.max_note_chars'),
          maxCacheEntries: num(vbCfg.max_cache_entries, 256, 'vbCfg.max_cache_entries'),
        }
      : undefined,

    memory: buildMemorySection(memCfg),

    telegram:
      telegramAccounts !== undefined ||
      (yamlBool(telegram?.enabled, false, 'telegram?.enabled') &&
        (telegram?.botToken || telegram?.bot_token))
        ? {
            enabled: yamlBool(telegram?.enabled, false, 'telegram?.enabled'),
            showToolCalls: yamlBool(
              telegram?.showToolCalls ?? telegram?.show_tool_calls,
              true,
              'telegram?.showToolCalls??telegram?.show_tool_calls',
            ),
            showSkillCalls: yamlBool(
              telegram?.showSkillCalls ?? telegram?.show_skill_calls,
              true,
              'telegram?.showSkillCalls??telegram?.show_skill_calls',
            ),
            // Accept both camelCase (from WebUI) and snake_case (manual YAML)
            botToken: str(
              telegram?.botToken ?? telegram?.bot_token,
              '',
              'telegram?.botToken??telegram?.bot_token',
            ),
            botName: str(
              telegram?.botName ?? telegram?.bot_name,
              '',
              'telegram?.botName??telegram?.bot_name',
            ),
            mode: str(telegram?.mode, 'polling', 'telegram?.mode'),
            webhookUrl:
              (telegram?.webhookUrl ?? telegram?.webhook_url)
                ? str(
                    telegram?.webhookUrl ?? telegram?.webhook_url,
                    '',
                    'telegram?.webhookUrl??telegram?.webhook_url',
                  )
                : undefined,
            webhookPort: num(
              telegram?.webhookPort ?? telegram?.webhook_port,
              8443,
              'telegram?.webhookPort??telegram?.webhook_port',
            ),
            webhookSecret:
              (telegram?.webhookSecret ?? telegram?.webhook_secret)
                ? str(
                    telegram?.webhookSecret ?? telegram?.webhook_secret,
                    '',
                    'telegram?.webhookSecret??telegram?.webhook_secret',
                  )
                : undefined,
            allowedUsers: strList(
              telegram?.allowedUsers ?? telegram?.allowed_users,
              '',
              'telegram?.allowedUsers??telegram?.allowed_users',
            ),
            allowedGroups: strList(
              telegram?.allowedGroups ?? telegram?.allowed_groups,
              '',
              'telegram?.allowedGroups??telegram?.allowed_groups',
            ),
            proxyUrl:
              (telegram?.proxyUrl ?? telegram?.proxy_url)
                ? str(
                    telegram?.proxyUrl ?? telegram?.proxy_url,
                    '',
                    'telegram?.proxyUrl??telegram?.proxy_url',
                  )
                : undefined,
            streamMode: str(
              telegram?.streamMode ?? telegram?.stream_mode,
              'edit',
              'telegram?.streamMode??telegram?.stream_mode',
            ),
            textLimit: num(
              telegram?.textLimit ?? telegram?.text_limit,
              4096,
              'telegram?.textLimit??telegram?.text_limit',
            ),
            streamIntervalMs: num(
              telegram?.streamIntervalMs ?? telegram?.stream_interval,
              500,
              'telegram?.streamIntervalMs??telegram?.stream_interval',
            ),
            ...(telegramAccounts !== undefined ? { accounts: telegramAccounts } : {}),
          }
        : undefined,

    wechat:
      wechatAccounts !== undefined || yamlBool(wechat?.enabled, false, 'wechat?.enabled')
        ? {
            enabled: yamlBool(wechat?.enabled, false, 'wechat?.enabled'),
            showToolCalls: yamlBool(
              wechat?.showToolCalls ?? wechat?.show_tool_calls,
              true,
              'wechat?.showToolCalls??wechat?.show_tool_calls',
            ),
            showSkillCalls: yamlBool(
              wechat?.showSkillCalls ?? wechat?.show_skill_calls,
              true,
              'wechat?.showSkillCalls??wechat?.show_skill_calls',
            ),
            // Accept both camelCase (from WebUI) and snake_case (manual YAML)
            botToken:
              (wechat?.botToken ?? wechat?.bot_token)
                ? str(
                    wechat?.botToken ?? wechat?.bot_token,
                    '',
                    'wechat?.botToken??wechat?.bot_token',
                  )
                : undefined,
            apiBase:
              str(
                wechat?.apiBase ?? wechat?.api_base,
                'https://ilinkai.weixin.qq.com',
                'wechat?.apiBase??wechat?.api_base',
              ).trim() || 'https://ilinkai.weixin.qq.com',
            cursorDir: str(
              wechat?.cursorDir ?? wechat?.cursor_dir,
              './data/wechat',
              'wechat?.cursorDir??wechat?.cursor_dir',
            ),
            textLimit: num(
              wechat?.textLimit ?? wechat?.text_limit,
              2048,
              'wechat?.textLimit??wechat?.text_limit',
            ),
            aesKey:
              (wechat?.aesKey ?? wechat?.aes_key)
                ? str(wechat?.aesKey ?? wechat?.aes_key, '', 'wechat?.aesKey??wechat?.aes_key')
                : undefined,
            allowedUsers: strList(
              wechat?.allowedUsers ?? wechat?.allowed_users,
              '',
              'wechat?.allowedUsers??wechat?.allowed_users',
            ),
            ...(wechatAccounts !== undefined ? { accounts: wechatAccounts } : {}),
          }
        : undefined,

    qq:
      qqAccounts !== undefined ||
      (yamlBool(qq?.enabled, false, 'qq?.enabled') &&
        (qq?.appId || qq?.app_id) &&
        (qq?.clientSecret || qq?.client_secret))
        ? {
            enabled: yamlBool(qq?.enabled, false, 'qq?.enabled'),
            showToolCalls: yamlBool(
              qq?.showToolCalls ?? qq?.show_tool_calls,
              true,
              'qq?.showToolCalls??qq?.show_tool_calls',
            ),
            showSkillCalls: yamlBool(
              qq?.showSkillCalls ?? qq?.show_skill_calls,
              true,
              'qq?.showSkillCalls??qq?.show_skill_calls',
            ),
            // Accept both camelCase (from WebUI) and snake_case (manual YAML)
            appId: str(qq?.appId ?? qq?.app_id, '', 'qq?.appId??qq?.app_id'),
            clientSecret: str(
              qq?.clientSecret ?? qq?.client_secret,
              '',
              'qq?.clientSecret??qq?.client_secret',
            ),
            sandbox: yamlBool(qq?.sandbox, false, 'qq?.sandbox'),
            allowedUsers: strList(
              qq?.allowedUsers ?? qq?.allowed_users,
              '',
              'qq?.allowedUsers??qq?.allowed_users',
            ),
            allowedGroups: strList(
              qq?.allowedGroups ?? qq?.allowed_groups,
              '',
              'qq?.allowedGroups??qq?.allowed_groups',
            ),
            textLimit: num(qq?.textLimit ?? qq?.text_limit, 1500, 'qq?.textLimit??qq?.text_limit'),
            ...(qqAccounts !== undefined ? { accounts: qqAccounts } : {}),
          }
        : undefined,

    mcp: buildMcpSection(mcpCfg),

    judge: buildJudgeSection(root.judge),

    bots: buildBotsSection(root.bots),

    workers: buildWorkersSection(root.workers),

    archive: buildArchiveSection(root.archive),

    notes: buildNotesSection(root.notes),

    // Voice dialogue section (MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md §11.8).
    // Provider-neutral camelCase keys pass through as-is; an empty YAML
    // `voice:` (null) stays absent so the subsystem remains inert. The zod
    // schema in src/voice/config.ts owns defaults and validation.
    voice: root.voice == null ? undefined : root.voice,

    // Accept the WebUI's camelCase spelling of the section key as well.
    conversationSearch: buildConversationSearchSection(
      root.conversation_search ?? root.conversationSearch,
    ),

    agents: mapAgents(root.agents),

    computerUse: cuCfg
      ? {
          enabled: yamlBool(cuCfg?.enabled, false, 'cuCfg?.enabled'),
          allowedApps:
            cuCfg.allowed_apps != null
              ? strList(cuCfg.allowed_apps, '', 'cuCfg.allowed_apps')
              : undefined,
          allowedAgents: strList(cuCfg.allowed_agents, '', 'cuCfg.allowed_agents'),
          approvalWhitelist: strList(cuCfg.approval_whitelist, '', 'cuCfg.approval_whitelist'),
          focusFallbackPolicy: str(
            cuCfg.focus_fallback_policy ?? cuCfg.focusFallbackPolicy,
            'allow',
            'cuCfg.focus_fallback_policy',
          ),
          refTtlSeconds:
            cuCfg.ref_ttl_seconds !== undefined
              ? num(cuCfg.ref_ttl_seconds, 900, 'cuCfg.ref_ttl_seconds')
              : cuCfg.refTtlSeconds !== undefined
                ? num(cuCfg.refTtlSeconds, 900, 'cuCfg.refTtlSeconds')
                : undefined,
          witnessEnabled:
            cuCfg.witness_enabled !== undefined
              ? yamlBool(cuCfg.witness_enabled, true, 'cuCfg.witness_enabled')
              : cuCfg.witnessEnabled !== undefined
                ? yamlBool(cuCfg.witnessEnabled, true, 'cuCfg.witnessEnabled')
                : undefined,
          defaultMaxElements:
            cuCfg.default_max_elements !== undefined
              ? num(cuCfg.default_max_elements, 100, 'cuCfg.default_max_elements')
              : cuCfg.defaultMaxElements !== undefined
                ? num(cuCfg.defaultMaxElements, 100, 'cuCfg.defaultMaxElements')
                : undefined,
          uiaConnectTimeoutMs:
            cuCfg.uia_connect_timeout_ms !== undefined
              ? num(cuCfg.uia_connect_timeout_ms, 2000, 'cuCfg.uia_connect_timeout_ms')
              : cuCfg.uiaConnectTimeoutMs !== undefined
                ? num(cuCfg.uiaConnectTimeoutMs, 2000, 'cuCfg.uiaConnectTimeoutMs')
                : undefined,
          uiaTransactionTimeoutMs:
            cuCfg.uia_transaction_timeout_ms !== undefined
              ? num(cuCfg.uia_transaction_timeout_ms, 5000, 'cuCfg.uia_transaction_timeout_ms')
              : cuCfg.uiaTransactionTimeoutMs !== undefined
                ? num(cuCfg.uiaTransactionTimeoutMs, 5000, 'cuCfg.uiaTransactionTimeoutMs')
                : undefined,
          userActiveWaitMs:
            cuCfg.user_active_wait_ms !== undefined
              ? num(cuCfg.user_active_wait_ms, 2000, 'cuCfg.user_active_wait_ms')
              : cuCfg.userActiveWaitMs !== undefined
                ? num(cuCfg.userActiveWaitMs, 2000, 'cuCfg.userActiveWaitMs')
                : undefined,
          devices: cuDevices ? mapComputerUseDevices(cuDevices) : undefined,
          defaultDevice: cuCfg.default_device
            ? str(cuCfg.default_device, '', 'cuCfg.default_device')
            : undefined,
        }
      : undefined,

    // ── v4 sections (orchestrator, smart_agent_team, multimodal, policy) ──
    orchestrator: root.orchestrator
      ? {
          enabled: yamlBool((root.orchestrator as YamlNode)?.enabled, true),
          inheritApprovals: yamlBool((root.orchestrator as YamlNode)?.inherit_approvals, true),
          inheritAppApprovals: yamlBool(
            (root.orchestrator as YamlNode)?.inherit_app_approvals,
            true,
            'orchestrator.inherit_app_approvals',
          ),
        }
      : undefined,

    smart_agent_team: root.smart_agent_team
      ? {
          enabled: yamlBool((root.smart_agent_team as YamlNode)?.enabled, true),
          max_children: num((root.smart_agent_team as YamlNode)?.max_children, 4),
          // P1 M5: child agent wall-clock cap + abort settle grace period
          child_timeout_sec: num((root.smart_agent_team as YamlNode)?.child_timeout_sec, 1800),
          child_settle_timeout_ms: num(
            (root.smart_agent_team as YamlNode)?.child_settle_timeout_ms,
            15_000,
            'smart_agent_team.child_settle_timeout_ms',
          ),
        }
      : undefined,

    // P1 M6: turn-level watchdog (0 disables the timeout)
    agent: root.agent
      ? {
          turn_timeout_sec: num((root.agent as YamlNode)?.turn_timeout_sec, 300),
          max_retries: num((root.agent as YamlNode)?.max_retries, 2),
          // Tool-call budget per turn (0 disables) and the LLM request timeout.
          // Both were dropped here, so the schema defaults won and a configured
          // value was silently ignored.
          max_tool_cycles: num((root.agent as YamlNode)?.max_tool_cycles, 50),
          request_timeout_ms: num((root.agent as YamlNode)?.request_timeout_ms, 60_000),
          stream_idle_timeout_ms: num((root.agent as YamlNode)?.stream_idle_timeout_ms, 90_000),
        }
      : undefined,

    policy: root.policy
      ? {
          mode: str((root.policy as YamlNode)?.mode, 'balanced'),
          approval: (root.policy as YamlNode)?.approval
            ? {
                timeoutSec: num(
                  ((root.policy as YamlNode)?.approval as YamlNode)?.timeout_sec,
                  120,
                  'policy.approval.timeout_sec',
                ),
                timeoutAction: str(
                  ((root.policy as YamlNode)?.approval as YamlNode)?.timeout_action,
                  'deny',
                  'policy.approval.timeout_action',
                ),
              }
            : undefined,
        }
      : undefined,

    // Harness: map snake_case YAML → camelCase for Zod schema
    harness: (() => {
      const hc = root.harness as YamlNode;
      if (!hc) return undefined;
      const ht = hc.trigger as YamlNode;
      const hr = hc.rate_limit as YamlNode;
      const hp = hc.proposal as YamlNode;
      const hi = hc.interactive as YamlNode;
      return {
        enabled: hc.enabled !== undefined ? Boolean(hc.enabled) : undefined,
        channels: hc.channels,
        trigger: ht
          ? {
              minIdenticalRetries: num(ht.min_identical_retries, 3, 'ht.min_identical_retries'),
              minExplorationSteps: num(ht.min_exploration_steps, 8, 'ht.min_exploration_steps'),
              minConsecutiveErrors: num(ht.min_consecutive_errors, 3, 'ht.min_consecutive_errors'),
              minDependencyErrors: num(ht.min_dependency_errors, 2, 'ht.min_dependency_errors'),
            }
          : undefined,
        rateLimit: hr
          ? {
              cooldownMinutes: num(hr.cooldown_minutes, 30, 'hr.cooldown_minutes'),
              maxPerHour: num(hr.max_per_hour, 2, 'hr.max_per_hour'),
              maxPerDay: num(hr.max_per_day, 10, 'hr.max_per_day'),
              maxAutoApplyPerDay: num(hr.max_auto_apply_per_day, 5, 'hr.max_auto_apply_per_day'),
            }
          : undefined,
        proposal: hp
          ? {
              model: str(hp.model, 'default', 'hp.model'),
              maxEditsPerProposal: num(hp.max_edits_per_proposal, 5, 'hp.max_edits_per_proposal'),
            }
          : undefined,
        interactive: {
          enabled: hc.enabled !== undefined ? Boolean(hc.enabled) : true,
          ...(hi?.approval ? { approval: hi.approval } : {}),
        },
        rules: hc.rules,
      };
    })(),
  };

  applyConfigLeaves(root, raw);

  if (configIssues.length > 0) {
    const details = configIssues
      .map((i) => `  - ${yamlKeyFromLabel(i.key)}: ${i.message}`)
      .join('\n');
    throw new Error(
      `Invalid config.yaml: ${configIssues.length} value(s) have the wrong type.\n${details}\n` +
        `Fix these keys (or remove them to accept defaults). Numeric strings are accepted so ${'$'}{ENV}` +
        ` interpolation keeps working.`,
    );
  }

  return raw;
}

// ─── Sub-mappers ───

function mapCustomProviders(yamlVal: unknown): CustomProviderConfig[] | undefined {
  if (!yamlVal || typeof yamlVal !== 'object') return undefined;
  const providers: CustomProviderConfig[] = [];
  for (const [name, cfg] of Object.entries(yamlVal as Record<string, unknown>)) {
    const p = cfg as Record<string, unknown>;
    if (!p.api_key || !p.base_url || !Array.isArray(p.models)) continue;
    const models: CustomModelConfig[] = p.models.map((m: any) => ({
      id: str(m.id, '', 'm.id'),
      name: str(m.name, m.id ?? '', 'm.name'),
      api: str(m.api, 'openai-completions', 'm.api'),
      reasoning: m.reasoning !== undefined ? Boolean(m.reasoning) : undefined,
      contextWindow: m.context_window ? num(m.context_window, 0, 'm.context_window') : undefined,
      maxTokens: m.max_tokens ? num(m.max_tokens, 0, 'm.max_tokens') : undefined,
      input: Array.isArray(m.input) ? (m.input as ('text' | 'image')[]) : undefined,
      compat: mapCompat(m.compat),
      cost: m.cost
        ? {
            input: num(m.cost.input, 0, 'm.cost.input'),
            output: num(m.cost.output, 0, 'm.cost.output'),
            cacheRead: m.cost.cache_read ? num(m.cost.cache_read, 0, 'm.cost.cache_read') : 0,
            cacheWrite: m.cost.cache_write ? num(m.cost.cache_write, 0, 'm.cost.cache_write') : 0,
          }
        : undefined,
    }));
    providers.push({
      provider: name,
      apiKey: str(p.api_key, '', 'p.api_key'),
      baseUrl: str(p.base_url, '', 'p.base_url'),
      models,
    });
  }
  return providers.length > 0 ? providers : undefined;
}

function mapProviderKeys(
  yamlVal: unknown,
): Record<string, { apiKey?: string; baseUrl?: string; accountId?: string }> {
  const result: Record<string, { apiKey?: string; baseUrl?: string; accountId?: string }> = {};
  if (!yamlVal || typeof yamlVal !== 'object') return result;
  for (const [name, cfg] of Object.entries(yamlVal as Record<string, unknown>)) {
    const c = cfg as Record<string, unknown>;
    result[name] = {
      apiKey: c.api_key ? str(c.api_key, '', 'c.api_key') : undefined,
      baseUrl: c.base_url ? str(c.base_url, '', 'c.base_url') : undefined,
      accountId:
        c.account_id || c.accountId
          ? str(c.account_id ?? c.accountId, '', 'c.account_id')
          : undefined,
    };
  }
  return result;
}

function mapCompat(yamlVal: unknown): Record<string, unknown> | undefined {
  if (!yamlVal || typeof yamlVal !== 'object') return undefined;
  const raw = yamlVal as Record<string, unknown>;
  const mapped: Record<string, unknown> = {};
  const consumed = new Set<string>();
  const assign = (from: string, to: string) => {
    if (raw[from] !== undefined) {
      mapped[to] = raw[from];
      consumed.add(from);
    }
  };

  assign('supports_store', 'supportsStore');
  assign('supports_developer_role', 'supportsDeveloperRole');
  assign('supports_reasoning_effort', 'supportsReasoningEffort');
  assign('supports_usage_in_streaming', 'supportsUsageInStreaming');
  assign('max_tokens_field', 'maxTokensField');
  assign('requires_tool_result_name', 'requiresToolResultName');
  assign('requires_assistant_after_tool_result', 'requiresAssistantAfterToolResult');
  assign('requires_thinking_as_text', 'requiresThinkingAsText');
  assign(
    'requires_reasoning_content_on_assistant_messages',
    'requiresReasoningContentOnAssistantMessages',
  );
  assign('thinking_format', 'thinkingFormat');
  assign('cache_control_format', 'cacheControlFormat');
  assign('send_session_affinity_headers', 'sendSessionAffinityHeaders');
  assign('supports_long_cache_retention', 'supportsLongCacheRetention');
  assign('session_affinity_format', 'sessionAffinityFormat');
  assign('zai_tool_stream', 'zaiToolStream');
  assign('supports_strict_mode', 'supportsStrictMode');

  for (const [key, value] of Object.entries(raw)) {
    if (!consumed.has(key) && !key.includes('_')) mapped[key] = value;
  }

  return Object.keys(mapped).length > 0 ? mapped : undefined;
}

/** Parse the `computer_use.devices` map (camelCase in, camelCase out). */
function mapComputerUseDevices(
  raw: unknown,
): Record<string, import('./types.js').ComputerUseDeviceConfig> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, import('./types.js').ComputerUseDeviceConfig> = {};
  for (const [deviceId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const d = value as Record<string, unknown>;
    const sshRaw = d.ssh;
    const nodeRaw = d.node;
    const helperRaw = d.windows_helper ?? d.windowsHelper;
    out[deviceId] = {
      platform:
        d.platform !== undefined ? str(d.platform, '', `devices.${deviceId}.platform`) : undefined,
      provider:
        d.provider !== undefined
          ? (str(d.provider, '', `devices.${deviceId}.provider`) as
              'auto' | 'ssh' | 'local' | 'node' | 'windows-helper' | 'windows:helper')
          : undefined,
      label: d.label !== undefined ? str(d.label, '', `devices.${deviceId}.label`) : undefined,
      aliases:
        d.aliases !== undefined ? strList(d.aliases, '', `devices.${deviceId}.aliases`) : undefined,
      allowedApps:
        d.allowed_apps !== undefined
          ? strList(d.allowed_apps, '', `devices.${deviceId}.allowed_apps`)
          : d.allowedApps !== undefined
            ? strList(d.allowedApps, '', `devices.${deviceId}.allowedApps`)
            : undefined,
      enabled: d.enabled !== undefined ? Boolean(d.enabled) : undefined,
      // Flat connection fields: the device editor writes them, and
      // `normalizeComputerUseSettings()` reads them when no nested block exists.
      url: d.url !== undefined ? str(d.url, '', `devices.${deviceId}.url`) : undefined,
      token: d.token !== undefined ? str(d.token, '', `devices.${deviceId}.token`) : undefined,
      host: d.host !== undefined ? str(d.host, '', `devices.${deviceId}.host`) : undefined,
      user: d.user !== undefined ? str(d.user, '', `devices.${deviceId}.user`) : undefined,
      keyPath:
        d.key_path !== undefined
          ? str(d.key_path, '', `devices.${deviceId}.key_path`)
          : d.keyPath !== undefined
            ? str(d.keyPath, '', `devices.${deviceId}.keyPath`)
            : undefined,
      port: d.port !== undefined ? num(d.port, 22, `devices.${deviceId}.port`) : undefined,
      jumpHost:
        d.jump_host !== undefined
          ? str(d.jump_host, '', `devices.${deviceId}.jump_host`)
          : d.jumpHost !== undefined
            ? str(d.jumpHost, '', `devices.${deviceId}.jumpHost`)
            : undefined,
      display:
        d.display !== undefined ? str(d.display, ':0', `devices.${deviceId}.display`) : undefined,
      hostKeyChecking:
        d.host_key_checking !== undefined || d.hostKeyChecking !== undefined
          ? str(
              d.host_key_checking ?? d.hostKeyChecking,
              'accept-new',
              `devices.${deviceId}.host_key_checking`,
            ) === 'strict'
            ? ('strict' as const)
            : ('accept-new' as const)
          : undefined,
      knownHostsPath:
        d.known_hosts_path !== undefined || d.knownHostsPath !== undefined
          ? str(d.known_hosts_path ?? d.knownHostsPath, '', `devices.${deviceId}.known_hosts_path`)
          : undefined,
      // Windows user-activity guard overrides; the platform-specific section is
      // flat on the device, so both spellings are accepted like the SSH fields.
      userActiveWaitMs:
        d.user_active_wait_ms !== undefined
          ? num(d.user_active_wait_ms, 2000, `devices.${deviceId}.user_active_wait_ms`)
          : d.userActiveWaitMs !== undefined
            ? num(d.userActiveWaitMs, 2000, `devices.${deviceId}.userActiveWaitMs`)
            : undefined,
      userActiveMs:
        d.user_active_ms !== undefined
          ? num(d.user_active_ms, 3000, `devices.${deviceId}.user_active_ms`)
          : d.userActiveMs !== undefined
            ? num(d.userActiveMs, 3000, `devices.${deviceId}.userActiveMs`)
            : undefined,
      adb:
        d.adb && typeof d.adb === 'object'
          ? (() => {
              const adb = d.adb as Record<string, unknown>;
              return {
                path: str(adb.path, 'adb', `devices.${deviceId}.adb.path`),
                serial:
                  adb.serial !== undefined
                    ? str(adb.serial, '', `devices.${deviceId}.adb.serial`)
                    : undefined,
                manageScreen:
                  adb.manageScreen !== undefined
                    ? Boolean(adb.manageScreen)
                    : adb.manage_screen !== undefined
                      ? Boolean(adb.manage_screen)
                      : false,
              };
            })()
          : undefined,
      ssh:
        sshRaw && typeof sshRaw === 'object'
          ? (() => {
              const s = sshRaw as Record<string, unknown>;
              return {
                host: str(s.host, '', `devices.${deviceId}.ssh.host`),
                user: str(s.user, '', `devices.${deviceId}.ssh.user`),
                keyPath: str(s.key_path ?? s.keyPath, '', `devices.${deviceId}.ssh.key_path`),
                port: num(s.port, 22, `devices.${deviceId}.ssh.port`),
                jumpHost: str(s.jump_host ?? s.jumpHost, '', `devices.${deviceId}.ssh.jump_host`),
                display: str(s.display, ':0', `devices.${deviceId}.ssh.display`),
                hostKeyChecking:
                  str(s.host_key_checking ?? s.hostKeyChecking, 'accept-new') === 'strict'
                    ? ('strict' as const)
                    : ('accept-new' as const),
                knownHostsPath: str(
                  s.known_hosts_path ?? s.knownHostsPath,
                  '',
                  `devices.${deviceId}.ssh.known_hosts_path`,
                ),
                platform: s.platform
                  ? str(s.platform, '', `devices.${deviceId}.ssh.platform`)
                  : undefined,
              };
            })()
          : undefined,
      node:
        nodeRaw && typeof nodeRaw === 'object'
          ? (() => {
              const n = nodeRaw as Record<string, unknown>;
              return {
                url: str(n.url, '', `devices.${deviceId}.node.url`),
                token:
                  n.token !== undefined
                    ? str(n.token, '', `devices.${deviceId}.node.token`)
                    : undefined,
                adb:
                  n.adb && typeof n.adb === 'object'
                    ? (() => {
                        const adb = n.adb as Record<string, unknown>;
                        return {
                          path: str(adb.path, 'adb', `devices.${deviceId}.node.adb.path`),
                          serial:
                            adb.serial !== undefined
                              ? str(adb.serial, '', `devices.${deviceId}.node.adb.serial`)
                              : undefined,
                          manageScreen:
                            adb.manageScreen !== undefined
                              ? Boolean(adb.manageScreen)
                              : adb.manage_screen !== undefined
                                ? Boolean(adb.manage_screen)
                                : false,
                        };
                      })()
                    : undefined,
              };
            })()
          : undefined,
      windowsHelper:
        helperRaw && typeof helperRaw === 'object'
          ? {
              url: str(
                (helperRaw as Record<string, unknown>).url,
                '',
                `devices.${deviceId}.windows_helper.url`,
              ),
              token:
                (helperRaw as Record<string, unknown>).token !== undefined
                  ? str(
                      (helperRaw as Record<string, unknown>).token,
                      '',
                      `devices.${deviceId}.windows_helper.token`,
                    )
                  : undefined,
            }
          : undefined,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Computer Use devices: camelCase (JS config) → snake_case (config.yaml). */
function toYamlComputerUseDevices(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const d = value as Record<string, unknown>;
    const device: Record<string, unknown> = {};
    const copy = (from: string, to: string) => {
      if (d[from] !== undefined) device[to] = d[from];
    };
    copy('platform', 'platform');
    copy('provider', 'provider');
    copy('label', 'label');
    copy('aliases', 'aliases');
    copy('allowedApps', 'allowed_apps');
    copy('enabled', 'enabled');
    copy('url', 'url');
    copy('token', 'token');
    copy('host', 'host');
    copy('user', 'user');
    copy('keyPath', 'key_path');
    copy('port', 'port');
    copy('jumpHost', 'jump_host');
    copy('display', 'display');
    copy('hostKeyChecking', 'host_key_checking');
    copy('knownHostsPath', 'known_hosts_path');
    copy('userActiveWaitMs', 'user_active_wait_ms');
    copy('userActiveMs', 'user_active_ms');
    copy('adb', 'adb');
    if (d.ssh && typeof d.ssh === 'object') {
      const s = d.ssh as Record<string, unknown>;
      const ssh: Record<string, unknown> = {};
      for (const key of ['host', 'user', 'port', 'display', 'platform']) {
        if (s[key] !== undefined) ssh[key] = s[key];
      }
      if (s.keyPath !== undefined) ssh.key_path = s.keyPath;
      if (s.jumpHost !== undefined) ssh.jump_host = s.jumpHost;
      if (s.hostKeyChecking !== undefined) ssh.host_key_checking = s.hostKeyChecking;
      if (s.knownHostsPath !== undefined) ssh.known_hosts_path = s.knownHostsPath;
      device.ssh = ssh;
    }
    if (d.node !== undefined) device.node = d.node;
    if (d.windowsHelper !== undefined) device.windows_helper = d.windowsHelper;
    out[id] = device;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mapAgents(yamlVal: unknown): AgentConfig[] | undefined {
  if (!yamlVal || typeof yamlVal !== 'object') return undefined;
  const agents: AgentConfig[] = [];
  for (const [id, a] of Object.entries(yamlVal as Record<string, unknown>)) {
    const o = a as Record<string, unknown>;
    const modelCfg = o.model as Record<string, unknown> | undefined;
    const toolsCfg = o.tools as Record<string, unknown> | undefined;
    const spawnCfg = o.spawn as Record<string, unknown> | undefined;
    const extCfg = o.extensions as Record<string, unknown> | undefined;
    agents.push({
      id,
      name: str(o.name, id, 'o.name'),
      description: o.description ? str(o.description, '', 'o.description') : undefined,
      system_prompt: o.system_prompt ? str(o.system_prompt, '', 'o.system_prompt') : undefined,
      model: modelCfg
        ? {
            primary: modelCfg.primary ? str(modelCfg.primary, '', 'modelCfg.primary') : undefined,
            fallback: modelCfg.fallback
              ? strList(modelCfg.fallback, '', 'modelCfg.fallback')
              : undefined,
            transport: modelCfg.transport
              ? str(modelCfg.transport, '', 'modelCfg.transport')
              : undefined,
            max_retry: modelCfg.max_retry
              ? num(modelCfg.max_retry, 0, 'modelCfg.max_retry')
              : undefined,
          }
        : undefined,
      tools: toolsCfg
        ? {
            profile: toolsCfg.profile
              ? (str(toolsCfg.profile, '', 'toolsCfg.profile') as ToolProfileId)
              : undefined,
            add: toolsCfg.add ? strList(toolsCfg.add, '', 'toolsCfg.add') : undefined,
            deny: toolsCfg.deny ? strList(toolsCfg.deny, '', 'toolsCfg.deny') : undefined,
          }
        : undefined,
      spawn: spawnCfg
        ? {
            enabled: spawnCfg.enabled !== undefined ? Boolean(spawnCfg.enabled) : undefined,
            max_parallel: spawnCfg.max_parallel
              ? num(spawnCfg.max_parallel, 0, 'spawnCfg.max_parallel')
              : undefined,
            allowed_personas: spawnCfg.allowed_personas
              ? strList(spawnCfg.allowed_personas, '', 'spawnCfg.allowed_personas')
              : undefined,
          }
        : undefined,
      extensions: extCfg
        ? {
            disable: extCfg.disable ? strList(extCfg.disable, '', 'extCfg.disable') : undefined,
          }
        : undefined,
      channels: o.channels ? strList(o.channels, '', 'o.channels') : undefined,
      computer_use_device:
        o.computer_use_device !== undefined
          ? str(o.computer_use_device, '', 'o.computer_use_device')
          : o.computerUseDevice !== undefined
            ? str(o.computerUseDevice, '', 'o.computerUseDevice')
            : undefined,
    });
  }
  return agents.length > 0 ? agents : undefined;
}

// ─── JS Config → YAML (inverse of yamlToAppConfigRaw) ───

/**
 * Convert JS-shaped config back to YAML structure.
 * Inverse of yamlToAppConfigRaw() — when the read-side mapping changes,
 * this function must be updated together with it.
 *
 * @param jsConfig - JS-shaped config (partial updates, only changed fields)
 * @param existingYaml - Current YAML for resolving partial data (e.g. piAi.provider without piAi.model)
 */
export function jsConfigToYaml(
  jsConfig: Record<string, unknown>,
  existingYaml: Record<string, unknown>,
): Record<string, unknown> {
  const yaml: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(jsConfig)) {
    if (value === undefined) continue;

    switch (key) {
      // ─── piAi → provider ───
      case 'piAi': {
        const piAi = value as Record<string, unknown>;
        const curProvider = (existingYaml.provider as Record<string, unknown>) || {};
        yaml.provider = { ...curProvider };
        const p = yaml.provider as Record<string, unknown>;

        // provider + model → model ref
        if (piAi.provider !== undefined || piAi.model !== undefined) {
          const curRef = (curProvider.primary as string) || '';
          const slashIdx = curRef.indexOf('/');
          const curProv = slashIdx >= 0 ? curRef.slice(0, slashIdx) : curRef;
          const curModel = slashIdx >= 0 ? curRef.slice(slashIdx + 1) : curRef;
          const newProv = piAi.provider !== undefined ? String(piAi.provider) : curProv;
          const newModel = piAi.model !== undefined ? String(piAi.model) : curModel;
          p.primary = `${newProv}/${newModel}`;
        }

        if (piAi.reasoningModel !== undefined) p.reasoning = piAi.reasoningModel;
        if (piAi.apiKey !== undefined) p.api_key = piAi.apiKey;
        if (piAi.baseUrl !== undefined) p.base_url = piAi.baseUrl;
        break;
      }

      // ─── Simple renames ───
      case 'setupWizardDone':
        yaml.setup_wizard_done = value;
        break;

      // ─── memoryAuxModels → memory_aux_models ───
      case 'memoryAuxModels': {
        const mam = value as Record<string, unknown>;
        yaml.memory_aux_models = {
          ...((existingYaml.memory_aux_models as Record<string, unknown>) || {}),
        };
        const m = yaml.memory_aux_models as Record<string, unknown>;
        if (mam.primary !== undefined) m.primary = mam.primary;
        if (mam.fallback_models !== undefined) m.fallback_models = mam.fallback_models;
        if (mam.thinking !== undefined) m.thinking = mam.thinking;
        if (mam.temperature !== undefined) m.temperature = mam.temperature;
        break;
      }

      // ─── providerKeys / provider_keys (camelCase JS or snake_case from frontend) → provider_keys ───
      case 'providerKeys':
      case 'provider_keys': {
        const pks: Record<string, unknown> = {};
        for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
          const e = entry as Record<string, unknown>;
          pks[name] = {
            api_key: e.apiKey || e.api_key || undefined,
            base_url: e.baseUrl || e.base_url || undefined,
            account_id: e.accountId || e.account_id || undefined,
          };
        }
        yaml.provider_keys = pks;
        break;
      }

      // ─── customProviders → custom_providers ───
      case 'customProviders': {
        const cps: Record<string, unknown> = {};
        for (const cp of value as Array<Record<string, unknown>>) {
          cps[cp.provider as string] = {
            api_key: cp.apiKey,
            base_url: cp.baseUrl,
            models: (cp.models as Array<Record<string, unknown>>)?.map(
              (m: Record<string, unknown>) => ({
                id: m.id,
                name: m.name,
                api: m.api,
                reasoning: m.reasoning,
                context_window: m.contextWindow ?? m.context_window,
                max_tokens: m.maxTokens ?? m.max_tokens,
                input: m.input,
                cost: m.cost
                  ? {
                      input: (m.cost as Record<string, unknown>).input,
                      output: (m.cost as Record<string, unknown>).output,
                      cache_read:
                        (m.cost as Record<string, unknown>).cacheRead ??
                        (m.cost as Record<string, unknown>).cache_read ??
                        0,
                      cache_write:
                        (m.cost as Record<string, unknown>).cacheWrite ??
                        (m.cost as Record<string, unknown>).cache_write ??
                        0,
                    }
                  : undefined,
              }),
            ),
          };
        }
        yaml.custom_providers = cps;
        break;
      }

      // ─── multimodal.image.bridge → multimodal.image.bridge ───
      case 'multimodal.image.bridge':
      case 'visionBridge': {
        const vb = value as Record<string, unknown>;
        // Build the nested YAML path
        yaml.multimodal = { ...((existingYaml.multimodal as Record<string, unknown>) || {}) };
        const mm = yaml.multimodal as Record<string, unknown>;
        mm.image = { ...((mm.image as Record<string, unknown>) || {}) };
        const img = mm.image as Record<string, unknown>;
        img.bridge = { ...((img.bridge as Record<string, unknown>) || {}) };
        const v = img.bridge as Record<string, unknown>;
        if (vb.enabled !== undefined) v.enabled = vb.enabled;
        if (vb.modelRef !== undefined) v.model_ref = vb.modelRef;
        if (vb.apiKey !== undefined) v.api_key = vb.apiKey;
        if (vb.baseUrl !== undefined) v.base_url = vb.baseUrl;
        if (vb.timeoutMs !== undefined) v.timeout_ms = vb.timeoutMs;
        if (vb.maxNoteChars !== undefined) v.max_note_chars = vb.maxNoteChars;
        // Remove old vision_bridge key if it exists (migration)
        delete yaml.vision_bridge;
        break;
      }

      // ─── computerUse → computer_use ───
      case 'computerUse': {
        const cu = value as Record<string, unknown>;
        yaml.computer_use = {
          ...((existingYaml.computer_use as Record<string, unknown>) || {}),
        };
        const c = yaml.computer_use as Record<string, unknown>;
        if (cu.enabled !== undefined) c.enabled = cu.enabled;
        if (cu.allowedApps !== undefined) c.allowed_apps = cu.allowedApps;
        if (cu.allowedAgents !== undefined) c.allowed_agents = cu.allowedAgents;
        if (cu.approvalWhitelist !== undefined) c.approval_whitelist = cu.approvalWhitelist;
        if (cu.focusFallbackPolicy !== undefined) {
          c.focus_fallback_policy = cu.focusFallbackPolicy;
        }
        if (cu.refTtlSeconds !== undefined) c.ref_ttl_seconds = cu.refTtlSeconds;
        if (cu.witnessEnabled !== undefined) c.witness_enabled = cu.witnessEnabled;
        if (cu.defaultMaxElements !== undefined) c.default_max_elements = cu.defaultMaxElements;
        if (cu.uiaConnectTimeoutMs !== undefined) {
          c.uia_connect_timeout_ms = cu.uiaConnectTimeoutMs;
        }
        if (cu.uiaTransactionTimeoutMs !== undefined) {
          c.uia_transaction_timeout_ms = cu.uiaTransactionTimeoutMs;
        }
        if (cu.userActiveWaitMs !== undefined) {
          c.user_active_wait_ms = cu.userActiveWaitMs;
        }
        if (cu.devices !== undefined) {
          const devices = toYamlComputerUseDevices(cu.devices);
          if (devices) c.devices = devices;
          else delete c.devices;
        }
        if (cu.defaultDevice !== undefined) {
          // An empty selection removes the key instead of persisting "".
          if (cu.defaultDevice === '') delete c.default_device;
          else c.default_device = cu.defaultDevice;
        }
        break;
      }

      // ─── policy → policy ───
      case 'policy': {
        const pol = value as Record<string, unknown>;
        yaml.policy = {
          ...((existingYaml.policy as Record<string, unknown>) || {}),
        };
        const p = yaml.policy as Record<string, unknown>;
        if (pol.mode !== undefined) p.mode = pol.mode;
        if (pol.approval) {
          const appr = pol.approval as Record<string, unknown>;
          p.approval = { ...((p.approval as Record<string, unknown>) || {}) };
          const a = p.approval as Record<string, unknown>;
          if (appr.timeoutSec !== undefined) a.timeout_sec = appr.timeoutSec;
          if (appr.timeoutAction !== undefined) a.timeout_action = appr.timeoutAction;
        }
        break;
      }

      // ─── orchestrator → orchestrator ───
      case 'orchestrator': {
        const orch = value as Record<string, unknown>;
        yaml.orchestrator = {
          ...((existingYaml.orchestrator as Record<string, unknown>) || {}),
        };
        const o = yaml.orchestrator as Record<string, unknown>;
        if (orch.enabled !== undefined) o.enabled = orch.enabled;
        if (orch.inheritApprovals !== undefined) o.inherit_approvals = orch.inheritApprovals;
        break;
      }

      // ─── smart_agent_team (already snake_case) ───
      case 'smart_agent_team':
        yaml.smart_agent_team = value;
        break;

      // ─── agent (P1 M6, already snake_case) ───
      case 'agent':
        yaml.agent = value;
        break;

      // ─── mcp: deliberately NOT round-tripped ───
      // The MCP section is camelCase in AppConfig but snake_case in YAML, so
      // the `default:` branch would write keys the loader cannot read back and
      // silently destroy the user's MCP config on the next load. MCP edits are
      // owned exclusively by /api/mcp/* through mutateConfigYaml(); a generic
      // config PUT must leave the existing section untouched.
      case 'mcp':
        break;

      // ────── judge (camelCase JS → snake_case YAML) ───────
      case 'judge': {
        const j = value as Record<string, unknown>;
        const yj = { ...((existingYaml.judge as Record<string, unknown>) || {}) };
        if (j.enabled !== undefined) yj.enabled = j.enabled;
        if (j.provider !== undefined) yj.provider = j.provider;
        if (j.modelRef !== undefined) yj.model_ref = j.modelRef;
        if (j.fallbackTiers !== undefined) yj.fallback_tiers = j.fallbackTiers;
        if (j.chain !== undefined) yj.chain = j.chain;
        if (j.routes !== undefined) yj.routes = j.routes;
        if (j.modes !== undefined) yj.modes = j.modes;
        if (j.judges !== undefined) yj.judges = j.judges;
        if (j.timeoutMs !== undefined) yj.timeout_ms = j.timeoutMs;
        if (j.recordState !== undefined) yj.record_state = j.recordState;
        if (j.features !== undefined) {
          const f = j.features as Record<string, unknown>;
          const yf = { ...((yj.features as Record<string, unknown>) || {}) };
          if (f.testLogFold !== undefined) yf.test_log_fold = f.testLogFold;
          if (f.admission !== undefined) {
            const fu = f.admission as Record<string, unknown>;
            const ya = { ...((yf.admission as Record<string, unknown>) || {}) };
            if (fu.chunkSizeChars !== undefined) ya.chunk_size_chars = fu.chunkSizeChars;
            if (fu.keepThreshold !== undefined) ya.keep_threshold = fu.keepThreshold;
            yf.admission = ya;
          }
          yj.features = yf;
        }
        yaml.judge = yj;
        break;
      }

      // ────── archive (camelCase JS → YAML) ───────
      // Merged into the existing section rather than replacing it, so a future
      // key added to `archive:` by hand survives a WebUI save.
      case 'archive': {
        const a = value as Record<string, unknown>;
        const ya = { ...((existingYaml.archive as Record<string, unknown>) || {}) };
        if (a.auto !== undefined) {
          const au = a.auto as Record<string, unknown>;
          const yau = { ...((ya.auto as Record<string, unknown>) || {}) };
          if (au.enabled !== undefined) yau.enabled = au.enabled;
          if (au.days !== undefined) yau.days = au.days;
          ya.auto = yau;
        }
        yaml.archive = ya;
        break;
      }

      // ────── conversationSearch → conversation_search ───────
      case 'conversationSearch':
      case 'conversation_search': {
        const cs = value as Record<string, unknown>;
        const ycs = { ...((existingYaml.conversation_search as Record<string, unknown>) || {}) };
        if (cs.enabled !== undefined) ycs.enabled = cs.enabled;
        if (cs.autoInjectMaxItems !== undefined) ycs.auto_inject_max_items = cs.autoInjectMaxItems;
        yaml.conversation_search = ycs;
        break;
      }

      // ────── notes → notes ───────
      // The nested keys must be written snake_case. `buildNotesSection()` accepts the
      // camelCase form too (so a hand-written file keeps working), but with `??`
      // precedence: a section holding BOTH would silently prefer the old snake_case
      // value, and every save from the WebUI would look applied while nothing changed.
      // Writing only snake_case makes that state unreachable.
      case 'notes': {
        const nt = value as Record<string, unknown>;
        const cur = (existingYaml.notes as Record<string, unknown>) || {};
        const yn: Record<string, unknown> = { ...cur };
        if (nt.enabled !== undefined) yn.enabled = nt.enabled;
        if (nt.logRetentionDays !== undefined) yn.log_retention_days = nt.logRetentionDays;

        const cap = nt.capture as Record<string, unknown> | undefined;
        if (cap) {
          const ycap = { ...((cur.capture as Record<string, unknown>) || {}) };
          if (cap.modelRef !== undefined) ycap.model_ref = cap.modelRef;
          if (cap.maxNotesPerCapture !== undefined)
            ycap.max_notes_per_capture = cap.maxNotesPerCapture;
          if (cap.sessionRows !== undefined) ycap.session_rows = cap.sessionRows;
          if (cap.includeTools !== undefined) ycap.include_tools = cap.includeTools;
          if (cap.thinking !== undefined) ycap.thinking = cap.thinking;
          if (cap.temperature !== undefined) ycap.temperature = cap.temperature;
          if (cap.redact !== undefined) ycap.redact = cap.redact;
          if (cap.bodyMaxChars !== undefined) ycap.body_max_chars = cap.bodyMaxChars;
          if (cap.maxOutputTokens !== undefined) ycap.max_output_tokens = cap.maxOutputTokens;
          yn.capture = ycap;
        }

        const bl = nt.ball as Record<string, unknown> | undefined;
        if (bl) {
          const ybl = { ...((cur.ball as Record<string, unknown>) || {}) };
          if (bl.show !== undefined) ybl.show = bl.show;
          yn.ball = ybl;
        }

        yaml.notes = yn;
        break;
      }

      // ─── multimodal (already snake_case) ───
      case 'multimodal':
        yaml.multimodal = value;
        break;

      // ─── Channels ───
      case 'feishu':
      case 'telegram':
      case 'wechat':
      case 'qq': {
        const channels = (yaml.channels || existingYaml.channels || {}) as Record<string, unknown>;
        yaml.channels = channels;
        const chKey = key; // feishu/telegram/wechat/qq — same name in YAML
        channels[chKey] = {
          ...((channels[chKey] as Record<string, unknown>) || {}),
          ...(value as Record<string, unknown>),
        };
        // Map feishu.wsEnabled → connection_mode
        if (key === 'feishu' && (value as Record<string, unknown>).wsEnabled !== undefined) {
          const f = channels.feishu as Record<string, unknown>;
          f.connection_mode = (value as Record<string, unknown>).wsEnabled
            ? 'websocket'
            : 'webhook';
          delete f.wsEnabled;
        }
        break;
      }

      // ─── Sections with snake_case sub-fields (memory, tools) ───
      case 'memory': {
        const mem = value as Record<string, unknown>;
        yaml.memory = {
          ...((existingYaml.memory as Record<string, unknown>) || {}),
        };
        const m = yaml.memory as Record<string, unknown>;
        // Top-level memory fields
        const memTopMap: Record<string, string> = {
          autoRecall: 'auto_recall',
          autoRecallFrequency: 'auto_recall_frequency',
          autoCapture: 'auto_capture',
          recallTopK: 'recall_top_k',
          recallMinScore: 'recall_min_score',
          summarizeInterval: 'summarize_interval',
          outputLanguage: 'output_language',
          decayHalfLifeDays: 'decay_half_life_days',
          embeddingCacheMaxEntries: 'embedding_cache_max_entries',
          queryEmbeddingTimeoutMs: 'query_embedding_timeout_ms',
        };
        for (const [jsKey, yamlKey] of Object.entries(memTopMap)) {
          if (mem[jsKey] !== undefined) m[yamlKey] = mem[jsKey];
        }
        // Sub-sections. `provenanceBackfill` and `capture` carry snake_case
        // inner keys in AppConfig (the loader passes them through as YAML
        // spellings), so the spread below round-trips them verbatim.
        for (const sub of [
          'hygiene',
          'persona',
          'sceneClustering',
          'maintenance',
          'autoCompress',
          'provenanceBackfill',
          'capture',
        ]) {
          if (mem[sub]) {
            const subMap: Record<string, string> = {
              hygiene: 'hygiene',
              persona: 'persona',
              sceneClustering: 'scene_clustering',
              maintenance: 'maintenance',
              autoCompress: 'auto_compress',
              provenanceBackfill: 'provenance_backfill',
              capture: 'capture',
            };
            m[subMap[sub]] = {
              ...((m[subMap[sub]] as Record<string, unknown>) || {}),
              ...(mem[sub] as Record<string, unknown>),
            };
          }
        }
        if (mem.embeddingCircuitBreaker) {
          const ecb = mem.embeddingCircuitBreaker as Record<string, unknown>;
          m.embedding_circuit_breaker = {
            ...((m.embedding_circuit_breaker as Record<string, unknown>) || {}),
          };
          const e = m.embedding_circuit_breaker as Record<string, unknown>;
          if (ecb.failureThreshold !== undefined) e.failure_threshold = ecb.failureThreshold;
          if (ecb.cooldownSec !== undefined) e.cooldown_sec = ecb.cooldownSec;
        }
        if (mem.offloading) {
          const off = mem.offloading as Record<string, unknown>;
          m.offloading = { ...((m.offloading as Record<string, unknown>) || {}) };
          const o = m.offloading as Record<string, unknown>;
          if (off.enabled !== undefined) o.enabled = off.enabled;
          if (off.maxRefsInContext !== undefined) o.max_refs_in_context = off.maxRefsInContext;
          if (off.preserveInMessages !== undefined) o.preserve_in_messages = off.preserveInMessages;
          if (off.retentionDays !== undefined) o.retention_days = off.retentionDays;
        }
        if (mem.mermaidCanvas) {
          const mc = mem.mermaidCanvas as Record<string, unknown>;
          m.mermaid_canvas = { ...((m.mermaid_canvas as Record<string, unknown>) || {}) };
          const n = m.mermaid_canvas as Record<string, unknown>;
          if (mc.enabled !== undefined) n.enabled = mc.enabled;
          if (mc.injectFormat !== undefined) n.inject_format = mc.injectFormat;
          if (mc.phaseTagging !== undefined) n.phase_tagging = mc.phaseTagging;
          if (mc.maxNodesInContext !== undefined) n.max_nodes_in_context = mc.maxNodesInContext;
        }
        break;
      }

      // ─── tools → tools (with shell sub-section) ───
      // ─── harness → harness (camelCase JS → snake_case YAML) ───
      case 'harness': {
        const h = value as Record<string, unknown>;
        const yh: Record<string, unknown> = {};

        if (h.enabled !== undefined) yh.enabled = h.enabled;

        // channels: same keys (webui, feishu, telegram, wechat, qq)
        if (h.channels) yh.channels = h.channels;

        // trigger: camelCase → snake_case
        if (h.trigger) {
          const t = h.trigger as Record<string, unknown>;
          yh.trigger = {};
          const yt = yh.trigger as Record<string, unknown>;
          if (t.minIdenticalRetries !== undefined) yt.min_identical_retries = t.minIdenticalRetries;
          if (t.minExplorationSteps !== undefined) yt.min_exploration_steps = t.minExplorationSteps;
          if (t.minConsecutiveErrors !== undefined)
            yt.min_consecutive_errors = t.minConsecutiveErrors;
        }

        // rateLimit → rate_limit (camelCase → snake_case)
        if (h.rateLimit) {
          const rl = h.rateLimit as Record<string, unknown>;
          yh.rate_limit = {};
          const yr = yh.rate_limit as Record<string, unknown>;
          if (rl.cooldownMinutes !== undefined) yr.cooldown_minutes = rl.cooldownMinutes;
          if (rl.maxPerHour !== undefined) yr.max_per_hour = rl.maxPerHour;
          if (rl.maxPerDay !== undefined) yr.max_per_day = rl.maxPerDay;
          if (rl.maxAutoApplyPerDay !== undefined)
            yr.max_auto_apply_per_day = rl.maxAutoApplyPerDay;
        }

        // proposal: same keys
        if (h.proposal) yh.proposal = h.proposal;

        // interactive.enabled → harness-level enabled; interactive.approval kept as-is
        if (h.interactive) {
          const inter = h.interactive as Record<string, unknown>;
          if (inter.enabled !== undefined) yh.enabled = inter.enabled;
          if (inter.approval) yh.interactive = { approval: inter.approval };
        }

        if (h.rules !== undefined) yh.rules = h.rules;

        yaml.harness = yh;
        break;
      }

      // ─── Unknown key — pass through as-is ───
      // A key with at least one table leaf is never "unknown": the table
      // already wrote its canonical YAML paths above, and passing the JS-shaped
      // value through as well would add a camelCase twin the loader cannot read
      // (e.g. `tools.shellEnabled` next to `tools.shell.enabled`).
      default:
        if (!TABLE_TOP_KEYS.has(key)) yaml[key] = value;
    }
  }

  writeConfigLeaves(jsConfig, yaml, existingYaml);

  return yaml;
}
