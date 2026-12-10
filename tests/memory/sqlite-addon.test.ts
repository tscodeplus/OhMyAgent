import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectShadowedBuild, prebuildTargetName } from '../../src/memory/sqlite-addon';

const dirs: string[] = [];

/** Fake better-sqlite3 package dir with the requested native binaries on disk. */
function makePkgDir(files: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oma-sqlite-addon-'));
  dirs.push(dir);
  for (const rel of files) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '');
  }
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('detectShadowedBuild', () => {
  const target = 'win32-x64';
  const prebuild = path.join('prebuilds', `${target}.node`);

  it('returns null when no build/ binary exists', () => {
    const pkgDir = makePkgDir([prebuild]);
    expect(detectShadowedBuild(pkgDir, () => false, target)).toBeNull();
  });

  it('keeps a current build/ binary', () => {
    const pkgDir = makePkgDir([path.join('build', 'Release', 'better_sqlite3.node'), prebuild]);
    expect(detectShadowedBuild(pkgDir, () => true, target)).toBeNull();
  });

  it('falls back to the prebuild when the build/ binary is stale', () => {
    const pkgDir = makePkgDir([path.join('build', 'Release', 'better_sqlite3.node'), prebuild]);
    expect(detectShadowedBuild(pkgDir, () => false, target)).toBe(path.join(pkgDir, prebuild));
  });

  it('prefers build/Debug over build/Release, like better-sqlite3 does', () => {
    const pkgDir = makePkgDir([
      path.join('build', 'Debug', 'better_sqlite3.node'),
      path.join('build', 'Release', 'better_sqlite3.node'),
      prebuild,
    ]);
    // Probe only the stale Debug binary; Release is never consulted.
    const probed: string[] = [];
    const forced = detectShadowedBuild(
      pkgDir,
      (file) => {
        probed.push(file);
        return false;
      },
      target,
    );
    expect(probed).toHaveLength(1);
    expect(probed[0]).toContain(path.join('build', 'Debug'));
    expect(forced).toBe(path.join(pkgDir, prebuild));
  });

  it('returns null when a stale build/ binary has no matching prebuild', () => {
    const pkgDir = makePkgDir([path.join('build', 'Release', 'better_sqlite3.node')]);
    expect(detectShadowedBuild(pkgDir, () => false, target)).toBeNull();
  });
});

describe('prebuildTargetName', () => {
  it('matches the platform-arch naming better-sqlite3 ships', () => {
    const name = prebuildTargetName();
    if (process.platform === 'linux') {
      expect(name).toMatch(/^linux(musl)?-(x64|arm64)$/);
    } else {
      expect(name).toBe(`${process.platform}-${process.arch}`);
    }
  });
});
