// src/computer-use/linux-atspi-helper.ts
//
// Resident AT-SPI2 helper for Linux (D2).
//
// The accessibility layer used to start a fresh `python3 -c <script>` for every
// tree read / action, paying the pyatspi import and bus handshake each time.
// This module keeps one long-lived python process per provider instead:
// newline-delimited JSON requests on stdin, JSON responses on stdout, and the
// pyatspi session stays connected for the life of the process.
//
// A process cannot be held through the generic ExecRunner (it only runs
// commands to completion), so the helper takes an optional spawner. The local
// Linux provider supplies one backed by child_process; transports without a
// persistent channel (the SSH pool today) fall back to the exact same server
// script executed once per request, so every caller shares one protocol and
// one python implementation.

import { spawn } from 'node:child_process';
import type { ExecRunner } from './ssh-actions-common.js';
import { quoteShellArg } from './ssh-actions-common.js';

/** Default per-request timeout for a resident helper call. */
export const ATSPI_HELPER_TIMEOUT_MS = 15_000;

/** Restarts allowed after crashes before the helper gives up. */
const MAX_CONSECUTIVE_RESTARTS = 3;

/** How long close() waits for the helper to exit after SIGTERM/SIGKILL. */
const HELPER_EXIT_WAIT_MS = 1000;

/** Version advertised by the python server (`ping`). */
export const ATSPI_HELPER_VERSION = 1;

/**
 * A long-lived child process speaking the line protocol. Kept intentionally
 * tiny so tests can fake it and other transports can implement it later.
 */
export interface AtspiHelperProcess {
  write(data: string): void;
  onLine(handler: (line: string) => void): () => void;
  onExit(handler: (code: number | null, signal: string | null) => void): () => void;
  kill(): void;
  /** Last stderr lines, used for crash diagnostics. */
  stderrTail?(): string;
}

/** Factory for the helper process; absent means one-shot exec fallback. */
export type AtspiHelperSpawner = (script: string) => AtspiHelperProcess;

