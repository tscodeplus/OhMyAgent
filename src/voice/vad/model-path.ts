import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MODEL = 'silero_vad_v6.onnx';

function existingFile(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  try {
    if (fs.statSync(candidate).isFile()) return path.resolve(candidate);
  } catch {
    /* candidate absent */
  }
  return undefined;
}

function moduleRoots(): string[] {
  // Dev: <root>/src/voice/vad/model-path.ts -> up 3 = <root>.
  // Built: <root>/dist/src/voice/vad/model-path.js -> up 3 = dist, up 4 = <root>.
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return [
      path.resolve(dir, '..', '..', '..', '..'),
      path.resolve(dir, '..', '..', '..'),
      process.cwd(),
    ];
  } catch {
    return [process.cwd()];
  }
}

/** Resolve the Silero ONNX model asset for dev, build and Termux layouts. */
export function resolveVadModelPath(modelPath?: string, modelName: string = DEFAULT_MODEL): string {
  const env = process.env.VOICE_VAD_MODEL_PATH;
  const candidates = [
    modelPath,
    env,
    path.resolve(process.cwd(), modelName),
    ...moduleRoots().flatMap((root) => [
      path.resolve(root, 'assets', 'voice', modelName),
      path.resolve(root, 'dist', 'assets', 'voice', modelName),
    ]),
  ];
  for (const candidate of candidates) {
    const found = existingFile(candidate);
    if (found) return found;
  }
  throw new Error(
    `Silero VAD model not found (${modelName}). Checked: ${candidates.filter(Boolean).join(', ')}. ` +
      'Place silero_vad_v6.onnx under assets/voice/ or set voice.vad.modelPath.',
  );
}

/** Resolve an optional native ONNX Runtime addon built for Termux. */
export function resolveVadAddonPath(): string | undefined {
  const env = process.env.SILERO_VAD_ADDON;
  const candidates = [
    env,
    ...moduleRoots().flatMap((root) => [
      // Dev/CI: the build script's own output directory.
      path.resolve(root, 'native', 'silero-vad', 'build', 'silero_addon.node'),
      // Staged by copy-silero-addon (pnpm build) for the desktop bundle.
      path.resolve(root, 'dist', 'native', 'silero-vad', 'silero_addon.node'),
      // Packaged sidecar layout: <dist>/native/silero-vad/silero_addon.node.
      path.resolve(root, 'native', 'silero-vad', 'silero_addon.node'),
    ]),
  ];
  for (const candidate of candidates) {
    const found = existingFile(candidate);
    if (found) return found;
  }
  return undefined;
}
