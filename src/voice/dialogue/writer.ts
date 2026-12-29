/**
 * Spoken digest writer for the foreground dialogue layer.
 *
 * Turns the execution brain's final answer into a short ear-first spoken
 * summary (`spoken`) plus an optional `followUp`. The writer never owns facts:
 * every number/path in its output is validated against `TaskFacts` (or the
 * verbatim final screen text) before it can be synthesized. Any failure
 * degrades to `null` so the caller can fall back to the legacy pipeline.
 */

import { validateSpokenFacts } from './facts.js';
import { dialogueStyleGuidance } from './style.js';
import type { DialogueStyle } from '../config.js';
import type { VoiceLogger } from '../types.js';
import type { DialogueContextEntry, DialogueLlm, TaskFacts } from './types.js';

export interface WriteDigestInput {
  llm: DialogueLlm | null;
  language: string;
  userText: string;
  finalText: string;
  facts: TaskFacts;
  context?: DialogueContextEntry[];
  maxChars: number;
  timeoutMs?: number;
  followUpAllowed?: boolean;
  /** Foreground speaking-style preset (`voice.dialogue.style`). */
  style?: DialogueStyle;
  /** Optional sink for timeout/parse/validation diagnostics. */
  logger?: VoiceLogger;
}

export interface WriteDigestResult {
  spoken: string;
  followUp?: string;
  source: 'llm';
}

const SPOKEN_DIGEST_SYSTEM_PROMPT = `You rewrite a completed task result into a spoken reply for a voice assistant. Write for the ear, never for the screen.
- Reply in the user's language (the target language is given in the request).
- Lead with the outcome or the single next step, in 1-3 short conversational sentences.
- Keep it concise, natural, and varied; do not sound like a report or a template.
- Use plain spoken prose only: no Markdown, headings, bullet lists, tables, code, URLs, file paths, emoji, tool names, or tool arguments.
- Every number, file path, ID, and proper name must appear verbatim in the provided facts or final answer. Never round, convert, or invent one.
- Do not narrate reasoning, plan steps, or internal tool activity.
- Never claim anything that is not in the final answer.
- Use recent context only to stay continuous with what was already said; do not repeat it.
- Return ONLY a JSON object: {"spoken":"...","followUp":"..."} where "followUp" is optional (one short question or next-step offer when the final answer calls for one).
- Output nothing except that JSON object.`;

const DEFAULT_MAX_CHARS = 400;
const WRITER_TEMPERATURE = 0.4;
const WRITER_MAX_TOKENS = 512;

function normalizeMaxChars(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return DEFAULT_MAX_CHARS;
}

function normalizeLanguage(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : 'English';
}

function normalizeFacts(facts: TaskFacts | undefined): TaskFacts {
  const files = Array.isArray(facts?.files)
    ? facts.files.filter((item): item is string => typeof item === 'string')
    : [];
  const numbers = Array.isArray(facts?.numbers)
    ? facts.numbers.filter((item): item is string => typeof item === 'string')
    : [];
  return { files, numbers };
}

function oneLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function formatFacts(facts: TaskFacts): string {
  const files = facts.files.length > 0 ? facts.files.join(', ') : '(none)';
  const numbers = facts.numbers.length > 0 ? facts.numbers.join(', ') : '(none)';
  return `files: ${files}\nnumbers: ${numbers}`;
}

function formatContext(context: DialogueContextEntry[] | undefined): string {
  const entries = Array.isArray(context)
    ? context
        .filter(
          (entry): entry is DialogueContextEntry =>
            Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
        )
        .slice(-8)
    : [];
  if (entries.length === 0) return '(none)';
  return entries
    .map((entry, index) => {
      const fields = [
        `#${index + 1}`,
        `status: ${oneLine(entry.status)}`,
        `user: ${oneLine(entry.userText)}`,
      ];
      if (entry.spoken) fields.push(`spoken: ${oneLine(entry.spoken)}`);
      if (entry.followUp) fields.push(`followUp: ${oneLine(entry.followUp)}`);
      return `- ${fields.join(' | ')}`;
    })
    .join('\n');
}

