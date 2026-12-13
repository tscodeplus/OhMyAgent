// src/tools/shell-command-policy/parser.ts
//
// Shell command parsing utilities: tokenize, normalize, and segment chained commands.

import type { NormalizedShellCommand } from './types.js';

/**
 * Which shell's escaping rules the tokenizer applies.
 *
 * `posix`: `\` escapes the next character (and a lone quote can be escaped).
 * `cmd`: `\` is an ordinary character — `shell: true` runs cmd.exe on Windows,
 * where `^` is the escape character and `\` is the path separator. Reading it
 * as an escape turned every `C:\Users\...` argument into `C:Users...` before
 * the boundary check saw it, so in-root Windows paths were reported as outside
 * the sandbox while the token no longer resembled the file anyone opened.
 */
export type ShellDialect = 'posix' | 'cmd';

/** The dialect of the shell these commands actually run under. */
export function defaultShellDialect(): ShellDialect {
  return process.platform === 'win32' ? 'cmd' : 'posix';
}

function escapesWithBackslash(dialect: ShellDialect): boolean {
  return dialect === 'posix';
}

function parseCommandParts(command: string, dialect: ShellDialect): string[] {
  const parts: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escapeNext = false;
  const backslashEscapes = escapesWithBackslash(dialect);

  for (const ch of command) {
    if (escapeNext) {
      current += ch;
      escapeNext = false;
      continue;
    }

    if (ch === '\\' && backslashEscapes && !inSingleQuote) {
      escapeNext = true;
      continue;
    }

    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (ch === ' ' && !inSingleQuote && !inDoubleQuote) {
      if (current.length > 0) {
        parts.push(current);
        current = '';
      }
      continue;
    }

    current += ch;
  }

  if (current.length > 0) {
    parts.push(current);
  }

  return parts;
}

function stripCommentOnlyLines(command: string): string {
  return command
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .join('\n');
}

function detectSecretsInCommand(command: string): boolean {
  const secretPatterns = [
    /password\s*=\s*\S+/i,
    /--password\s+\S+/i,
    /-p\s+\S+/i,
    /token\s*=\s*\S+/i,
    /api[_-]?key\s*=\s*\S+/i,
    /apikey\s*=\s*\S+/i,
    /secret\s*=\s*\S+/i,
    /Authorization:\s*Bearer\s+\S+/i,
  ];
  return secretPatterns.some((p) => p.test(command));
}

export function normalizeCommand(
  rawCommand: string,
  dialect: ShellDialect = defaultShellDialect(),
): NormalizedShellCommand {
  const trimmed = rawCommand.trim();
  const normalized = trimmed.replace(/\s+/g, ' ');

  const parts = parseCommandParts(normalized, dialect);
  const program = parts[0] ?? '';
  const args = parts.slice(1);

  const containsSecrets = detectSecretsInCommand(normalized);

  return {
    raw: rawCommand,
    normalized,
    program,
    args,
    containsSecrets,
  };
}

export function splitCommandSegments(
  rawCommand: string,
  dialect: ShellDialect = defaultShellDialect(),
): NormalizedShellCommand[] {
  const sanitized = stripCommentOnlyLines(rawCommand);
  if (!sanitized) return [];

  const segments: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escapeNext = false;
  const backslashEscapes = escapesWithBackslash(dialect);

  for (let i = 0; i < sanitized.length; i++) {
    const ch = sanitized[i];
    const next = sanitized[i + 1];

    if (escapeNext) {
      current += ch;
      escapeNext = false;
      continue;
    }

    if (ch === '\\' && backslashEscapes && !inSingleQuote) {
      escapeNext = true;
      current += ch;
      continue;
    }

    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += ch;
      continue;
    }

    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote) {
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        const trimmed = current.trim();
        if (trimmed) segments.push(trimmed);
        current = '';
        i++;
        continue;
      }

      if (ch === ';') {
        const trimmed = current.trim();
        if (trimmed) segments.push(trimmed);
        current = '';
        continue;
      }

      // A newline is a command separator in the shell. Treating it as one
      // here prevents `echo hi\nrm -rf ~/x` from being checked as a single
      // read-only segment. (Escaped newlines — line continuations — were
      // consumed by the escapeNext branch above.)
      if (ch === '\n') {
        const trimmed = current.trim();
        if (trimmed) segments.push(trimmed);
        current = '';
        continue;
      }
    }

    current += ch;
  }

  const trimmed = current.trim();
  if (trimmed) segments.push(trimmed);

  return segments.map((segment) => normalizeCommand(segment, dialect));
}
