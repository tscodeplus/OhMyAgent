/**
 * Shared media-source resolution for the channel `*_send_media` tools.
 *
 * QQ, Telegram and WeChat each opened the file argument the same way: expand a
 * leading `~`, apply the configured denied globs, classify the extension, then
 * read the bytes (except WeChat, which uploads by path). Keeping that in one
 * place means a policy fix — a new denied pattern check, a new extension class
 * — lands on every channel at once instead of three times.
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, resolve } from 'node:path';
import { isDeniedByPattern } from '../shared/glob.js';

export const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'] as const;
export const VIDEO_EXTENSIONS = [
  '.mp4',
  '.webm',
  '.mov',
  '.avi',
  '.mkv',
  '.flv',
  '.wmv',
  '.3gp',
  '.m4v',
] as const;

export type MediaKind = 'image' | 'video' | 'file';

/** Extension class of a file name (case-insensitive). */
export function classifyMediaKind(fileName: string): MediaKind {
  const ext = extname(fileName).toLowerCase();
  if ((IMAGE_EXTENSIONS as readonly string[]).includes(ext)) return 'image';
  if ((VIDEO_EXTENSIONS as readonly string[]).includes(ext)) return 'video';
  return 'file';
}

export type MediaPathResult =
  { ok: true; filePath: string; fileName: string; kind: MediaKind } | { ok: false; error: string };

/**
 * Expand and check the path argument. `deniedPatterns` are the operator's
 * globs; a denial is reported as tool text, not thrown.
 */
export function resolveMediaPath(
  rawPath: string,
  deniedPatterns: readonly string[],
): MediaPathResult {
  const filePath = rawPath.startsWith('~')
    ? resolve(homedir(), rawPath.slice(rawPath.startsWith('~/') ? 2 : 1))
    : resolve(rawPath);

  for (const pattern of deniedPatterns) {
    if (isDeniedByPattern(filePath, basename(filePath), pattern)) {
      return { ok: false, error: `Access denied: ${rawPath}` };
    }
  }

  // Allowed-roots confinement is enforced by the before-tool-call approval
  // hooks, not here.
  const fileName = basename(filePath);
  return { ok: true, filePath, fileName, kind: classifyMediaKind(fileName) };
}

export type MediaBufferResult = { ok: true; buffer: Buffer } | { ok: false; error: string };

/** Read the file, mapping the two failures the tools used to word themselves. */
export async function readMediaBuffer(filePath: string): Promise<MediaBufferResult> {
  try {
    return { ok: true, buffer: await readFile(filePath) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, error: `File not found: ${filePath}` };
    }
    return { ok: false, error: `Error reading file: ${(err as Error).message}` };
  }
}
