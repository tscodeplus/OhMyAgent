// src/computer-use/darwin-ax-client.ts
//
// Node-side client for the resident macOS AX helper (the Swift tool embedded
// in ssh-actions-darwin.ts). Instead of compiling/checking and exec'ing the
// Swift binary for every action, one long-lived helper is started per
// transport and fed line-delimited JSON requests; it answers with
// line-delimited JSON results.
//
// Transport: the helper reads requests from a request file and writes
// responses to a response file, so the same protocol works through an
// ExecRunner (SSH pool or local child_process) without needing a persistent
// shell channel. The client appends one request line, then reads exactly the
// next response line (`tail -n +N -f | head -n 1`) in the same exec call.
//
// Lifecycle mirrors win-uia/uia-client.ts: compile-on-first-use cached by
// source hash, FIFO request serialization, per-request timeout, crash
// detection with exponential backoff, and lazy restart on the next request.

import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import { quoteShellArg, type ExecRunner } from './ssh-actions-common.js';

export interface DarwinAxResponse {
  ok?: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface DarwinAxPaths {
  dir: string;
  source: string;
  binary: string;
  request: string;
  response: string;
  pid: string;
  /** Precompiled helper shipped inside the app bundle; preferred over
   *  compiling at runtime when it exists. */
  bundled?: string;
}

export interface DarwinAxRequestOptions {
  timeoutMs?: number;
}

/** Request surface shared by the resident client and its one-shot CLI mode. */
export interface DarwinAxRequester {
  request(
    runner: ExecRunner,
    argv: string[],
    opts?: DarwinAxRequestOptions,
  ): Promise<DarwinAxResponse | null>;
  requestBatch(
    runner: ExecRunner,
    ops: string[][],
    opts?: DarwinAxRequestOptions,
  ): Promise<(DarwinAxResponse | null)[]>;
  /**
   * Run a shell command and the helper request that must observe its effect
   * in ONE runner invocation (used for activate-then-verify).
   */
  requestWithPrefix(
    runner: ExecRunner,
    prefixCommand: string,
    ops: string[][],
    opts?: DarwinAxRequestOptions,
  ): Promise<(DarwinAxResponse | null)[]>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const INITIAL_RESTART_DELAY_MS = 500;
const MAX_RESTART_DELAY_MS = 10_000;
const STOP_TIMEOUT_MS = 5_000;

/**
 * Hash-keyed files for one embedded Swift source. The compiled binary is
 * cached under the user's app-support dir (not /tmp: world-writable and
 * cleared on reboot, which twice silently regressed the AX layer).
 */
export function darwinAxPaths(
  source: string,
  discriminator?: string,
  bundledDir?: string,
): DarwinAxPaths {
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const dir = '$HOME/Library/Application Support/OhMyAgent';
  const stem = `${dir}/oma-ax-${hash}`;
  // The binary cache is shared (immutable, hash-keyed); the protocol files are
  // per gateway process AND per transport: two Darwin clients in one gateway
  // (two SSH devices on the same Mac, or local + SSH to localhost) must never
  // share a request/response stream, or they would interleave responses and
  // double-execute actions.
  const scope = discriminator ? `${process.pid}-${discriminator}` : `${process.pid}`;
  const session = `${stem}.${scope}`;
  return {
    dir,
    source: `${stem}.swift`,
    binary: stem,
    request: `${session}.req`,
    response: `${session}.out`,
    pid: `${session}.pid`,
    ...(bundledDir ? { bundled: `${bundledDir.replace(/[\\/]+$/, '')}/oma-ax-${hash}` } : {}),
  };
}

/**
 * Compile (once per source hash) and launch the resident helper. The command
 * waits for the helper's `{"ready":true}` line and prints the response file,
 * so the client can tell "started" from "compile failed".
 */
export function buildDarwinAxStartCommand(paths: DarwinAxPaths, source: string): string {
  const srcB64 = Buffer.from(source, 'utf8').toString('base64');
  const bin = `"${paths.binary}"`;
  // Prefer the helper shipped inside the app bundle (signed with the app, so
  // TCC attributes it correctly); fall back to compiling the embedded source.
  const compile =
    `( [ -x ${bin} ] || ` +
    `  { echo ${srcB64} | base64 -d > "${paths.source}" && ` +
    `    swiftc -O "${paths.source}" -o "${paths.binary}.$" && mv "${paths.binary}.$" "${paths.binary}" || ` +
    `    { echo '{"ok":false,"error":"COMPILE_FAILED"}'; exit 1; }; } )`;
  const selectBin = paths.bundled
    ? `BIN="${paths.bundled}"; if [ ! -x "$BIN" ]; then ${compile} || exit 1; BIN=${bin}; fi`
    : `${compile} || exit 1; BIN=${bin}`;
  return (
    `mkdir -p "${paths.dir}" && ` +
    selectBin +
    ` && ` +
    // Kill the previous helper before wiping its protocol files: an orphan
    // that reopens the request file by path could re-execute actions into a
    // response file nobody reads. Wait for it to actually exit first, and
    // escalate to SIGKILL if it is stuck in a hung AX call.
    `if [ -f "${paths.pid}" ]; then old=$(cat "${paths.pid}"); ` +
    `kill "$old" 2>/dev/null; for i in $(seq 1 50); do kill -0 "$old" 2>/dev/null || break; sleep 0.05; done; ` +
    `if kill -0 "$old" 2>/dev/null; then kill -9 "$old" 2>/dev/null; sleep 0.1; fi; fi; ` +
    `rm -f "${paths.request}" "${paths.response}" "${paths.pid}" && ` +
    `{ nohup "$BIN" --server "${paths.request}" > "${paths.response}" 2>/dev/null & ` +
    `  echo $! > "${paths.pid}"; } && ` +
    `for i in $(seq 1 150); do grep -q '"ready":true' "${paths.response}" 2>/dev/null && break; sleep 0.1; done; ` +
    `cat "${paths.response}" 2>/dev/null`
  );
}

/**
 * Append one request line and read the next response line. `responseOffset`
 * is the number of response lines already consumed in this helper generation,
 * so the client stays in sync with the response file without extra round
 * trips.
 */
export function buildDarwinAxRequestCommand(
  paths: DarwinAxPaths,
  payload: string,
  responseOffset: number,
): string {
  return (
    // Fail fast when the helper is gone (idle exit / crash): without this the
    // poll below would wait for a response file that will never grow, for the
    // whole request timeout.
    `if [ ! -f "${paths.pid}" ] || ! kill -0 "$(cat "${paths.pid}")" 2>/dev/null; then ` +
    `echo '{"ok":false,"error":"SERVER_CRASHED"}'; exit 0; fi; ` +
    `printf '%s\\n' ${quoteShellArg(payload)} >> "${paths.request}" && ` +
    // BSD tail does not exit when head closes the pipe: `tail -f | head -1`
    // leaves an orphan tail behind and the exec hangs until its timeout even
    // though the response already arrived. Poll the response line instead;
    // a line is accepted only once it is complete JSON (the server writes it
    // in one go, so a trailing brace means the write finished).
    `while :; do ` +
    `line=$(sed -n "${responseOffset + 1}p" "${paths.response}" 2>/dev/null); ` +
    `case "$line" in *\}) printf '%s\\n' "$line"; exit 0;; esac; ` +
    `sleep 0.05; ` +
    `done`
  );
}

export function buildDarwinAxStopCommand(paths: DarwinAxPaths): string {
  return (
    `[ -f "${paths.pid}" ] && kill "$(cat "${paths.pid}")" 2>/dev/null; ` +
    `rm -f "${paths.request}" "${paths.response}" "${paths.pid}"`
  );
}

function tryParseJson(line: string): DarwinAxResponse | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as DarwinAxResponse;
    }
  } catch {
    /* not JSON */
  }
  return undefined;
}

