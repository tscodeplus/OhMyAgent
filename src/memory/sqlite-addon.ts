import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import { createLogger } from '../app/logger.js';

/**
 * Guard against a stale better-sqlite3 native binary shadowing the bundled
 * prebuild.
 *
 * better-sqlite3 v13 resolves its addon itself (lib/binding.js), in this
 * order: build/Debug → build/Release → prebuilds/<platform>-<arch>.node.
 * `build/` only exists when somebody ran node-gyp in that package directory —
 * so a `build/Release/better_sqlite3.node` left behind by an older major
 * version wins over the prebuild that actually ships with v13.
 *
 * Both binaries are N-API (ABI-stable), so the mismatch does not surface as a
 * readable "compiled against a different Node.js version" error: the old
 * binary loads fine and then blows up in v13's JS with
 * `TypeError: addon.initialize is not a function` during bootstrap. That is
 * exactly what shipped in the 5.2.0 desktop installer — the sidecar died
 * while opening data/app.db and the shell reported 服务异常 / "Service Error"
 * with a generic crash message.
 *
 * Detect that case and hand better-sqlite3 an explicit `nativeBinding`, so a
 * stale artifact can never wedge the gateway again. No write access to the
 * install directory is required (the packaged app may live in Program Files).
 */

const ADDON_INTERFACE = 'initialize';
const requireFromHere = createRequire(import.meta.url);
const logger = createLogger();

/** Which prebuilt binary better-sqlite3 v13 loads for this process. */
export function prebuildTargetName(): string {
  if (process.platform === 'linux' && isMusl()) return `linuxmusl-${process.arch}`;
  return `${process.platform}-${process.arch}`;
}

/** Does this .node file expose v13's addon interface? */
export function addonHasCurrentInterface(file: string): boolean {
  try {
    const addon = requireFromHere(file) as Record<string, unknown>;
    return typeof addon[ADDON_INTERFACE] === 'function';
  } catch {
    // Unloadable (wrong ABI, corrupt, permission) — treat as unusable.
    return false;
  }
}

/**
 * Pure decision helper. Returns the prebuild path that must be forced when a
 * `build/` binary shadows it and lacks the current addon interface, or null
 * when better-sqlite3's own resolution picks something usable.
 */
export function detectShadowedBuild(
  pkgDir: string,
  probe: (file: string) => boolean = addonHasCurrentInterface,
  target: string = prebuildTargetName(),
): string | null {
  const shadowing = ['Debug', 'Release']
    .map((config) => path.join(pkgDir, 'build', config, 'better_sqlite3.node'))
    .find((candidate) => fs.existsSync(candidate));
  if (!shadowing) return null; // nothing shadows the prebuild
  if (probe(shadowing)) return null; // local build is current — keep it
  const prebuild = path.join(pkgDir, 'prebuilds', `${target}.node`);
  return fs.existsSync(prebuild) ? prebuild : null;
}

let resolved: string | null | undefined;

/**
 * Explicit `nativeBinding` for better-sqlite3, or undefined to let the package
 * resolve its own addon (the normal case). Memoized — the probe loads a .node
 * file, which must happen at most once.
 */
export function resolveNativeBinding(): string | undefined {
  if (resolved !== undefined) return resolved ?? undefined;
  resolved = null;
  try {
    const pkgDir = path.dirname(requireFromHere.resolve('better-sqlite3/package.json'));
    const forced = detectShadowedBuild(pkgDir);
    if (forced) {
      logger.warn(
        `better-sqlite3: stale build/ binary shadows the bundled prebuild ` +
          `(missing "${ADDON_INTERFACE}" export) — using ${forced}`,
      );
      resolved = forced;
    }
  } catch {
    // Package missing or not resolvable from here: fall back to the default
    // resolution and let better-sqlite3 report its own error.
  }
  return resolved ?? undefined;
}

/** musl vs glibc detection, mirroring better-sqlite3/lib/binding.js. */
function isMusl(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const maps = fs.readFileSync('/proc/self/maps', 'latin1');
    if (/\/ld-musl-[^/\s]*\.so/.test(maps)) return true;
    if (/\/(?:ld-linux[^/\s]*|libc)\.so\.\d/.test(maps)) return false;
  } catch {
    // /proc unavailable — assume glibc (the common case).
  }
  return false;
}
