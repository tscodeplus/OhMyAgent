/**
 * HTTP server for the Windows Computer Use helper.
 *
 * It must run inside the logged-in user's interactive session (Session 1).
 * The helper owns one resident PowerShell UIA server and exposes only the
 * fixed UIA command vocabulary — never a shell. A bearer token is mandatory.
 *
 * Protocol:
 *   GET  /health        -> { ok, service, version, pid, user, sessionName, sessionId, interactive }
 *   POST /v1/request    -> { cmd, payload? } => { ok, result? , error? }
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { Logger } from 'pino';
import type { UiaRequester } from '../win-uia/uia-client.js';

export const WINDOWS_HELPER_SERVICE = 'ohmyagent-cua-helper';

/** Commands exposed to the network. `quit` is deliberately absent. */
export const WINDOWS_HELPER_COMMANDS = new Set([
  'ping',
  'get-app-state',
  'click-element',
  'type-text',
  'press-key',
  'scroll',
  'screenshot',
  'get-foreground',
  'list-apps',
  'launch-app',
  'focus-app',
  'close-app',
  'click-point',
  'double-click',
  'drag',
  'restore-foreground',
]);

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const MAX_COMMAND_TIMEOUT_MS = 120_000;

export interface WindowsHelperServerOptions {
  client: UiaRequester;
  token: string;
  host?: string;
  port?: number;
  version?: string;
  logger?: Logger;
}

export interface WindowsHelperAddress {
  host: string;
  port: number;
}

export interface WindowsHelperServer {
  server: Server;
  start(): Promise<WindowsHelperAddress>;
  stop(): Promise<void>;
}

export function createWindowsHelperServer(
  options: WindowsHelperServerOptions,
): WindowsHelperServer {
  const token = options.token.trim();
  if (!token) throw new Error('Windows CUA helper requires a non-empty token');

  const logger = options.logger;
  const version = options.version ?? '1';
  let detectedSession: { value: number | null } | undefined;
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8765;

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err: unknown) => {
      logger?.error({ err }, 'Windows CUA helper request failed');
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: 'Internal error' } });
      } else {
        res.end();
      }
    });
  });
  server.requestTimeout = MAX_COMMAND_TIMEOUT_MS + 10_000;
  server.headersTimeout = 30_000;

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    if (url.pathname !== '/health' && url.pathname !== '/v1/request') {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    }
    if (!isAuthorized(req.headers.authorization, token)) {
      sendJson(res, 401, { ok: false, error: { code: 'AUTH_FAILED', message: 'Unauthorized' } });
      return;
    }

    if (url.pathname === '/health') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: { code: 'METHOD', message: 'Use GET' } });
        return;
      }
      const sessionName = process.env.SESSIONNAME ?? null;
      detectedSession ??= { value: detectSessionId() };
      const sessionId = detectedSession.value;
      sendJson(res, 200, {
        ok: true,
        service: WINDOWS_HELPER_SERVICE,
        version,
        pid: process.pid,
        user: process.env.USERNAME ?? null,
        sessionName,
        sessionId,
        interactive: sessionId !== null ? sessionId > 0 : sessionName?.toLowerCase() === 'console',
      });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'METHOD', message: 'Use POST' } });
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message === 'body_too_large' ? 413 : 400;
      sendJson(res, status, { ok: false, error: { code: 'BAD_REQUEST', message } });
      return;
    }
    if (!isRecord(body) || typeof body.cmd !== 'string') {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'BAD_REQUEST', message: 'Expected { cmd, payload? }' },
      });
      return;
    }
    const cmd = body.cmd;
    if (!WINDOWS_HELPER_COMMANDS.has(cmd)) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'UNKNOWN_COMMAND', message: `Unsupported command: ${cmd}` },
      });
      return;
    }

    const rawPayload = body.payload === undefined ? {} : body.payload;
    if (!isRecord(rawPayload)) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'BAD_REQUEST', message: 'payload must be an object' },
      });
      return;
    }
    // Never let a caller overwrite the protocol id the UIA child assigns.
    const payload: Record<string, unknown> = { ...rawPayload };
    delete payload.id;
    delete payload.cmd;

    const timeoutMs = clampTimeout(body.timeoutMs);
    const startedAt = Date.now();
    const result = await options.client.request(cmd, payload, { timeoutMs });
    logger?.debug({ cmd, timeoutMs, elapsedMs: Date.now() - startedAt }, 'Windows CUA command');
    sendJson(res, 200, result);
  }

  return {
    server,
    start(): Promise<WindowsHelperAddress> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error): void => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address();
          if (typeof address === 'string' || address === null) {
            resolve({ host, port });
            return;
          }
          resolve({ host: address.address, port: address.port });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    stop(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
      });
    },
  };
}

/**
 * Task Scheduler does not set SESSIONNAME for a VBS launcher, so ask Windows
 * which session this Node process belongs to. Cached after the first probe.
 */
function detectSessionId(): number | null {
  try {
    const output = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${process.pid}).SessionId`],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    ).trim();
    const sessionId = Number.parseInt(output, 10);
    return Number.isInteger(sessionId) ? sessionId : null;
  } catch {
    return null;
  }
}

function isAuthorized(header: string | undefined, expected: string): boolean {
  if (!header) return false;
  const raw = header.startsWith('Bearer ') ? header.slice(7) : header;
  const actual = Buffer.from(raw);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function clampTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_COMMAND_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(value), 1000), MAX_COMMAND_TIMEOUT_MS);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