function buildDigestPrompt(args: {
  language: string;
  userText: string;
  finalText: string;
  facts: TaskFacts;
  context?: DialogueContextEntry[];
  maxChars: number;
  followUpAllowed: boolean;
}): string {
  const lines = [
    `Target language: ${args.language}`,
    '',
    "User's request:",
    '"""',
    args.userText,
    '"""',
    '',
    'Final answer (authoritative content; screen text):',
    '"""',
    args.finalText,
    '"""',
    '',
    'Facts (allowed exact tokens):',
    formatFacts(args.facts),
    '',
    'Recent conversation context (for continuity only):',
    formatContext(args.context),
    '',
    'Instructions:',
    `- Write "spoken" in ${args.language}: 1-3 short conversational sentences, at most ${args.maxChars} characters.`,
    '- Lead with the outcome or the next step; every number, path, ID, and name must stay exact and grounded in the final answer.',
    args.followUpAllowed
      ? '- Optionally add one short "followUp" question or next-step offer when the final answer leaves an obvious next step; omit it otherwise.'
      : '- Do not include "followUp"; provide only "spoken".',
    '- Return ONLY the JSON object: {"spoken":"...","followUp":"..."} (followUp optional).',
  ];
  return lines.join('\n');
}

function buildCompressPrompt(args: {
  basePrompt: string;
  previousSpoken: string;
  maxChars: number;
  language: string;
  followUpAllowed: boolean;
}): string {
  const followUpLine = args.followUpAllowed
    ? 'Keep the optional "followUp" only if it still fits naturally.'
    : 'Do not include "followUp".';
  return `${args.basePrompt}

Tighter instruction: the previous spoken reply was too long (${args.previousSpoken.length} characters; limit is ${args.maxChars}). Rewrite it in ${args.language} within ${args.maxChars} characters, keeping the same rules and exact facts. ${followUpLine} Return ONLY the same JSON object.
Previous spoken reply:
"""
${args.previousSpoken}
"""`;
}

function stripBomAndTrim(text: string): string {
  return text.replace(/^\uFEFF/, '').trim();
}

function unwrapCodeFence(text: string): string {
  const match = text.match(/^```(?:[^\r\n]*\r?\n)?([\s\S]*?)\r?\n?```$/);
  return match ? match[1]!.trim() : text;
}

function stripPairedQuotes(text: string): string {
  if (text.length < 2) return text;
  const first = text[0];
  const last = text[text.length - 1];
  if (first === '“' && last === '”') return text.slice(1, -1).trim();
  if (first === '「' && last === '」') return text.slice(1, -1).trim();
  if (first === last && (first === '"' || first === "'")) {
    const body = text.slice(1, -1);
    // Only unwrap when the outer pair encloses the entire string; a quote
    // inside means these endpoints are separate quotes, not a wrapper.
    if (!body.includes(first)) return body.trim();
  }
  return text;
}

function stripPairedDelimiter(text: string, delimiter: string): string {
  if (text.length <= delimiter.length * 2) return text;
  if (text.startsWith(delimiter) && text.endsWith(delimiter)) {
    const body = text.slice(delimiter.length, -delimiter.length).trim();
    if (body && !body.includes(delimiter)) return body;
  }
  return text;
}

function stripWrappers(raw: string): string {
  let text = stripBomAndTrim(raw);
  text = unwrapCodeFence(text);
  text = stripPairedQuotes(text);
  text = stripPairedDelimiter(text, '**');
  text = stripPairedDelimiter(text, '__');
  text = stripPairedDelimiter(text, '`');
  return text.trim();
}