export interface AtspiHelperWindowMeta {
  title?: string;
  pid?: number;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface AtspiHelperWitness {
  focusedPath?: string;
  focusedName?: string;
  focusedRole?: string;
  focusedValue?: string;
  windowTitle?: string;
}

/** Parsed helper response. Unknown fields are preserved for forward compatibility. */
export interface AtspiHelperResponse {
  id?: number | null;
  ok: boolean;
  error?: string;
  /** Human-readable explanation for a well-known error code (DBUS, pyatspi). */
  diagnostic?: string;
  detail?: string;
  elements?: unknown[];
  truncated?: boolean;
  window?: AtspiHelperWindowMeta;
  app?: { name?: string; path?: string };
  witness?: AtspiHelperWitness;
  version?: number;
  ops?: string[];
}

interface PendingRequest {
  resolve: (response: AtspiHelperResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toResponse(value: unknown): AtspiHelperResponse {
  if (!isRecord(value)) return { ok: false, error: 'HELPER_BAD_OUTPUT' };
  const response: AtspiHelperResponse = { ok: value.ok === true };
  if (typeof value.id === 'number' || value.id === null) response.id = value.id;
  for (const key of ['error', 'diagnostic', 'detail'] as const) {
    if (typeof value[key] === 'string' && value[key]) response[key] = value[key] as string;
  }
  if (Array.isArray(value.elements)) response.elements = value.elements;
  if (typeof value.truncated === 'boolean') response.truncated = value.truncated;
  if (isRecord(value.window)) {
    const window: AtspiHelperWindowMeta = {};
    if (typeof value.window.title === 'string') window.title = value.window.title;
    if (typeof value.window.pid === 'number') window.pid = value.window.pid;
    if (isRecord(value.window.bounds)) {
      const b = value.window.bounds;
      window.bounds = {
        x: typeof b.x === 'number' ? b.x : 0,
        y: typeof b.y === 'number' ? b.y : 0,
        width: typeof b.width === 'number' ? b.width : 0,
        height: typeof b.height === 'number' ? b.height : 0,
      };
    }
    response.window = window;
  }
  if (isRecord(value.app)) {
    response.app = {
      name: typeof value.app.name === 'string' ? value.app.name : undefined,
      path: typeof value.app.path === 'string' ? value.app.path : undefined,
    };
  }
  if (isRecord(value.witness)) {
    const witness: AtspiHelperWitness = {};
    for (const key of [
      'focusedPath',
      'focusedName',
      'focusedRole',
      'focusedValue',
      'windowTitle',
    ] as const) {
      if (typeof value.witness[key] === 'string') witness[key] = value.witness[key] as string;
    }
    response.witness = witness;
  }
  if (typeof value.version === 'number') response.version = value.version;
  if (Array.isArray(value.ops)) {
    response.ops = value.ops.filter((op): op is string => typeof op === 'string');
  }
  return response;
}

/**
 * Client for the resident AT-SPI helper.
 *
 * Requests are serialized by id; a crash rejects every pending request and the
 * next call restarts the process (up to a small consecutive-crash budget). A
 * timeout kills the process so a half-written response can never be matched to
 * a later request.
 */
export class LinuxAtspiHelper {
  private readonly runner: ExecRunner;
  private readonly spawner?: AtspiHelperSpawner;
  private readonly timeoutMs: number;
  private process?: AtspiHelperProcess;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private consecutiveRestarts = 0;
  private requestCount = 0;

  constructor(options: { runner: ExecRunner; spawner?: AtspiHelperSpawner; timeoutMs?: number }) {
    this.runner = options.runner;
    this.spawner = options.spawner;
    this.timeoutMs = options.timeoutMs ?? ATSPI_HELPER_TIMEOUT_MS;
  }

  /** Number of protocol requests issued (for platformCalls telemetry). */
  get requests(): number {
    return this.requestCount;
  }

  /**
   * Reset the crash budget. Called when a lease starts: a transient DBus
   * hiccup must not disable AT-SPI for the provider's whole lifetime.
   */
  resetRestartBudget(): void {
    this.consecutiveRestarts = 0;
  }

  /** True when a resident python process is currently alive. */
  get resident(): boolean {
    return this.process !== undefined;
  }

  async request(
    op: string,
    args?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<AtspiHelperResponse> {
    this.requestCount += 1;
    if (!this.spawner) {
      return this.requestOnce(op, args, timeoutMs ?? this.timeoutMs);
    }
    return this.requestResident(op, args ?? {}, timeoutMs ?? this.timeoutMs);
  }

  /** Stop the resident process (pending requests are rejected). */
  async close(): Promise<void> {
    const current = this.process;
    this.process = undefined;
    this.rejectPending(new Error('AT-SPI helper closed'));
    if (!current) return;
    // Wait for the exit (bounded): the spawner escalates to SIGKILL, and a
    // returned close must not leave the python helper behind.
    const exited = new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const off = current.onExit(() => {
        if (timer !== undefined) clearTimeout(timer);
        off();
        resolve();
      });
      timer = setTimeout(() => {
        off();
        resolve();
      }, HELPER_EXIT_WAIT_MS);
      timer.unref?.();
    });
    current.kill();
    await exited;
  }

  private async requestOnce(
    op: string,
    args: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<AtspiHelperResponse> {
    const command = buildAtspiOnceRequestCommand(op, args);
    let stdout: string;
    try {
      const result = await this.runner.exec(command, { timeoutMs });
      stdout = result.stdout;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: 'HELPER_EXEC_FAILED', detail: message };
    }
    const parsed = parseAtspiHelperOutput(stdout);
    if (parsed) return parsed;
    const lines = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) return { ok: false, error: 'HELPER_EMPTY_OUTPUT' };
    // Scan from the end: a shell/SSH banner or trailing noise may surround the
    // JSON response, and the response is the last well-formed line.
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        return toResponse(JSON.parse(lines[i]));
      } catch {
        // Keep looking for a parseable line.
      }
    }
    return {
      ok: false,
      error: 'HELPER_BAD_OUTPUT',
      detail: lines[lines.length - 1].slice(0, 500),
    };
  }

  private requestResident(
    op: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<AtspiHelperResponse> {
    let proc: AtspiHelperProcess;
    try {
      proc = this.ensureProcess();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return Promise.resolve({ ok: false, error: 'HELPER_UNAVAILABLE', detail: message });
    }
    const id = this.nextId++;
    const line = `${JSON.stringify({ id, op, args })}\n`;
    return new Promise<AtspiHelperResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`AT-SPI helper timed out after ${timeoutMs}ms (op: ${op})`));
        // Kill the process: its stdout may still carry the late response,
        // which would desynchronize every later request id.
        this.killProcess(proc, 'timeout');
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        proc.write(line);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        const message = err instanceof Error ? err.message : String(err);
        reject(new Error(`AT-SPI helper write failed: ${message}`));
      }
    });
  }

  private ensureProcess(): AtspiHelperProcess {
    if (this.process) return this.process;
    if (!this.spawner) throw new Error('No AT-SPI helper spawner configured');
    if (this.consecutiveRestarts >= MAX_CONSECUTIVE_RESTARTS) {
      throw new Error(
        `AT-SPI helper crashed ${this.consecutiveRestarts} times in a row; giving up until the next lease`,
      );
    }
    const proc = this.spawner(PY_ATSPI_HELPER);
    this.process = proc;
    proc.onLine((line) => this.handleLine(line));
    proc.onExit((code, signal) => this.handleExit(proc, code, signal));
    return proc;
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // Non-protocol noise on stdout is ignored.
    }
    const response = toResponse(parsed);
    if (typeof response.id !== 'number') return;
    const pending = this.pending.get(response.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(response.id);
    if (response.ok) this.consecutiveRestarts = 0;
    pending.resolve(response);
  }

  private handleExit(proc: AtspiHelperProcess, code: number | null, signal: string | null): void {
    if (this.process !== proc) return;
    this.process = undefined;
    this.consecutiveRestarts += 1;
    const stderr = proc.stderrTail?.().trim();
    const reason = `AT-SPI helper exited (${code ?? signal ?? 'unknown'})${stderr ? `: ${stderr}` : ''}`;
    this.rejectPending(new Error(reason));
  }

  private killProcess(proc: AtspiHelperProcess, reason: string): void {
    if (this.process === proc) this.process = undefined;
    this.consecutiveRestarts += 1;
    this.rejectPending(new Error(`AT-SPI helper stopped (${reason})`));
    proc.kill();
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

/**
 * One-shot helper invocation for the transports without a persistent
 * channel (SSH): one JSON request on stdin, the JSON response on stdout.
 * Exported so an action can embed it in a larger sectioned shell command
 * (e.g. inject a key, then read the witness back, in one SSH round trip).
 */
export function buildAtspiOnceRequestCommand(op: string, args?: Record<string, unknown>): string {
  const payload = JSON.stringify({ id: 0, op, args: args ?? {} });
  return `printf '%s\\n' ${quoteShellArg(payload)} | python3 -u -c '${PY_ATSPI_HELPER}'`;
}

/**
 * Parse the helper's stdout: the last line that is a JSON object.
 * Returns undefined for empty/no-JSON output. Non-protocol noise (warnings)
 * before the response is ignored.
 */
export function parseAtspiHelperOutput(stdout: string): AtspiHelperResponse | undefined {
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      return toResponse(JSON.parse(line));
    } catch {
      // Keep scanning: a shell warning may share the stream.
    }
  }
  return undefined;
}

