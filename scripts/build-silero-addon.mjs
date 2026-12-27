#!/usr/bin/env node
/**
 * Build the native N-API Silero VAD addon on Windows, macOS and Linux.
 *
 * The addon wraps the ONNX Runtime C++ API and exposes `createEngine` /
 * `runFrame` (the JS runner adds the synchronous `runFrameSync` path). It is
 * the non-Termux counterpart to scripts/build-silero-addon.sh:
 *
 *   node scripts/build-silero-addon.mjs [--force]
 *
 * Dependencies (downloaded once into native/silero-vad/.cache):
 *   - Node headers + node.lib (matching process.version / process.arch)
 *   - Official ONNX Runtime C++ SDK (default v1.22.0)
 *
 * Overrides:
 *   ONNXRUNTIME_DIR    existing ONNX Runtime SDK (contains include/ and lib/)
 *   NODE_INCLUDE_DIR   directory containing node_api.h
 *   NODE_LIB_PATH      Windows node.lib
 *   SILERO_ORT_VERSION ONNX Runtime version (default 1.22.0)
 *   SILERO_ORT_URL     override the SDK download URL
 *   CXX                C++ compiler on POSIX (default c++ / clang++ / g++)
 *   SILERO_VSVCVARS    vcvars64.bat on Windows (auto-detected via vswhere)
 *
 * Output (native/silero-vad/build by default):
 *   silero_addon.node
 *   the runtime library under the name the loader asks for — onnxruntime.dll on
 *   Windows, the SONAME (libonnxruntime.so.1) on Linux, the install name
 *   (libonnxruntime.1.22.0.dylib) on macOS — listed in manifest runtimeLibs
 *   manifest.json
 *
 * The JS/PowerShell wrappers stage this directory into dist/ and the desktop
 * sidecar; scripts/copy-voice-assets.js does not touch it.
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
const SRC = path.join(ROOT, 'native', 'silero-vad', 'silero_addon.cpp');
const CACHE_ROOT = path.join(ROOT, 'native', 'silero-vad', '.cache');
const DEFAULT_OUT_DIR = path.join(ROOT, 'native', 'silero-vad', 'build');
const DEFAULT_ORT_VERSION = '1.22.0';
const PLATFORM = process.platform;
const ARCH = process.arch;

function log(message) {
  process.stdout.write(`[silero-addon] ${message}\n`);
}

function parseArgs(argv) {
  let force = false;
  let outDir = DEFAULT_OUT_DIR;
  let ortVersion = process.env.SILERO_ORT_VERSION || DEFAULT_ORT_VERSION;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force' || arg === '-f') {
      force = true;
    } else if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--out-dir requires a path');
      outDir = path.resolve(value);
    } else if (arg === '--ort-version') {
      const value = argv[++i];
      if (!value) throw new Error('--ort-version requires a version');
      ortVersion = value;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return { force, outDir, ortVersion };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function existsFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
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
    if (stat.isDirectory()) {
      findFiles(full, predicate, maxDepth - 1, out);
    } else if (stat.isFile() && predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function ortAssetName(platform, arch, version) {
  if (platform === 'win32' && arch === 'x64') return `onnxruntime-win-x64-${version}.zip`;
  if (platform === 'linux' && arch === 'x64') return `onnxruntime-linux-x64-${version}.tgz`;
  if (platform === 'linux' && arch === 'arm64') return `onnxruntime-linux-aarch64-${version}.tgz`;
  if (platform === 'darwin' && arch === 'x64') return `onnxruntime-osx-x86_64-${version}.tgz`;
  if (platform === 'darwin' && arch === 'arm64') return `onnxruntime-osx-arm64-${version}.tgz`;
  throw new Error(`unsupported native Silero target: ${platform}-${arch}`);
}

function runtimeLibName(platform) {
  if (platform === 'win32') return 'onnxruntime.dll';
  if (platform === 'darwin') return 'libonnxruntime.dylib';
  return 'libonnxruntime.so';
}

/** Any file name an ONNX Runtime runtime library can have in this directory. */
const RUNTIME_LIB_PATTERN =
  /^(?:onnxruntime\.dll|libonnxruntime(?:\.[0-9]+)*(?:\.so(?:\.[0-9]+)*|\.dylib))$/i;

