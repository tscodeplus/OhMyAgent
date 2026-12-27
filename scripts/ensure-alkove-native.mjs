#!/usr/bin/env node
/**
 * Stage the prebuilt Alkove Node native package for the target platform.
 *
 * `alkove@0.6.4` ships platform-specific optional dependencies such as
 * `@alkove/node-win32-x64`, `@alkove/node-darwin-arm64` and
 * `@alkove/node-linux-x64-gnu`. Alkove's Node backend loads the matching
 * package through `createRequire()`; this project requires the native addon
 * (no WASM fallback). This script guarantees that the installer build carries
 * the target package (without making end users run npm or compile anything):
 *
 * 1. Reuse the package pnpm already installed, if it is present.
 * 2. Otherwise download the exact pinned tarball from the npm registry/mirror.
 * 3. Write it to native/alkove-node/build/@alkove/<package>, plus a manifest.
 *
 * Desktop bundles (desktop/scripts/bundle-deps.cjs) run this script and copy
 * the staged package into the flattened sidecar node_modules. Termux builds
 * its android-arm64 package locally with scripts/build-alkove-node.mjs; that
 * script writes the same build directory and manifest, so this script then
 * reuses the staged output as up to date.
 *
 * Target platform is OMA_TARGET_PLATFORM (e.g. win32-x64, darwin-arm64,
 * linux-x64); default is the current host. Android/Termux uses
 * android-arm64. Optional overrides:
 *   ALKOVE_NODE_TARBALL_URL  explicit tarball URL
 *   ALKOVE_NODE_PACKAGE_DIR  reuse an existing extracted package directory
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD_ROOT = path.join(ROOT, 'native', 'alkove-node', 'build');
const CACHE_ROOT = path.join(ROOT, 'native', 'alkove-node', '.cache');

function log(message) {
  process.stdout.write(`[alkove-native] ${message}\n`);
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

function findFiles(dir, predicate, maxDepth = 5, out = []) {
  if (maxDepth < 0 || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) findFiles(full, predicate, maxDepth - 1, out);
    else if (stat.isFile() && predicate(full, entry.name)) out.push(full);
  }
  return out;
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
  if (process.platform === 'win32') {
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsFile(tar)) return tar;
  }
  return 'tar';
}

function targetFromEnv() {
  const target = process.env.OMA_TARGET_PLATFORM || `${process.platform}-${process.arch}`;
  const [platform, arch] = target.split('-');
  if (!platform || !arch) throw new Error(`invalid OMA_TARGET_PLATFORM: ${target}`);
  return { target, platform, arch };
}

function linuxLibcSuffix(arch) {
  // Desktop Linux artifacts are glibc (webkit2gtk/Ubuntu). When building on
  // the target Linux host, detect musl correctly rather than assuming glibc.
  if (process.platform === 'linux' && process.arch === arch) {
    try {
      const glibc = process.report?.getReport?.().header?.glibcVersionRuntime;
      return glibc ? 'gnu' : 'musl';
    } catch {
      /* fall through to gnu */
    }
  }
  return 'gnu';
}

function alkovePackageName(platform, arch) {
  if (platform === 'win32' && arch === 'x64') return '@alkove/node-win32-x64';
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) {
    return `@alkove/node-darwin-${arch}`;
  }
  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) {
    return `@alkove/node-linux-${arch}-${linuxLibcSuffix(arch)}`;
  }
  // Not published on npm: Termux builds this package locally from the
  // upstream Rust source with scripts/build-alkove-node.mjs.
  if (platform === 'android' && arch === 'arm64') return '@alkove/node-android-arm64';
  throw new Error(`no prebuilt Alkove native package for target ${platform}-${arch}`);
}

function findAlkovePackageJson() {
  const candidates = [
    path.join(ROOT, 'node_modules', 'alkove', 'package.json'),
    path.join(ROOT, 'node_modules', 'alkove', 'dist', '..', 'package.json'),
  ];
  for (const candidate of candidates) {
    if (!existsFile(candidate)) continue;
    try {
      return JSON.parse(fs.readFileSync(candidate, 'utf8'));
    } catch {
      /* try next */
    }
  }
  throw new Error('alkove package is not installed in node_modules (run pnpm install first)');
}

