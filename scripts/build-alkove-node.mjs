#!/usr/bin/env node
/**
 * Build the native N-API Alkove addon for Termux (android-arm64) from the
 * upstream Rust source and stage it where the installed `alkove` SDK finds it.
 *
 * `alkove@0.6.4` publishes prebuilt Node addons for desktop platforms only
 * (`@alkove/node-<os>-<arch>`); there is no Android/Termux package on npm.
 * Termux's rustc host target is aarch64-linux-android, so the same upstream
 * `alkove-node` crate compiles directly on the device with the `node` profile.
 * The native addon is required; the SDK's WASM fallback is removed.
 *
 * Requirements on Termux:
 *   pkg install rust nodejs   # rust provides rustc/cargo + the Android target
 *
 * The SDK's bundled WASM engine is pruned from the installed `alkove` package
 * after staging: there is no WASM fallback, so a missing native addon must
 * fail explicitly instead of silently loading WebAssembly.
 *
 * The first build downloads the pinned upstream tag tarball (~2.7 MB) into
 * native/alkove-node/.cache and compiles alkove-node (~2 minutes on an SM8350
 * phone). Later deploys reuse a valid compiled build in
 * native/alkove-node/build when its manifest/hash match and it loads under the
 * current Node; only the runtime copy beside `alkove` is refreshed. Pass
 * --force to re-extract the source and compile unconditionally.
 *
 * Outputs:
 *   native/alkove-node/build/@alkove/node-android-arm64/alkove.node
 *   native/alkove-node/build/manifest.json
 *   <alkove SDK dir>/../@alkove/node-android-arm64/alkove.node  (runtime copy)
 *
 * Env overrides:
 *   ALKOVE_NODE_SOURCE_DIR   reuse an already extracted upstream source tree
 *   ALKOVE_NODE_TARBALL      use a local tarball instead of downloading
 *   ALKOVE_NODE_TARBALL_URL  override the upstream tarball URL
 *   ALKOVE_BUILD_JOBS        cargo jobs (default 2 on Termux)
 *   CARGO_TARGET_DIR         override cargo's target directory
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_ROOT = path.join(ROOT, 'native', 'alkove-node', '.cache');
const BUILD_ROOT = path.join(ROOT, 'native', 'alkove-node', 'build');
const PLATFORM = process.platform;
const ARCH = process.arch;
const PACKAGE_NAME = '@alkove/node-android-arm64';
const SOURCE_URL_TEMPLATE = 'https://codeload.github.com/alkove-ai/alkove/tar.gz/refs/tags/v';

function log(message) {
  process.stdout.write(`[alkove-node] ${message}\n`);
}

function existsFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const source = path.join(src, entry.name);
    const target = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(source, target);
    else if (entry.isFile()) fs.copyFileSync(source, target);
  }
}

function systemTar() {
  if (PLATFORM === 'win32') {
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsFile(tar)) return tar;
  }
  return 'tar';
}

async function downloadFile(url, dest) {
  if (existsFile(dest) && fs.statSync(dest).size > 0) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part-${process.pid}`;
  log(`downloading ${url}`);
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok || !res.body) {
    throw new Error(`download failed (${res.status} ${res.statusText}): ${url}`);
  }
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part, { flags: 'wx' }));
    const size = fs.statSync(part).size;
    if (size <= 0) throw new Error(`downloaded file is empty: ${url}`);
    fs.renameSync(part, dest);
    log(`downloaded ${(size / 1048576).toFixed(2)} MB -> ${path.relative(ROOT, dest)}`);
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
}

function workspaceVersion(sourceDir) {
  const cargoToml = path.join(sourceDir, 'Cargo.toml');
  if (!existsFile(cargoToml)) throw new Error(`upstream Cargo.toml not found: ${cargoToml}`);
  const text = fs.readFileSync(cargoToml, 'utf8');
  const workspace = text.match(/\[workspace\.package\]([\s\S]*?)(?:\n\[|$)/)?.[1] ?? '';
  const version = workspace.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  if (!version) throw new Error(`unable to read workspace version from ${cargoToml}`);
  return version;
}

async function ensureSource(version, force) {
  const envSource = process.env.ALKOVE_NODE_SOURCE_DIR;
  if (envSource) {
    const sourceDir = path.resolve(envSource);
    const found = workspaceVersion(sourceDir);
    if (found !== version) {
      throw new Error(
        `ALKOVE_NODE_SOURCE_DIR is alkove ${found}, expected ${version}: ${sourceDir}`,
      );
    }
    log(`using upstream source ${sourceDir}`);
    return sourceDir;
  }

  const sourceDir = path.join(CACHE_ROOT, `alkove-${version}`);
  const marker = path.join(sourceDir, '.alkove-source');
  if (
    !force &&
    existsFile(marker) &&
    existsFile(path.join(sourceDir, 'Cargo.toml')) &&
    existsFile(path.join(sourceDir, 'node', 'Cargo.toml'))
  ) {
    if (workspaceVersion(sourceDir) !== version) {
      throw new Error(`cached upstream source version mismatch in ${sourceDir}`);
    }
    log(`using cached upstream source ${path.relative(ROOT, sourceDir)}`);
    return sourceDir;
  }

  const archive = path.join(CACHE_ROOT, `alkove-${version}.tar.gz`);
  const envArchive = process.env.ALKOVE_NODE_TARBALL;
  let archivePath = archive;
  if (envArchive) {
    archivePath = path.resolve(envArchive);
    if (!existsFile(archivePath)) throw new Error(`ALKOVE_NODE_TARBALL not found: ${archivePath}`);
  } else {
    const url = process.env.ALKOVE_NODE_TARBALL_URL || `${SOURCE_URL_TEMPLATE}${version}`;
    await downloadFile(url, archive);
  }

  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(CACHE_ROOT, `tmp-alkove-${version}-`));
  try {
    const extractRoot = path.join(tmp, 'extract');
    fs.mkdirSync(extractRoot, { recursive: true });
    execFileSync(systemTar(), ['-xzf', archivePath, '-C', extractRoot], { stdio: 'inherit' });
    const top = fs
      .readdirSync(extractRoot, { withFileTypes: true })
      .find(
        (entry) =>
          entry.isDirectory() &&
          existsFile(path.join(extractRoot, entry.name, 'Cargo.toml')) &&
          existsFile(path.join(extractRoot, entry.name, 'node', 'Cargo.toml')),
      );
    if (!top) throw new Error(`upstream source not found in ${archivePath}`);
    const extracted = path.join(extractRoot, top.name);
    const found = workspaceVersion(extracted);
    if (found !== version) {
      throw new Error(`upstream tarball is alkove ${found}, expected ${version}`);
    }
    fs.rmSync(sourceDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(sourceDir), { recursive: true });
    fs.renameSync(extracted, sourceDir);
    fs.writeFileSync(marker, `${archivePath}\n`, 'utf8');
    log(`extracted upstream source to ${path.relative(ROOT, sourceDir)}`);
    return sourceDir;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function buildAddon(sourceDir) {
  const probe = spawnSync('cargo', ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    throw new Error(
      'cargo not found; on Termux install the Rust toolchain first: pkg install rust',
    );
  }
  if (PLATFORM !== 'android' || ARCH !== 'arm64') {
    throw new Error(
      `this script builds for Termux android-arm64, not ${PLATFORM}-${ARCH}; ` +
        'build on Termux (rustc host is aarch64-linux-android) or use a cross-build CI job',
    );
  }
  const jobs = process.env.ALKOVE_BUILD_JOBS || process.env.CARGO_BUILD_JOBS || '2';
  log(`compiling alkove-node with cargo profile node (jobs=${jobs})`);
  const env = { ...process.env, CARGO_BUILD_JOBS: jobs };
  const built = spawnSync('cargo', ['build', '--profile', 'node', '-p', 'alkove-node'], {
    cwd: sourceDir,
    env,
    stdio: 'inherit',
  });
  if (built.error) throw built.error;
  if (built.status !== 0) {
    throw new Error(`cargo build exited with status ${String(built.status)}`);
  }
  const targetDirPath = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(sourceDir, 'target');
  const candidate = path.join(
    targetDirPath,
    'node',
    PLATFORM === 'win32' ? 'alkove_node.dll' : 'libalkove_node.so',
  );
  if (!existsFile(candidate)) throw new Error(`cargo did not produce ${candidate}`);
  return candidate;
}

function packageAddon({ version, sourceDir, builtFile }) {
  const base = PACKAGE_NAME.split('/')[1];
  const pkgDir = path.join(BUILD_ROOT, '@alkove', base);
  fs.rmSync(path.join(BUILD_ROOT, '@alkove'), { recursive: true, force: true });
  fs.mkdirSync(pkgDir, { recursive: true });

  const nativeOut = path.join(pkgDir, 'alkove.node');
  fs.copyFileSync(builtFile, nativeOut);
  fs.chmodSync(nativeOut, 0o755);
  for (const file of ['LICENSE', 'NOTICE']) {
    const from = path.join(sourceDir, file);
    if (existsFile(from)) fs.copyFileSync(from, path.join(pkgDir, file));
  }
  const pkgJson = {
    name: PACKAGE_NAME,
    version,
    description: `The native core of alkove for Node on Android arm64 (Termux), built from v${version}.`,
    homepage: 'https://alkove.ai',
    repository: {
      type: 'git',
      url: 'git+https://github.com/alkove-ai/alkove.git',
      directory: 'node',
    },
    author: 'Eddy Bordi',
    license: 'Apache-2.0',
    os: ['android'],
    cpu: ['arm64'],
    main: 'alkove.node',
    files: ['alkove.node', 'LICENSE', 'NOTICE'],
  };
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkgJson, null, 2) + '\n');

  const manifest = {
    schema: 1,
    buildKey: `${PACKAGE_NAME}@${version}:android-arm64`,
    package: PACKAGE_NAME,
    version,
    platform: 'android',
    arch: 'arm64',
    nativeFile: 'alkove.node',
    nativeBytes: fs.statSync(nativeOut).size,
    nativeSha256: sha256File(nativeOut),
    sourceTag: `v${version}`,
    sourceUrl: `${SOURCE_URL_TEMPLATE}${version}`,
    stagedAt: new Date().toISOString(),
  };
  fs.mkdirSync(BUILD_ROOT, { recursive: true });
  fs.writeFileSync(
    path.join(BUILD_ROOT, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
  );
  log(
    `packaged ${PACKAGE_NAME}@${version} (${(manifest.nativeBytes / 1048576).toFixed(2)} MB) -> ${path.relative(ROOT, pkgDir)}`,
  );
  return { pkgDir, manifest };
}

function usableExistingPackage(version) {
  const base = PACKAGE_NAME.split('/')[1];
  const pkgDir = path.join(BUILD_ROOT, '@alkove', base);
  const pkgPath = path.join(pkgDir, 'package.json');
  const nativeOut = path.join(pkgDir, 'alkove.node');
  const manifestPath = path.join(BUILD_ROOT, 'manifest.json');
  if (!existsFile(pkgPath) || !existsFile(nativeOut) || !existsFile(manifestPath)) return null;
  try {
    const manifest = readJson(manifestPath);
    if (
      manifest.schema !== 1 ||
      manifest.package !== PACKAGE_NAME ||
      manifest.version !== version ||
      manifest.platform !== 'android' ||
      manifest.arch !== 'arm64' ||
      manifest.buildKey !== `${PACKAGE_NAME}@${version}:android-arm64` ||
      manifest.nativeFile !== 'alkove.node'
    ) {
      return null;
    }
    const pkgJson = readJson(pkgPath);
    if (pkgJson.name !== PACKAGE_NAME || pkgJson.version !== version) return null;
    if (
      fs.statSync(nativeOut).size !== manifest.nativeBytes ||
      sha256File(nativeOut) !== manifest.nativeSha256
    ) {
      return null;
    }
    const probe = spawnSync(
      process.execPath,
      [
        '-e',
        'const addon = require(process.argv[1]); ' +
          "if (!addon || typeof addon.Model !== 'function' || " +
          "typeof addon.Timbre !== 'function' || typeof addon.Processor !== 'function') " +
          'process.exit(3);',
        nativeOut,
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
    if (probe.status !== 0) return null;
    return { pkgDir, manifest };
  } catch {
    return null;
  }
}

function stageRuntimePackage(pkgDir, version) {
  const link = path.join(ROOT, 'node_modules', 'alkove');
  if (!fs.existsSync(link)) {
    log('node_modules/alkove is not installed; skipping runtime staging');
    return null;
  }
  let alkoveDir;
  try {
    alkoveDir = fs.realpathSync(link);
  } catch {
    log('node_modules/alkove is not a readable directory; skipping runtime staging');
    return null;
  }
  const alkovePkgPath = path.join(alkoveDir, 'package.json');
  if (!existsFile(alkovePkgPath)) {
    log(`alkove package.json missing at ${alkovePkgPath}; skipping runtime staging`);
    return null;
  }
  const alkoveVersion = readJson(alkovePkgPath).version;
  if (alkoveVersion !== version) {
    throw new Error(
      `installed alkove is ${alkoveVersion}, built package is ${version}; align versions first`,
    );
  }
  const wasmEngine = path.join(alkoveDir, 'dist', 'alkove-engine.wasm');
  if (existsFile(wasmEngine)) {
    fs.rmSync(wasmEngine, { force: true });
    log(`removed SDK WASM engine ${path.relative(ROOT, wasmEngine)} (no WASM fallback)`);
  }
  const base = PACKAGE_NAME.split('/')[1];
  const dest = path.join(path.dirname(alkoveDir), '@alkove', base);
  const destNative = path.join(dest, 'alkove.node');
  try {
    if (
      existsFile(destNative) &&
      readJson(path.join(dest, 'package.json')).version === version &&
      sha256File(destNative) === sha256File(path.join(pkgDir, 'alkove.node'))
    ) {
      log(`runtime package already staged: ${path.relative(ROOT, dest)}`);
      return dest;
    }
  } catch {
    /* incomplete/stale runtime package — replace it */
  }
  fs.rmSync(dest, { recursive: true, force: true });
  copyDir(pkgDir, dest);
  log(`staged runtime ${PACKAGE_NAME}@${version} -> ${path.relative(ROOT, dest)}`);
  return dest;
}

