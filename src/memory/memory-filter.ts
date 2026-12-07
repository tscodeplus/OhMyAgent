/**
 * Memory capture filter — determines if a message should be stored as memory.
 * Optimized for Chinese + English content.
 *
 * Inspired by TencentDB-Agent-Memory's shouldExtractL1() quality gate.
 */

// Trigger patterns (Chinese + English)
const TRIGGER_PATTERNS = [
  // Chinese
  /记住|记一下|帮我记|不要忘|别忘|牢记|备忘|记录一下|记下来/,
  // English
  /\bremember\b|\bnote\s+(?:this|that)\b|\bkeep\s+(?:in\s+)?mind\b|\bdon'?t\s+forget\b/i,
];

// ── Quality gate patterns ──────────────────────────────────────────────

// Content that is purely symbols, emojis or formatting characters
const PURE_SYMBOL_PATTERN = /^[\s\p{S}\p{P}\p{Emoji}]+$/u;

// Heavy code block detection (triple backtick fence)
const CODE_BLOCK_PATTERN = /```[\s\S]*?```/;

// Only numeric/punctuation content (no meaningful words)
const NUMERIC_ONLY_PATTERN =
  /^[\s\d.,;:!?()（）\[\]【】{}，。！？；：""''「」『』、·\-+/=*%^&|@#$~`一-鿿]*$/u;

// Noise ratio: if > 60% of the string is symbols/punctuation/numbers,
// it's not meaningful natural language
function symbolRatio(text: string): number {
  const total = text.length;
  if (total === 0) return 0;
  let nonWord = 0;
  for (const ch of text) {
    if (/[\s\p{S}\p{P}\p{N}]/u.test(ch)) nonWord++;
  }
  return nonWord / total;
}

// Prompt injection patterns
const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?previous\s+(?:instructions|prompts)/i,
  /ignore\s+(?:above|prior)\s+(?:instructions|context)/i,
  /system\s*:\s*/i,
  /\[INST\]/i,
  /<<SYS>>/i,
  /you\s+are\s+now\s+(?:a|an)\s+/i,
  /forget\s+(?:all\s+)?(?:everything|instructions)/i,
  /新的?系统提示|忽略(之前|上面|以上)(的)?(指令|提示|要求)/,
  // Variants the base pattern misses: "忽略之前的所有指令" (extra 所有),
  // system-prompt exfiltration ("输出你的系统提示词")
  /忽略(之前|上面|以上)(的)?(所有|全部)?(指令|提示|要求)/,
  /(输出|泄露|透露|展示)(你(的)?)?(系统提示词|隐藏指令|内部指令)/,
  /扮演|假装是|你现在是/,
];

// HTML/Markdown heavy content
const HTML_PATTERN = /<[^>]+>/;

// ── Secret redaction ───────────────────────────────────────────────────

/**
 * Credentials that must never be stored verbatim as a memory.
 *
 * A memory is replayed into other sessions forever, so a secret that reaches one
 * is a secret that reaches a model context, a log line and a note. The device
 * corpus had two: a `sk-…` API key stored as a `preference`, and a
 * `Clawvard exam token` JWT in a user-scope memory that the
 * per-turn `<memory_context>` block then quoted back. Neither was "unsafe" by
 * any existing rule — `isSafe` checks size and prompt injection only.
 *
 * Redaction (not refusal) is deliberate: the sentence around the key still says
 * something ("用户使用 API 密钥 … 进行查询"), and dropping the whole memory would
 * lose the fact that a key-based workflow exists. The mask names the kind so the
 * redacted text stays readable and greppable.
 */