/** Parse the single response line of a request into one result per op. */
export function parseDarwinAxResponse(
  stdout: string,
  opCount: number,
): (DarwinAxResponse | null)[] {
  const nulls = Array.from({ length: opCount }, () => null);
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const parsed = lines.length > 0 ? tryParseJson(lines[lines.length - 1]) : undefined;
  if (!parsed) return nulls;
  const results = parsed.results;
  if (Array.isArray(results)) {
    return results.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item) ? (item as DarwinAxResponse) : null,
    );
  }
  // A single-op request answers with the bare result object. A bare object for
  // a multi-op request answers the first op (older/degraded helper); the rest
  // stay null rather than being guessed from the wrong position.
  if (opCount === 1) return [parsed];
  return [parsed, ...nulls.slice(1)];
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface DarwinAxClientOptions {
  /** The embedded Swift tool source; the binary cache is keyed by its hash. */
  source: string;
  /**
   * Transport/device discriminator included in the protocol file names, so
   * two Darwin clients in one gateway never share a request/response stream.
   */
  discriminator?: string;
  logger?: Logger;
  requestTimeoutMs?: number;
  initialRestartDelayMs?: number;
  maxRestartDelayMs?: number;
  paths?: DarwinAxPaths;
  /** Directory shipped inside the app bundle holding a precompiled helper. */
  bundledDir?: string;
}

