// ---------------------------------------------------------------------------
// P4 — message intent → tool-subset conditional narrowing
// ---------------------------------------------------------------------------
//
// Static profiles define the capability boundary; tool-search handles surface
// size. This module adds the missing middle layer: for a single turn, narrow
// the profile-allowed surface to the tools relevant to the detected intent
// domain. Narrowing is intentionally conservative:
//
//   - Only rule/trigger matching (no LLM calls) — deterministic and cheap.
//   - A domain match NARROWS; no match keeps the full profile surface.
//   - Forced-core tools (tool_search bridges, IM interaction) always survive.
//   - Skipped entirely when a skill strict surface or explicitTools is active.

import { STRICT_FORCED_CORE_TOOLS } from '../policy/tool-visibility.js';
import { MCP_TOOL_PREFIX } from '../policy/mcp-visibility.js';
// The always-needed primitives. Narrowing may shrink the on-demand CATALOG, but
// it must never remove one of these from the model-facing surface — see
// NARROWING_FORCED below.
import { CORE_TOOL_NAMES } from '../tools/tool-search/classifier.js';

export type IntentDomain =
  'code' | 'web' | 'multimedia' | 'memory' | 'project-management' | 'bare-chat';

export interface IntentMatch {
  domain: IntentDomain;
}

/**
 * Tool-name prefixes / exact names relevant to each domain. Matching is
 * prefix-based on the tool name (covers underscore/hyphen variants and
 * channel-prefixed media senders like feishu_send_media).
 */
const DOMAIN_TOOL_PATTERNS: Record<Exclude<IntentDomain, 'bare-chat'>, string[]> = {
  code: ['file_', 'file-', 'glob', 'grep', 'shell', 'lsp', 'notebook'],
  web: ['web_', 'web-', 'download'],
  multimedia: ['image', 'video', 'speech', 'send_media', '_send_media'],
  memory: ['memory', 'session_summarize', 'summarize-session'],
  'project-management': ['task_', 'task-', 'todo', 'cron', 'brief'],
};

const DOMAIN_KEYWORDS: Record<Exclude<IntentDomain, 'bare-chat'>, RegExp[]> = {
  code: [
    /(?:跑|运行|执行).{0,6}(?:测试|命令|脚本)/,
    /(?:修复|修一下|debug|fix).{0,8}(?:bug|报错|错误)/,
    /\b(?:code|coding|refactor|compile|build|test|lint)\b/i,
    /(?:代码|编程|编译|重构|提交代码|git\s+(?:commit|push|pull))/,
  ],
  web: [
    /\b(?:search|google|look\s?up|browse)\b/i,
    /(?:搜索|搜一下|查一下|上网|网页|新闻|查资料|打开网站)/,
  ],
  multimedia: [
    /(?:画|生成|制作).{0,6}(?:图|图片|插画|海报)/,
    /(?:生成|生成一个|做).{0,4}(?:视频|语音|音频)/,
    /\b(?:image|video|speech|transcribe|text[- ]to[- ]speech)\b/i,
    /(?:转文字|语音识别|图片识别)/,
  ],
  memory: [
    /\b(?:remember|forget|recall)\b/i,
    /(?:记住|记一下|还记得|忘记(?:了|掉)?|查一下(?:我|之前)|记忆)/,
  ],
  'project-management': [
    /\b(?:todo|task|schedule|reminder)\b/i,
    /(?:待办|任务|清单|提醒我|日程|计划一下|建个任务)/,
  ],
};

/** Chitchat signals for bare-chat: greetings/social filler, no task verbs. */
const BARE_CHAT_PATTERNS: RegExp[] = [
  /^(?:你好|您好|嗨|哈喽|在吗|早|早安|晚安|午安|谢谢|多谢|感谢|辛苦|拜拜|再见)[!！~。.，,\s]*$/,
  /^(?:hi|hello|hey|yo|thanks|thank you|thx|bye|good\s?(?:morning|evening|night)|ok|okay|got it|nice|cool)[!！~.?\s]*$/i,
  /^(?:哈哈|嘿嘿|嘻嘻|lol|haha|😂|🤣|👍|🎉|❤️|:\)|:D)[!！~。.\s]*$/,
];