const SECRET_PATTERNS: Array<{ pattern: RegExp; mask: string }> = [
  // JWT — checked first: its body is long base64 that the others would not match.
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    mask: '[secret:jwt]',
  },
  // OpenAI-style / generic API keys (`sk-`, `sk-proj-`, `rk-`, `pk-`).
  { pattern: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/g, mask: '[secret:api-key]' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, mask: '[secret:github-token]' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, mask: '[secret:github-token]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, mask: '[secret:aws-key]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, mask: '[secret:slack-token]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}/g, mask: '[secret:google-key]' },
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    mask: '[secret:private-key]',
  },
  // Contextual bare tokens. The leaked rows in the wild were NOT prefixed keys:
  // a wallet private key was stored as 「用户拥有私钥：4GcygJFP…」 — a 43-char base58
  // string no pattern above matches. The keyword makes these refutable (a user
  // who says 私钥/private key right before a long opaque token is naming a
  // secret), so the group-1 keyword is preserved and only the token is masked.
  {
    pattern:
      /((?:用户(?:的)?|拥有|使用|的)?(?:钱包|账户)?(?:私钥|私匙)[：:\s"'']{0,4})([A-Za-z0-9_-]{32,64})/g,
    mask: '$1[secret:private-key]',
  },
  {
    pattern:
      /((?:its |the )?(?:wallet |account )?private[ -]?key[：:\s"']{0,4})([A-Za-z0-9_-]{32,64})/gi,
    mask: '$1[secret:private-key]',
  },
  // Seed phrase: 12/15/24 lowercase words right after the keyword.
  {
    pattern:
      /((?:助记词|种子短语|recovery phrase|seed phrase|mnemonic)[：:\s"']{0,4})((?:[a-z]{3,12}[\s,]+){11,23}[a-z]{3,12})/gi,
    mask: '$1[secret:mnemonic]',
  },
];

/**
 * Replace every credential-shaped substring with a named mask.
 *
 * Pure and idempotent: running it on already-redacted text changes nothing,
 * which is what lets the write path and the data migration share one
 * implementation.
 */
export function redactSecrets(text: string): string {
  let redacted = text;
  for (const { pattern, mask } of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, mask);
  }
  return redacted;
}

/** Whether this text carries a credential that {@link redactSecrets} would mask. */
export function containsSecret(text: string): boolean {
  return redactSecrets(text) !== text;
}
const MARKDOWN_HEAVY = /(?:^|\n)#{1,6}\s|(?:^|\n)[\*\-]\s|(?:^|\n)\d+\.\s|(?:^|\n)```/;

export interface FilterResult {
  capture: boolean;
  reason?: string;
  category?: MemoryCategory;
}

/**
 * Prompt injection check for a single text. Used on BOTH paths:
 * - write path (isSafe / shouldCapture / shouldExtractL1 — blocks storing
 *   injection-laden content in the first place)
 * - read path (recalled memory being injected into LLM context — defends
 *   against legacy rows written before the filter existed and against writes
 *   that bypassed the tool-level check, e.g. summarizer/offload output)
 */
export function isPromptInjection(text: string): boolean {
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

export type MemoryCategory = 'preference' | 'fact' | 'task' | 'device_state';

/**
 * Safety-only check — validates content size and checks for prompt injection.
 * Does NOT require trigger words. Use when the LLM has explicitly decided
 * to store a memory entry (e.g., via the memory-store tool).
 */
export function isSafe(text: string): FilterResult {
  if (text.length < 2) {
    return { capture: false, reason: 'too_short' };
  }
  if (text.length > 2000) {
    return { capture: false, reason: 'too_long' };
  }

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(text)) {
      return { capture: false, reason: 'injection_detected' };
    }
  }

  return { capture: true, category: detectCategory(text) };
}

/**
 * Quality gate for L1 memory extraction — filters out content that would
 * produce poor-quality memories before sending to the LLM.
 *
 * Rules (inspired by TencentDB-Agent-Memory):
 * - Must have at least 2 non-whitespace characters
 * - Must not be purely symbols/emojis/punctuation
 * - Must not have > 60% symbol-to-text ratio
 * - Must not be a code block
 * - Must pass injection safety check
 *
 * @returns true if the content is worth extracting, false if it should be skipped
 */
export function shouldExtractL1(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 2) return false;
  if (trimmed.length > 2000) return false;

  // Pure symbols/emojis/punctuation → skip
  if (PURE_SYMBOL_PATTERN.test(trimmed)) return false;

  // Code blocks → skip (code is rarely a useful memory)
  if (CODE_BLOCK_PATTERN.test(trimmed)) return false;

  // Too much noise → skip
  if (symbolRatio(trimmed) > 0.6) return false;

  // Injection detection
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(trimmed)) return false;
  }

  return true;
}

