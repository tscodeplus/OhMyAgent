// Desktop Bridge — verbatim port of desktop/src/desktop-bridge.ts (pure Node:
// ws + fs + child_process, zero Electron imports), plus a sidecar singleton
// that follows the gateway config: remote mode connects to
// <remoteUrl>/desktop/bridge, local mode stays disconnected (WebUI session
// registrations are then harmless no-ops, same as Electron local mode).

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import WebSocket from 'ws';

import { getGatewayConfig } from './config.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BridgeStatus = 'disconnected' | 'connecting' | 'connected';

interface ToolCallMessage {
  type: 'tool_call';
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

interface ToolResultMessage {
  type: 'tool_result';
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

interface ConfigMessage {
  type: 'config';
  allowedRoots: string[];
  deniedPatterns: string[];
}

/** Gateway asks the desktop to stop a running call (/stop in the chat). */
interface CancelMessage {
  type: 'cancel';
  id: string;
}

type GatewayMessage = ToolCallMessage | ConfigMessage | CancelMessage | { type: 'pong' };

/**
 * Facts about one finished shell call.
 *
 * The gateway — not this file — decides what the model reads, so a desktop run
 * and a local run produce the same text. Every field is optional on the wire so
 * an older gateway (which only reads `content`) keeps working.
 */
interface ShellFacts {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  /** Full output on disk when it exceeded the capture cap; paged by file_read. */
  spillPath?: string;
}

type DesktopMessage =
  | { type: 'register'; sessionId: string; capabilities: string[] }
  | { type: 'unregister'; sessionId: string }
  | ToolResultMessage
  | { type: 'ping' };

// ---------------------------------------------------------------------------
// Tool executors
// ---------------------------------------------------------------------------

const MAX_FILE_SIZE = 100_000;
const SHELL_TIMEOUT_MS = 60_000;
const SHELL_MAX_BUFFER = 10 * 1024 * 1024;

/** Check whether a resolved path is within one of the allowed roots. */
function isPathAllowed(target: string, allowedRoots: string[]): boolean {
  if (!allowedRoots.length) return true; // no restriction
  const normalized = path.resolve(target);
  return allowedRoots.some((root) => {
    const normalizedRoot = path.resolve(root);
    return normalized.startsWith(normalizedRoot + path.sep) || normalized === normalizedRoot;
  });
}

/** Check whether a resolved path matches any denied pattern (glob-style prefix). */
function isPathDenied(target: string, deniedPatterns: string[]): boolean {
  if (!deniedPatterns.length) return false;
  const basename = path.basename(target);
  const ext = path.extname(basename);
  return deniedPatterns.some((p) => {
    if (p.startsWith('*.')) return ext === p.slice(1); // *.pem, *.env
    if (p.endsWith('*')) return basename.startsWith(p.slice(0, -1)); // secret-*
    return basename === p;
  });
}

/**
 * Read a file, optionally one page at a time.
 *
 * `offset`/`limit` are line numbers, matching the gateway's `file_read` so a
 * spilled shell output can be walked the same way from either machine. Without
 * this, the path a desktop overflow hands back would only ever yield its first
 * 100k characters.
 */
export function readFilePage(filePath: string, args: Record<string, unknown> = {}): string {
  return executeFileRead(filePath, args);
}

function executeFileRead(filePath: string, args: Record<string, unknown> = {}): string {
  const resolved = path.resolve(filePath);
  const content = fs.readFileSync(resolved, 'utf-8');

  const rawOffset = Number(args.offset);
  const rawLimit = Number(args.limit);
  const paged = Number.isFinite(rawOffset) || Number.isFinite(rawLimit);
  if (!paged) {
    if (content.length > MAX_FILE_SIZE) {
      return (
        content.slice(0, MAX_FILE_SIZE) +
        `\n\n... (${content.length - MAX_FILE_SIZE} more characters)`
      );
    }
    return content;
  }

  const lines = content.split('\n');
  const start = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 1;
  const take = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : lines.length;
  const page = lines.slice(start - 1, start - 1 + take);
  if (page.length === 0) {
    return `[offset ${start} is past the end of this file (${lines.length} lines)]`;
  }
  const end = start + page.length - 1;
  const body = page.join('\n');
  return end < lines.length
    ? `${body}\n\n[lines ${start}-${end} of ${lines.length}; continue with offset=${end + 1}]`
    : body;
}

function executeFileWrite(filePath: string, args: Record<string, unknown>): string {
  const resolved = path.resolve(filePath);
  const content = String(args.content ?? '');
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(resolved, content, 'utf-8');
  return `Successfully wrote ${Buffer.byteLength(content, 'utf-8')} bytes to ${resolved}`;
}

/**
 * Timeout for one forwarded shell call.
 *
 * The gateway sends the *resolved* value as `timeout_ms` (it owns the clamp and
 * the ceiling in `src/tools/builtins/shell/timeout.ts`, which this tree cannot
 * import — it builds from its own rootDir). Reading `timeoutMs` here was a dead
 * key nobody sent, so every desktop command silently used the 60s default no
 * matter what the model asked for.
 */
export function resolveShellTimeoutMs(args: Record<string, unknown>): number {
  const requested = Number(args.timeout_ms ?? args.timeoutMs);
  return Number.isFinite(requested) && requested > 0 ? requested : SHELL_TIMEOUT_MS;
}

/** Sentinel the gateway turns into its own "no output" wording. */
export const NO_OUTPUT = '(command completed with no output)';

/** Characters kept in memory before an output spills to disk. */
const CAPTURE_CAP = SHELL_MAX_BUFFER;

/** Preview window on each side when the output spilled. */
const PREVIEW_HEAD = 200_000;
const PREVIEW_TAIL = 20_000;

/** Delay between SIGTERM and SIGKILL when a call is ended. */
const KILL_GRACE_MS = 5_000;

/**
 * Kill the child *and its grandchildren*.
 *
 * Mirrors `src/tools/builtins/shell-tool.ts` (which this tree cannot import —
 * it builds from its own rootDir), including the reason for each branch:
 * `detached` on POSIX puts the child in its own group so `kill(-pid)` reaches
 * grandchildren; on Windows `shell: true` makes cmd.exe the parent, so killing
 * it orphans the real command and `taskkill /T` (which walks the tree) has to
 * run first. Keep the two in sync.
 */
function killTree(
  child: { pid?: number; kill: (sig?: NodeJS.Signals) => boolean },
  sig: NodeJS.Signals,
): void {
  if (process.platform === 'win32') {
    if (child.pid) {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        // taskkill unavailable — fall back to the child itself.
      }
    }
    try {
      child.kill(sig);
    } catch {
      // Already gone.
    }
    return;
  }
  try {
    if (child.pid) process.kill(-child.pid, sig);
  } catch {
    child.kill(sig);
  }
}

/** Append-only capture that spills to a temp file once it exceeds the cap. */
class OutputCapture {
  private head: string[] = [];
  private headChars = 0;
  private tail = '';
  private total = 0;
  private fd: number | null = null;
  private spillPath: string | undefined;

