/**
 * System Routes — check for updates, trigger update from GitHub.
 */
import type { FastifyInstance } from 'fastify';
import { execSync, spawn } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAppVersion, isNewerVersion } from '../version.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Non-blocking existsSync for the request path. */
async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the project root directory (walk up from __dirname).
 *  Memoized as a promise: the walk is async I/O now, and every request shares
 *  the one resolution instead of repeating it. */
let projectRootPromise: Promise<string> | undefined;
function findProjectRoot(): Promise<string> {
  projectRootPromise ??= (async () => {
    let dir = __dirname;
    for (let i = 0; i < 10; i++) {
      if (await pathExists(path.join(dir, 'package.json'))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return process.cwd();
  })();
  return projectRootPromise;
}

// ── macOS proxy detection ──────────────────────────────────────────────────────
// Node.js undici (used by fetch()) does NOT read macOS system proxy settings.
// It only respects https_proxy / http_proxy env vars. When these aren't set
// (e.g. server started outside the install script), fetch() tries a direct
// connection which may fail through TUN-mode proxies or due to DNS quirks.
// Detect the macOS proxy from System Configuration so fetch() can reach the
// internet regardless of how the server was started.

interface ProxyConfig {
  httpsProxy?: string;
  httpProxy?: string;
}

let cachedMacOSProxy: ProxyConfig | null = null;
let cachedMacOSProxyAt = 0;

function detectMacOSProxy(): ProxyConfig {
  // Cache for 5 minutes — proxy settings don't change often
  const now = Date.now();
  if (cachedMacOSProxy && now - cachedMacOSProxyAt < 300_000) {
    return cachedMacOSProxy;
  }

  try {
    if (process.platform !== 'darwin') {
      cachedMacOSProxy = {};
      cachedMacOSProxyAt = now;
      return {};
    }

    const out = execSync('scutil --proxy', { encoding: 'utf8', timeout: 3000 });
    const config: ProxyConfig = {};

    // Prefer HTTPS proxy, fall back to HTTP proxy
    const httpsEnabled = /HTTPSEnable\s*:\s*1/.test(out);
    const httpEnabled = /HTTPEnable\s*:\s*1/.test(out);

    if (httpsEnabled) {
      const host = out.match(/HTTPSProxy\s*:\s*(\S+)/)?.[1];
      const port = out.match(/HTTPSPort\s*:\s*(\d+)/)?.[1];
      if (host && port) config.httpsProxy = `http://${host}:${port}`;
    } else if (httpEnabled) {
      const host = out.match(/HTTPProxy\s*:\s*(\S+)/)?.[1];
      const port = out.match(/HTTPPort\s*:\s*(\d+)/)?.[1];
      if (host && port) config.httpsProxy = `http://${host}:${port}`;
    }

    if (config.httpsProxy) {
      config.httpProxy = config.httpsProxy;
    }

    cachedMacOSProxy = config;
    cachedMacOSProxyAt = now;
    return config;
  } catch {
    return cachedMacOSProxy ?? {};
  }
}

// ── Service restart (WebUI) ──────────────────────────────────────────────────

/** Window during which repeated restart requests are collapsed into one. */
const RESTART_DEDUP_WINDOW_MS = 15_000;
let lastRestartRequestAt = 0;

/** Test hook: clears the restart dedup guard. */
export function _resetRestartGuardForTests(): void {
  lastRestartRequestAt = 0;
}

/**
 * PowerShell preamble shared by the Windows restart / update scripts.
 *
 * Two Windows-only pitfalls are encoded here — both verified on Windows 11
 * with Windows PowerShell 5.1:
 *
 *   1. `Start-Process -NoNewWindow pnpm …` cannot launch the CLI. PowerShell
 *      resolves `pnpm` to `pnpm.ps1`, which CreateProcess refuses to run
 *      ("%1 is not a valid Win32 application"), so the relaunch died and the
 *      service stayed down. A real executable path is required.
 *   2. Stopping the server alone does not free the port while tsx's node
 *      worker is alive, so children are stopped first — skipping this
 *      script's own pid, which is a child of the server as well.
 *
 * It also captures how the server was started, so a restart can replay the
 * original command line (the POSIX scripts do the same via /proc/<pid>/cmdline).
 */
function windowsScriptPreamble(projectRoot: string): string {
  const escRoot = projectRoot.replace(/'/g, "''");
  return `
# ── Helpers ──────────────────────────────────────────────────────────────────
function Stop-Server([int]$ServerPid) {
  try {
    Get-CimInstance Win32_Process -Filter "ParentProcessId=$ServerPid" -ErrorAction SilentlyContinue |
      Where-Object { $_.ProcessId -ne $PID } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  } catch { }
  try { Stop-Process -Id $ServerPid -Force -ErrorAction SilentlyContinue } catch { }
}

# Arguments of a recorded command line. The executable is handed to
# Start-Process separately and ArgumentList is forwarded verbatim, so the
# original argv is replayed exactly — embedded quotes included.
function Get-ServerArgs([string]$CommandLine) {
  if (-not $CommandLine) { return '' }
  $line = $CommandLine.Trim()
  if ($line.StartsWith('"')) {
    $end = $line.IndexOf('"', 1)
    if ($end -ge 0) { return $line.Substring($end + 1).Trim() }
  }
  $space = $line.IndexOf(' ')
  if ($space -ge 0) { return $line.Substring($space + 1).Trim() }
  return ''
}

function Start-Server([string]$ExePath, [string]$CommandLine) {
  if (-not $ExePath) {
    # WMI reported no executable — fall back to the documented dev mode.
    Start-Process -NoNewWindow -FilePath 'cmd.exe' -ArgumentList '/c pnpm dev' -WorkingDirectory '${escRoot}'
    return
  }
  $rest = Get-ServerArgs $CommandLine
  if ($rest) {
    Start-Process -NoNewWindow -FilePath $ExePath -ArgumentList $rest -WorkingDirectory '${escRoot}'
  } else {
    Start-Process -NoNewWindow -FilePath $ExePath -WorkingDirectory '${escRoot}'
  }
}

# Capture the startup mode BEFORE the server is stopped.
$exePath = ''
$cmdLine = ''
try {
  $serverProc = Get-CimInstance Win32_Process -Filter "ProcessId=$MainPid" -ErrorAction SilentlyContinue
  if ($serverProc) { $exePath = $serverProc.ExecutablePath; $cmdLine = $serverProc.CommandLine }
} catch { }
`;
}

/**
 * PowerShell that stops the server and starts a fresh one, using the same
 * strategy the CLI does: an installed Task Scheduler service is re-run,
 * everything else replays the original command line.
 *
 * Sets `$restarted` instead of returning, so callers can keep going (the
 * update script still has to publish its final status afterwards).
 */
function windowsRestartServerBlock(projectRoot: string): string {
  const escRoot = projectRoot.replace(/'/g, "''");
  return `
# ── Restart ──────────────────────────────────────────────────────────────────
$restarted = $false

# 1) Task Scheduler service mode (installed via 'ohmyagent service install').
#    The task's launcher (wscript.exe) exits as soon as it has started the
#    server, so the server keeps running while the task itself looks finished:
#    /End alone would leave the OLD process holding the port and the fresh
#    instance would fail to bind. Stop the known pid first.
$task = schtasks /Query /TN "OhMyAgent" 2>$null
if ($LASTEXITCODE -eq 0) {
  Stop-Server -ServerPid $MainPid
  Start-Sleep -Seconds 2
  schtasks /Run /TN "OhMyAgent" 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) { $restarted = $true }
  if (-not $restarted) {
    # /Run is rejected while the task is still considered running.
    schtasks /End /TN "OhMyAgent" 2>$null | Out-Null
    Start-Sleep -Seconds 1
    schtasks /Run /TN "OhMyAgent" 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $restarted = $true }
  }
  if (-not $restarted) {
    # Last resort: the hidden launcher written by 'ohmyagent service install'.
    $launcher = Join-Path '${escRoot}' 'start-ohmyagent.vbs'
    if (Test-Path $launcher) {
      Start-Process -NoNewWindow -FilePath 'wscript.exe' -ArgumentList ('"' + $launcher + '"') -WorkingDirectory '${escRoot}'
      $restarted = $true
    }
  }
}

# 2) Fallback (pnpm dev, 'ohmyagent start', plain node): stop the server and
#    replay its original command line, so the startup mode is preserved.
if (-not $restarted) {
  Stop-Server -ServerPid $MainPid
  Start-Sleep -Seconds 2
  Start-Server -ExePath $exePath -CommandLine $cmdLine
}
`;
}

/**
 * Options for spawning a helper script.
 *
 * Windows deliberately does NOT use `detached: true`: Node then creates the
 * process with DETACHED_PROCESS, and Windows PowerShell 5.1 exits immediately
 * (code 0, stdout ignored) without running `-File` at all — the restart became
 * a no-op that also left the script file behind. `windowsHide` keeps a console
 * window from flashing.
 */
const WINDOWS_SCRIPT_SPAWN_OPTIONS = { stdio: 'ignore', windowsHide: true } as const;
const POSIX_SCRIPT_SPAWN_OPTIONS = { stdio: 'ignore', detached: true } as const;

/** PowerShell argv for a helper script (same flags for restart and update). */
function powershellArgs(scriptPath: string, mainPid: number): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-MainPid',
    String(mainPid),
  ];
}

/**
 * Windows: hand a helper script (restart / update) to the WMI service so it
 * runs *outside* this process' tree and job object.
 *
 * Spawning the script as a plain child is not enough: Windows Terminal, psmux,
 * task schedulers and CI runners run the server inside a Job Object, and once
 * the server the script stops is gone, that job's teardown takes the whole tree
 * with it — script included. Observed on Windows 11: the server went down (the
 * terminal reported the dev command failing), no new server was started and
 * `.restart-script.ps1` was left behind, so the WebUI's health poll timed out
 * and reported a failed restart.
 *
 * A process created by the WMI provider host (WmiPrvSE) belongs to no such job,
 * so it survives. `ShowWindow = 0` keeps it from flashing a console window and
 * `EnvironmentVariables` keeps the restarted server's environment identical to
 * the current one (a WMI-created process would otherwise inherit the service's).
 *
 * Returns null when the helper was created. Otherwise the reason is returned
 * and the caller should fall back to spawning the script as a child process.
 */
async function launchWindowsHelperScript(
  scriptPath: string,
  projectRoot: string,
  mainPid: number,
): Promise<string | null> {
  /** PowerShell single-quoted literal (only `'` needs escaping). */
  const psLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

  const launcher = [
    `$ErrorActionPreference = 'Stop'`,
    `try {`,
    `  $ps = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'`,
    // `-f` instead of string concatenation: the helper path is a value, not
    // source text, so quotes/spaces in it cannot break the format string.
    `  $cmd = '{0} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{1}" -MainPid {2}' -f $ps, ${psLiteral(scriptPath)}, ${mainPid}`,
    `  $envPairs = [string[]]([System.Environment]::GetEnvironmentVariables().GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" })`,
    `  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = $envPairs }`,
    `  $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = ${psLiteral(projectRoot)}; ProcessStartupInformation = $startup }`,
    `  if ($res.ReturnValue -eq 0) { exit 0 }`,
    `  [Console]::Error.WriteLine('Win32_Process.Create returned ' + $res.ReturnValue)`,
    `} catch { [Console]::Error.WriteLine($_.Exception.Message) }`,
    `exit 1`,
  ].join('\n');

  return new Promise<string | null>((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', launcher], {
      ...WINDOWS_SCRIPT_SPAWN_OPTIONS,
      stdio: ['ignore', 'ignore', 'pipe'],
      cwd: projectRoot,
    });
    const stderr: string[] = [];
    child.stderr?.on('data', (chunk: unknown) => stderr.push(String(chunk)));
    const reason = (fallback: string) =>
      stderr.join('').trim().replace(/\s+/g, ' ').slice(0, 300) || fallback;
    const timer = setTimeout(() => {
      child.kill();
      resolve('timeout waiting for the WMI hand-off');
    }, 20_000);
    child.on('error', (error: Error) => {
      clearTimeout(timer);
      resolve(error.message);
    });
    child.on('exit', (code: number | null) => {
      clearTimeout(timer);
      resolve(code === 0 ? null : reason(`launcher exited with code ${code}`));
    });
  });
}

