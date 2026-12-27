#!/usr/bin/env node
/**
 * Smoke-test the native Alkove Focus / Timbre addon through the compiled
 * loader on a build host (Termux android-arm64 after `pnpm build`).
 *
 * Run from the repo root:
 *   node scripts/verify-alkove-native.mjs
 *
 * It loads dist/src/voice/isolation/alkove.js, requires the loader to report
 * backend=native, embeds a deterministic tone with Timbre and streams one
 * short utterance through Focus+Cue. The loader has no WASM fallback, so a
 * broken or missing native addon fails instead of silently using WebAssembly.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const loaderPath = path.join(root, 'dist', 'src', 'voice', 'isolation', 'alkove.js');
if (!fs.existsSync(loaderPath)) {
  throw new Error(`compiled loader not found: ${loaderPath} (run pnpm build first)`);
}

const { loadAlkove } = await import(pathToFileURL(loaderPath).href);
let backend;
let nativePackage;
let nativeVersion;
const logger = {
  level: 'info',
  child() {
    return this;
  },
  info(meta, _message) {
    if (meta && typeof meta === 'object') {
      if ('backend' in meta) backend = meta.backend;
      if ('nativePackage' in meta) nativePackage = meta.nativePackage;
      if ('nativeVersion' in meta) nativeVersion = meta.nativeVersion;
    }
  },
  warn(meta) {
    if (meta && typeof meta === 'object' && 'backend' in meta) backend = meta.backend;
  },
  debug() {},
  error() {},
  trace() {},
  fatal() {},
};

const mod = await loadAlkove(logger);
if (backend !== 'native') {
  throw new Error(
    `native Alkove addon did not load on ${process.platform}-${process.arch} ` +
      `(backend=${String(backend)}, nativePackage=${String(nativePackage)})`,
  );
}

const Timbre = mod.Timbre;
if (!Timbre || typeof Timbre.create !== 'function') {
  throw new Error('Alkove Timbre API is unavailable');
}

const sentence = new Float32Array(3 * 16000);
for (let i = 0; i < sentence.length; i++) {
  const t = i / 16000;
  sentence[i] = 0.2 * Math.sin(2 * Math.PI * 180 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t));
}

const timbre = await Timbre.create();
const print = await timbre.embed(sentence);
const json = typeof print.toJSON === 'function' ? print.toJSON() : null;
if (!json || !Array.isArray(json.centers) || json.centers.length === 0) {
  throw new Error('Alkove Timbre returned an invalid voiceprint');
}

async function* frames() {
  for (let i = 0; i < sentence.length; i += 640) yield sentence.slice(i, i + 640);
}
let outputSamples = 0;
for await (const part of mod.Alkove.stream(frames(), { focus: true, cue: true, rate: 16000 })) {
  if (part.audio && part.audio.length > 0) outputSamples += part.audio.length;
}
if (outputSamples === 0) {
  throw new Error('Alkove Focus stream returned no audio');
}

console.log(
  `[verify-alkove] native Alkove OK (${process.platform}-${process.arch}, ` +
    `${String(nativePackage)}@${String(nativeVersion)}) ` +
    `voiceprint=${json.centers.length} center(s), stream=${outputSamples} sample(s)`,
);