/**
 * Names the built addon actually asks the dynamic loader for.
 *
 * The link-time file name is not what lands in the binary: Linux records the
 * SONAME (`libonnxruntime.so.1`) and macOS the install name
 * (`@rpath/libonnxruntime.1.22.0.dylib`). Staging only `libonnxruntime.so`
 * leaves the addon unable to resolve its own dependency, so the names are read
 * back out of the artifact and the runtime library is copied under each one.
 */
function detectRuntimeLibNames(addonFile, fallback) {
  let bytes;
  try {
    bytes = fs.readFileSync(addonFile).toString('latin1');
  } catch {
    return [fallback];
  }
  const names = [];
  for (const first of bytes.matchAll(
    /onnxruntime\.dll|libonnxruntime(?:\.[0-9]+)*(?:\.so(?:\.[0-9]+)*|\.dylib)/gi,
  )) {
    const name = first[0];
    if (!names.some((seen) => seen.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  return names.length > 0 ? names : [fallback];
}

function nodeLibName(platform) {
  if (platform === 'win32') return 'node.lib';
  return null;
}

async function downloadFile(url, dest) {
  if (existsFile(dest) && fs.statSync(dest).size > 0) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part-${process.pid}`;
  log(`downloading ${url}`);
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(600_000),
  });
  if (!res.ok || !res.body) {
    throw new Error(`download failed (${res.status} ${res.statusText}): ${url}`);
  }
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part, { flags: 'wx' }));
    const size = fs.statSync(part).size;
    if (size <= 0) throw new Error(`downloaded file is empty: ${url}`);
    fs.renameSync(part, dest);
    log(`downloaded ${(size / 1048576).toFixed(1)} MB -> ${path.relative(ROOT, dest)}`);
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
}

function systemTar() {
  if (PLATFORM === 'win32') {
    const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsFile(systemTar)) return systemTar;
  }
  return 'tar';
}

function extractArchive(archive, dest) {
  const isZip = archive.endsWith('.zip');
  const args = isZip ? ['-xf', archive, '-C', dest] : ['-xzf', archive, '-C', dest];
  execFileSync(systemTar(), args, { stdio: 'inherit' });
}

async function ensureCachedExtract({ label, url, cacheDir, locate }) {
  const marker = path.join(cacheDir, '.ready');
  if (existsFile(marker)) return locate(cacheDir);
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(CACHE_ROOT, `tmp-${label}-`));
  try {
    const archive = path.join(tmp, path.basename(new URL(url).pathname) || `${label}.archive`);
    await downloadFile(url, archive);
    const extractRoot = path.join(tmp, 'extract');
    fs.mkdirSync(extractRoot, { recursive: true });
    extractArchive(archive, extractRoot);
    const located = locate(extractRoot);
    if (!located) throw new Error(`${label}: extracted archive did not contain the expected files`);
    // Keep only the extracted tree in the cache; drop the archive afterwards.
    fs.rmSync(archive, { force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    fs.renameSync(extractRoot, cacheDir);
    fs.writeFileSync(marker, `${url}\n`, 'utf8');
    return locate(cacheDir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function locateNodeHeaders(root) {
  const header = findFiles(root, (_full, name) => name === 'node_api.h', 4)[0];
  if (!header) return null;
  return { includeDir: path.dirname(header) };
}

async function ensureNodeHeaders() {
  const envInclude = process.env.NODE_INCLUDE_DIR;
  if (envInclude) {
    const includeDir = path.resolve(envInclude);
    if (!existsFile(path.join(includeDir, 'node_api.h'))) {
      throw new Error(`NODE_INCLUDE_DIR does not contain node_api.h: ${includeDir}`);
    }
    return { includeDir };
  }
  const version = process.version;
  const archSegment =
    PLATFORM === 'win32' ? `win-${ARCH === 'x64' ? 'x64' : ARCH}` : `${PLATFORM}-${ARCH}`;
  const cacheDir = path.join(CACHE_ROOT, 'node-headers', `${version}-${PLATFORM}-${ARCH}`);
  const headersUrl = `https://nodejs.org/dist/${version}/node-${version}-headers.tar.gz`;
  const headers = await ensureCachedExtract({
    label: 'node-headers',
    url: headersUrl,
    cacheDir,
    locate: locateNodeHeaders,
  });
  if (nodeLibName(PLATFORM)) {
    const libPath = path.join(cacheDir, 'node.lib');
    if (!existsFile(libPath)) {
      const libUrl = `https://nodejs.org/dist/${version}/${archSegment}/node.lib`;
      await downloadFile(libUrl, libPath);
    }
    return { includeDir: headers.includeDir, nodeLib: libPath };
  }
  return headers;
}

function locateOrtSdk(root) {
  const headerPath = findFiles(root, (_full, name) => name === 'onnxruntime_cxx_api.h', 5)[0];
  if (!headerPath) return null;
  const includeDir = path.dirname(headerPath);
  const libs = findFiles(
    root,
    (_full, name) =>
      name === 'onnxruntime.lib' ||
      name === 'onnxruntime.dll' ||
      /^libonnxruntime(\.so(\.\d+)*|(\.\d+)*\.dylib)$/.test(name),
    5,
  );
  if (libs.length === 0) return null;
  return { includeDir, libs };
}

async function ensureOrtSdk(version) {
  const envDir = process.env.ONNXRUNTIME_DIR;
  if (envDir) {
    const root = path.resolve(envDir);
    const located = locateOrtSdk(root);
    if (!located) {
      throw new Error(
        `ONNXRUNTIME_DIR is missing onnxruntime_cxx_api.h / ONNX Runtime libraries: ${root}`,
      );
    }
    return located;
  }
  const asset = ortAssetName(PLATFORM, ARCH, version);
  const url =
    process.env.SILERO_ORT_URL ||
    `https://github.com/microsoft/onnxruntime/releases/download/v${version}/${asset}`;
  const cacheDir = path.join(CACHE_ROOT, 'onnxruntime', `${PLATFORM}-${ARCH}-${version}`);
  return ensureCachedExtract({
    label: 'onnxruntime',
    url,
    cacheDir,
    locate: locateOrtSdk,
  });
}

function pickWindowsSdkLibs(libs) {
  const importLib = libs.find((file) => path.basename(file) === 'onnxruntime.lib');
  const dll = libs.find((file) => path.basename(file).toLowerCase() === 'onnxruntime.dll');
  if (!importLib || !dll) {
    throw new Error('ONNX Runtime Windows SDK must contain onnxruntime.lib and onnxruntime.dll');
  }
  return { linkLib: importLib, runtimeLib: dll, libDir: path.dirname(importLib) };
}

function pickPosixSdkLibs(libs) {
  const isDarwin = PLATFORM === 'darwin';
  const preferred = isDarwin ? 'libonnxruntime.dylib' : 'libonnxruntime.so';
  const exact = libs.filter((file) => path.basename(file) === preferred);
  const fallback = libs.filter((file) => file !== preferred);
  const chosen = exact[0] || fallback.find((file) => !file.includes('.so.')) || fallback[0];
  if (!chosen) throw new Error(`ONNX Runtime SDK is missing ${preferred}`);
  return { runtimeLib: chosen, libDir: path.dirname(chosen) };
}

function findPosixCompiler() {
  const candidates = [process.env.CXX, 'c++', 'clang++', 'g++'].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore' });
    if (probe.status === 0) return candidate;
  }
  throw new Error('no C++ compiler found (set CXX or install clang++/g++)');
}

function findVcvars64() {
  if (process.env.SILERO_VSVCVARS) {
    const explicit = process.env.SILERO_VSVCVARS;
    if (!existsFile(explicit)) throw new Error(`SILERO_VSVCVARS not found: ${explicit}`);
    return explicit;
  }
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const vswhere = path.join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (existsFile(vswhere)) {
    const result = spawnSync(
      vswhere,
      [
        '-latest',
        '-products',
        '*',
        '-requires',
        'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
        '-find',
        'VC\\Auxiliary\\Build\\vcvars64.bat',
      ],
      { encoding: 'utf8' },
    );
    if (result.status === 0 && result.stdout) {
      const line = result.stdout
        .split(/\r?\n/)
        .map((item) => item.trim())
        .find(Boolean);
      if (line && existsFile(line)) return line;
    }
  }
  // Fallback: scan standard Visual Studio installation roots for a C++ toolchain.
  const roots = [
    path.join(programFilesX86, 'Microsoft Visual Studio'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft Visual Studio'),
  ];
  for (const root of roots) {
    const matches = findFiles(root, (_full, name) => name === 'vcvars64.bat', 7).sort();
    for (const candidate of matches) {
      if (candidate.replace(/\\/g, '/').includes('/VC/Auxiliary/Build/')) return candidate;
    }
  }
  throw new Error(
    'Visual Studio C++ build tools not found (install MSVC or set SILERO_VSVCVARS to vcvars64.bat)',
  );
}

function compileWindows({ nodeIncludeDir, nodeLib, ortIncludeDir, libDir, linkLib, outFile }) {
  const vcvars = findVcvars64();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'silero-addon-build-'));
  try {
    const tmpOut = path.join(tmp, 'silero_addon.node');
    const bat = path.join(tmp, 'build.bat');
    const lines = [
      '@echo off',
      'setlocal',
      `call "${vcvars}" >nul`,
      'if errorlevel 1 exit /b 1',
      [
        'cl.exe /nologo /LD /EHsc /O2 /std:c++17 /MT /utf-8 /D_CRT_SECURE_NO_WARNINGS',
        '/DNODE_GYP_MODULE_NAME=silero_addon',
        `/I"${nodeIncludeDir}"`,
        `/I"${ortIncludeDir}"`,
        `"${SRC}"`,
        `/Fe:"${tmpOut}"`,
        '/link',
        `/LIBPATH:"${libDir}"`,
        `"${linkLib}"`,
        `"${nodeLib}"`,
        `/IMPLIB:"${path.join(tmp, 'silero_addon.lib')}"`,
        `/PDB:"${path.join(tmp, 'silero_addon.pdb')}"`,
      ].join(' '),
      'if errorlevel 1 exit /b %errorlevel%',
      'exit /b 0',
    ];
    fs.writeFileSync(bat, lines.join('\r\n') + '\r\n', 'utf8');
    log(`compiling with MSVC (${vcvars})`);
    execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${bat}"`], {
      cwd: tmp,
      stdio: 'inherit',
      windowsVerbatimArguments: true,
    });
    if (!existsFile(tmpOut)) throw new Error(`MSVC did not produce ${tmpOut}`);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.copyFileSync(tmpOut, outFile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function compilePosix({ nodeIncludeDir, ortIncludeDir, libDir, outFile }) {
  const compiler = findPosixCompiler();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'silero-addon-build-'));
  try {
    const tmpOut = path.join(tmp, 'silero_addon.node');
    const args = [
      PLATFORM === 'darwin' ? '-bundle' : '-shared',
      '-fPIC',
      '-std=c++17',
      '-O2',
      ...(PLATFORM === 'linux' ? ['-static-libstdc++', '-static-libgcc'] : []),
      '-DNODE_GYP_MODULE_NAME=silero_addon',
      `-I${nodeIncludeDir}`,
      `-I${ortIncludeDir}`,
      SRC,
      `-L${libDir}`,
      '-lonnxruntime',
      PLATFORM === 'darwin' ? '-Wl,-rpath,@loader_path' : '-Wl,-rpath,$ORIGIN',
      ...(PLATFORM === 'darwin' ? ['-undefined', 'dynamic_lookup'] : []),
      '-o',
      tmpOut,
    ];
    log(`compiling with ${compiler}`);
    execFileSync(compiler, args, { stdio: 'inherit' });
    if (!existsFile(tmpOut)) throw new Error(`${compiler} did not produce ${tmpOut}`);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.copyFileSync(tmpOut, outFile);
    fs.chmodSync(outFile, 0o755);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const { force, outDir, ortVersion } = parseArgs(process.argv.slice(2));
  if (!['win32', 'darwin', 'linux'].includes(PLATFORM)) {
    throw new Error(
      `unsupported platform ${PLATFORM} (use scripts/build-silero-addon.sh on Termux)`,
    );
  }
  ortAssetName(PLATFORM, ARCH, ortVersion); // validates platform/arch early
  if (!existsFile(SRC)) throw new Error(`native addon source not found: ${SRC}`);

  const runtimeName = runtimeLibName(PLATFORM);
  const outputAddon = path.join(outDir, 'silero_addon.node');
  const manifestPath = path.join(outDir, 'manifest.json');
  const sourceSha256 = sha256File(SRC);
  const scriptSha256 = sha256File(fileURLToPath(import.meta.url));
  const buildKey = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        platform: PLATFORM,
        arch: ARCH,
        nodeVersion: process.version,
        napiVersion: process.versions.napi,
        ortVersion,
        runtimeLib: runtimeName,
        sourceSha256,
        scriptSha256,
      }),
    )
    .digest('hex');

  if (!force && existsFile(outputAddon) && existsFile(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const staged = Array.isArray(manifest.runtimeLibs)
        ? manifest.runtimeLibs
        : manifest.runtimeLib
          ? [manifest.runtimeLib]
          : [];
      const complete =
        staged.length > 0 &&
        staged.every((name) => typeof name === 'string' && existsFile(path.join(outDir, name)));
      if (manifest.buildKey === buildKey && complete) {
        log(`up to date — skipping build: ${outputAddon}`);
        return;
      }
    } catch {
      /* corrupt manifest — rebuild */
    }
  }

  const headers = await ensureNodeHeaders();
  const sdk = await ensureOrtSdk(ortVersion);
  const libs = PLATFORM === 'win32' ? pickWindowsSdkLibs(sdk.libs) : pickPosixSdkLibs(sdk.libs);

  fs.mkdirSync(outDir, { recursive: true });
  const common = {
    nodeIncludeDir: headers.includeDir,
    ortIncludeDir: sdk.includeDir,
    outFile: outputAddon,
  };
  if (PLATFORM === 'win32') {
    if (!headers.nodeLib) throw new Error('Windows build requires node.lib');
    compileWindows({
      ...common,
      nodeLib: headers.nodeLib,
      libDir: libs.libDir,
      linkLib: libs.linkLib,
    });
  } else {
    compilePosix({ ...common, libDir: libs.libDir });
  }

  // Replace the runtime libraries only after compilation succeeded; stale
  // libraries from a different platform/toolchain must not stay in the tree.
  const runtimeLibs = detectRuntimeLibNames(outputAddon, runtimeName);
  for (const stale of fs.readdirSync(outDir)) {
    if (RUNTIME_LIB_PATTERN.test(stale)) fs.rmSync(path.join(outDir, stale), { force: true });
  }
  for (const name of runtimeLibs) {
    const dest = path.join(outDir, name);
    fs.copyFileSync(libs.runtimeLib, dest);
    if (PLATFORM !== 'win32') fs.chmodSync(dest, 0o755);
  }
  const manifest = {
    schema: 1,
    buildKey,
    platform: PLATFORM,
    arch: ARCH,
    nodeVersion: process.version,
    napiVersion: process.versions.napi,
    ortVersion,
    sourceSha256,
    scriptSha256,
    addon: path.basename(outputAddon),
    runtimeLib: runtimeLibs[0],
    runtimeLibs,
    addonSha256: sha256File(outputAddon),
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  log(`built ${outputAddon}`);
  log(`staged ${runtimeLibs.join(', ')} next to the addon`);
  log(`platform=${PLATFORM} arch=${ARCH} node=${process.version} ort=${ortVersion}`);
}

main().catch((err) => {
  console.error(`[silero-addon] build failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
