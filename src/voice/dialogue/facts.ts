/**
 * Deterministic task-fact extraction and spoken-text validation.
 *
 * The dialogue layer never lets a fast LLM invent numbers or file paths: facts
 * are an allow-list derived from the execution brain's final answer and tool
 * summaries, and spoken output is checked against that list (or verbatim
 * against the screen text) before it can be synthesized.
 */

import type { TaskDigest, TaskFacts, ToolTrace } from './types.js';

interface TextRange {
  start: number;
  end: number;
}

interface PathCandidate extends TextRange {
  value: string;
}

const COMMON_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'ini',
  'env',
  'lock',
  'md',
  'mdx',
  'txt',
  'rst',
  'csv',
  'tsv',
  'xml',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'sass',
  'sql',
  'db',
  'sqlite',
  'sqlite3',
  'log',
  'conf',
  'cfg',
  'properties',
  'gradle',
  'py',
  'pyi',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'scala',
  'rb',
  'php',
  'cs',
  'fs',
  'vb',
  'c',
  'cc',
  'cpp',
  'cxx',
  'h',
  'hh',
  'hpp',
  'hxx',
  'm',
  'mm',
  'swift',
  'dart',
  'lua',
  'r',
  'pl',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'psm1',
  'bat',
  'cmd',
  'vue',
  'svelte',
  'astro',
  'graphql',
  'gql',
  'proto',
  'ipynb',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'webp',
  'ico',
  'bmp',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'zip',
  'tar',
  'gz',
  'tgz',
  'rar',
  '7z',
  'mp3',
  'mp4',
  'wav',
  'ogg',
  'flac',
  'mov',
  'avi',
  'mkv',
  'webm',
  'onnx',
  'bin',
  'exe',
  'dll',
  'so',
  'dylib',
  'wasm',
  'pem',
  'key',
  'crt',
]);

const COMMON_EXT_ALTERNATION = [...COMMON_FILE_EXTENSIONS]
  .sort((a, b) => b.length - a.length)
  .join('|');

const URL_RE = /\b(?:https?|wss?|ftp):\/\/[^\s"'`<>]+|\bwww\.[^\s"'`<>]+/gi;
const WINDOWS_PATH_RE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>|?*:，。；：！？）】,;()\[\]{}]+/g;
const SLASH_PATH_RE =
  /(?:(?:\.{1,2}[\\/]|[\\/]|~[\\/])(?:[A-Za-z0-9_.@-]+[\\/])*[A-Za-z0-9_.@-]*|(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.@-]+)(?:\.[A-Za-z][A-Za-z0-9]{0,9})?/g;
const BARE_FILENAME_RE = new RegExp(
  `(?<![A-Za-z0-9_./\\\\-])(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\\.[A-Za-z0-9_-]+)\\.(?:${COMMON_EXT_ALTERNATION})(?![A-Za-z0-9_])`,
  'gi',
);
const NUMBER_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|\d+(?:\.\d+)?%?/g;

function matchedRanges(
  re: RegExp,
  text: string,
): Array<{ match: string; start: number; end: number }> {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const clone = new RegExp(re.source, flags);
  const matches: Array<{ match: string; start: number; end: number }> = [];
  for (const found of text.matchAll(clone)) {
    const match = found[0];
    const start = found.index ?? 0;
    matches.push({ match, start, end: start + match.length });
  }
  return matches;
}

function overlapsAny(range: TextRange, ranges: readonly TextRange[]): boolean {
  return ranges.some((other) => range.start < other.end && range.end > other.start);
}

function trimPathToken(raw: string): string {
  return raw.replace(/^[\s"'`(<[{(]+/u, '').replace(/[\s"'`)>\]},.;:!?，。；：！？）】]+$/u, '');
}

function isAcceptableSlashPath(value: string): boolean {
  const trimmed = value.replace(/[\\/]+$/, '');
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.every((segment) => /^\d+$/.test(segment))) return false;
  const finalSegment = segments[segments.length - 1]!;
  const hasExtension = /\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(finalSegment);
  const isAbsolute = /^(?:[\\/]|\.{1,2}[\\/]|~[\\/]|[A-Za-z]:[\\/])/.test(trimmed);
  const separatorCount = (trimmed.match(/[\\/]/g) ?? []).length;
  return hasExtension || isAbsolute || separatorCount >= 2;
}

function extractPathsFromText(text: string): { files: string[]; ranges: TextRange[] } {
  if (!text) return { files: [], ranges: [] };

  const urlRanges: TextRange[] = matchedRanges(URL_RE, text);
  const blocked: TextRange[] = [...urlRanges];
  const candidates: PathCandidate[] = [];

  for (const found of matchedRanges(WINDOWS_PATH_RE, text)) {
    const value = trimPathToken(found.match);
    if (!value) continue;
    candidates.push({ value, start: found.start, end: found.end });
  }
  for (const found of matchedRanges(SLASH_PATH_RE, text)) {
    const value = trimPathToken(found.match);
    if (!value || !isAcceptableSlashPath(value)) continue;
    candidates.push({ value, start: found.start, end: found.end });
  }

  candidates.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));

  const accepted: PathCandidate[] = [];
  for (const candidate of candidates) {
    if (overlapsAny(candidate, urlRanges) || overlapsAny(candidate, blocked)) continue;
    accepted.push(candidate);
    blocked.push({ start: candidate.start, end: candidate.end });
  }

  for (const found of matchedRanges(BARE_FILENAME_RE, text)) {
    const value = trimPathToken(found.match);
    if (!value) continue;
    const range = { start: found.start, end: found.end };
    if (overlapsAny(range, blocked)) continue;
    accepted.push({ value, start: range.start, end: range.end });
    blocked.push(range);
  }

  accepted.sort((a, b) => a.start - b.start);
  const files: string[] = [];
  const seen = new Set<string>();
  for (const candidate of accepted) {
    if (seen.has(candidate.value)) continue;
    seen.add(candidate.value);
    files.push(candidate.value);
  }
  return {
    files,
    ranges: accepted.map((candidate) => ({ start: candidate.start, end: candidate.end })),
  };
}

