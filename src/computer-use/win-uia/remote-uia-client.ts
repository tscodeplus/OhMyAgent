/**
 * RemoteUiaClient — HTTP transport for a Windows CUA helper running in the
 * interactive user session.
 *
 * The helper (src/computer-use/windows-helper) owns the resident PowerShell
 * UIA server; this client only forwards one command and waits for its JSON
 * result. It implements the same `UiaRequester` surface as the local
 * `UiaClient`, so providers can be pointed at either transport.
 */

import type { Logger } from 'pino';
import type { UiaRequestOptions, UiaRequester, UiaResult } from './uia-client.js';

export interface RemoteUiaClientOptions {
  /** Base URL, e.g. http://100.64.0.2:8765 (no trailing slash required). */
  baseUrl: string;
  /** Bearer token configured on the helper. */
  token?: string;
  logger?: Logger;
  /** Default per-request timeout; callers may override with `timeoutMs`. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 120_000;

export class RemoteUiaClient implements UiaRequester {
  private readonly endpoint: string;
  private readonly token?: string;
  private readonly logger?: Logger;
  private readonly defaultTimeoutMs: number;

  constructor(options: RemoteUiaClientOptions) {
    this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/v1/request`;
    this.token = options.token;
    this.logger = options.logger;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async request(
    cmd: string,
    payload: Record<string, unknown> = {},
    opts: UiaRequestOptions = {},
  ): Promise<UiaResult> {
    const timeoutMs = Math.min(opts.timeoutMs ?? this.defaultTimeoutMs, MAX_TIMEOUT_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify({ cmd, payload }),
        signal: controller.signal,
      });

      const text = await response.text();
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          error: {
            code: 'AUTH_FAILED',
            message: `Windows CUA helper rejected the token (HTTP ${response.status})`,
          },
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          error: {
            code: `HTTP_${response.status}`,
            message: text.slice(0, 500) || `Windows CUA helper returned HTTP ${response.status}`,
          },
        };
      }

      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return {
          ok: false,
          error: { code: 'BAD_RESPONSE', message: 'Windows CUA helper returned invalid JSON' },
        };
      }
      if (!isRecord(body)) {
        return {
          ok: false,
          error: { code: 'BAD_RESPONSE', message: 'Windows CUA helper returned a non-object body' },
        };
      }
      if (body.ok === true) return { ok: true, result: body.result };
      const error = isRecord(body.error) ? body.error : undefined;
      return {
        ok: false,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'HELPER_ERROR',
          message:
            typeof error?.message === 'string'
              ? error.message
              : 'Windows CUA helper reported an error',
        },
      };
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      this.logger?.warn({ err, cmd, timeoutMs }, 'Windows CUA helper request failed');
      return {
        ok: false,
        error: aborted
          ? { code: 'TIMEOUT', message: `Windows CUA helper request '${cmd}' timed out` }
          : {
              code: 'TRANSPORT',
              message: err instanceof Error ? err.message : String(err),
            },
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