/**
 * Local spawner backed by child_process. Used by the local Linux provider so
 * one python process serves the whole lease instead of one per action.
 */
export function createLocalAtspiSpawner(options?: {
  display?: string;
  env?: NodeJS.ProcessEnv;
}): AtspiHelperSpawner {
  return (script: string): AtspiHelperProcess => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...options?.env };
    if (options?.display) env.DISPLAY = options.display;
    const child = spawn('python3', ['-u', '-c', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    const lineHandlers = new Set<(line: string) => void>();
    const exitHandlers = new Set<(code: number | null, signal: string | null) => void>();
    let buffer = '';
    let stderr = '';
    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const clearKillTimer = (): void => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    // Gateway exit must not orphan the python helper.
    const killOnProcessExit = (): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    };
    process.once('exit', killOnProcessExit);

    const emitExit = (code: number | null, signal: string | null): void => {
      if (exited) return;
      exited = true;
      for (const handler of exitHandlers) handler(code, signal);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        for (const handler of lineHandlers) handler(line);
        index = buffer.indexOf('\n');
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-4000);
    });
    child.on('exit', (code, signal) => {
      clearKillTimer();
      process.removeListener('exit', killOnProcessExit);
      emitExit(code, signal);
    });
    child.on('error', (err) => {
      stderr = `${stderr}\nspawn error: ${err.message}`.trim();
      emitExit(null, null);
    });
    // A write after the child died surfaces as an async stream 'error'; without
    // a handler it is uncaught and shuts the gateway down (AGENTS.md).
    child.stdin?.on('error', (err: Error) => {
      stderr = `${stderr}\nstdin error: ${err.message}`.trim();
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    });

    return {
      write(data: string): void {
        child.stdin?.write(data);
      },
      onLine(handler: (line: string) => void): () => void {
        lineHandlers.add(handler);
        return () => lineHandlers.delete(handler);
      },
      onExit(handler: (code: number | null, signal: string | null) => void): () => void {
        exitHandlers.add(handler);
        return () => exitHandlers.delete(handler);
      },
      kill(): void {
        if (exited) return;
        try {
          child.kill('SIGTERM');
        } catch {
          // Already gone.
        }
        // A python process stuck in a DBus call can ignore SIGTERM; escalate
        // so it cannot linger while a new helper is spawned.
        if (killTimer === undefined) {
          killTimer = setTimeout(() => {
            if (!exited) {
              try {
                child.kill('SIGKILL');
              } catch {
                // Already gone.
              }
            }
          }, 500);
          killTimer.unref?.();
        }
      },
      stderrTail(): string {
        return stderr;
      },
    };
  };
}

