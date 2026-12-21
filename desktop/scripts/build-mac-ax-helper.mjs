/**
 * build-mac-ax-helper.mjs — Precompile the macOS AX helper into the desktop
 * app bundle, BEFORE tauri copies resources and signs the app.
 *
 * Why this exists: the sidecar prefers a precompiled helper shipped inside the
 * app bundle over compiling the embedded Swift source on first use. A binary
 * compiled into Application Support is its own TCC client and is refused with
 * kAXErrorAPIDisabled, while a helper that lives in the bundle and is signed
 * together with the app is attributed to the app (see
 * src/computer-use/providers/local-darwin.ts).
 *
 * Ordering matters: this runs from tauri's beforeBuildCommand, so the helper
 * is in place before tauri signs and notarizes. Re-sealing after the fact
 * (desktop/scripts/prepare-mac-ax-helper.sh does that for an already-built
 * .app) invalidates the notarization ticket.
 *
 * Output: desktop/.sidecar-deps/runtime/ax/oma-ax-<hash>. tauri.conf.json maps
 * .sidecar-deps/runtime to Contents/Resources/sidecar, so the helper lands
 * next to the bundled node binary (Contents/Resources/sidecar/ax) — the
 * directory the sidecar looks in first.
 *
 * No-op on every platform except macOS (the helper is a Mach-O binary).
 *
 * Usage: node scripts/build-mac-ax-helper.mjs
 * Run from: desktop/ (tauri's beforeBuildCommand cwd), after bundle-deps so
 * .sidecar-deps/server-dist is staged.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(DESKTOP, '..');
const OUT_DIR = path.join(DESKTOP, '.sidecar-deps', 'runtime', 'ax');

const log = (msg) => console.log(`[build-mac-ax-helper] ${msg}`);

/** Root of the compiled server code, from whichever copy is present. */
const SERVER_DIST_ROOTS = [
  path.join(DESKTOP, '.sidecar-deps', 'server-dist'),
  path.join(ROOT, 'dist'),
];

/** Modules the helper is derived from. */
const AX_MODULES = [
  'src/computer-use/ssh-actions-darwin.js',
  'src/computer-use/darwin-ax-client.js',
];

/**
 * Build root that has both modules. They must come from the same build: the
 * helper name is a hash of the Swift source, so pairing a source from one
 * build with a hash function from another could name the binary differently
 * than the sidecar expects.
 */
function resolveServerDist() {
  return (
    SERVER_DIST_ROOTS.find((root) =>
      AX_MODULES.every((rel) => fs.existsSync(path.join(root, rel))),
    ) ?? null
  );
}

async function main() {
  if (process.platform !== 'darwin') {
    log(`skipping on ${process.platform}: the AX helper is a macOS binary`);
    return;
  }

  const serverDist = resolveServerDist();
  if (!serverDist) {
    console.error(
      '[build-mac-ax-helper] compiled server code not found: run `pnpm build` (root) ' +
        'or `node scripts/bundle-deps.cjs` first',
    );
    process.exit(1);
  }

  // Extract the exact Swift source and bundled file name from the built
  // server code, so the helper name always matches what darwinAxPaths expects.
  const { SWIFT_AX_TOOL_SOURCE } = await import(
    pathToFileURL(path.join(serverDist, AX_MODULES[0])).href
  );
  const { darwinAxPaths } = await import(
    pathToFileURL(path.join(serverDist, AX_MODULES[1])).href
  );
  const name = path.basename(darwinAxPaths(SWIFT_AX_TOOL_SOURCE, undefined, 'BUNDLE_AX').bundled);

  // Rewrite the directory every build: a stale oma-ax-<oldhash> from an older
  // Swift source would otherwise ride along in the bundle (and in the CI
  // runtime cache).
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const srcFile = path.join(os.tmpdir(), `oma-ax-${process.pid}.swift`);
  fs.writeFileSync(srcFile, SWIFT_AX_TOOL_SOURCE);
  const out = path.join(OUT_DIR, name);
  const result = spawnSync('swiftc', ['-O', srcFile, '-o', out], { stdio: 'inherit' });
  fs.rmSync(srcFile, { force: true });

  if (result.error) {
    console.error(
      `[build-mac-ax-helper] failed to run swiftc: ${result.error.message} ` +
        '(install the Xcode command line tools)',
    );
    process.exit(1);
  }
  if (result.status !== 0 || !fs.existsSync(out)) {
    console.error(`[build-mac-ax-helper] swiftc exited with ${result.status}`);
    process.exit(1);
  }
  log(
    `installed ${path.relative(DESKTOP, out)} (${(fs.statSync(out).size / 1048576).toFixed(1)} MB)`,
  );
}

await main();
