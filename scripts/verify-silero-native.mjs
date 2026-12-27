#!/usr/bin/env node
/**
 * Smoke-test the compiled server-dist native Silero VAD addon on a build host.
 *
 * Run after `pnpm build`:
 *   node scripts/verify-silero-native.mjs
 *
 * It loads dist/src/voice/vad/silero-runner.js, requires the native addon
 * and runs one synchronous frame through the model.
 * The desktop release workflow runs this on every OS/arch runner before
 * packaging; desktop/scripts/build.ps1 runs it after the root build.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const runnerPath = path.join(root, 'dist', 'src', 'voice', 'vad', 'silero-runner.js');
const modelPath = path.join(root, 'assets', 'voice', 'silero_vad_v6.onnx');
if (!fs.existsSync(runnerPath)) {
  throw new Error(`compiled runner not found: ${runnerPath} (run pnpm build first)`);
}
if (!fs.existsSync(modelPath)) {
  throw new Error(`Silero model not found: ${modelPath}`);
}

// Surface the loader's own diagnostics: on macOS/Linux a missing rpath and a
// missing addon both look like "engine unavailable" without them.
const logger = {
  debug: (msg, meta) => console.error(`[verify-silero:debug] ${msg}`, meta ?? ''),
  info: (msg, meta) => console.error(`[verify-silero:info] ${msg}`, meta ?? ''),
  warn: (msg, meta) => console.error(`[verify-silero:warn] ${msg}`, meta ?? ''),
  error: (msg, meta) => console.error(`[verify-silero:error] ${msg}`, meta ?? ''),
};

const { createSileroEngine } = await import(pathToFileURL(runnerPath).href);
const engine = await createSileroEngine({ modelPath, logger });
try {
  if (engine.backend !== 'native') {
    throw new Error(
      `native Silero VAD addon did not load on ${process.platform}-${process.arch} (backend=${engine.backend})`,
    );
  }
  if (typeof engine.runFrameSync !== 'function') {
    throw new Error('native Silero VAD addon has no synchronous runFrameSync path');
  }
  const probability = engine.runFrameSync(new Float32Array(576), new Float32Array(256), 16000);
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
    throw new Error(`native Silero VAD returned an invalid probability: ${String(probability)}`);
  }
  console.log(
    `[verify-silero] native Silero VAD OK (${process.platform}-${process.arch}) p=${probability.toFixed(6)}`,
  );
} finally {
  await engine.close();
}