  constructor(private readonly label: string) {}

  push(chunk: string): void {
    this.total += chunk.length;
    if (this.fd !== null) {
      fs.writeSync(this.fd, chunk);
      this.tail = (this.tail + chunk).slice(-PREVIEW_TAIL);
      return;
    }
    this.head.push(chunk);
    this.headChars += chunk.length;
    if (this.headChars > CAPTURE_CAP) this.startSpill();
  }

  private startSpill(): void {
    try {
      this.spillPath = path.join(os.tmpdir(), `oma-shell-${Date.now()}-${process.pid}.log`);
      this.fd = fs.openSync(this.spillPath, 'w');
      for (const chunk of this.head) fs.writeSync(this.fd, chunk);
      this.tail = this.head.join('').slice(-PREVIEW_TAIL);
      this.head = [];
    } catch {
      // No temp file: keep buffering in memory rather than losing output.
      this.spillPath = undefined;
      this.fd = null;
    }
  }

  /** Total characters seen, spilled or not. */
  get length(): number {
    return this.total;
  }

  finish(): { content: string; truncated: boolean; spillPath?: string } {
    if (this.fd !== null) {
      const fd = this.fd;
      this.fd = null;
      try {
        fs.closeSync(fd);
      } catch {
        // Nothing to salvage here.
      }
      // The head was streamed straight to the file, so re-read only what the
      // preview needs — no second full copy in memory.
      let preview = '';
      try {
        const buffer = Buffer.alloc(PREVIEW_HEAD);
        const readFd = fs.openSync(this.spillPath!, 'r');
        try {
          const bytesRead = fs.readSync(readFd, buffer, 0, PREVIEW_HEAD, 0);
          preview = buffer.subarray(0, bytesRead).toString('utf-8');
        } finally {
          fs.closeSync(readFd);
        }
      } catch {
        preview = '';
      }
      const omitted = Math.max(this.total - preview.length - this.tail.length, 0);
      return {
        content: `${preview}\n\n[... ${omitted} characters omitted in the middle ...]\n\n${this.tail}`,
        truncated: true,
        spillPath: this.spillPath,
      };
    }
    const text = this.head.join('') || NO_OUTPUT;
    return { content: text, truncated: false };
  }
}

/**
 * Run one shell command, returning facts rather than a model-facing result.
 *
 * `execSync` blocked the whole sidecar (ping starved, `/stop` impossible) and
 * ignored `timeout_ms`. This is the async replacement: it can be cancelled, it
 * reports how the process died, and it does not hold the event loop.
 */
export function runShell(
  args: Record<string, unknown>,
  options: { signal?: AbortSignal } = {},
): Promise<{ content: string; truncated: boolean; spillPath?: string } & ShellFacts> {
  const command = String(args.command ?? '');
  const timeoutMs = resolveShellTimeoutMs(args);

  return new Promise((resolve) => {
    const stdout = new OutputCapture('stdout');
    const stderr = new OutputCapture('stderr');
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let settleTimer: NodeJS.Timeout | undefined;

    const child = spawn(command, {
      shell: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (settleTimer) clearTimeout(settleTimer);
      options.signal?.removeEventListener('abort', onAbort);

      const out = stdout.finish();
      const err = stderr.finish();
      const combined = [err.content === NO_OUTPUT ? '' : err.content, out.content]
        .filter(Boolean)
        .join('\n');
      resolve({
        content: combined || NO_OUTPUT,
        truncated: out.truncated || err.truncated,
        spillPath: out.spillPath ?? err.spillPath,
        exitCode,
        signal,
        timedOut,
        cancelled,
      });
    };

    const escalate = (): void => {
      if (killTimer) return;
      killTimer = setTimeout(() => killTree(child, 'SIGKILL'), KILL_GRACE_MS);
      // 'close' never fires if a grandchild still holds the pipes; settle anyway.
      settleTimer = setTimeout(() => finish(null, 'SIGKILL'), KILL_GRACE_MS + 1_000);
    };

    const onAbort = (): void => {
      cancelled = true;
      killTree(child, 'SIGTERM');
      escalate();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      escalate();
    }, timeoutMs);

    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: string) => stderr.push(chunk));

    child.on('error', (err: Error) => {
      stdout.push(err.message);
      finish(null, null);
    });

    child.on('close', (code, signal) => finish(code, signal));
  });
}