/**
 * Python server. Reads one JSON request per stdin line and answers on stdout,
 * so the same script serves a resident session (stdin stays open) and the
 * one-shot SSH fallback (stdin closes after one request).
 *
 * Single quotes are intentionally absent from this source: the one-shot path
 * embeds it in a shell single-quoted argument.
 */
export const PY_ATSPI_HELPER = `
import os, sys, json

HELPER_VERSION = 1

def _diagnostic(code):
    if code == "NO_DBUS":
        return "DBUS_SESSION_BUS_ADDRESS is not set and no at-spi-bus-launcher/dbus-daemon --session process was found; the AT-SPI bus is unreachable."
    if code == "PYATSPI_MISSING":
        return "python3 cannot import pyatspi; install python3-pyatspi (Debian/Ubuntu) or python3-atspi."
    if code == "DBUS_FAIL":
        return "The session bus was found but pyatspi.Registry.getDesktop(0) failed; make sure at-spi-bus-launcher and the accessibility service are running."
    return ""

def _dbus_env():
    d = os.environ.get("DBUS_SESSION_BUS_ADDRESS")
    if d:
        return d
    try:
        out = os.popen("ps aux").read()
    except Exception:
        return None
    for line in out.splitlines():
        if "at-spi-bus-launcher" in line or ("dbus-daemon" in line and "--session" in line):
            parts = line.split()
            if len(parts) < 2:
                continue
            pid = parts[1]
            try:
                data = open("/proc/" + pid + "/environ", "rb").read()
            except Exception:
                continue
            for part in data.split(b"\\0"):
                if part.startswith(b"DBUS_SESSION_BUS_ADDRESS="):
                    return part.split(b"=", 1)[1].decode()
    return None

def _setup():
    d = _dbus_env()
    if d is None:
        return (None, None, "NO_DBUS")
    os.environ["DBUS_SESSION_BUS_ADDRESS"] = d
    try:
        import pyatspi
    except Exception:
        return (None, None, "PYATSPI_MISSING")
    try:
        desktop = pyatspi.Registry.getDesktop(0)
    except Exception:
        return (None, None, "DBUS_FAIL")
    return (pyatspi, desktop, None)

def _send(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

def _apps(desktop):
    out = []
    try:
        n = desktop.get_child_count()
    except Exception:
        return out
    for i in range(n):
        try:
            out.append((i, desktop.get_child_at_index(i)))
        except Exception:
            continue
    return out

def _app_pid(app):
    try:
        v = app.get_process_id()
        if v is not None:
            return v
    except Exception:
        pass
    return None

def _app_name(app):
    try:
        return app.get_name() or ""
    except Exception:
        return ""

def _pick_app(apps, arg):
    if arg is None:
        return None
    want = str(arg)
    if want.isdigit():
        pid = int(want)
        for idx, app in apps:
            if _app_pid(app) == pid:
                return (idx, app)
        return None
    low = want.lower()
    for idx, app in apps:
        name = _app_name(app).lower()
        if name == low:
            return (idx, app)
    for idx, app in apps:
        name = _app_name(app).lower()
        if name and low in name:
            return (idx, app)
    return None

def _focused_app(apps, pyatspi):
    try:
        focused = pyatspi.Registry.getFocused()
    except Exception:
        return None
    if focused is None:
        return None
    cur = focused
    last = None
    for _ in range(64):
        p = None
        try:
            p = cur.parent
        except Exception:
            p = None
        if p is None:
            try:
                p = cur.get_parent()
            except Exception:
                p = None
        if p is None:
            break
        last = cur
        cur = p
    if last is None:
        return None
    fname = _app_name(last).lower()
    for idx, app in apps:
        if _app_name(app).lower() == fname:
            return (idx, app)
    return None

def _target(apps, arg, pyatspi):
    target = _pick_app(apps, arg)
    if target is None:
        target = _focused_app(apps, pyatspi)
    if target is None and len(apps) > 0:
        target = (apps[0][0], apps[0][1])
    return target

def _find_node(desktop, path):
    parts = path.split("/")[1:]
    cur = desktop
    for part in parts:
        try:
            cur = cur.get_child_at_index(int(part))
        except Exception:
            return None
        if cur is None:
            return None
    return cur

def _path_of(node):
    parts = []
    cur = node
    for _ in range(128):
        parent = None
        try:
            parent = cur.parent
        except Exception:
            parent = None
        if parent is None:
            break
        try:
            idx = parent.get_index_in_parent()
        except Exception:
            idx = None
        if idx is None:
            break
        parts.append(str(idx))
        cur = parent
    if not parts:
        return ""
    return "/" + "/".join(reversed(parts))

def _extents(obj, pyatspi):
    try:
        ext = obj.get_component().get_extents(pyatspi.XY_SCREEN)
    except Exception:
        return None
    if ext is None or len(ext) < 4:
        return None
    x, y, w, h = ext[0], ext[1], ext[2], ext[3]
    if w <= 0 or h <= 0:
        return None
    return {"x": int(x), "y": int(y), "width": int(w), "height": int(h)}

def _first_frame(app):
    try:
        n = app.get_child_count()
    except Exception:
        return None
    for i in range(n):
        try:
            c = app.get_child_at_index(i)
        except Exception:
            continue
        if c is None:
            continue
        try:
            if c.get_role_name() == "frame":
                return c
        except Exception:
            continue
    return None

def _window_meta(app, pyatspi):
    meta = {"title": "", "pid": _app_pid(app), "bounds": None}
    frame = _first_frame(app)
    node = frame if frame is not None else app
    try:
        meta["title"] = node.get_name() or ""
    except Exception:
        pass
    if not meta["title"]:
        meta["title"] = _app_name(app)
    meta["bounds"] = _extents(node, pyatspi)
    return meta

INTERACTIVE = set([
    "push button", "check box", "radio button", "combo box",
    "text entry", "list item", "tab", "page tab", "menu item",
    "slider", "spin button", "tree table cell",
    "scroll bar", "text", "password text",
])

def _is_interactive(obj, pyatspi):
    try:
        if obj.get_state().contains(pyatspi.STATE_FOCUSABLE):
            return True
    except Exception:
        pass
    try:
        acts = obj.get_actions()
        if acts is not None and acts.length > 0:
            return True
    except Exception:
        pass
    try:
        return obj.get_role_name() in INTERACTIVE
    except Exception:
        return False

def _element(obj, path, pyatspi):
    try:
        role = obj.get_role_name()
    except Exception:
        role = ""
    try:
        name = obj.get_name() or ""
    except Exception:
        name = ""
    try:
        desc = obj.get_description() or ""
    except Exception:
        desc = ""
    anames = []
    try:
        acts = obj.get_actions()
        for j in range(acts.length):
            try:
                anames.append(acts.get_name(j))
            except Exception:
                continue
    except Exception:
        pass
    ext = _extents(obj, pyatspi)
    if ext is None:
        return None
    try:
        enabled = obj.get_state().contains(pyatspi.STATE_ENABLED)
    except Exception:
        enabled = True
    return {
        "path": path,
        "role": role,
        "label": name,
        "description": desc,
        "actions": anames,
        "bounds": ext,
        "enabled": enabled,
    }

MAX_DEPTH = 12
MAX_ELEMENTS = 300
MAX_VISITS = 2000

def _walk(obj, depth, path, out, state, pyatspi):
    if state[1]:
        return
    if depth > MAX_DEPTH:
        return
    if state[0] >= MAX_VISITS:
        state[1] = True
        return
    try:
        n = obj.get_child_count()
    except Exception:
        n = 0
    for i in range(n):
        if state[1] or len(out) >= MAX_ELEMENTS:
            state[1] = True
            return
        try:
            child = obj.get_child_at_index(i)
        except Exception:
            continue
        if child is None:
            continue
        cpath = path + "/" + str(i)
        state[0] += 1
        try:
            if _is_interactive(child, pyatspi):
                el = _element(child, cpath, pyatspi)
                if el is not None:
                    out.append(el)
        except Exception:
            pass
        _walk(child, depth + 1, cpath, out, state, pyatspi)

def _op_state(pyatspi, desktop, args):
    apps = _apps(desktop)
    target = _target(apps, args.get("target"), pyatspi)
    if target is None:
        return {"ok": False, "error": "NO_APP"}
    idx, app = target
    out = []
    state = [1, False]
    _walk(app, 1, "/" + str(idx), out, state, pyatspi)
    return {
        "ok": True,
        "elements": out,
        "truncated": state[1],
        "window": _window_meta(app, pyatspi),
        "app": {"name": _app_name(app), "path": "/" + str(idx)},
    }

def _pick_action(role, actions, n):
    names = []
    for j in range(n):
        try:
            names.append(actions.get_name(j).lower())
        except Exception:
            continue
    if role == "check box":
        for name in names:
            if "toggle" in name:
                return name
        if "press" in names:
            return "press"
        return None
    for name in ("click", "press", "activate"):
        if name in names:
            return name
    return None

def _op_click(pyatspi, desktop, args):
    path = args.get("path")
    if not path:
        return {"ok": False, "error": "NO_PATH"}
    node = _find_node(desktop, path)
    if node is None:
        return {"ok": False, "error": "STALE"}
    try:
        actions = node.get_actions()
        n = actions.length
    except Exception:
        actions = None
        n = 0
    if actions is None or n <= 0:
        return {"ok": False, "error": "NO_ACTION"}
    try:
        role = node.get_role_name()
    except Exception:
        role = ""
    picked = _pick_action(role, actions, n)
    if picked is None:
        return {"ok": False, "error": "NO_ACTION"}
    try:
        done = False
        for j in range(n):
            if actions.get_name(j).lower() == picked:
                done = actions.do_action(j)
                break
        if done:
            return {"ok": True}
        return {"ok": False, "error": "DO_ACTION_FAILED"}
    except Exception:
        return {"ok": False, "error": "DO_ACTION_FAILED"}

def _op_type(pyatspi, desktop, args):
    path = args.get("path")
    text = args.get("text")
    if not path:
        return {"ok": False, "error": "NO_PATH"}
    if text is None:
        return {"ok": False, "error": "NO_TEXT"}
    node = _find_node(desktop, path)
    if node is None:
        return {"ok": False, "error": "STALE"}
    try:
        editable = node.get_editable_text()
    except Exception:
        return {"ok": False, "error": "NO_EDITABLE_TEXT"}
    try:
        editable.set_text_contents(text)
        return {"ok": True}
    except Exception:
        return {"ok": False, "error": "SET_TEXT_FAILED"}

def _op_scroll(pyatspi, desktop, args):
    path = args.get("path")
    if not path:
        return {"ok": False, "error": "NO_PATH"}
    direction = args.get("direction") or "down"
    try:
        amount = max(int(args.get("amount") or 1), 1)
    except Exception:
        amount = 1
    node = _find_node(desktop, path)
    if node is None:
        return {"ok": False, "error": "STALE"}
    try:
        role = node.get_role_name()
    except Exception:
        role = ""
    if role == "scroll bar":
        try:
            value = node.get_value()
            lo = value.get_minimum_value()
            hi = value.get_maximum_value()
            cur = value.get_current_value()
            step = (hi - lo) / 10.0
            if step < 1.0:
                step = 1.0
            if direction == "up" or direction == "left":
                new = cur - step * amount
            else:
                new = cur + step * amount
            if new < lo:
                new = lo
            if new > hi:
                new = hi
            value.set_current_value(new)
            return {"ok": True}
        except Exception:
            return {"ok": False, "error": "SCROLL_FAILED"}
    try:
        st = None
        for name in ("SCROLL_TYPE_ANY", "SCROLL_TYPE_ANYWHERE"):
            try:
                st = getattr(pyatspi, name)
                break
            except Exception:
                continue
        if st is None:
            return {"ok": False, "error": "NO_SCROLL_TYPE"}
        done = node.get_component().scroll_to(st)
        if done:
            return {"ok": True}
        return {"ok": False, "error": "SCROLL_FAILED"}
    except Exception:
        return {"ok": False, "error": "SCROLL_FAILED"}

def _find_focused(obj, depth, pyatspi):
    if depth > 40:
        return None
    try:
        if obj.get_state().contains(pyatspi.STATE_FOCUSED):
            return obj
    except Exception:
        pass
    try:
        n = obj.get_child_count()
    except Exception:
        n = 0
    for i in range(n):
        try:
            child = obj.get_child_at_index(i)
        except Exception:
            continue
        if child is None:
            continue
        found = _find_focused(child, depth + 1, pyatspi)
        if found is not None:
            return found
    return None

def _op_witness(pyatspi, desktop, args):
    data = {
        "focusedPath": "",
        "focusedName": "",
        "focusedRole": "",
        "focusedValue": "",
        "windowTitle": "",
    }
    node = None
    arg = args.get("target")
    if arg is not None:
        # Scope the witness to the leased app: a change in any other app
        # must never count as delivery to the target. No fallback to the
        # focused app here - an unresolved target has no witness.
        target = _pick_app(_apps(desktop), arg)
        if target is not None:
            node = _find_focused(target[1], 0, pyatspi)
    else:
        try:
            node = pyatspi.Registry.getFocused()
        except Exception:
            node = None
    if node is None:
        return {"ok": True, "witness": data}
    data["focusedPath"] = _path_of(node)
    try:
        data["focusedRole"] = node.get_role_name() or ""
    except Exception:
        pass
    try:
        data["focusedName"] = node.get_name() or ""
    except Exception:
        pass
    try:
        t = node.queryText()
        n = t.characterCount
        data["focusedValue"] = t.getText(0, min(n, 200)) or ""
    except Exception:
        pass
    cur = node
    for _ in range(128):
        parent = None
        try:
            parent = cur.parent
        except Exception:
            parent = None
        if parent is None:
            break
        try:
            if cur.get_role_name() == "frame":
                data["windowTitle"] = cur.get_name() or ""
                break
        except Exception:
            pass
        cur = parent
    return {"ok": True, "witness": data}

def _op_ping(pyatspi, desktop, args):
    return {
        "ok": True,
        "version": HELPER_VERSION,
        "ops": ["ping", "state", "click", "type", "scroll", "witness"],
    }

def _dispatch(pyatspi, desktop, req):
    op = req.get("op")
    args = req.get("args") or {}
    if op == "ping":
        return _op_ping(pyatspi, desktop, args)
    if op == "state":
        return _op_state(pyatspi, desktop, args)
    if op == "click":
        return _op_click(pyatspi, desktop, args)
    if op == "type":
        return _op_type(pyatspi, desktop, args)
    if op == "scroll":
        return _op_scroll(pyatspi, desktop, args)
    if op == "witness":
        return _op_witness(pyatspi, desktop, args)
    return {"ok": False, "error": "UNKNOWN_OP"}

def _main():
    pyatspi, desktop, err = _setup()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
        except Exception as e:
            _send({"id": None, "ok": False, "error": "BAD_REQUEST", "detail": str(e)})
            continue
        if err is not None:
            _send({"id": rid, "ok": False, "error": err, "diagnostic": _diagnostic(err)})
            continue
        try:
            resp = _dispatch(pyatspi, desktop, req)
        except Exception as e:
            resp = {"ok": False, "error": "HELPER_ERROR", "detail": str(e)}
        resp["id"] = rid
        _send(resp)

_main()
`.trim();