function findInstalledPackage(pkgName, version) {
  if (process.env.ALKOVE_NODE_PACKAGE_DIR) {
    const explicit = path.resolve(process.env.ALKOVE_NODE_PACKAGE_DIR);
    if (existsFile(path.join(explicit, 'package.json'))) return explicit;
    throw new Error(`ALKOVE_NODE_PACKAGE_DIR has no package.json: ${explicit}`);
  }
  const base = pkgName.split('/')[1];
  const candidates = [path.join(ROOT, 'node_modules', pkgName)];
  const alkoveDir = path.join(ROOT, 'node_modules', 'alkove');
  try {
    const realAlkove = fs.realpathSync(alkoveDir);
    // pnpm layout: .pnpm/alkove@0.6.4/node_modules/@alkove/node-<platform>
    candidates.push(path.join(path.dirname(realAlkove), '@alkove', base));
  } catch {
    /* no symlink/alkove dir */
  }
  // pnpm virtual store fallback, covering a symlinked node_modules tree.
  try {
    const realNodeModules = fs.realpathSync(path.join(ROOT, 'node_modules'));
    candidates.push(
      path.join(
        realNodeModules,
        '.pnpm',
        `@alkove+${base}@${version}`,
        'node_modules',
        '@alkove',
        base,
      ),
    );
  } catch {
    /* ignore */
  }
  for (const candidate of candidates) {
    const manifest = path.join(candidate, 'package.json');
    if (!existsFile(manifest)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (pkg.name === pkgName && pkg.version === version) return candidate;
    } catch {
      /* try next */
    }
  }
  return null;
}