function executeTool(
  tool: string,
  args: Record<string, unknown>,
): { ok: true; data: string } | { ok: false; error: string } {
  try {
    const filePath = (args.path ?? args.filePath ?? '') as string;
    let data: string;
    switch (tool) {
      case 'file_read':
        data = executeFileRead(filePath, args);
        break;
      case 'file_write':
        data = executeFileWrite(filePath, args);
        break;
      case 'shell':
        // Shell goes through the async runner (see DesktopBridge.handleMessage);
        // reaching here means the call path bypassed it.
        data = '';
        break;
      default:
        return { ok: false, error: `Unknown tool: ${tool}` };
    }
    return { ok: true, data };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    const msg = e?.stderr || e?.message || String(err);
    return { ok: false, error: msg.trim() };
  }
}

// ---------------------------------------------------------------------------
// DesktopBridge (verbatim from desktop/src/desktop-bridge.ts, with a
// setTarget() added so the singleton can follow gateway config changes)
// ---------------------------------------------------------------------------

export class DesktopBridge {
  private ws: WebSocket | null = null;
  private status: BridgeStatus = 'disconnected';
  private sessions = new Set<string>();
  private allowedRoots: string[] = [];
  private deniedPatterns: string[] = [];
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly maxReconnectAttempts = 5;
  private gatewayUrl = '';
  private token = '';

