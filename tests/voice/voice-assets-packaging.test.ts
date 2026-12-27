import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VOICE_ASSETS = [
  'silero_vad_v6.onnx',
  'NOTICE.md',
  'alkove/alkove-focus-1.alk',
  'alkove/alkove-cue-1.alk',
  'alkove/alkove-timbre-1.alk',
  'alkove/LICENSE',
  'alkove/NOTICE',
];

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('voice asset packaging', () => {
  it('root build script copies assets/voice into dist/assets/voice', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.build).toContain('node scripts/copy-voice-assets.js');
    expect(pkg.scripts.build.indexOf('tsc-alias')).toBeLessThan(
      pkg.scripts.build.indexOf('copy-voice-assets.js'),
    );
  });

  it('copy-voice-assets preserves the Silero and Alkove files recursively', () => {
    const dest = join(makeTempDir('voice-assets-'), 'dist', 'assets', 'voice');
    execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'copy-voice-assets.js'), dest], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    for (const rel of VOICE_ASSETS) {
      expect(existsSync(join(dest, rel))).toBe(true);
    }
    expect(existsSync(join(dest, 'alkove', 'alkove-engine.wasm'))).toBe(false);
    const srcModel = readFileSync(join(REPO_ROOT, 'assets', 'voice', 'silero_vad_v6.onnx'));
    expect(readFileSync(join(dest, 'silero_vad_v6.onnx')).equals(srcModel)).toBe(true);
  });

  it('desktop server-dist staging keeps assets/voice while pruning maps/.d.ts', () => {
    const require = createRequire(import.meta.url);
    const bundleDeps = require('../../desktop/scripts/bundle-deps.cjs') as {
      copyPrunedServerDist: (src: string, dest: string) => void;
    };
    const root = makeTempDir('voice-bundle-');
    const src = join(root, 'dist');
    const dest = join(root, 'server-dist');
    mkdirSync(join(src, 'assets', 'voice', 'alkove'), { recursive: true });
    mkdirSync(join(src, 'src', 'voice'), { recursive: true });
    const modelBytes = Buffer.from('fake-onnx-model');
    writeFileSync(join(src, 'assets', 'voice', 'silero_vad_v6.onnx'), modelBytes);
    writeFileSync(join(src, 'assets', 'voice', 'alkove', 'alkove-focus-1.alk'), 'focus');
    writeFileSync(join(src, 'src', 'voice', 'service.js'), 'export {};');
    writeFileSync(join(src, 'src', 'voice', 'service.js.map'), '{}');
    writeFileSync(join(src, 'src', 'voice', 'service.d.ts'), 'export {};');

    bundleDeps.copyPrunedServerDist(src, dest);

    expect(
      readFileSync(join(dest, 'assets', 'voice', 'silero_vad_v6.onnx')).equals(modelBytes),
    ).toBe(true);
    expect(existsSync(join(dest, 'assets', 'voice', 'alkove', 'alkove-focus-1.alk'))).toBe(true);
    expect(existsSync(join(dest, 'src', 'voice', 'service.js'))).toBe(true);
    expect(existsSync(join(dest, 'src', 'voice', 'service.js.map'))).toBe(false);
    expect(existsSync(join(dest, 'src', 'voice', 'service.d.ts'))).toBe(false);
  });

  it('tauri bundles the staged server-dist that carries the voice models', () => {
    const tauri = JSON.parse(
      readFileSync(join(REPO_ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'),
    ) as { bundle: { resources: Record<string, string> } };
    expect(tauri.bundle.resources['../.sidecar-deps/server-dist']).toBe('sidecar/server-dist');
  });
});
