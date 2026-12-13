// ---------------------------------------------------------------------------
// DesktopBridgeRegistry — manages WebSocket connections from desktop bridges.
//
// One Electron desktop app opens one WebSocket and registers one or more
// user sessions.  The registry maps sessions → connections so that tool calls
// can be forwarded to the correct desktop machine.
// ---------------------------------------------------------------------------

import type { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { errorMessage } from '../shared/errors.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ToolCallRequest {
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface ToolCallResult {
  ok: boolean;
  data?: unknown;
  error?: string;
}

interface PendingCall {
  resolve: (value: ToolCallResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Which connection answered this call — cleanup is per connection. */
  connectionId: string;
  /** Detach the abort listener once the call settles. */
  detach?: () => void;
}

/**
 * The call was cancelled before the desktop answered (`/stop`).
 *
 * Distinct from a timeout: the tool layer words the two differently, and only
 * one of them means "a process may still be running on the user's machine"
 * (it is not — the desktop kills it on the cancel frame).
 */
export class BridgeCallCancelledError extends Error {
  constructor(callId: string) {
    super(`Tool call ${callId} was cancelled`);
    this.name = 'BridgeCallCancelledError';
  }
}

interface BridgeConnection {
  ws: WebSocket;
  connectedAt: number;
}

// ---------------------------------------------------------------------------
// DesktopBridgeRegistry
// ---------------------------------------------------------------------------

const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

const log = pino({ name: 'desktop-bridge-registry', level: process.env.LOG_LEVEL ?? 'info' });

export class DesktopBridgeRegistry {
  /** connectionId → BridgeConnection */
  private connections = new Map<string, BridgeConnection>();

  /** sessionId → connectionId */
  private sessionMap = new Map<string, string>();

  /** callId → PendingCall */
  private pendingCalls = new Map<string, PendingCall>();

  /** Tool timeout in milliseconds. */
  private toolTimeoutMs: number;

  constructor(options?: { toolTimeoutMs?: number }) {
    this.toolTimeoutMs = options?.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────

  /**
   * Register a new WebSocket connection.
   * Returns a connection ID that the caller should use for bindSession.
   */
  register(ws: WebSocket): string {
    const connectionId = randomUUID();
    this.connections.set(connectionId, { ws, connectedAt: Date.now() });

    ws.on('message', (raw) => {
      this.handleMessage(connectionId, raw);
    });

    ws.on('close', () => {
      this.unregister(connectionId);
    });

    ws.on('error', () => {
      // 'close' will fire after 'error' — cleanup happens there
    });

    return connectionId;
  }

  /** Remove a connection and clean up all its sessions + pending calls. */
  unregister(connectionId: string): void {
    this.connections.delete(connectionId);

    // Remove all session → connection mappings for this connection
    for (const [sid, cid] of this.sessionMap.entries()) {
      if (cid === connectionId) {
        this.sessionMap.delete(sid);
      }
    }

    // Reject only the calls this connection owed an answer for: with two
    // desktops connected, dropping one used to fail the other one's calls too.
    for (const [callId, pending] of this.pendingCalls.entries()) {
      if (pending.connectionId !== connectionId) continue;
      clearTimeout(pending.timer);
      pending.detach?.();
      pending.reject(new Error('Desktop bridge disconnected'));
      this.pendingCalls.delete(callId);
    }
  }

  /** Return the number of active connections. */
  get connectionCount(): number {
    return this.connections.size;
  }

  // ── Session binding ───────────────────────────────────────────────────────

  /** Associate a session with a bridge connection. */
  bindSession(connectionId: string, sessionId: string): void {
    if (!this.connections.has(connectionId)) {
      throw new Error(`Connection ${connectionId} not found`);
    }
    // If the session was previously bound to another connection, clean up
    const oldConnectionId = this.sessionMap.get(sessionId);
    if (oldConnectionId && oldConnectionId !== connectionId) {
      // The old connection is probably stale — just overwrite
    }
    this.sessionMap.set(sessionId, connectionId);
  }

  /** Remove a session binding. */
  unbindSession(sessionId: string): void {
    this.sessionMap.delete(sessionId);
  }

  /** Check whether a session has an active desktop bridge. */
  hasBridge(sessionId: string): boolean {
    const connectionId = this.sessionMap.get(sessionId);
    if (!connectionId) return false;
    return this.connections.has(connectionId);
  }

  // ── Tool call forwarding ──────────────────────────────────────────────────

  /**
   * Forward a tool call to the desktop bridge for the given session.
   * Returns a Promise that resolves when the desktop replies.
   */
  callTool(
    sessionId: string,
    tool: string,
    args: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    const connectionId = this.sessionMap.get(sessionId);
    if (!connectionId) {
      return Promise.reject(new Error(`No desktop bridge registered for session ${sessionId}`));
    }

    const conn = this.connections.get(connectionId);
    if (!conn) {
      // Session map is stale — clean up
      this.sessionMap.delete(sessionId);
      return Promise.reject(new Error(`Desktop bridge connection ${connectionId} is gone`));
    }

    const callId = randomUUID();
    const effectiveTimeout = timeoutMs ?? this.toolTimeoutMs;

    return new Promise<ToolCallResult>((resolve, reject) => {
      // Settle once, whichever happens first: the desktop answers, the timer
      // expires, or the turn is stopped.
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        this.pendingCalls.delete(callId);
        clearTimeout(timer);
        pending?.detach?.();
        fn();
      };

      const timer = setTimeout(() => {
        settle(() =>
          reject(new Error(`Tool call ${callId} timed out after ${effectiveTimeout}ms`)),
        );
      }, effectiveTimeout);

      const pending: PendingCall = { resolve, reject, timer, connectionId };

      // `/stop` must reach the desktop: otherwise the command keeps running on
      // the user's machine while the gateway has already moved on.
      if (signal) {
        const onAbort = (): void => {
          try {
            conn.ws.send(JSON.stringify({ type: 'cancel', id: callId }));
          } catch {
            // Connection already gone; the close handler cleans up.
          }
          settle(() => reject(new BridgeCallCancelledError(callId)));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        pending.detach = () => signal.removeEventListener('abort', onAbort);
      }

      this.pendingCalls.set(callId, pending);

      try {
        conn.ws.send(
          JSON.stringify({
            type: 'tool_call',
            id: callId,
            tool,
            args,
          }),
        );
      } catch (err) {
        settle(() => reject(new Error(`Failed to send tool call: ${errorMessage(err)}`)));
      }
    });
  }

  // ── Message handling ──────────────────────────────────────────────────────

  private handleMessage(connectionId: string, raw: WebSocket.RawData): void {
    // RawData is Buffer | ArrayBuffer | Buffer[], and `raw.toString()` on the
    // array case is Array.prototype.toString — the comma-joined buffers, which
    // is not JSON and not something a log line can be read from either.
    const text = rawDataText(raw);
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text);
    } catch {
      log.debug({ raw: text.slice(0, 200) }, 'DesktopBridge: dropping malformed message');
      return;
    }

    switch (msg.type) {
      case 'register': {
        const sessionId = msg.sessionId as string | undefined;
        if (sessionId) {
          this.bindSession(connectionId, sessionId);
          // Send back the tool route config (allowedRoots etc.)
          // This is populated by the agent-factory context injection
        }
        break;
      }

      case 'unregister': {
        const sessionId = msg.sessionId as string | undefined;
        if (sessionId) {
          this.unbindSession(sessionId);
        }
        break;
      }

      case 'tool_result': {
        const callId = msg.id as string | undefined;
        if (!callId) break;
        const pending = this.pendingCalls.get(callId);
        if (!pending) break; // already timed out or resolved

        clearTimeout(pending.timer);
        pending.detach?.();
        this.pendingCalls.delete(callId);

        const result: ToolCallResult = {
          ok: msg.ok === true,
          data: msg.data,
          error: msg.error as string | undefined,
        };
        pending.resolve(result);
        break;
      }

      case 'ping': {
        // Reply with pong to keep the connection alive
        const conn = this.connections.get(connectionId);
        if (conn && conn.ws.readyState === 1) {
          // WebSocket.OPEN = 1
          try {
            conn.ws.send(JSON.stringify({ type: 'pong' }));
          } catch {
            log.debug('DesktopBridge: ping/pong send failed (best effort)');
          }
        }
        break;
      }

      default:
        // Unknown message type — ignore
        break;
    }
  }

  /**
   * Send arbitrary JSON to a specific connection.
   */
  sendTo(connectionId: string, msg: Record<string, unknown>): void {
    const conn = this.connections.get(connectionId);
    if (conn && conn.ws.readyState === 1) {
      conn.ws.send(JSON.stringify(msg));
    }
  }
}

/**
 * A WebSocket frame as text. `Buffer[]` is the case `String()` gets wrong: it
 * joins the chunks with commas instead of concatenating them.
 */
function rawDataText(raw: WebSocket.RawData): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  return raw.toString('utf8');
}
