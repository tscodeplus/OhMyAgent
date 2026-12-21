// src/computer-use/user-idle.ts
//
// Local user-idle probe for providers that inject input through a native
// library (nut.js) instead of an exec command. The accessibility-first
// providers read the idle time from the same remote/local command they
// already run for the foreground probe; nut.js has no such API, so the
// platform's own idle counter is queried once per guarded action.
//
// Every failure (tool missing, no display, permission) is reported as
// `undefined`: the guard treats an unknown idle time as idle, never as
// evidence that the user is active.

import { promisify } from 'node:util';

/**
 * Run one probe command. child_process is imported lazily so a test that
 * replaces the idle sampler (or mocks the module without execFile) never
 * touches it at import time.
 */
async function runProbe(
  file: string,
  args: string[],
  options: { timeout: number; windowsHide?: boolean },
): Promise<{ stdout: string }> {
  const { execFile } = await import('node:child_process');
  return promisify(execFile)(file, args, options);
}

/** Timeout for one idle probe; a hung probe must not stall an action. */
const IDLE_PROBE_TIMEOUT_MS = 5000;

/**
 * Milliseconds since the last real keyboard/mouse input on this machine.
 * - Windows: GetLastInputInfo (refreshed by SendInput/keybd_event/mouse_event,
 *   exactly the events nut.js injects);
 * - macOS: IOHIDSystem's HIDIdleTime;
 * - Linux (X11): xprintidle.
 */
export async function sampleLocalUserIdleMs(
  platform: NodeJS.Platform = process.platform,
): Promise<number | undefined> {
  try {
    if (platform === 'win32') {
      return await sampleWindowsIdleMs();
    }
    if (platform === 'darwin') {
      const { stdout } = await runProbe('ioreg', ['-c', 'IOHIDSystem', '-d', '1'], {
        timeout: IDLE_PROBE_TIMEOUT_MS,
      });
      // HIDIdleTime is reported in nanoseconds.
      const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout);
      return match ? Math.round(Number(match[1]) / 1_000_000) : undefined;
    }
    if (platform === 'linux') {
      const { stdout } = await runProbe('xprintidle', [], {
        timeout: IDLE_PROBE_TIMEOUT_MS,
      });
      const idleMs = parseInt(stdout.trim(), 10);
      return Number.isNaN(idleMs) ? undefined : idleMs;
    }
  } catch {
    // Unknown idle is not user activity; the guard allows it.
  }
  return undefined;
}

/**
 * GetLastInputInfo returns a 32-bit tick count of the last input, so the
 * difference to Environment.TickCount wraps correctly at 49.7 days.
 */
async function sampleWindowsIdleMs(): Promise<number | undefined> {
  const script = [
    "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;",
    'public static class OmaIdle{',
    '[StructLayout(LayoutKind.Sequential)]public struct LII{public uint cbSize;public uint dwTime;}',
    '[DllImport("user32.dll")]public static extern bool GetLastInputInfo(ref LII p);',
    'public static uint Ms(){var i=new LII();i.cbSize=8;GetLastInputInfo(ref i);',
    "return unchecked((uint)Environment.TickCount-i.dwTime);}}'; [OmaIdle]::Ms()",
  ].join('');
  const { stdout } = await runProbe(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: IDLE_PROBE_TIMEOUT_MS, windowsHide: true },
  );
  const idleMs = parseInt(stdout.trim(), 10);
  return Number.isNaN(idleMs) ? undefined : idleMs;
}