export class DarwinAxClient implements DarwinAxRequester {
  private readonly source: string;
  private readonly paths: DarwinAxPaths;
  private logger?: Logger;
  private readonly requestTimeoutMs: number;
  private readonly initialRestartDelayMs: number;
  private readonly maxRestartDelayMs: number;
  private started = false;
  /** Response lines already consumed in the current helper generation. */
  private consumedLines = 0;
  private nextId = 1;
  private restartDelay: number;
  private backoffUntil = 0;
  private stopped = false;
  private startPromise?: Promise<boolean>;
  private lastStartError?: DarwinAxResponse;
  /** FIFO chain — requests are strictly serialized (the helper is too). */
  private chain: Promise<void> = Promise.resolve();

  constructor(options: DarwinAxClientOptions) {
    this.source = options.source;
    this.paths =
      options.paths ?? darwinAxPaths(options.source, options.discriminator, options.bundledDir);
    this.logger = options.logger;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.initialRestartDelayMs = options.initialRestartDelayMs ?? INITIAL_RESTART_DELAY_MS;
    this.maxRestartDelayMs = options.maxRestartDelayMs ?? MAX_RESTART_DELAY_MS;
    this.restartDelay = this.initialRestartDelayMs;
  }

  /** Attach the provider logger when the client was created before it. */
  attachLogger(logger: Logger): void {
    this.logger = logger;
  }

  get isRunning(): boolean {
    return this.started && !this.stopped;
  }

  /** A stopped client must be replaced, not reused (its helper is gone). */
  get isStopped(): boolean {
    return this.stopped;
  }

  /** One helper round trip for a single subcommand. */
  async request(
    runner: ExecRunner,
    argv: string[],
    opts: DarwinAxRequestOptions = {},
  ): Promise<DarwinAxResponse | null> {
    const [result] = await this.requestBatch(runner, [argv], opts);
    return result ?? null;
  }

  /** One helper round trip for several subcommands (merged queries). */
  requestBatch(
    runner: ExecRunner,
    ops: string[][],
    opts: DarwinAxRequestOptions = {},
  ): Promise<(DarwinAxResponse | null)[]> {
    return this.enqueue(() => this._runBatch(runner, ops, opts.timeoutMs ?? this.requestTimeoutMs));
  }

  async requestWithPrefix(
    runner: ExecRunner,
    prefixCommand: string,
    ops: string[][],
    opts: DarwinAxRequestOptions = {},
  ): Promise<(DarwinAxResponse | null)[]> {
    return this.enqueue(() =>
      this._runBatch(runner, ops, opts.timeoutMs ?? this.requestTimeoutMs, prefixCommand),
    );
  }

  /** Serialize one request on the FIFO chain (the helper handles one at a time). */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const queued = this.chain.then(run, run);
    this.chain = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  /**
   * Kill the helper and stop accepting requests. Idempotent. Waits for an
   * in-flight request to settle first: the helper is shared by every lease on
   * the transport, so stopping it under a concurrent request would fail that
   * request.
   */
  async stop(runner: ExecRunner): Promise<void> {
    this.stopped = true;
    await this.chain.catch(() => undefined);
    this.started = false;
    try {
      await runner.exec(buildDarwinAxStopCommand(this.paths), { timeoutMs: STOP_TIMEOUT_MS });
    } catch {
      /* best effort */
    }
  }

