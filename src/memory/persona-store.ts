import type { MemoryRepository } from './repositories/memory-repository.js';
import {
  type UserPersona,
  createEmptyPersona,
  personaToJson,
  personaFromJson,
} from './persona-model.js';
import type { PersonaFieldProvenance } from './persona/provenance-query.js';
import { truncate } from '../shared/truncation.js';

/**
 * The `memories` row that holds the persona. Exported because the provenance
 * and feedback paths name it too: it is the successor of last resort when a
 * persona value changed without a memory behind the new value.
 */
export const PERSONA_MEMORY_ID = '__persona__';
const PERSONA_SCOPE = 'user';
const PERSONA_SCOPE_KEY = '__persona__';
const PERSONA_KIND = 'persona';
const LATEST_PREFERENCE_LIMIT = 5;
/** `withProvenance` renders one line per memory; five fields is the budget. */
const PROVENANCE_FIELD_LIMIT = 5;
const PROVENANCE_MEMORY_LIMIT = 2;
const PROVENANCE_CONTEXT_LIMIT = 1200;

function timestampMs(value: string | undefined): number {
  if (!value) return 0;
  // Handle epoch millisecond numeric strings produced by the DB default:
  //   cast(strftime('%s','now') as integer) * 1000
  // Date.parse rejects pure numeric strings in modern Node, so convert directly.
  if (/^\d+$/.test(value)) {
    const ms = Number(value);
    return Number.isFinite(ms) ? ms : 0;
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function memoryChangedMs(memory: { created_at: string; updated_at: string }): number {
  return Math.max(timestampMs(memory.created_at), timestampMs(memory.updated_at));
}

function stripPreferredNameClauses(text: string): string {
  return text
    .replace(/用户希望被称呼为[^。；;]+[。；;]?/g, '')
    .replace(/[，,；;]?\s*(?:偏好)?被称呼为[""��]?[^""。，,；;]+[""��]?[。，,；;]?/g, '')
    .replace(/[，,；;]?\s*(?:偏好)?称呼(?:用户)?为[""��]?[^""。，,；;]+[""��]?[。，,；;]?/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanName(name: string): string {
  return name
    .replace(/^[''""「」『』]+/, '')
    .replace(/[''""「」『』]+$/, '')
    .trim();
}

/**
 * Extract preferred name from memory content.
 * Handles: "称呼偏好是X", "被称呼为X", "称呼为X", "称呼我X",
 *          "call me X", with or without quotes and optional whitespace
 *          between the verb and the name.
 */
export function extractPreferredName(content: string): string | null {
  const Q = /[""'']?/; // optional quote: ", ", ', '
  const N = /([^"'""''\s，,;。.]{1,24})/; // name capture (no quotes, whitespace, CJK punctuation)

  const patterns: RegExp[] = [
    /(?:称呼|称谓)偏好(?:是|为|[:：])?\s*[""'']*([^"'""''\s，,;。.]{1,24})/,
    /(?:我|用户)(?:希望|想|要|偏好|喜欢)被称呼为\s*[""'']*([^"'""''\s，,;。.]{1,12})/,
    /(?:我|用户)(?:希望|想|要|偏好|喜欢)?称呼为\s*[""'']*([^"'""''\s，,;。.]{1,12})/,
    /(?:以后)?(?:称呼|叫|喊)(?:我|用户|其)(?:为|成|作)?\s*[""'']*([^"'""''\s，,;。.]{1,12})/,
    /(?:call\s+me|call\s+the\s+user)\s*[""'']*([^"'""''\s，,;。.]{1,12})/i,
  ];

  for (const pattern of patterns) {
    const match = content.match(pattern);
    const raw = match?.[1]?.trim();
    if (!raw) continue;
    const name = cleanName(raw);
    if (name && !['我', '用户', '自己'].includes(name)) return name;
  }
  return null;
}

/**
 * Read side of the distillation provenance, injected so the store stays free of
 * SQL. Implemented by `PersonaProvenanceQuery`.
 */
export interface PersonaProvenanceSource {
  whyAll(): PersonaFieldProvenance[];
}

export interface PersonaContextOptions {
  /**
   * Append the memories that justify each field — the `why do you think I use
   * TypeScript?` mode. Default off: the injected snippet is capped at 500 chars
   * and source ids are noise unless the model is asked to justify itself.
   */
  withProvenance?: boolean;
}

/**
 * PersonaStore manages user persona persistence and context injection.
 *
 * Stores serialised UserPersona objects in the memories table via
 * MemoryRepository, using a fixed record id ('__persona__') so that
 * every save() is an upsert — there is never more than one row.
 *
 * Storage layout in the memories table:
 *   id         = '__persona__'
 *   scope      = 'user'
 *   scope_key  = '__persona__'
 *   kind       = 'persona'
 *   content    = JSON.stringify(persona)
 *   visibility = 'shared'
 *   agent_id   = null
 */
export class PersonaStore {
  constructor(
    private readonly memoryRepo: MemoryRepository,
    private readonly provenance?: PersonaProvenanceSource,
  ) {}

  /**
   * Read the latest persona from the memories table.
   * Returns `null` when no persona has been saved yet.
   */
  get(): UserPersona | null {
    const records = this.memoryRepo.findByScopeAndKind(
      PERSONA_SCOPE,
      PERSONA_SCOPE_KEY,
      PERSONA_KIND,
    );
    if (records.length === 0) return null;

    // Sort by updated_at descending to pick the most recent record.
    // (With the fixed-id upsert there should only ever be one row, but
    //  defensive sorting costs nothing.)
    records.sort(
      (a: { updated_at: string }, b: { updated_at: string }) =>
        timestampMs(b.updated_at) - timestampMs(a.updated_at),
    );

    return personaFromJson(records[0].content);
  }

  /**
   * Persist (upsert) a persona to the memories table.
   * Automatically refreshes `lastUpdated` before writing.
   */
  save(persona: UserPersona, options?: { updateLastUpdated?: boolean }): void {
    if (options?.updateLastUpdated !== false) {
      persona.lastUpdated = new Date().toISOString();
    }
    const content = personaToJson(persona);

    this.memoryRepo.upsert({
      id: PERSONA_MEMORY_ID,
      scope: PERSONA_SCOPE,
      scope_key: PERSONA_SCOPE_KEY,
      kind: PERSONA_KIND,
      content,
    });
  }

  /**
   * Apply deterministic high-priority preference updates that should not wait
   * for LLM distillation. Returns true when the persona was updated.
   */
  applyFastPreference(content: string): boolean {
    const preferredName = extractPreferredName(content);
    if (!preferredName) return false;

    const existing = this.get();
    const persona = existing ?? createEmptyPersona();
    if (!existing) {
      persona.lastUpdated = new Date(0).toISOString();
    }

    // Extract old preferred name from communication field to replace
    // inline references in the summary (e.g. "用户大D" → "用户三弟")
    const oldNameMatch = persona.preferences.communication.match(/称呼用户为([^；;]+)/);
    const oldName = oldNameMatch?.[1]?.trim();

    const summaryPrefix = `用户希望被称呼为${preferredName}。`;
    let summary = stripPreferredNameClauses(persona.summary);
    if (oldName && oldName.length >= 2 && oldName !== preferredName) {
      // Replace inline old name references that the clause stripper missed
      // (e.g. "用户大D" embedded in text, "名为大D", "（大D）")
      summary = summary
        .replace(new RegExp(`用户${escapeRegExp(oldName)}`, 'g'), `用户${preferredName}`)
        .replace(new RegExp(`名为${escapeRegExp(oldName)}`, 'g'), `名为${preferredName}`)
        .replace(new RegExp(`称呼${escapeRegExp(oldName)}`, 'g'), `称呼${preferredName}`)
        .replace(
          new RegExp(`(?:（|\\()${escapeRegExp(oldName)}(?:）|\\))`, 'g'),
          `（${preferredName}）`,
        );
    }
    persona.summary = summary ? `${summaryPrefix}${summary}` : summaryPrefix;

    const communication = stripPreferredNameClauses(persona.preferences.communication);
    persona.preferences.communication = `称呼用户为${preferredName}；${communication || '回复直接、准确、简洁。'}`;
    this.save(persona, { updateLastUpdated: false });
    return true;
  }

  /**
   * Format the current persona as a concise Chinese text snippet suitable
   * for LLM context injection.  Returns a message under 500 characters
   * (up to PROVENANCE_CONTEXT_LIMIT when `withProvenance` is on).
   */
  toContextString(options: PersonaContextOptions = {}): string {
    const persona = this.get();
    const latestPreferences = this.getPreferencesNewerThan(persona?.lastUpdated).slice(
      0,
      LATEST_PREFERENCE_LIMIT,
    );

    if (!persona && latestPreferences.length === 0) return '';

    const hasAnyData =
      persona &&
      (persona.summary ||
        persona.preferences.tools.length > 0 ||
        persona.preferences.languages.length > 0 ||
        persona.preferences.workflows.length > 0 ||
        persona.preferences.communication ||
        persona.skills.known.length > 0 ||
        persona.skills.learning.length > 0 ||
        persona.context.device ||
        persona.context.environment);

    if (!hasAnyData && latestPreferences.length === 0) return '';

    // Model-facing block, so the labels are English like the rest of the prompt
    // (the assembled system prompt has no CJK; the profile VALUES stay whatever
    // language the user's memories are in).
    const lines: string[] = [
      '[current user profile — how to address the user, taken from here; ignore any other name in memories or history]',
    ];

    if (latestPreferences.length > 0) {
      lines.push('[latest preferences — these override the profile below]');
      for (const pref of latestPreferences) {
        lines.push(`- ${pref.content}`);
      }
    }

    if (persona?.summary) {
      lines.push(persona.summary);
    }

    // Preferences: tools & languages on one line
    const prefParts: string[] = [];
    if (persona?.preferences.tools.length) {
      prefParts.push(`tools: ${persona.preferences.tools.join(', ')}`);
    }
    if (persona?.preferences.languages.length) {
      prefParts.push(`languages: ${persona.preferences.languages.join(', ')}`);
    }
    if (prefParts.length > 0) {
      lines.push(prefParts.join(' — '));
    }

    // Workflows
    if (persona?.preferences.workflows.length) {
      lines.push(`workflows: ${persona.preferences.workflows.join(', ')}`);
    }

    if (persona?.preferences.communication) {
      lines.push(`communication: ${persona.preferences.communication}`);
    }

    // Skills: known & learning on one line
    const skillParts: string[] = [];
    if (persona?.skills.known.length) {
      skillParts.push(persona.skills.known.join(', '));
    }
    if (persona?.skills.learning.length) {
      skillParts.push(`learning: ${persona.skills.learning.join(', ')}`);
    }
    if (skillParts.length > 0) {
      lines.push(`skills: ${skillParts.join(' — ')}`);
    }

    // Context: device & environment
    const ctxParts: string[] = [];
    if (persona?.context.device) {
      ctxParts.push(`device: ${persona.context.device}`);
    }
    if (persona?.context.environment) {
      ctxParts.push(`environment: ${persona.context.environment}`);
    }
    if (ctxParts.length > 0) {
      lines.push(ctxParts.join(' | '));
    }

    const result = lines.join('\n');
    if (!options.withProvenance) return truncate(result, 500);
    return this.withProvenanceLines(result);
  }

  /**
   * Append `[画像来源 …]`: per field, the memories the value was distilled from,
   * marked stale when those memories were closed — so the model can answer
   * "why do you think …" with specifics and stop asserting a stale value.
   */
  private withProvenanceLines(base: string): string {
    if (!this.provenance) return truncate(base, 500);
    let fields: PersonaFieldProvenance[];
    try {
      fields = this.provenance.whyAll();
    } catch {
      return truncate(base, 500);
    }
    const sourced = fields
      .filter((field) => field.memories.length > 0)
      .slice(0, PROVENANCE_FIELD_LIMIT);
    if (sourced.length === 0) return truncate(base, 500);

    const lines: string[] = [
      base,
      '[画像来源 — 被问「你为什么这么认为」时引用以下记忆，标记为 stale 的不要当作事实]',
    ];
    for (const field of sourced) {
      const stale = field.status === 'stale' ? ' [stale]' : '';
      for (const memory of field.memories.slice(0, PROVENANCE_MEMORY_LIMIT)) {
        lines.push(`- ${field.field}${stale}: ${truncate(memory.content, 80)} (${memory.id})`);
      }
    }
    return truncate(lines.join('\n'), PROVENANCE_CONTEXT_LIMIT);
  }

  /**
   * Check whether a persona record exists in storage.
   */
  exists(): boolean {
    return this.get() !== null;
  }

  private getPreferencesNewerThan(since?: string) {
    const sinceMs = timestampMs(since);
    return this.memoryRepo
      .findByScopeKind(PERSONA_SCOPE, 'preference')
      .filter((memory) => memoryChangedMs(memory) > sinceMs)
      .sort((a, b) => memoryChangedMs(b) - memoryChangedMs(a));
  }
}