/**
 * Windows: start a helper script, preferring the WMI hand-off and falling back
 * to a plain child process when WMI is unavailable.
 */
async function spawnWindowsHelperScript(
  scriptPath: string,
  projectRoot: string,
  mainPid: number,
  log: { warn: (message: string) => void },
): Promise<void> {
  const failure = await launchWindowsHelperScript(scriptPath, projectRoot, mainPid);
  if (failure === null) return;

  log.warn(`webui helper script: WMI hand-off failed (${failure}) — running it as a child process`);
  const child = spawn('powershell.exe', powershellArgs(scriptPath, mainPid), {
    ...WINDOWS_SCRIPT_SPAWN_OPTIONS,
    cwd: projectRoot,
  });
  child.unref();
}

/**
 * POST /api/system/restart — restart the server from the WebUI, preserving
 * whichever startup mode is in use. Like perform-update, the actual work
 * runs in a detached script so this handler can reply before the process
 * goes down.
 *
 * Startup modes, in the order the restart script handles them:
 *   0. Desktop shell (Tauri sidecar) — rejected with 409. The shell owns the
 *      process lifecycle; a self-kill from inside would surface the shell's
 *      "service crashed" window instead of a restart. The WebUI inside the
 *      shell window restarts via electronAPI.restartService() (Tauri IPC)
 *      instead; browser access to a desktop instance falls back to manual.
 *   1. runit `sv` (Termux service) — `sv force-restart ohmyagent`.
 *   2. launchd (macOS service) — unload + load the LaunchAgent plist.
 *   3. systemd --user (Linux service) — `systemctl --user restart`.
 *   4. Task Scheduler (Windows service) — schtasks /End + /Run.
 *   5. Fallback (pnpm dev, `ohmyagent start`, plain node/nohup) — kill the
 *      process and replay its ORIGINAL command line, so a dev server stays
 *      a dev server and a production start stays production.
 */
