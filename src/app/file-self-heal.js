/**
 * pino transport worker: self-healing, size-rotating file destination.
 *
 * pino's built-in `pino/file` transport opens its destination once at startup
 * and reuses the same file descriptor forever. If the log file is deleted from
 * outside (e.g. the user clears `logs/` while the server is running), the open
 * fd keeps writing into the now-unlinked inode and the file never reappears on
 * disk until the process restarts — a classic "delete the log, no new logs"
 * trap. This worker re-checks the destination before every write: when it no
 * longer exists, the stale fd is closed and a fresh append stream is opened,
 * so the file is recreated on the next log line instead of requiring a restart.
 *
 * pino has no rotation of its own, and neither `pino/file` nor this worker used
 * to bound the file: on Termux a long-lived gateway grew one log to 60+ MB of
 * append-only JSON before anyone noticed. The size cap here mirrors the MCP
 * server logs (`MCP_LOG_MAX_BYTES` → `<file>.1`): before an append that would
 * cross `maxBytes`, the current file is renamed through `.<keep>` generations
 * and a fresh one is opened. A rename is safe for the same reason the deletion
 * case is: the fd is recreated from the path, never kept across a rotation.
 *
 * Rotation failure must not lose the log line or permanently disable logging
 * (a Windows `EPERM` while another process reads `<file>.1` is the proven
 * case): the chunk is appended to the current file, accepting temporary
 * over-limit growth, and the rotation is retried once the file has grown
 * further, not on the next line.
 *
 * This module is loaded by pino's transport worker via `import()`, so it must
 * stay plain ESM JavaScript. pino only wires up ts-node/ts-node-dev for `.ts`
 * transport targets (see pino/lib/transport-stream.js), so a `.ts` module
 * would fail to load under tsx — hence `.js`, copied into `dist` at build time
 * by scripts/copy-logger-transport.js.
 */

import { createWriteStream, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { Writable } from 'node:stream';

/** `maxBytes` / `keep` arrive from pino transport options as strings or numbers. */
function toInt(value, fallback, min) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

export default function fileSelfHeal(opts) {
  const file = opts?.destination;
  if (!file) {
    throw new Error('file-self-heal transport requires a `destination` option');
  }
  if (opts?.mkdir) {
    mkdirSync(dirname(file), { recursive: true });
  }

  // 0 disables rotation; `keep` is the number of `.<n>` generations kept.
  const maxBytes = toInt(opts?.maxBytes, 10 * 1024 * 1024, 0);
  const keep = toInt(opts?.keep, 5, 1);

  // Must attach an error handler or an unwritable path would crash the
  // transport worker thread. Log through the worker's console (no pino
  // recursion — this is the log sink itself).
  const onError = (err) => {
    console.error('[file-self-heal] log write failed:', err);
  };

  const sizeOf = (path) => {
    try {
      return statSync(path).size;
    } catch {
      return 0; // Created by the append stream on the next write.
    }
  };

  const openStream = () => {
    // The directory can vanish with the file (a user clearing `logs/`, or a
    // removed temp dir) — without this the reopen would fail with ENOENT and
    // the sink would stay dead for the rest of the process's life.
    if (opts?.mkdir) {
      try {
        mkdirSync(dirname(file), { recursive: true });
      } catch {
        // Unwritable path — the stream error handler reports it once per write.
      }
    }
    const next = createWriteStream(file, { flags: 'a' });
    next.on('error', onError);
    return next;
  };

  let stream = openStream();
  // Seeded from disk, not zeroed: a file that is already over the cap (an
  // install upgraded from a build without rotation) rotates on the first
  // write instead of waiting for another full generation to accumulate.
  let bytes = sizeOf(file);
  // The append that should trigger the next rotation. Normally the cap itself;
  // a failed rotation raises it (worst case `maxBytes / 10`, never below
  // 64 KiB) so a rename that cannot succeed — `.1` held open on Windows, a
  // full or read-only filesystem — costs one retry per unit of growth instead
  // of a stream close/reopen and a console error per log line.
  let rotateAt = maxBytes;

  /** current → .1, .1 → .2 … .<keep-1> → .<keep>; oldest generation drops. */
  const rotate = () => {
    stream.end();
    for (let i = keep - 1; i >= 1; i--) {
      try {
        renameSync(`${file}.${i}`, `${file}.${i + 1}`);
      } catch {
        // Missing generation — nothing to shift.
      }
    }
    let rotated = false;
    try {
      renameSync(file, `${file}.1`);
      rotated = true;
    } catch {
      // Keep appending to the current file instead of dropping lines.
    }
    stream = openStream();
    bytes = sizeOf(file);
    rotateAt = rotated ? maxBytes : bytes + Math.max(64 * 1024, Math.floor(maxBytes / 10));
  };

  return new Writable({
    write(chunk, _enc, cb) {
      const length = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      if (!existsSync(file)) {
        // File was deleted behind our back — close the stale fd (still
        // pointing at the unlinked inode) and reopen; append mode recreates it.
        stream.end();
        stream = openStream();
        bytes = 0;
        rotateAt = maxBytes; // A fresh file starts under the normal retry policy.
      } else if (maxBytes > 0 && bytes + length > rotateAt) {
        rotate();
      }
      bytes += length;
      // The callback is completed unconditionally: an inner-stream failure has
      // already been reported by `onError` (and would otherwise surface as a
      // write error on this Writable, which pino's transport chain treats as
      // fatal). A log sink must never take the gateway down — a full disk on a
      // phone has to degrade logging, not kill the process.
      stream.write(chunk, () => cb());
    },
    final(cb) {
      stream.end(cb);
    },
    destroy(err, cb) {
      stream.destroy();
      cb(err);
    },
  });
}