function normalizeSpokenText(raw: string): string {
  return stripWrappers(raw).replace(/\s+/g, ' ').trim();
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const candidates = [text];
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const slice = text.slice(firstBrace, lastBrace + 1);
    if (slice !== text) candidates.push(slice);
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function salvageJsonStringField(text: string, field: string): string | undefined {
  const escapedField = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`["']?${escapedField}["']?\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  const match = re.exec(text);
  if (!match?.[1]) return undefined;
  try {
    const decoded: unknown = JSON.parse(`"${match[1]}"`);
    return typeof decoded === 'string' ? decoded : undefined;
  } catch {
    return match[1];
  }
}

interface ParsedDigest {
  spoken: string;
  followUp?: string;
}

function parseDigestResponse(raw: string, followUpAllowed: boolean): ParsedDigest | null {
  const trimmed = stripBomAndTrim(raw);
  if (!trimmed) return null;
  const body = unwrapCodeFence(trimmed);
  if (!body) return null;

  const obj = tryParseJsonObject(body);
  if (obj) {
    const spoken = typeof obj.spoken === 'string' ? normalizeSpokenText(obj.spoken) : '';
    const followUpRaw =
      followUpAllowed && typeof obj.followUp === 'string' ? normalizeSpokenText(obj.followUp) : '';
    return followUpRaw ? { spoken, followUp: followUpRaw } : { spoken };
  }

  const bodyTrimmed = body.trim();
  if (bodyTrimmed.startsWith('{') || bodyTrimmed.startsWith('[')) {
    // Malformed JSON: salvage the quoted field values, but never read JSON
    // syntax aloud as if it were plain prose.
    const spokenRaw = salvageJsonStringField(bodyTrimmed, 'spoken');
    if (spokenRaw === undefined) return null;
    const spoken = normalizeSpokenText(spokenRaw);
    const followUpRaw = followUpAllowed
      ? salvageJsonStringField(bodyTrimmed, 'followUp')
      : undefined;
    const followUp = followUpRaw !== undefined ? normalizeSpokenText(followUpRaw) : '';
    return followUp ? { spoken, followUp } : { spoken };
  }

  const plain = normalizeSpokenText(body);
  if (!plain) return null;
  return { spoken: plain };
}

export async function writeSpokenDigest(
  input: WriteDigestInput,
): Promise<WriteDigestResult | null> {
  if (!input || !input.llm) return null;
  const llm = input.llm;
  const maxChars = normalizeMaxChars(input.maxChars);
  const followUpAllowed = input.followUpAllowed !== false;
  const language = normalizeLanguage(input.language);
  const userText = typeof input.userText === 'string' ? input.userText : '';
  const finalText = typeof input.finalText === 'string' ? input.finalText : '';
  const facts = normalizeFacts(input.facts);
  const timeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs
      : undefined;
  const baseRequest = {
    system: `${SPOKEN_DIGEST_SYSTEM_PROMPT}\n${dialogueStyleGuidance(input.style)}`,
    temperature: WRITER_TEMPERATURE,
    maxTokens: WRITER_MAX_TOKENS,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };

  try {
    const basePrompt = buildDigestPrompt({
      language,
      userText,
      finalText,
      facts,
      context: input.context,
      maxChars,
      followUpAllowed,
    });
    const firstRaw = await llm.complete({ ...baseRequest, prompt: basePrompt });
    if (typeof firstRaw !== 'string' || !firstRaw.trim()) {
      // Timeout/provider errors are already warned by the dialogue LLM client.
      input.logger?.debug?.('spoken digest writer: no usable LLM text');
      return null;
    }
    const first = parseDigestResponse(firstRaw, followUpAllowed);
    if (!first || !first.spoken) {
      input.logger?.warn?.('spoken digest writer: model response was not usable spoken JSON');
      return null;
    }

    let candidate = first;
    if (candidate.spoken.length > maxChars) {
      const compressPrompt = buildCompressPrompt({
        basePrompt,
        previousSpoken: candidate.spoken,
        maxChars,
        language,
        followUpAllowed,
      });
      const retryRaw = await llm.complete({ ...baseRequest, prompt: compressPrompt });
      if (typeof retryRaw === 'string' && retryRaw.trim()) {
        const retry = parseDigestResponse(retryRaw, followUpAllowed);
        if (retry && retry.spoken && retry.spoken.length < candidate.spoken.length) {
          candidate = retry;
        }
      }
    }

    const spoken = normalizeSpokenText(candidate.spoken);
    if (!spoken) return null;
    const followUp =
      followUpAllowed && candidate.followUp ? normalizeSpokenText(candidate.followUp) : '';
    const checkedText = followUp ? `${spoken} ${followUp}` : spoken;
    const validation = validateSpokenFacts(checkedText, facts, finalText);
    if (!validation.ok) {
      input.logger?.warn?.('spoken digest writer: fact validation rejected the generated digest');
      return null;
    }

    const result: WriteDigestResult = { spoken, source: 'llm' };
    if (followUp) result.followUp = followUp;
    return result;
  } catch (err) {
    input.logger?.warn?.('spoken digest writer threw', {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