  /** Abort hooks for running shell calls, keyed by gateway call id. */
  private readonly inFlight = new Map<string, () => void>();
  /** Calls waiting for a free slot (see `maxConcurrent`). */
  private queue: Array<{ id: string; start: () => void }> = [];
  private active = 0;
  /**
   * A desktop is somebody's actual machine. Two concurrent commands is enough
   * for a turn that runs a couple in parallel, and bounded enough that a burst
   * cannot make the whole desktop unresponsive. Everything else queues.
   */
  private readonly maxConcurrent = 2;

  constructor(options: { gatewayUrl: string; token: string; logger?: Console }) {
    this.gatewayUrl = options.gatewayUrl;
    this.token = options.token;
  }

  /** Change the target gateway (config switched) — restarts the connection. */
  setTarget(gatewayUrl: string, token: string): void {
    const changed = gatewayUrl !== this.gatewayUrl || token !== this.token;
    this.gatewayUrl = gatewayUrl;
    this.token = token;
    if (changed) {
      this.stop();
      if (gatewayUrl) void this.start();
    }
  }

  getStatus(): BridgeStatus {
    return this.status;
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  /** Connect to the gateway and register all known sessions. */
  async start(): Promise<void> {
    if (this.status === 'connecting' || this.status === 'connected') return;
    this.connect();
  }

  /** Register a session so tool calls for it are forwarded here. */
  registerSession(sessionId: string): void {
    this.sessions.add(sessionId);
    if (this.status === 'connected' && this.ws) {
      this.send({
        type: 'register',
        sessionId,
        capabilities: ['file_read', 'file_write', 'shell'],
      });
    }
  }

  /** Unregister a session (e.g. chat closed). */
  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    if (this.status === 'connected' && this.ws) {
      this.send({ type: 'unregister', sessionId });
    }
  }