/**
 * Tools kept in EVERY narrowed surface (in addition to the domain whitelist):
 * progressive-disclosure bridges + IM interaction + the core primitive set.
 *
 * The core set is forced for a cache reason, measured on the gateway: a tool
 * declaration sits in the request HEAD, and providers that rebuild the leading
 * system message per request treat any change there as a new prompt. Narrowing
 * `shell`/`file_*`/`memory_*` out of the declaration block for a domain-matched
 * turn flipped the head on that turn and on the turn after it (the surface
 * returns), and the same session measured 60-68% cache hits on flipped turns
 * against 97% on stable ones — a third of the conversation re-billed for a
 * surface that is already hidden behind tool_search.
 *
 * What narrowing still buys: `deferredCatalog` membership, i.e. which tools
 * tool_search can find for this turn. That is the layer this module was written
 * for ("both tools are deferrable, so what survives narrowing is a
 * tool_search catalog entry, not a schema in the prompt").
 */
const NARROWING_FORCED: ReadonlySet<string> = new Set([
  ...STRICT_FORCED_CORE_TOOLS,
  ...CORE_TOOL_NAMES,
]);

/**
 * Read-only retrieval tools, exempt from narrowing in every domain.
 *
 * A back-reference — 「还记得上次那个命令吗」, 「where did we note that」 — is
 * exactly the message that must keep `notes_search` / `session_search`, and it is
 * also a message whose wording matches a domain: 「记一下」/「还记得」 hit
 * `memory`, 「上次搜到的」 hits `web`, 「上次那个脚本报错」 hits `code`. Listing
 * them under one domain's patterns would answer only the first case and would
 * require every new retrieval tool to be remembered in every list; the failure it
 * leaves behind is the one that matters most — the sentence that most needs a
 * search tool is the one that removes it.
 *
 * The exemption is cheap: both tools are `deferrable`, so what survives narrowing
 * is a `tool_search` catalog entry, not a schema in the prompt.
 */
const NARROWING_EXEMPT_RETRIEVAL_TOOLS: ReadonlySet<string> = new Set([
  'notes_search',
  'session_search',
]);

/**
 * Detect the intent domain of a user message.
 *
 * Returns undefined when no domain matches confidently — callers must treat
 * undefined as "no narrowing" (keep the full profile surface).
 */
export function detectIntentDomain(message: string): IntentMatch | undefined {
  const text = (message ?? '').trim();
  if (!text || text.length > 500) return undefined;

  for (const [domain, patterns] of Object.entries(DOMAIN_KEYWORDS) as [
    Exclude<IntentDomain, 'bare-chat'>,
    RegExp[],
  ][]) {
    if (patterns.some((p) => p.test(text))) {
      return { domain };
    }
  }

  // bare-chat: short social filler with no tool-ish signal at all. Require
  // the message to be short and match a chitchat pattern exactly.
  if (text.length <= 60 && BARE_CHAT_PATTERNS.some((p) => p.test(text))) {
    return { domain: 'bare-chat' };
  }

  return undefined;
}

/**
 * Return true when the tool should stay visible for the detected domain.
 *
 * bare-chat uses a fixed allowlist (memory + session + interaction); other
 * domains match by tool-name prefix patterns on top of the forced set.
 */
export function isToolVisibleForIntent(toolName: string, domain: IntentDomain): boolean {
  if (NARROWING_FORCED.has(toolName)) return true;

  // MCP tools are exempt from narrowing (live verification: a turn whose message
  // matched the `web` intent pattern dropped every `mcp__*` tool from the
  // model-facing array — tool_search then returned an MCP-less catalog and the
  // server seemed "not enabled"). Dynamic MCP names can never appear in the
  // DOMAIN_TOOL_PATTERNS allow-lists, and deferring already keeps them out of
  // the prompt, so narrowing gains no context by dropping them.
  if (toolName.startsWith(MCP_TOOL_PREFIX)) return true;

  if (NARROWING_EXEMPT_RETRIEVAL_TOOLS.has(toolName)) return true;

  if (domain === 'bare-chat') {
    return /^(?:memory|session_summarize|summarize-session|brief)/.test(toolName);
  }

  const patterns = DOMAIN_TOOL_PATTERNS[domain] ?? [];
  return patterns.some((p) => toolName.includes(p));
}
