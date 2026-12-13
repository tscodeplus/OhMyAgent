import fs from 'node:fs';
import path from 'node:path';

/**
 * Write a file without following a symlink at the final path component.
 *
 * PathAccessPolicy resolves and approves a path at check time, but there is a
 * TOCTOU gap before the actual write: an attacker who can create files in a
 * writable directory could plant a symlink at the target that points outside
 * the approved root. The kernel-side guard is O_NOFOLLOW, but Windows has no
 * such constant (`fs.constants.O_NOFOLLOW` is undefined there) and CreateFile
 * follows reparse points, so the check is explicit as well: lstat the target
 * before opening and refuse a symlink. O_TRUNC is never part of the flags for
 * the same reason — truncating through a followed link destroys the link's
 * destination before anything could refuse — it is applied to the descriptor
 * after the open. On POSIX O_NOFOLLOW still closes the remaining race.
 *
 * Parent directories are created with recursive mkdir first (matching the
 * previous behavior).
 */
export function writeFileNoFollow(resolvedPath: string, content: string | Buffer): number {
  const dir = path.dirname(resolvedPath);
  fs.mkdirSync(dir, { recursive: true });

  // Absent target = a new regular file; O_CREAT below creates one.
  let existing: fs.Stats | undefined;
  try {
    existing = fs.lstatSync(resolvedPath);
  } catch {
    existing = undefined;
  }
  if (existing?.isSymbolicLink()) {
    throw new Error(
      `Refusing to write through a symlink at ${resolvedPath} (possible path-escape attempt).`,
    );
  }

  // O_NOFOLLOW: fail (ELOOP) if the final component is a symlink (POSIX only).
  // O_WRONLY|O_CREAT: overwrite or create; the truncation happens post-open.
  const noFollow = (fs.constants.O_NOFOLLOW as number | undefined) ?? 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | noFollow;

  let fd: number | undefined;
  try {
    fd = fs.openSync(resolvedPath, flags, 0o644);
    fs.ftruncateSync(fd, 0);
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;
    fs.writeSync(fd, buf);
    return buf.length;
  } catch (err: any) {
    if (err?.code === 'ELOOP') {
      throw new Error(
        `Refusing to write through a symlink at ${resolvedPath} (possible path-escape attempt).`,
      );
    }
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