  /** Disconnect and clean up. */
  stop(): void {
    this.cancelAll();
    this.clearTimers();
    if (this.ws) {
      // Unregister all sessions before closing
      for (const sid of this.sessions) {
        try {
          this.send({ type: 'unregister', sessionId: sid });
        } catch {
          /* ignore */
        }
      }
      try {
        this.ws.close(1000);
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.status = 'disconnected';
    this.reconnectAttempts = 0;
  }

  // -- Internal --------------------------------------------------------------

  private connect(): void {
    if (!this.gatewayUrl) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      console.warn('[DesktopBridge] Max reconnect attempts reached, giving up');
      this.status = 'disconnected';
      return;
    }

    this.status = 'connecting';
    console.info(
      `[DesktopBridge] Connecting to ${this.gatewayUrl} (attempt ${this.reconnectAttempts + 1}/${this.maxReconnectAttempts})`,
    );

    const ws = new WebSocket(this.gatewayUrl, {
      headers: { Authorization: `Bearer ${this.token}` },
    });

    ws.on('open', () => {
      console.info('[DesktopBridge] WebSocket connected');
      this.status = 'connected';
      this.reconnectAttempts = 0;
      this.ws = ws;

      // Register all known sessions
      for (const sid of this.sessions) {
        this.send({
          type: 'register',
          sessionId: sid,
          capabilities: ['file_read', 'file_write', 'shell'],
        });
      }

      // Start heartbeat
      this.startPing();
    });

    ws.on('message', (raw) => {
      let msg: GatewayMessage;
      try {
        msg = JSON.parse(raw.toString()) as GatewayMessage;
      } catch {
        console.warn('[DesktopBridge] Invalid JSON message received');
        return;
      }
      this.handleMessage(msg);
    });

    ws.on('close', (code, reason) => {
      console.warn(`[DesktopBridge] WebSocket closed: ${code} ${reason?.toString() ?? ''}`);
      this.ws = null;
      this.status = 'disconnected';
      // Nobody is listening for the results any more, and a command that
      // outlives the connection would keep the desktop busy for nothing.
      this.cancelAll();
      this.clearTimers();
      this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      console.error(`[DesktopBridge] WebSocket error: ${err.message}`);
      // 'close' will fire after 'error'
    });
  }

  private handleMessage(msg: GatewayMessage): void {
    switch (msg.type) {
      case 'tool_call': {
        // Check path safety before executing
        const filePath = (msg.args.path ?? msg.args.filePath ?? '') as string;
        if (filePath) {
          const resolved = path.resolve(filePath);
          if (!isPathAllowed(resolved, this.allowedRoots)) {
            this.sendResult(msg.id, {
              ok: false,
              error: `Access denied: '${filePath}' is outside allowed roots`,
            });
            return;
          }
          if (isPathDenied(resolved, this.deniedPatterns)) {
            this.sendResult(msg.id, {
              ok: false,
              error: `Access denied: '${path.basename(filePath)}' matches denied pattern`,
            });
            return;
          }
        }

        // Shell runs async so the sidecar keeps answering (ping, other calls,
        // /stop); file tools stay synchronous — they are fast by nature.
        if (msg.tool === 'shell') {
          this.scheduleShell(msg.id, msg.args);
          return;
        }

        const result = executeTool(msg.tool, msg.args);
        this.sendResult(msg.id, result);
        break;
      }
      case 'cancel': {
        // Running: abort it. Queued: drop it and answer immediately — the
        // gateway already gave up on this call.
        const abort = this.inFlight.get(msg.id);
        if (abort) {
          abort();
          break;
        }
        const queuedAt = this.queue.findIndex((item) => item.id === msg.id);
        if (queuedAt >= 0) {
          this.queue.splice(queuedAt, 1);
          this.sendShellResult(msg.id, {
            content: NO_OUTPUT,
            truncated: false,
            exitCode: null,
            signal: null,
            timedOut: false,
            cancelled: true,
          });
        }
        break;
      }
      case 'config': {
        this.allowedRoots = msg.allowedRoots ?? [];
        this.deniedPatterns = msg.deniedPatterns ?? [];
        console.info(
          `[DesktopBridge] Config updated: ${this.allowedRoots.length} allowed roots, ${this.deniedPatterns.length} denied patterns`,
        );
        break;
      }
      case 'pong': {
        // Heartbeat reply — nothing to do
        break;
      }
    }
  }

  // -- Shell scheduling ------------------------------------------------------

  /** Queue a shell call, honouring `maxConcurrent`. */
  private scheduleShell(id: string, args: Record<string, unknown>): void {
    const controller = new AbortController();
    const start = (): void => {
      this.inFlight.set(id, () => controller.abort());
      void runShell(args, { signal: controller.signal })
        .then((result) => this.sendShellResult(id, result))
        .catch((err: Error) => {
          this.sendResult(id, { ok: false, error: err.message });
        })
        .finally(() => {
          this.inFlight.delete(id);
          this.active--;
          this.drainQueue();
        });
    };
    this.queue.push({ id, start });
    this.drainQueue();
  }

  private drainQueue(): void {
    while (this.active < this.maxConcurrent) {
      const next = this.queue.shift();
      if (!next) return;
      this.active++;
      next.start();
    }
  }

  /** Kill everything in flight (connection drop, app quit). */
  private cancelAll(): void {
    for (const abort of this.inFlight.values()) abort();
    this.inFlight.clear();
    this.queue = [];
  }

  /**
   * Reply with the text *and* the facts.
   *
   * `ok` stays "the command succeeded" so an older gateway (which treats
   * `ok:false` as a raw error and ignores the facts) keeps behaving exactly as
   * before; the structured fields are what lets a current gateway word the
   * result the same way it words a local one.
   */
  private sendShellResult(id: string, result: Awaited<ReturnType<typeof runShell>>): void {
    const ok = !result.cancelled && !result.timedOut && result.exitCode === 0;
    const data: Record<string, unknown> = {
      content: result.content,
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      truncated: result.truncated,
    };
    if (result.spillPath) data.spillPath = result.spillPath;
    this.send({
      type: 'tool_result',
      id,
      ok,
      data,
      error: ok
        ? undefined
        : result.cancelled
          ? 'cancelled'
          : result.timedOut
            ? 'timed out'
            : `exit code ${result.exitCode ?? 'null'}`,
    });
  }

  private send(msg: DesktopMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(msg));
  }

