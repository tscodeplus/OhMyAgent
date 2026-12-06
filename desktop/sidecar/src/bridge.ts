// Desktop Bridge — verbatim port of desktop/src/desktop-bridge.ts (pure Node:
// ws + fs + child_process, zero Electron imports), plus a sidecar singleton
// that follows the gateway config: remote mode connects to
// <remoteUrl>/desktop/bridge, local mode stays disconnected (WebUI session
// registrations are then harmless no-ops, same as Electron local mode).

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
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

type GatewayMessage = ToolCallMessage | ConfigMessage | { type: 'pong' };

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

function executeFileRead(filePath: string): string {
  const resolved = path.resolve(filePath);
  const content = fs.readFileSync(resolved, 'utf-8');
  if (content.length > MAX_FILE_SIZE) {
    return content.slice(0, MAX_FILE_SIZE) + `\n\n... (${content.length - MAX_FILE_SIZE} more characters)`;
  }
  return content;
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

export function executeShell(args: Record<string, unknown>): string {
  const command = String(args.command ?? '');
  const timeout = resolveShellTimeoutMs(args);
  const result = execSync(command, {
    timeout,
    maxBuffer: SHELL_MAX_BUFFER,
    encoding: 'utf-8',
  });
  return result || '(command completed with no output)';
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
        data = executeFileRead(filePath);
        break;
      case 'file_write':
        data = executeFileWrite(filePath, args);
        break;
      case 'shell':
        data = executeShell(args);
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
      this.send({ type: 'register', sessionId, capabilities: ['file_read', 'file_write', 'shell'] });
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
        this.send({ type: 'register', sessionId: sid, capabilities: ['file_read', 'file_write', 'shell'] });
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
            this.sendResult(msg.id, { ok: false, error: `Access denied: '${filePath}' is outside allowed roots` });
            return;
          }
          if (isPathDenied(resolved, this.deniedPatterns)) {
            this.sendResult(msg.id, { ok: false, error: `Access denied: '${path.basename(filePath)}' matches denied pattern` });
            return;
          }
        }

        const result = executeTool(msg.tool, msg.args);
        this.sendResult(msg.id, result);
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
    console.warn(`[DesktopBridge] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts + 1}/${this.maxReconnectAttempts})`);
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
    if (bridgeTarget && bridgeTarget.gatewayUrl === wsUrl && bridgeTarget.token === cfg.remoteToken) {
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
