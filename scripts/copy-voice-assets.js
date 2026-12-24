/**
 * Copy voice model assets (Silero VAD ONNX + Alkove Focus models) into dist so
 * the packaged desktop `server-dist/` carries them.
 *
 * `src/voice/vad/model-path.ts` and `src/voice/isolation/alkove.ts` resolve
 * `assets/voice/` relative to the module root: `<repo>/assets` in dev,
 * `<app>/sidecar/server-dist/assets/voice` after desktop staging. The desktop
 * sidecar chdirs to `server-dist/`, and `bundle-deps.cjs` stages `dist/` there,
 * so copying into `dist/assets/voice` is what makes models available offline.
 *
 * Usage: node scripts/copy-voice-assets.js [destDir]
 */

import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const src = 'assets/voice';
const dest = process.argv[2] ?? 'dist/assets/voice';

if (!existsSync(src)) {
  console.error(`[copy-voice-assets] source not found: ${src}`);
  process.exit(1);
}

mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true, force: true });

function countFiles(dir) {
  return readdirSync(dir).reduce((total, entry) => {
    const full = join(dir, entry);
    return total + (statSync(full).isDirectory() ? countFiles(full) : 1);
  }, 0);
}

console.log(`Copied ${src} to ${dest} (${countFiles(resolve(dest))} file(s))`);