  private async _runBatch(
    runner: ExecRunner,
    ops: string[][],
    timeoutMs: number,
    prefixCommand?: string,
  ): Promise<(DarwinAxResponse | null)[]> {
    const nulls = ops.map(() => null);
    if (this.stopped || ops.length === 0) return nulls;
    // One retry: the helper may have idle-exited (or crashed) between
    // requests; the request command reports SERVER_CRASHED instead of
    // blocking for the whole timeout, and the retry starts a fresh helper.
    for (let attempt = 0; attempt < 2; attempt++) {
      const start = await this._ensureStarted(runner, timeoutMs);
      if (!start.ok) return ops.map(() => start.error ?? null);
      const request = {
        id: this.nextId++,
        ops: ops.map((argv) => ({ line: argv.join(' '), argv })),
      };
      try {
        const requestCommand = buildDarwinAxRequestCommand(
          this.paths,
          JSON.stringify(request),
          this.consumedLines,
        );
        const res = await runner.exec(
          prefixCommand ? `${prefixCommand}; ${requestCommand}` : requestCommand,
          { timeoutMs },
        );
        this.consumedLines += 1;
        const parsed = parseDarwinAxResponse(res.stdout, ops.length);
        // A resident helper started before Accessibility was granted keeps
        // answering kAXErrorAPIDisabled (the TCC decision is cached per
        // process); a fresh process picks up the current state. Restart on
        // both conditions once.
        const needsRestart =
          parsed[0]?.error === 'SERVER_CRASHED' || parsed.some((r) => r?.error === 'API_DISABLED');
        if (needsRestart && attempt === 0 && !this.stopped) {
          this.logger?.debug('macOS AX helper needs a restart (crashed or AX disabled)');
          this._markCrashed();
          continue;
        }
        return parsed;
      } catch (err) {
        // A timeout or transport failure leaves the helper's position in the
        // response file unknown; restart it rather than risk a desync.
        this.logger?.warn({ err }, 'macOS AX helper request failed; restarting helper');
        this._markCrashed();
        return nulls;
      }
    }
    return nulls;
  }

  private async _ensureStarted(
    runner: ExecRunner,
    timeoutMs: number,
  ): Promise<{ ok: boolean; error?: DarwinAxResponse }> {
    if (this.started) return { ok: true };
    if (this.startPromise) {
      await this.startPromise;
      return this.started
        ? { ok: true }
        : { ok: false, error: this.lastStartError ?? { ok: false, error: 'SERVER_CRASHED' } };
    }
    // Exponential backoff window after a crash/timeout.
    const wait = this.backoffUntil - Date.now();
    if (wait > 0) await sleep(Math.min(wait, timeoutMs));
    this.startPromise = this._start(runner, timeoutMs).finally(() => {
      this.startPromise = undefined;
    });
    await this.startPromise;
    return this.started
      ? { ok: true }
      : { ok: false, error: this.lastStartError ?? { ok: false, error: 'SERVER_CRASHED' } };
  }

  private async _start(runner: ExecRunner, timeoutMs: number): Promise<boolean> {
    try {
      const res = await runner.exec(buildDarwinAxStartCommand(this.paths, this.source), {
        timeoutMs: Math.max(timeoutMs, this.requestTimeoutMs),
      });
      let consumed = 0;
      let ready = false;
      let failure: DarwinAxResponse | undefined;
      for (const raw of res.stdout.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        consumed += 1;
        const parsed = tryParseJson(line);
        if (!parsed) continue;
        if (parsed.ready === true) {
          ready = true;
          break;
        }
        if (parsed.ok === false && typeof parsed.error === 'string') {
          failure = parsed;
          break;
        }
      }
      if (failure) {
        this.logger?.warn({ failure }, 'macOS AX helper start failed');
        this.lastStartError = failure;
        this.started = false;
        this._markCrashed();
        return false;
      }
      if (!ready) {
        // No ready marker: the helper may not be running (or the response file
        // was not readable yet). Starting anyway would desync the response
        // offset by one line, so treat it as a failed start.
        this.logger?.warn('macOS AX helper did not report ready');
        this.lastStartError = { ok: false, error: 'START_FAILED' };
        this.started = false;
        this._markCrashed();
        return false;
      }
      this.started = true;
      this.lastStartError = undefined;
      this.consumedLines = consumed;
      this.restartDelay = this.initialRestartDelayMs;
      this.backoffUntil = 0;
      return true;
    } catch (err) {
      this.logger?.warn({ err }, 'macOS AX helper failed to start');
      this._markCrashed();
      return false;
    }
  }

  private _markCrashed(): void {
    this.started = false;
    this.backoffUntil = Date.now() + this.restartDelay;
    this.restartDelay = Math.min(this.restartDelay * 2, this.maxRestartDelayMs);
  }
}