function maskRanges(text: string, ranges: readonly TextRange[]): string {
  if (ranges.length === 0) return text;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const range of sorted) {
    if (range.end <= cursor) continue;
    if (range.start > cursor) out += text.slice(cursor, range.start);
    const from = Math.max(cursor, range.start);
    out += ' '.repeat(Math.max(0, range.end - from));
    cursor = range.end;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

function extractNumberTokens(text: string, excludedRanges: readonly TextRange[] = []): string[] {
  if (!text) return [];
  const masked = maskRanges(text, excludedRanges);
  const numbers: string[] = [];
  const seen = new Set<string>();
  for (const found of matchedRanges(NUMBER_RE, masked)) {
    const value = found.match.replace(/,/g, '');
    if (!value || seen.has(value)) continue;
    seen.add(value);
    numbers.push(value);
  }
  return numbers;
}

/**
 * Extract the deterministic allow-list of file paths and numeric tokens from
 * the execution brain's final answer and tool summaries. Order is first-seen;
 * duplicates are removed.
 */
export function extractTaskFacts(
  finalText: string,
  toolTraces?: Array<{ argsSummary?: string; resultSummary?: string }>,
): TaskFacts {
  const parts: string[] = [typeof finalText === 'string' ? finalText : ''];
  for (const trace of toolTraces ?? []) {
    if (typeof trace?.argsSummary === 'string' && trace.argsSummary) parts.push(trace.argsSummary);
    if (typeof trace?.resultSummary === 'string' && trace.resultSummary) {
      parts.push(trace.resultSummary);
    }
  }
  const combined = parts.join('\n');
  const { files, ranges } = extractPathsFromText(combined);
  const numbers = extractNumberTokens(combined, ranges);
  return { files, numbers };
}

/**
 * Verify that every path/number token in spoken text is either present in the
 * task facts allow-list or appears verbatim in the screen text.
 */
export function validateSpokenFacts(
  spoken: string,
  facts: TaskFacts,
  screenText?: string,
): { ok: boolean; violations: string[] } {
  const text = typeof spoken === 'string' ? spoken : '';
  const screen = typeof screenText === 'string' ? screenText : '';
  const allowedFiles = facts?.files ?? [];
  const allowedNumbers = facts?.numbers ?? [];
  const violations: string[] = [];
  const seen = new Set<string>();

  const record = (violation: string): void => {
    if (seen.has(violation)) return;
    seen.add(violation);
    violations.push(violation);
  };

  const { files: spokenFiles, ranges } = extractPathsFromText(text);
  for (const file of spokenFiles) {
    if (allowedFiles.includes(file) || screen.includes(file)) continue;
    record(`unbacked path: ${file}`);
  }

  for (const number of extractNumberTokens(text, ranges)) {
    if (allowedNumbers.includes(number) || screen.includes(number)) continue;
    record(`unbacked number: ${number}`);
  }

  return { ok: violations.length === 0, violations };
}

/**
 * Build the task digest handed to the foreground dialogue layer.
 */
export function buildTaskDigest(input: {
  turnId: string;
  status: TaskDigest['status'];
  finalText: string;
  toolTraces?: ToolTrace[];
  messageId?: string;
  hasDetails?: boolean;
}): TaskDigest {
  const finalText = typeof input.finalText === 'string' ? input.finalText : '';
  const facts = extractTaskFacts(finalText, input.toolTraces);
  const screen: TaskDigest['screen'] = {
    ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
    hasDetails: input.hasDetails ?? finalText.trim().length > 0,
  };
  return {
    turnId: input.turnId,
    status: input.status,
    facts,
    screen,
  };
}
