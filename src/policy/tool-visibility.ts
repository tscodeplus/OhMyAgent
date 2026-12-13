// ---------------------------------------------------------------------------
// v4 Policy — tool visibility policy
// ---------------------------------------------------------------------------

import type { ToolProfileId, AgentPolicyScope } from './types.js';
import { isMcpToolVisible, toMcpVisibilityScope } from './mcp-visibility.js';
import { matchesAnyToolPattern } from './tool-pattern.js';
import { fieldText } from '../shared/coerce.js';

export const PROFILE_TOOLS: Record<ToolProfileId, string[]> = {
  // restricted: read-only + memory + basic session. No shell (structural write
  // boundary — tool absence beats policy patches), no file write, no network
  // write, no spawn/computer_use, no persisting members (cronjob/skill_create).
  restricted: [
    'file_read',
    'memory_recall',
    'memory-recall',
    'memory_store',
    'memory-store',
    'memory_list',
    'notes_search',
    'session_search',
    'session_summarize',
    'summarize-session',
    'tool_search',
    'brief',
    'ask_user_question',
  ],
  standard: [
    'shell',
    'file_read',
    'file_write',
    'file-write',
    'file_edit',
    'file_search',
    'download_file',
    'download-file',
    'memory_recall',
    'memory-recall',
    'memory_store',
    'memory-store',
    'memory_list',
    'memory_delete',
    'memory_update',
    'notes_search',
    'session_search',
    'session_summarize',
    'summarize-session',
    'web_fetch',
    'web-fetch',
    'web_search',
    'web-search',
    'image_to_text',
    'image_generation',
    'image-generation',
    'video_generation',
    'video-generation',
    'tool_search',
    'ask_user_question',
    'brief',
    'todo_write',
    'sleep',
    'config',
    'task_create',
    'task_get',
    'task_list',
    'send_message',
    'memory_audit_persona',
    'memory_doctor',
    'memory_compact',
    'speech_to_text',
    'feishu_send_media',
    'wechat_send_media',
    'qq_send_media',
    'telegram_send_media',
    'webui_send_media',
    'cronjob',
    // Agent orchestration: capability belongs to standard, but the surface
    // stays lean — these are non-core, so they sit in the tool-search deferral
    // pool and are discovered/unlocked on demand (see turn-counter gating).
    'spawn_agent',
    'plan_and_spawn',
    'team_create',
    'team_delete',
    'skill_create',
    'skill-create',
    'skill_lint',
    'skill-lint',
    'Skill',
  ],
  full: [], // empty = all tools visible
};

const PROFILE_RANK: Record<ToolProfileId, number> = {
  restricted: 0,
  standard: 1,
  full: 2,
};

/**
 * Skill-declared tool lists for a turn.
 *
 * Semantics (deny-first): `deniedTools` always removes a tool, even from a
 * wider profile; `allowedTools` grants a tool beyond the profile but never
 * narrows it — skill `allowed-tools` frontmatter is authored as "tools this
 * skill needs", not an exclusive whitelist. Both are subordinate to the
 * `mcp.allow_servers` / `mcp.deny_servers` verdict, which a skill can never
 * widen.
 */
export interface SkillToolOverrides {
  allowedTools?: string[];
  deniedTools?: string[];
  /**
   * P1 strict mode: when true, the visible surface narrows to allowedTools ∪
   * STRICT_FORCED_CORE_TOOLS (deny-first still wins) — the profile baseline is
   * skipped entirely for this turn.
   */
  strict?: boolean;
}

/**
 * Tools always visible even in strict mode (IM interaction + progressive
 * disclosure bridges). Denied-tools still remove these.
 */
export const STRICT_FORCED_CORE_TOOLS: ReadonlySet<string> = new Set([
  'tool_search',
  'tool_describe',
  'tool_call',
  'ask_user_question',
  'send_message',
  'brief',
]);

/**
 * Tools that belong to the bot layer and are added per bot as the turn's extra
 * tools (MyDocs/BOT_FEATURE_PLAN.md §4, §17.2).
 *
 * They cannot be enumerated in `PROFILE_TOOLS`: a bot's dispatch tools are
 * present only in that bot's chats, and a bot on a narrow agent profile must
 * still be able to dispatch — otherwise the one thing a bot exists to do is
 * denied by the profile of the persona it inherited. The exemption is keyed by
 * `scope.botLayer`, which only a chat the bot router resolved sets: a tool name
 * alone never re-opens them, so the single-agent path (and a bot-less chat on a
 * `full` profile) keeps them invisible. A skill `denied-tools` entry, an MCP
 * deny and a strict skill surface all still win (checked first).
 */
