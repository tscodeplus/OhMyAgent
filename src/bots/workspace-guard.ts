/**
 * The `cwd` allowlist check (§9.5, §13 step 4).
 *
 * The path is a **remote** one — `E:/Code/shop` does not exist on the phone — so
 * `fs.realpath` cannot answer this: the check has to be textual and it has to
 * happen before the SSH call, because a dispatch outside `workspace_roots` must
 * never start a subprocess on the worker.
 *
 * What is enforced here:
 *   - the path must be absolute (a relative path would be resolved against the
 *     runner's own directory, which is nobody's intent);
 *   - `.` and `..` are folded textually, and a `..` that climbs above the drive
 *     root is a refusal — that is the `../..` escape §9.5 names;
 *   - the comparison is boundary-aware (`E:/Code` must not accept `E:/CodeOld`)
 *     and case-insensitive on Windows;
 *   - an empty `workspace_roots` denies everything: the schema defaults it to
 *     `[]`, so a worker that never configured roots can run nothing rather than
 *     everything (§9: "默认拒绝是唯一正确的默认值").
 *
 * The runner repeats a realpath check on the Windows side (§7.2 item ①), which
 * is what catches a symlink/junction; this side is the cheap deny that keeps a
 * bad dispatch from ever reaching the network.
 */

import type { WorkerConfig } from '../app/types.js';

export type RemoteOs = WorkerConfig['os'];

export interface WorkspaceCheck {
  allowed: boolean;
  /** `cwd` with separators unified and `..` folded — what the row stores. */
  resolvedCwd: string;
  /** The root that accepted it, for the audit line. */
  root?: string;
}

function separatorFor(os: RemoteOs): string {
  return os === 'windows' ? '\\' : '/';
}

/** True when `value` is absolute for the worker's platform. */
export function isAbsoluteRemotePath(value: string, os: RemoteOs): boolean {
  if (os === 'windows') {
    return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
  }
  return value.startsWith('/');
}

/**
 * Fold a segment list into a path, or `undefined` when `..` climbed above the
 * root. Linearity matters: an escape must fail closed, not silently clamp to `/`.
 */
function foldSegments(start: string, remainder: string[], separator: string): string | undefined {
  const stack: string[] = [];
  for (const segment of remainder) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) return undefined;
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return start + stack.join(separator);
}

/**
 * Normalise a remote path: unified separators, folded `.`/`..`, no trailing
 * separator. Returns `undefined` for a relative path or an escape.
 *
 * The drive letter keeps its case (Windows paths are conventionally written
 * `E:/…`); comparisons lower-case both sides instead.
 */
export function normalizeRemotePath(value: string, os: RemoteOs): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes('\u0000')) return undefined;
  const separator = separatorFor(os);

  if (os === 'windows') {
    const unified = trimmed.replace(/\//g, '\\');
    if (/^[A-Za-z]:\\/.test(unified)) {
      const drive = unified.slice(0, 2);
      const folded = foldSegments(`${drive}\\`, unified.slice(3).split('\\'), separator);
      return folded === undefined ? undefined : collapsed(folded, separator);
    }
    if (unified.startsWith('\\\\')) {
      // UNC: the first two segments are the share, and `..` may not climb out of it.
      const parts = unified
        .slice(2)
        .split('\\')
        .filter((part) => part.length > 0);
      const share = parts.slice(0, 2);
      if (share.length < 2) return undefined;
      const folded = foldSegments(
        `\\\\${share.join(separator)}${separator}`,
        parts.slice(2),
        separator,
      );
      return folded === undefined ? undefined : collapsed(folded, separator);
    }
    return undefined;
  }

  if (!trimmed.startsWith('/')) return undefined;
  const folded = foldSegments('/', trimmed.split('/'), separator);
  return folded === undefined ? undefined : collapsed(folded, separator);
}

/** Drop a trailing separator, keeping `/` itself intact. */
function collapsed(path: string, separator: string): string {
  if (path.length > 1 && path.endsWith(separator)) return path.slice(0, -1);
  return path;
}

function isInside(candidate: string, root: string, os: RemoteOs): boolean {
  const separator = separatorFor(os);
  const left = os === 'windows' ? candidate.toLowerCase() : candidate;
  const right = os === 'windows' ? root.toLowerCase() : root;
  if (left === right) return true;
  return left.startsWith(right.endsWith(separator) ? right : `${right}${separator}`);
}

/**
 * Check one dispatch's `cwd` against a worker's roots.
 *
 * `resolvedCwd` is always reported so the rejection can carry the path we
 * actually evaluated rather than the raw string the model produced.
 */
export function checkWorkspaceRoots(
  cwd: string,
  roots: readonly string[],
  os: RemoteOs,
): WorkspaceCheck {
  const resolved = normalizeRemotePath(cwd, os);
  if (resolved === undefined) {
    return { allowed: false, resolvedCwd: cwd.trim() };
  }
  for (const rawRoot of roots) {
    const root = normalizeRemotePath(rawRoot, os);
    if (root === undefined) continue;
    if (isInside(resolved, root, os)) return { allowed: true, resolvedCwd: resolved, root };
  }
  return { allowed: false, resolvedCwd: resolved };
}
