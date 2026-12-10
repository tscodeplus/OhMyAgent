/**
 * The `cwd` allowlist (§9.5, §13 step 4).
 *
 * This is a security boundary, not a convenience: a dispatch outside
 * `workspace_roots` must be refused **before** anything runs on the worker. The
 * path is remote (`E:/Code/shop` is not on the phone), so the check is textual —
 * which makes the interesting cases prefix tricks, `..` escapes and case folding,
 * not symlinks (the runner repeats the check with a realpath, §7.2).
 */

import { describe, expect, it } from 'vitest';
import {
  checkWorkspaceRoots,
  isAbsoluteRemotePath,
  normalizeRemotePath,
} from '../../src/bots/workspace-guard';

const WINDOWS_ROOTS = ['E:/Code', 'D:/data'];
const POSIX_ROOTS = ['/home/agent/work'];

describe('normalizeRemotePath', () => {
  it('unifies separators and drops a trailing one', () => {
    expect(normalizeRemotePath('E:/Code/shop/', 'windows')).toBe('E:\\Code\\shop');
    expect(normalizeRemotePath('E:\\Code\\shop', 'windows')).toBe('E:\\Code\\shop');
    expect(normalizeRemotePath('/home/agent/work/', 'linux')).toBe('/home/agent/work');
  });

  it('folds . and .. textually', () => {
    expect(normalizeRemotePath('E:/Code/shop/./src/../lib', 'windows')).toBe('E:\\Code\\shop\\lib');
    expect(normalizeRemotePath('/home/agent/work/a/../b', 'linux')).toBe('/home/agent/work/b');
  });

  it('refuses a path that climbs above its root', () => {
    expect(normalizeRemotePath('E:/../Windows', 'windows')).toBeUndefined();
    expect(normalizeRemotePath('/../etc', 'linux')).toBeUndefined();
  });

  it('refuses relative paths and NUL bytes', () => {
    expect(normalizeRemotePath('shop/src', 'windows')).toBeUndefined();
    expect(normalizeRemotePath('shop/src', 'linux')).toBeUndefined();
    expect(normalizeRemotePath('E:/Code/\u0000x', 'windows')).toBeUndefined();
    expect(normalizeRemotePath('   ', 'linux')).toBeUndefined();
  });

  it('keeps the UNC share prefix and will not climb out of it', () => {
    expect(normalizeRemotePath('\\\\server\\share\\dir', 'windows')).toBe('\\\\server\\share\\dir');
    expect(normalizeRemotePath('\\\\server\\share\\..\\other', 'windows')).toBeUndefined();
  });

  it('states absoluteness per platform', () => {
    expect(isAbsoluteRemotePath('E:/Code', 'windows')).toBe(true);
    expect(isAbsoluteRemotePath('/home', 'windows')).toBe(false);
    expect(isAbsoluteRemotePath('/home', 'linux')).toBe(true);
  });
});

describe('checkWorkspaceRoots', () => {
  it('accepts a directory under a configured root', () => {
    const check = checkWorkspaceRoots('E:/Code/shop/src', WINDOWS_ROOTS, 'windows');
    expect(check.allowed).toBe(true);
    expect(check.root).toBe('E:\\Code');
    expect(check.resolvedCwd).toBe('E:\\Code\\shop\\src');
  });

  it('accepts the root itself', () => {
    expect(checkWorkspaceRoots('E:/Code', WINDOWS_ROOTS, 'windows').allowed).toBe(true);
  });

  it('rejects a sibling whose name merely starts with the root', () => {
    expect(checkWorkspaceRoots('E:/CodeOld/shop', WINDOWS_ROOTS, 'windows').allowed).toBe(false);
  });

  it('rejects a ../.. escape that lands outside the roots', () => {
    // Folds to `E:\Windows`, which is under no root — the escape §9.5 names.
    expect(checkWorkspaceRoots('E:/Code/../../Windows', WINDOWS_ROOTS, 'windows').allowed).toBe(
      false,
    );
  });

  it('accepts a ../.. escape that folds back inside the roots', () => {
    expect(checkWorkspaceRoots('E:/Code/a/../../Code/b', WINDOWS_ROOTS, 'windows').allowed).toBe(
      true,
    );
  });

  it('compares case-insensitively on Windows and case-sensitively elsewhere', () => {
    expect(checkWorkspaceRoots('e:/code/shop', WINDOWS_ROOTS, 'windows').allowed).toBe(true);
    expect(checkWorkspaceRoots('/home/Agent/work', POSIX_ROOTS, 'linux').allowed).toBe(false);
  });

  it('denies every path when no root is configured (fail closed)', () => {
    expect(checkWorkspaceRoots('E:/Code/shop', [], 'windows').allowed).toBe(false);
  });

  it('reports the evaluated path so the refusal can name it', () => {
    const check = checkWorkspaceRoots('C:/Windows/System32', WINDOWS_ROOTS, 'windows');
    expect(check.allowed).toBe(false);
    expect(check.resolvedCwd).toBe('C:\\Windows\\System32');
  });
});