  private sendResult(id: string, result: { ok: boolean; data?: string; error?: string }): void {
    const msg: ToolResultMessage = {
      type: 'tool_result',
      id,
      ok: result.ok,
      data: result.ok ? { content: result.data } : undefined,
      error: result.ok ? undefined : result.error,
    };
    this.send(msg);
  }

  private startPing(): void {
    this.pingTimer = setInterval(() => {
      this.send({ type: 'ping' });
    }, 30_000);
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.reconnectAttempts++;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      console.error('[DesktopBridge] Max reconnect attempts reached');
      this.status = 'disconnected';
      return;
    }
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30_000);
    console.warn(
      `[DesktopBridge] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts + 1}/${this.maxReconnectAttempts})`,
    );
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}

// ---------------------------------------------------------------------------
// Sidecar singleton — follows the gateway config
// ---------------------------------------------------------------------------

let bridge: DesktopBridge | null = null;
let bridgeTarget: { gatewayUrl: string; token: string } | null = null;

export function ensureBridge(): DesktopBridge {
  if (!bridge) {
    bridge = new DesktopBridge({ gatewayUrl: '', token: '' });
  }
  return bridge;
}

/** Re-read the gateway config; connect for remote mode, disconnect otherwise. */
export function syncBridgeFromConfig(): void {
  const cfg = getGatewayConfig();
  if (cfg.mode === 'remote' && cfg.remoteUrl) {
    const wsUrl = cfg.remoteUrl.replace(/^http/i, 'ws').replace(/\/$/, '') + '/desktop/bridge';
    if (
      bridgeTarget &&
      bridgeTarget.gatewayUrl === wsUrl &&
      bridgeTarget.token === cfg.remoteToken
    ) {
      return; // already targeted
    }
    const b = ensureBridge();
    b.setTarget(wsUrl, cfg.remoteToken);
    bridgeTarget = { gatewayUrl: wsUrl, token: cfg.remoteToken };
  } else {
    if (bridge) bridge.stop();
    bridgeTarget = null;
  }
}

export function registerSession(sessionId: string): void {
  if (bridge) bridge.registerSession(sessionId);
}

export function unregisterSession(sessionId: string): void {
  if (bridge) bridge.unregisterSession(sessionId);
}

export function getBridgeStatus(): { connected: boolean; sessions: number } {
  return {
    connected: bridge ? bridge.getStatus() === 'connected' : false,
    sessions: bridge ? bridge.sessionCount() : 0,
  };
}
