/**
 * Stage the host native Silero VAD addon into dist for desktop packaging.
 *
 * `scripts/build-silero-addon.mjs` builds native/silero-vad/build/{silero_addon.node,
 * the ONNX Runtime shared library under the loader's own name, manifest.json}.
 * `pnpm build` runs this after copy-voice-assets.js, then desktop bundle-deps
 * copies dist/ into server-dist and requires the addon + runtime library.
 * When no host build exists, this removes any stale staged addon and logs that
 * the native Silero VAD addon is missing (no WASM fallback exists).
 *
 * Usage: node scripts/copy-silero-addon.js [destDir]
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const src = resolve('native/silero-vad/build');
const dest = resolve(process.argv[2] ?? 'dist/native/silero-vad');
// Runtime library names carry the platform's SONAME / install name, so they
// are matched by shape instead of an exact list.
const RUNTIME_LIB =
  /^(?:onnxruntime\.dll|libonnxruntime(?:\.[0-9]+)*(?:\.so(?:\.[0-9]+)*|\.dylib))$/i;
const STAGED = ['silero_addon.node', 'manifest.json'];

if (!existsSync(src)) {
  rmSync(dest, { recursive: true, force: true });
  console.log(
    '[copy-silero-addon] no native addon build; run `node scripts/build-silero-addon.mjs` (native VAD required)',
  );
  process.exit(0);
}

const present = readdirSync(src).filter((name) => {
  if (!STAGED.includes(name) && !RUNTIME_LIB.test(name)) return false;
  try {
    return statSync(join(src, name)).isFile();
  } catch {
    return false;
  }
});

if (present.length === 0) {
  rmSync(dest, { recursive: true, force: true });
  console.log(
    '[copy-silero-addon] native addon build is empty; run `node scripts/build-silero-addon.mjs` (native VAD required)',
  );
  process.exit(0);
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const name of present) {
  copyFileSync(join(src, name), join(dest, name));
}
console.log(`[copy-silero-addon] staged ${present.length} file(s) to ${dest}`);