export const BOT_LAYER_TOOLS: ReadonlySet<string> = new Set([
  'worker_run',
  'worker_status',
  'worker_output',
  'worker_cancel',
  'worker_health',
]);

export interface ToolVisibilityPolicy {
  /** Returns true if the named tool is visible under the given scope. */
  isVisible(
    toolName: string,
    scope: AgentPolicyScope,
    skillOverrides?: SkillToolOverrides,
  ): boolean;
}

/**
 * Drop the names a scope denies (`bot.policy.deny_tools`).
 *
 * Applied to the FINAL assembled list, not only to the profile-filtered
 * baseline: the pipeline appends tools after Stage 3 (a bot's `worker_*` set
 * rides in as extra tools), so a profile-stage check alone would keep a denied
 * name in the prompt. Pattern semantics are the shared matcher's, so
 * `deny_tools: ['web_*']` and the skill deny list agree.
 */
export function filterDeniedTools<T>(tools: readonly T[], scope: AgentPolicyScope): T[] {
  const denied = scope.deniedTools;
  if (!denied || denied.length === 0) return [...tools];
  return tools.filter((tool) => !matchesAnyToolPattern(denied, fieldText(tool, 'name')));
}

export class ToolVisibilityPolicyImpl implements ToolVisibilityPolicy {
  isVisible(
    toolName: string,
    scope: AgentPolicyScope,
    skillOverrides?: SkillToolOverrides,
  ): boolean {
    // Skill allow/deny lists are patterns, not a Set: a trailing `*` is a
    // prefix match (§12.2). Without a wildcard the matcher is an exact
    // comparison, so this stays byte-identical to the previous Set lookup.

    // Explicit deny always wins
    if (matchesAnyToolPattern(skillOverrides?.deniedTools, toolName)) {
      return false;
    }

    // MCP tools are not enumerable in PROFILE_TOOLS (their names are derived
    // from the installed servers), so visibility is decided by the shared
    // predicate every consumer uses (§12.3). Absent config means the MCP
    // branch does not exist — pre-MCP behaviour, byte for byte.
    //
    // The predicate is consulted BEFORE the skill allow-list on purpose: an
    // `allowed-tools: ['mcp__<server>__*']` entry is authored as "tools this
    // skill needs", so it may grant a tool the profile hides — but it may never
    // re-open a server the operator denied via `mcp.deny_servers` (or omitted
    // from a non-empty `mcp.allow_servers`). A deny always wins.
    const mcpVisible = scope.mcpVisibility
      ? isMcpToolVisible(toolName, toMcpVisibilityScope(scope.toolsProfile, scope.mcpVisibility))
      : undefined;
    if (mcpVisible === false) return false;

    // P1 strict mode: surface narrows to allowedTools ∪ forced core. The
    // profile baseline is skipped — the strict skill is the capability boundary
    // for this turn.
    if (skillOverrides?.strict) {
      return (
        matchesAnyToolPattern(skillOverrides.allowedTools, toolName) ||
        STRICT_FORCED_CORE_TOOLS.has(toolName)
      );
    }

    // Explicit allow overrides profile
    if (matchesAnyToolPattern(skillOverrides?.allowedTools, toolName)) {
      return true;
    }

    // A visible MCP tool is visible even in a profile whose static allow-list
    // cannot enumerate it.
    if (mcpVisible !== undefined) return mcpVisible;

    // computer_use gated by scope flag and runtime config, not by profile
    if (toolName === 'computer_use') {
      return scope.computerUseEnabled;
    }

    // Bot-layer dispatch tools (§4): added per bot as extra tools, so the
    // profile allow-list has no way to enumerate them — but only a scope the
    // router marked as a bot chat may see them.
    if (BOT_LAYER_TOOLS.has(toolName)) return scope.botLayer === true;

    // 'full' profile sees everything
    if (scope.toolsProfile === 'full') {
      return true;
    }

    const visible = PROFILE_TOOLS[scope.toolsProfile];
    if (!visible) return false;

    return visible.includes(toolName);
  }

  /** Compare two profiles — returns the stricter one. */
  static minProfile(a: ToolProfileId, b: ToolProfileId): ToolProfileId {
    return PROFILE_RANK[a] <= PROFILE_RANK[b] ? a : b;
  }
}