async function main() {
  if (!['android', 'linux', 'darwin', 'win32'].includes(PLATFORM)) {
    throw new Error(`unsupported platform: ${PLATFORM}`);
  }
  const alkovePkgPath = path.join(ROOT, 'node_modules', 'alkove', 'package.json');
  if (!existsFile(alkovePkgPath)) {
    throw new Error('alkove is not installed under node_modules (run pnpm install first)');
  }
  const version = readJson(alkovePkgPath).version;
  if (!version) throw new Error(`alkove package.json has no version: ${alkovePkgPath}`);
  if (PLATFORM !== 'android' || ARCH !== 'arm64') {
    throw new Error(
      `this script builds Termux android-arm64; current host is ${PLATFORM}-${ARCH}. ` +
        'Desktop builds use scripts/ensure-alkove-native.mjs instead.',
    );
  }

  const force = process.argv.includes('--force');
  if (!force) {
    const existing = usableExistingPackage(version);
    if (existing) {
      log(
        `up to date — skipping compile: ${PACKAGE_NAME}@${version} ` +
          `(${(existing.manifest.nativeBytes / 1048576).toFixed(2)} MB)`,
      );
      stageRuntimePackage(existing.pkgDir, version);
      log(`done (${PACKAGE_NAME}@${version}, node ${process.version})`);
      return;
    }
  }
  if (force) {
    log('forcing a fresh upstream extract and cargo target');
    fs.rmSync(path.join(CACHE_ROOT, `alkove-${version}`), { recursive: true, force: true });
  }
  const sourceDir = await ensureSource(version, force);
  const builtFile = buildAddon(sourceDir);
  const packaged = packageAddon({ version, sourceDir, builtFile });
  stageRuntimePackage(packaged.pkgDir, version);
  log(`done (${PACKAGE_NAME}@${version}, node ${process.version})`);
}

main().catch((err) => {
  console.error(`[alkove-node] failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
