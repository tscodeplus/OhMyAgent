/**
 * Minimal `.env` writer for deployment-level OAuth client credentials.
 *
 * The file is edited in place: unrelated lines, comments and ordering are
 * preserved, duplicate declarations of the keys being written are collapsed to
 * one, and the result is written atomically. `process.env` is updated as well
 * so a login started right after saving sees the new values without a restart.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

/** Keys are matched with or without a leading `export`. */
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** Leave ordinary tokens unquoted; quote anything `.env` parsers could split. */
function encodeEnvValue(value: string): string {
  if (/^[A-Za-z0-9._~+/:@=-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

/**
 * Write `values` into the `.env` file at `envPath`, creating it if needed.
 *
 * Throws when a value contains a newline or NUL, or when the file cannot be
 * written; callers turn that into a user-facing error.
 */
export function upsertEnvFile(envPath: string, values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid env key: ${key}`);
    }
    if (value.includes('\n') || value.includes('\r') || value.includes('\0')) {
      throw new Error(`Invalid value for ${key}: newlines are not allowed`);
    }
  }

  const keys = new Set(Object.keys(values));
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf-8') : '';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const lines = existing.length > 0 ? existing.split(/\r?\n/) : [];
  // A trailing newline produces one empty final element; re-add it on write.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const written = new Set<string>();
  const output: string[] = [];
  for (const line of lines) {
    const match = ENV_LINE.exec(line);
    const key = match?.[1];
    if (!key || !keys.has(key)) {
      output.push(line);
      continue;
    }
    // Collapse duplicate declarations; the first position keeps the order.
    if (written.has(key)) continue;
    written.add(key);
    output.push(`${key}=${encodeEnvValue(values[key])}`);
  }
  for (const key of keys) {
    if (!written.has(key)) output.push(`${key}=${encodeEnvValue(values[key])}`);
  }

  const content = output.join(eol) + eol;
  mkdirSync(dirname(envPath), { recursive: true });
  const mode = existsSync(envPath) ? statSync(envPath).mode & 0o777 : 0o600;
  const tmpPath = `${envPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf-8', mode });
  try {
    chmodSync(tmpPath, mode);
  } catch {
    // Windows and some filesystems do not implement chmod; the write itself
    // already used the requested mode where it is supported.
  }
  renameSync(tmpPath, envPath);

  for (const [key, value] of Object.entries(values)) {
    process.env[key] = value;
  }
}