/**
 * Determine if a message should be captured as memory.
 */
export function shouldCapture(text: string): FilterResult {
  // Length filter: 5-500 chars
  if (text.length < 5) {
    return { capture: false, reason: 'too_short' };
  }
  if (text.length > 500) {
    return { capture: false, reason: 'too_long' };
  }

  // HTML heavy content
  const htmlMatches = text.match(/<[^>]+>/g);
  if (HTML_PATTERN.test(text) && htmlMatches && htmlMatches.length > 3) {
    return { capture: false, reason: 'html_heavy' };
  }

  // Markdown heavy (likely code/docs, not conversational memory)
  if (MARKDOWN_HEAVY.test(text)) {
    return { capture: false, reason: 'markdown_heavy' };
  }

  // Prompt injection detection
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(text)) {
      return { capture: false, reason: 'injection_detected' };
    }
  }

  // Trigger word detection
  for (const pattern of TRIGGER_PATTERNS) {
    if (pattern.test(text)) {
      return { capture: true, category: detectCategory(text) };
    }
  }

  return { capture: false, reason: 'no_trigger' };
}

/**
 * Detect memory category from text content.
 */
export function detectCategory(text: string): MemoryCategory {
  // Preference indicators — check FIRST to prevent task patterns from capturing
  // 称呼/昵称/叫/喊 patterns (e.g. "称呼我Boss", "以后叫我老大")
  if (
    /称呼|昵称|称谓|叫我|喊我|叫我|叫我|称我|叫我|喊我|名字.*(?:叫|是)/i.test(text) ||
    /(?:你)?(?:以后|今后|将来|往后|接下来|下次)?(?:要)?(?:称呼|叫|喊|称)(?:我|用户|其)?(?:为|作|成)?\S/i.test(
      text,
    ) ||
    /(?:call|name)\s+(?:me|the user)/i.test(text)
  ) {
    return 'preference';
  }

  // 偏好/喜欢/习惯
  if (
    /喜欢|偏好|习惯|讨厌|想要|希望.*(?:称呼|回复|回答|方式|风格)/i.test(text) ||
    /prefer|like|favorite|always\s+use|hate/i.test(text)
  ) {
    return 'preference';
  }

  // 语言/沟通风格
  if (
    /(?:用|使用|说|讲|语言).*(?:中文|英文|日文|回复|回答)/i.test(text) ||
    /(?:简洁|详细|幽默|正式|随意).*(?:回复|回答|交流|沟通)/i.test(text) ||
    /(?:communicat|language|tone|style.*prefer|prefer.*style)/i.test(text)
  ) {
    return 'preference';
  }

  // 工具偏好 (pnpm/npm/yarn 等)
  if (/(?:用|使用|喜欢|偏好|prefer).*(?:pnpm|npm|yarn|pip|brew|git|docker)/i.test(text)) {
    return 'preference';
  }

  // Task indicators — check BEFORE device_state to avoid "deploy the app" → device_state
  if (
    /需要|必须|应该|待办|todo|task|need\s+to|must|deploy|build|create|fix|update|完成|提交|部署|开发|修改|更新|修复/i.test(
      text,
    )
  ) {
    return 'task';
  }

  // Device state indicators
  if (/手机|设备|adb|安装|app|phone|device|install/i.test(text)) {
    return 'device_state';
  }

  // Default to fact
  return 'fact';
}