function npmRegistryTarballUrl(pkgName, version) {
  const pkgSpec = `${pkgName}@${version}`;
  const result =
    process.platform === 'win32'
      ? spawnSync(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', `npm view "${pkgSpec}" dist.tarball`],
          {
            cwd: ROOT,
            encoding: 'utf8',
            windowsVerbatimArguments: true,
            stdio: ['ignore', 'pipe', 'ignore'],
          },
        )
      : spawnSync('npm', ['view', pkgSpec, 'dist.tarball'], {
          cwd: ROOT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
  if (result.status === 0 && result.stdout) {
    const url = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^['"]|['"]$/g, ''))
      .find((line) => /^https?:\/\//.test(line));
    if (url) return url;
  }
  const registry =
    process.env.ALKOVE_NPM_REGISTRY ||
    process.env.npm_config_registry ||
    'https://registry.npmjs.org/';
  const base = pkgName.split('/')[1];
  return `${registry.replace(/\/$/, '')}/${pkgName}/-/${base}-${version}.tgz`;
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
    if (fs.statSync(part).size <= 0) throw new Error(`downloaded file is empty: ${url}`);
    fs.renameSync(part, dest);
    log(`downloaded ${(fs.statSync(dest).size / 1048576).toFixed(2)} MB`);
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
}

async function extractTarball(pkgName, version) {
  const base = pkgName.split('/')[1];
  const archive = path.join(CACHE_ROOT, `${base}-${version}.tgz`);
  const cached = existsFile(archive) && fs.statSync(archive).size > 0;
  if (!cached) {
    const url = process.env.ALKOVE_NODE_TARBALL_URL || npmRegistryTarballUrl(pkgName, version);
    await downloadFile(url, archive);
  }
  const tmp = fs.mkdtempSync(path.join(CACHE_ROOT, `tmp-${base}-`));
  try {
    const extractRoot = path.join(tmp, 'extract');
    fs.mkdirSync(extractRoot, { recursive: true });
    execFileSync(systemTar(), ['-xzf', archive, '-C', extractRoot], { stdio: 'inherit' });
    const pkgDir = path.join(extractRoot, 'package');
    const found = existsFile(path.join(pkgDir, 'package.json'))
      ? pkgDir
      : findFiles(extractRoot, (_full, name) => name === 'package.json', 3)[0];
    if (!found) throw new Error(`package.json not found in ${pkgName}@${version} tarball`);
    const pkgRoot = path.basename(found) === 'package.json' ? path.dirname(found) : found;
    return { pkgDir: pkgRoot, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

function nativeFileIn(dir) {
  const files = findFiles(dir, (_full, name) => name.endsWith('.node'), 3);
  if (files.length === 0) return null;
  return files[0];
}

async function main() {
  const { target, platform, arch } = targetFromEnv();
  const alkovePkg = findAlkovePackageJson();
  const pkgName = alkovePackageName(platform, arch);
  const version =
    alkovePkg.optionalDependencies?.[pkgName] ??
    // Android/Termux is not in alkove's optionalDependencies (no npm package),
    // but the SDK still checks package.json.version against alkove's version.
    (platform === 'android' && arch === 'arm64' ? alkovePkg.version : undefined);
  if (!version) {
    throw new Error(
      `alkove ${alkovePkg.version || '?'} does not declare ${pkgName} in optionalDependencies`,
    );
  }
  const base = pkgName.split('/')[1];
  const outDir = path.join(BUILD_ROOT, '@alkove', base);
  const manifestPath = path.join(BUILD_ROOT, 'manifest.json');
  const expectedKey = `${pkgName}@${version}:${platform}-${arch}`;

  if (existsFile(manifestPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (
        existing.buildKey === expectedKey &&
        existing.package === pkgName &&
        existing.version === version &&
        existing.platform === platform &&
        existing.arch === arch &&
        existsFile(path.join(outDir, existing.nativeFile))
      ) {
        log(`up to date — skipping ${pkgName}@${version} (${target})`);
        return;
      }
    } catch {
      /* corrupt manifest — rebuild */
    }
  }

  let sourceDir = findInstalledPackage(pkgName, version);
  let cleanup;
  if (sourceDir) {
    log(`using installed package ${pkgName}@${version} (${target})`);
  } else if (platform === 'android' && arch === 'arm64') {
    throw new Error(
      `${pkgName}@${version} is not published on npm; build it on Termux with ` +
        '`node scripts/build-alkove-node.mjs` first',
    );
  } else {
    const extracted = await extractTarball(pkgName, version);
    sourceDir = extracted.pkgDir;
    cleanup = extracted.cleanup;
  }

  try {
    const pkgJsonPath = path.join(sourceDir, 'package.json');
    if (!existsFile(pkgJsonPath)) throw new Error(`missing package.json in ${sourceDir}`);
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    if (pkgJson.name !== pkgName || pkgJson.version !== version) {
      throw new Error(
        `package mismatch in ${sourceDir}: got ${pkgJson.name}@${pkgJson.version}, expected ${pkgName}@${version}`,
      );
    }
    if (Array.isArray(pkgJson.os) && !pkgJson.os.includes(platform)) {
      throw new Error(`${pkgName} package os=${JSON.stringify(pkgJson.os)} is not ${platform}`);
    }
    if (Array.isArray(pkgJson.cpu) && !pkgJson.cpu.includes(arch)) {
      throw new Error(`${pkgName} package cpu=${JSON.stringify(pkgJson.cpu)} is not ${arch}`);
    }
    const nativeFile = nativeFileIn(sourceDir);
    if (!nativeFile) throw new Error(`${pkgName}@${version} contains no .node binary`);

    fs.rmSync(path.join(BUILD_ROOT, '@alkove'), { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    copyDir(sourceDir, outDir);
    const nativeRel = path.relative(
      outDir,
      path.join(outDir, path.relative(sourceDir, nativeFile)),
    );
    const nativeOut = path.join(outDir, nativeRel);
    const manifest = {
      schema: 1,
      buildKey: expectedKey,
      package: pkgName,
      version,
      platform,
      arch,
      nativeFile: nativeRel,
      nativeBytes: fs.statSync(nativeOut).size,
      nativeSha256: sha256File(nativeOut),
      stagedAt: new Date().toISOString(),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    log(
      `staged ${pkgName}@${version} (${target}, ${(manifest.nativeBytes / 1048576).toFixed(2)} MB) -> ${path.relative(ROOT, outDir)}`,
    );
  } finally {
    cleanup?.();
  }
}

main().catch((err) => {
  console.error(`[alkove-native] failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