export function registerSystemRoutes(app: FastifyInstance): void {
  app.post('/api/system/restart', async (_request, reply) => {
    if (process.env.OMA_SIDECAR_CONTROL_PORT) {
      return reply.status(409).send({ ok: false, error: 'desktop_shell' });
    }

    if (Date.now() - lastRestartRequestAt < RESTART_DEDUP_WINDOW_MS) {
      return reply.status(409).send({ ok: false, error: 'restart_in_progress' });
    }
    lastRestartRequestAt = Date.now();

    const projectRoot = await findProjectRoot();
    const mainPid = process.pid;

    if (process.platform === 'win32') {
      // ── Windows: PowerShell script ─────────────────────────────────
      const scriptPath = path.join(projectRoot, '.restart-script.ps1');

      const script = `# OhMyAgent service restart script (Windows)
param([int]$MainPid)
${windowsScriptPreamble(projectRoot)}
Start-Sleep -Seconds 1

try {
${windowsRestartServerBlock(projectRoot)}
} finally {
  Remove-Item -Force '${scriptPath.replace(/'/g, "''")}' -ErrorAction SilentlyContinue
}
`;

      try {
        await writeFile(scriptPath, script, { mode: 0o700 });
      } catch {
        return reply.status(500).send({ ok: false, error: 'failed to write restart script' });
      }

      await spawnWindowsHelperScript(scriptPath, projectRoot, mainPid, app.log);

      return reply.send({ ok: true });
    }

    // ── Linux / macOS / Termux: bash script ──────────────────────────
    const scriptPath = path.join(projectRoot, '.restart-script.sh');

    // Escape paths for safe interpolation into the bash script
    const escProjectRoot = projectRoot.replace(/'/g, "'\\''");
    const escScriptPath = scriptPath.replace(/'/g, "'\\''");

    const script = `#!/usr/bin/env bash
  # OhMyAgent service restart script (Linux / macOS / Termux)
  MAIN_PID="$1"
  sleep 1

  is_termux() { [ -d /data/data/com.termux ] || [ -n "\${PREFIX:-}" ]; }

  # 1) runit (sv) — Termux service mode
  if command -v sv >/dev/null 2>&1; then
    if [ -d "\${PREFIX:-}/var/service/ohmyagent" ]; then
      sv force-restart ohmyagent >/dev/null 2>&1 && exit 0
    elif is_termux; then
      export SVDIR="\${PREFIX}/var/service"
      sv force-restart ohmyagent >/dev/null 2>&1 && exit 0
    fi
  fi

  # 2) launchd — macOS service mode
  PLIST="$HOME/Library/LaunchAgents/com.ohmyagent.plist"
  if [ "$(uname -s)" = "Darwin" ] && [ -f "$PLIST" ]; then
    launchctl unload "$PLIST" >/dev/null 2>&1
    launchctl load "$PLIST" >/dev/null 2>&1 && exit 0
  fi

  # 3) systemd — Linux service mode (Termux ships only a systemctl shim)
  if command -v systemctl >/dev/null 2>&1 && ! is_termux; then
    if systemctl --user is-enabled ohmyagent >/dev/null 2>&1; then
      systemctl --user restart ohmyagent >/dev/null 2>&1 && exit 0
    fi
  fi

  # 4) Fallback: kill the process and replay its original command line so the
  # startup mode (pnpm dev, ohmyagent start, nohup …) survives the restart.
  CMDLINE=""
  if [ -r "/proc/\$MAIN_PID/cmdline" ]; then
    CMDLINE=$(tr '\\0' ' ' < "/proc/\$MAIN_PID/cmdline")
  elif command -v ps >/dev/null 2>&1; then
    CMDLINE=$(ps -p "\$MAIN_PID" -o args= 2>/dev/null)
  fi

  # Kill children first (e.g. tsx's node worker holds the listening port),
  # then the process itself; wait for exit so the port is released before
  # the new instance binds. NOTE: our own pid MUST be skipped — this script
  # is itself a child of MAIN_PID, and pkill -P would kill the script
  # mid-run (observed: script died at pkill, server never restarted).
  CHILD_PIDS=$(pgrep -P "\$MAIN_PID" 2>/dev/null || true)
  for cpid in \$CHILD_PIDS; do
    if [ "\$cpid" != "\$\$" ]; then
      kill "\$cpid" >/dev/null 2>&1 || true
    fi
  done
  kill "\$MAIN_PID" >/dev/null 2>&1 || true
  for _ in 1 2 3 4 5 6; do
    kill -0 "\$MAIN_PID" 2>/dev/null || break
    sleep 1
  done
  kill -9 "\$MAIN_PID" >/dev/null 2>&1 || true

  cd '${escProjectRoot}' || exit 1
  if [ -n "\$CMDLINE" ]; then
    # Word splitting is intentional — replay argv.
    # shellcheck disable=SC2086
    nohup \$CMDLINE >/dev/null 2>&1 &
  else
    nohup pnpm dev >/dev/null 2>&1 &
  fi
  rm -f '${escScriptPath}'
  `;

    try {
      await writeFile(scriptPath, script, { mode: 0o700 });
    } catch {
      return reply.status(500).send({ ok: false, error: 'failed to write restart script' });
    }

    const child = spawn('bash', [scriptPath, String(mainPid)], {
      ...POSIX_SCRIPT_SPAWN_OPTIONS,
      cwd: projectRoot,
    });
    child.unref();

    return reply.send({ ok: true });
  });

  // ── Check for updates from GitHub ──────────────────────────────────────
  app.get('/api/system/check-update', async (request, reply) => {
    try {
      // Support includeBeta query param: when true, include releases whose
      // tag_name contains "beta"; when false, skip them and pick the first
      // non-beta release.
      const query = request.query as { includeBeta?: string };
      const includeBeta = query.includeBeta === 'true' || query.includeBeta === '1';
      // Always fetch the releases list so we can filter by beta string
      // client-side. Use per_page=30 to cover recent releases.
      const apiPath = 'https://api.github.com/repos/tscodeplus/OhMyAgent/releases?per_page=30';
      let res: Response | null = null;
      let lastErr: any = null;

      // Try up to 2 strategies: current env, then macOS system proxy
      for (const attempt of [1, 2]) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), attempt === 1 ? 10_000 : 8_000);

        try {
          // On the second attempt, detect macOS system proxy if no env proxy is set
          if (attempt === 2) {
            const macProxy = detectMacOSProxy();
            if (macProxy.httpsProxy) {
              // Set for undici — it checks these env vars at fetch() call time
              process.env.https_proxy = process.env.https_proxy || macProxy.httpsProxy;
              process.env.http_proxy =
                process.env.http_proxy || macProxy.httpProxy || macProxy.httpsProxy;
              app.log.info(
                { proxy: macProxy.httpsProxy },
                'check-update: using macOS system proxy',
              );
            } else {
              break; // No proxy found — don't retry
            }
          }

          res = await fetch(apiPath, {
            headers: { Accept: 'application/vnd.github.v3+json' },
            signal: controller.signal,
          });
          clearTimeout(timeout);
          if (res.ok) break; // Success — exit retry loop
          lastErr = new Error(`GitHub API returned ${res.status}`);
        } catch (err: any) {
          clearTimeout(timeout);
          lastErr = err;
          // Only retry if first attempt failed and we haven't tried with proxy
        }
      }

      if (!res || !res.ok) {
        if (lastErr?.name === 'AbortError') {
          return reply.status(504).send({
            ok: false,
            error: 'github_unreachable',
            message: 'Cannot connect to GitHub — request timed out',
          });
        }
        app.log.warn({ err: lastErr?.message }, 'check-update: GitHub unreachable');
        return reply.status(502).send({
          ok: false,
          error: 'github_unreachable',
          message: 'Cannot connect to GitHub — network error',
        });
      }

      if (!res.ok) {
        return reply
          .status(502)
          .send({ ok: false, error: 'github_error', message: `GitHub API returned ${res.status}` });
      }

      const releases: any[] = await res.json();
      if (!Array.isArray(releases) || releases.length === 0) {
        return reply.send({
          ok: true,
          currentVersion: getAppVersion() || '0.0.0',
          latestVersion: '',
          updateAvailable: false,
          releaseUrl: '',
          releaseNotes: '',
        });
      }

      // Pick the right release: when includeBeta is true, use the first
      // (latest) release; otherwise skip releases whose tag_name contains
      // "beta" (case-insensitive) and pick the first non-beta one.
      const release = includeBeta
        ? releases[0]
        : releases.find((r: any) => !/beta/i.test(r.tag_name || ''));
      if (!release) {
        return reply.send({
          ok: true,
          currentVersion: getAppVersion() || '0.0.0',
          latestVersion: '',
          updateAvailable: false,
          releaseUrl: '',
          releaseNotes: '',
        });
      }

      const latestVersion = (release.tag_name || '').replace(/^v/, '');

      // Use cached version — reflects the running code, not whatever
      // git may have written to package.json during an in-flight update.
      const currentVersion = getAppVersion() || '0.0.0';

      return reply.send({
        ok: true,
        currentVersion,
        latestVersion,
        updateAvailable: isNewerVersion(currentVersion, latestVersion),
        releaseUrl: release.html_url || '',
        releaseNotes: release.body || '',
      });
    } catch (err: any) {
      return reply.status(500).send({ ok: false, error: 'internal_error', message: err.message });
    }
  });

  // ── Poll update progress (no auth needed — just reads a local file) ──
  app.get('/api/system/update-status', async (_request, reply) => {
    const projectRoot = await findProjectRoot();
    const statusPath = path.join(projectRoot, 'data', 'update-status.json');
    try {
      if (await pathExists(statusPath)) {
        const content = await readFile(statusPath, 'utf-8');
        return reply.send(JSON.parse(content));
      }
      return reply.send({ status: 'idle', step: '', percent: 0 });
    } catch {
      return reply.send({ status: 'idle', step: '', percent: 0 });
    }
  });

  // ── Perform update (WebUI only) ───────────────────────────────────────
  app.post('/api/system/perform-update', async (_request, reply) => {
    const projectRoot = await findProjectRoot();

    // Safety: only allow if running from a git repo
    if (!(await pathExists(path.join(projectRoot, '.git')))) {
      return reply.status(400).send({ ok: false, error: 'not a git repository' });
    }

    // Guard against concurrent updates: check if an update script is
    // already running by reading the status file.
    const statusPath = path.join(projectRoot, 'data', 'update-status.json');
    if (await pathExists(statusPath)) {
      try {
        const cur = JSON.parse(await readFile(statusPath, 'utf-8'));
        if (cur.status && cur.status !== 'complete' && cur.status !== 'error') {
          return reply.status(409).send({ ok: false, error: 'Update already in progress' });
        }
      } catch {
        /* corrupt file — allow retry */
      }
    }

    const mainPid = process.pid;
    const hasPnpm = await pathExists(path.join(projectRoot, 'pnpm-lock.yaml'));
    const isWindows = process.platform === 'win32';

    if (isWindows) {
      // ── Windows: PowerShell script ─────────────────────────────────
      const scriptPath = path.join(projectRoot, '.update-script.ps1');
      const statusFile = path.join(projectRoot, 'data', 'update-status.json');

      const script = `# OhMyAgent update script (Windows)
param([int]$MainPid)
${windowsScriptPreamble(projectRoot)}
Start-Sleep -Seconds 2

# pnpm needs CI=true in non-TTY environments to skip the interactive
# confirmation before purging node_modules.
$env:CI = "true"

function Write-Status($status, $step, $percent) {
  $obj = @{ status = $status; step = $step; percent = $percent } | ConvertTo-Json -Compress
  $dir = Split-Path -Parent '${statusFile.replace(/'/g, "''")}'
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $obj | Out-File -FilePath '${statusFile.replace(/'/g, "''")}' -Encoding utf8
}

Write-Status "preparing" "" 5

Set-Location -Path '${projectRoot.replace(/'/g, "''")}'

Write-Status "pulling" "" 10

# Use fetch+reset to get a clean copy of the latest release
$gitOutput = git fetch https://github.com/tscodeplus/OhMyAgent.git main 2>&1
if ($LASTEXITCODE -ne 0) {
  $errMsg = "git fetch failed: " + ($gitOutput -join ' ').Substring(0, [Math]::Min(200, ($gitOutput -join ' ').Length))
  Write-Status "error" $errMsg 10
  exit 1
}

$gitOutput = git reset --hard FETCH_HEAD 2>&1
if ($LASTEXITCODE -ne 0) {
  $errMsg = "git reset failed: " + ($gitOutput -join ' ').Substring(0, [Math]::Min(200, ($gitOutput -join ' ').Length))
  Write-Status "error" $errMsg 10
  exit 1
}

Write-Status "installing" "" 30
${hasPnpm ? 'pnpm install' : 'npm install'}
if ($LASTEXITCODE -ne 0) { Write-Status "error" "pnpm install failed" 30; exit 1 }

Write-Status "building" "" 60
pnpm build
if ($LASTEXITCODE -ne 0) { Write-Status "error" "pnpm build failed" 60; exit 1 }

Write-Status "building_ui" "" 80
pnpm build:ui
if ($LASTEXITCODE -ne 0) { Write-Status "error" "WebUI build failed" 80; exit 1 }

Write-Status "restarting" "" 95
${windowsRestartServerBlock(projectRoot)}
Write-Status "complete" "" 100
Remove-Item -Force '${scriptPath.replace(/'/g, "''")}'
`;

      try {
        await writeFile(scriptPath, script, { mode: 0o700 });
      } catch {
        return reply.status(500).send({ ok: false, error: 'failed to write update script' });
      }

      await spawnWindowsHelperScript(scriptPath, projectRoot, mainPid, app.log);

      return reply.send({ ok: true, message: 'Update started — server will restart shortly' });
    }

    // ── Linux / macOS / Termux: bash script ──────────────────────────
    const scriptPath = path.join(projectRoot, '.update-script.sh');
    const statusFile = path.join(projectRoot, 'data', 'update-status.json');

    // Escape paths for safe interpolation into the bash script
    const escProjectRoot = projectRoot.replace(/'/g, "'\\''");
    const escStatusFile = statusFile.replace(/'/g, "'\\''");
    const escScriptPath = scriptPath.replace(/'/g, "'\\''");

    const script = `#!/usr/bin/env bash
sleep 2

# pnpm needs CI=true in non-TTY environments (e.g. detached script, crontab,
# systemd) to skip the interactive confirmation before purging node_modules.
export CI=true

# ── Helper: write progress (status codes for frontend i18n) ──
write_status() {
  mkdir -p "$(dirname '${escStatusFile}')" 2>/dev/null || true
  printf '{"status":"%s","step":"%s","percent":%s}\\n' "$1" "$2" "$3" > '${escStatusFile}'
}

write_status "preparing" "" 5

cd '${escProjectRoot}'

# ── Pull latest code via HTTPS ──
write_status "pulling" "" 10

# Use fetch+reset to get a clean copy of the latest release.
# This discards local changes to tracked files but preserves
# untracked files (data/, .env, etc.).
# timeout 120: prevent hanging forever when GitHub is unreachable
GIT_ERR=""
set +e
GIT_ERR=$(timeout 120 git fetch https://github.com/tscodeplus/OhMyAgent.git main 2>&1 1>/dev/null)
GIT_EXIT=$?
set -e
if [ $GIT_EXIT -eq 124 ]; then
  write_status "error" "git fetch timed out after 120s" 10
  exit 1
fi
if [ $GIT_EXIT -ne 0 ]; then
  write_status "error" "git fetch failed: \${GIT_ERR}" 10
  exit 1
fi

set +e
GIT_ERR=$(git reset --hard FETCH_HEAD 2>&1)
GIT_EXIT=$?
set -e
if [ $GIT_EXIT -ne 0 ]; then
  write_status "error" "git reset failed: \${GIT_ERR}" 10
  exit 1
fi

# ── Termux / Android environment ──
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY 2>/dev/null || true
# ANDROID_ROOT is not always set on Termux; the runtime service environment
# (runit run script) does not export PREFIX either, so detect the device by
# its well-known directory too.
is_termux() { [ -d /data/data/com.termux ] || [ -n "\${PREFIX:-}" ]; }
if is_termux; then
  export ANDROID_NDK_HOME="\${PREFIX:-/data/data/com.termux/files/usr}"
  export npm_config_nodedir="\${PREFIX:-/data/data/com.termux/files/usr}"
  # tsc OOMs on the phone's default node heap (~1GB): the codebase crossed
  # that line, aborting the whole update at the build step. Raise the heap
  # for every tool the script spawns below (install/build/ui); the phone has
  # the RAM, node just never asks for it by default.
  if [ -z "\${NODE_OPTIONS:-}" ]; then
    export NODE_OPTIONS="--max-old-space-size=4096"
  fi
  # sharp has no prebuilt binary for Termux and its source build (needs
  # libvips + node-addon-api) fails, aborting the whole pnpm install.
  # Drop sharp from the build allow-list on the device (pnpm 11 allowBuilds
  # map / pnpm 10 onlyBuiltDependencies list / .npmrc array entries). It is
  # optional at runtime (nut-js screenshots degrade gracefully) — same
  # workaround as scripts/deploy-termux.sh.
  sed -i '/sharp/d' pnpm-workspace.yaml 2>/dev/null || true
  sed -i '/sharp/d' .npmrc 2>/dev/null || true
fi

# ── Install dependencies ──
write_status "installing" "" 30
# Keep the install log for post-mortem debugging (data/update-install.log).
# Over a detached script there is no TTY; when pnpm decides the existing
# modules dir (e.g. an older pnpm layout) must be purged it can abort with
# ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY. In that case wipe node_modules
# and reinstall from scratch (the pnpm store cache keeps this fast); other
# failures are reported as-is.
INSTALL_LOG="data/update-install.log"
if ! ${hasPnpm ? 'pnpm install' : 'npm install'} > "\$INSTALL_LOG" 2>&1; then
  if grep -q "NO_TTY" "\$INSTALL_LOG" 2>/dev/null; then
    rm -rf node_modules
    if ! ${hasPnpm ? 'pnpm install' : 'npm install'} > "\$INSTALL_LOG" 2>&1; then
      write_status "error" "pnpm install failed" 30
      exit 1
    fi
  else
    write_status "error" "pnpm install failed" 30
    exit 1
  fi
fi
rm -f "\$INSTALL_LOG"

# ── sharp: rebuild against system libvips if the binary is missing ──
# pnpm install above intentionally skips sharp's build script (it fails on
# Termux). The compiled binary from a previous deploy survives incremental
# installs, but a node_modules purge wipes it. Detect that and rebuild
# manually — same as scripts/deploy-termux.sh step 3b. Non-fatal if it
# fails: sharp is optional at runtime (nut-js screenshots degrade
# gracefully). Check with a real conversion, not just require('sharp') —
# the JS entry loads even when the native binding is absent.
if is_termux; then
  write_status "installing" "" 40
  if node -e "require('sharp')({create:{width:1,height:1,channels:3,background:'#000'}}).png().toBuffer().then(()=>process.exit(0),()=>process.exit(1))" >/dev/null 2>&1; then
    echo "  sharp native binary already available"
  else
    echo "  Rebuilding sharp against system libvips..."
    pkg install -y pkg-config binutils xorgproto libvips >/dev/null 2>&1 || true
    pnpm add -D --ignore-scripts node-addon-api node-gyp >/dev/null 2>&1 || true
    SHARP_PKG_DIR=$(find node_modules/.pnpm -maxdepth 1 -type d -name 'sharp@*' 2>/dev/null | head -1)/node_modules/sharp
    # pnpm rebuild silently skips sharp (not in the build allow-list on the
    # device), so run sharp's own build script directly. Needs
    # ANDROID_NDK_HOME (set above) or node-gyp fails with
    # "Undefined variable android_ndk_path in binding.gyp".
    (cd "\$SHARP_PKG_DIR" && SHARP_FORCE_GLOBAL_LIBVIPS=1 npm run build) >/dev/null 2>&1 || true
  fi
fi

# ── Rebuild better-sqlite3 if on Android ──
if is_termux; then
  if [ -z "$(find node_modules -name better_sqlite3.node -path '*/better-sqlite3/*' 2>/dev/null | head -1)" ]; then
    write_status "installing" "" 40
    pnpm rebuild better-sqlite3 2>&1 || true
  fi
fi

# ── Build TypeScript ──
write_status "building" "" 60
pnpm build 2>&1 || { write_status "error" "pnpm build failed" 60; exit 1; }

# ── Build WebUI ──
write_status "building_ui" "" 80
if [ -f ui/package.json ]; then
  (
    cd ui || exit 1
    # Same no-TTY purge fallback as the root install above.
    if ! pnpm install > ../data/update-ui-install.log 2>&1; then
      if grep -q "NO_TTY" ../data/update-ui-install.log 2>/dev/null; then
        rm -rf node_modules
        pnpm install >> ../data/update-ui-install.log 2>&1 || exit 1
      else
        exit 1
      fi
    fi
    rm -f ../data/update-ui-install.log
    pnpm build 2>&1
  ) || { write_status "error" "WebUI build failed" 80; exit 1; }
else
  pnpm build:ui 2>&1 || { write_status "error" "WebUI build failed" 80; exit 1; }
fi

# ── Restart service ──
write_status "restarting" "" 95

# Try sv (runit) first, fall back to kill + nohup
SV_RESTART_OK=0
if command -v sv >/dev/null 2>&1; then
  if [ -d "\${PREFIX:-}/var/service/ohmyagent" ]; then
    sv force-restart ohmyagent 2>&1 && SV_RESTART_OK=1 || true
  else
    export SVDIR="\$PREFIX/var/service" 2>/dev/null || true
    sv force-restart ohmyagent 2>&1 && SV_RESTART_OK=1 || true
  fi
fi

if [ \$SV_RESTART_OK -eq 0 ]; then
  # sv not available or failed — direct process restart
  kill ${mainPid} 2>/dev/null || true
  sleep 2
  nohup pnpm dev > /dev/null 2>&1 &
fi

write_status "complete" "" 100
rm -f '${escScriptPath}'
`;

    try {
      await writeFile(scriptPath, script, { mode: 0o700 });
    } catch {
      return reply.status(500).send({ ok: false, error: 'failed to write update script' });
    }

    const child = spawn('bash', [scriptPath], {
      detached: true,
      stdio: 'ignore',
      cwd: projectRoot,
    });
    child.unref();

    return reply.send({ ok: true, message: 'Update started — server will restart shortly' });
  });
}
