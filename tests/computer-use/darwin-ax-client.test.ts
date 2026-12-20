import { describe, it, expect, vi } from 'vitest';
import {
  DarwinAxClient,
  darwinAxPaths,
  buildDarwinAxStartCommand,
  buildDarwinAxRequestCommand,
  buildDarwinAxStopCommand,
  parseDarwinAxResponse,
} from '../../src/computer-use/darwin-ax-client.js';
import type { ExecRunner } from '../../src/computer-use/ssh-actions-common.js';

const SOURCE = 'import Foundation\nprint("hello")\n';

interface MockResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}

/**
 * Runner whose behaviour is a function of the command: the start command
 * answers with a ready marker, request commands answer with the configured
 * helper response.
 */
function makeRunner(
  onRequest: (cmd: string) => MockResult | Promise<MockResult> = () => ({}),
  onStart: (cmd: string) => MockResult | Promise<MockResult> = () => ({
    stdout: '{"ready":true}',
  }),
): { runner: ExecRunner; calls: string[] } {
  const calls: string[] = [];
  const runner: ExecRunner = {
    exec: vi.fn(async (cmd: string) => {
      calls.push(cmd);
      const result = cmd.includes('--server') ? await onStart(cmd) : await onRequest(cmd);
      return { stdout: '', stderr: '', exitCode: 0, ...result };
    }),
  };
  return { runner, calls };
}

function requestPayload(cmd: string): { id: number; ops: Array<{ line: string; argv: string[] }> } {
  const m = /printf '%s\\n' '(.*)' >> /.exec(cmd);
  if (!m) throw new Error(`not a request command: ${cmd}`);
  return JSON.parse(m[1]);
}

describe('darwinAxPaths', () => {
  it('is hash-keyed by source and stable for the same source', () => {
    const a = darwinAxPaths(SOURCE);
    const b = darwinAxPaths(SOURCE);
    const c = darwinAxPaths(SOURCE + '// changed');
    expect(a.binary).toBe(b.binary);
    expect(a.binary).not.toBe(c.binary);
    expect(a.binary).toMatch(/oma-ax-[0-9a-f]{16}$/);
    expect(a.request).toMatch(/\.req$/);
    expect(a.request).toContain(a.binary);
    expect(a.response).toBe(a.request.replace(/\.req$/, '.out'));
    expect(a.pid).toBe(a.request.replace(/\.req$/, '.pid'));
  });

  it('exposes a bundled helper path when a bundle dir is provided', () => {
    const paths = darwinAxPaths(SOURCE, undefined, '/App/Contents/Resources/ax/');
    expect(paths.bundled).toBe('/App/Contents/Resources/ax/' + paths.binary.split('/').pop());
  });

  it('separates protocol files per transport discriminator (no cross-client collision)', () => {
    const first = darwinAxPaths(SOURCE, 't1');
    const second = darwinAxPaths(SOURCE, 't2');
    // Same source and gateway process, different transport: the binary cache
    // is shared but the request/response streams are not.
    expect(first.binary).toBe(second.binary);
    expect(first.request).not.toBe(second.request);
    expect(first.response).not.toBe(second.response);
    expect(first.pid).not.toBe(second.pid);
    expect(first.request).toContain('t1');
    expect(second.request).toContain('t2');
  });
});

describe('command construction', () => {
  it('start command compiles once per hash and launches the resident server', () => {
    const paths = darwinAxPaths(SOURCE);
    const cmd = buildDarwinAxStartCommand(paths, SOURCE);
    expect(cmd).toContain('mkdir -p "$HOME/Library/Application Support/OhMyAgent"');
    expect(cmd).toContain('swiftc -O');
    expect(cmd).toContain('mv'); // atomic rename of the compiled binary
    expect(cmd).toContain('--server');
    expect(cmd).toContain('"ready":true'); // waits for the handshake
    expect(cmd).not.toContain('-nt'); // no mtime-compare dance
    expect(cmd).not.toContain('/tmp/oma-ax');
    // A restart must kill the previous helper before wiping its protocol
    // files: an orphan could otherwise re-read the new request file and
    // execute actions twice.
    const killIdx = cmd.indexOf(`kill "$old"`);
    const rmIdx = cmd.indexOf('rm -f');
    expect(killIdx).toBeGreaterThan(-1);
    expect(rmIdx).toBeGreaterThan(killIdx);
  });

  it('start command prefers the bundled helper and falls back to compiling', () => {
    const paths = darwinAxPaths(SOURCE, undefined, '/App/Contents/Resources/ax');
    const cmd = buildDarwinAxStartCommand(paths, SOURCE);
    expect(cmd).toContain('BIN="/App/Contents/Resources/ax/');
    expect(cmd).toContain('if [ ! -x "$BIN" ]');
    expect(cmd).toContain('swiftc -O'); // fallback compile stays available
    expect(cmd).toContain('nohup "$BIN" --server');
  });

  it('request command appends one JSON line and polls the next response line', () => {
    const paths = darwinAxPaths(SOURCE);
    const payload = JSON.stringify({
      id: 7,
      ops: [{ line: 'press 1 /0', argv: ['press', '1', '/0'] }],
    });
    const cmd = buildDarwinAxRequestCommand(paths, payload, 3);
    expect(cmd).toContain(`>> "${paths.request}"`);
    // BSD tail does not exit when head closes the pipe, so a tail -f | head
    // pipeline hangs the exec until its timeout even after the response
    // arrived. The response line is polled instead.
    expect(cmd).not.toContain('tail');
    expect(cmd).toContain(`sed -n "4p" "${paths.response}"`);
    // Only a complete JSON line is accepted (the server writes it in one go).
    expect(cmd).toContain(`case "$line" in *\})`);
    // A dead helper (idle exit / crash) must fail fast instead of blocking
    // the whole request timeout on a response file that will never grow.
    expect(cmd).toContain(`kill -0 "$(cat "${paths.pid}")"`);
    expect(cmd.indexOf('kill -0')).toBeLessThan(cmd.indexOf('sed -n'));
    // Embedded single quotes cannot break out of the shell quoting.
    const quoted = buildDarwinAxRequestCommand(
      paths,
      JSON.stringify({ id: 1, ops: [{ line: "x'; rm -rf ~; echo '" }] }),
      0,
    );
    expect(quoted).toContain(`'\\''`);
  });

  it('stop command kills the recorded pid and clears the protocol files', () => {
    const paths = darwinAxPaths(SOURCE);
    const cmd = buildDarwinAxStopCommand(paths);
    expect(cmd).toContain(`kill "$(cat "${paths.pid}")"`);
    expect(cmd).toContain(`rm -f "${paths.request}"`);
  });
});

describe('parseDarwinAxResponse', () => {
  it('parses a single-op bare result', () => {
    expect(parseDarwinAxResponse('{"ok":true,"id":1}\n', 1)).toEqual([{ ok: true, id: 1 }]);
  });

  it('parses a batch result array in op order', () => {
    const stdout = JSON.stringify({
      id: 2,
      results: [
        { ok: true, pid: 1 },
        { ok: false, error: 'NO_ACTION' },
      ],
    });
    expect(parseDarwinAxResponse(stdout, 2)).toEqual([
      { ok: true, pid: 1 },
      { ok: false, error: 'NO_ACTION' },
    ]);
  });

  it('returns nulls for non-JSON or empty output instead of throwing', () => {
    expect(parseDarwinAxResponse('', 1)).toEqual([null]);
    expect(parseDarwinAxResponse('Finder', 2)).toEqual([null, null]);
  });
});

describe('DarwinAxClient', () => {
  it('keeps one resident helper across requests (start runs once)', async () => {
    const { runner, calls } = makeRunner(() => ({ stdout: '{"ok":true}' }));
    const client = new DarwinAxClient({ source: SOURCE });
    expect(await client.request(runner, ['probe'])).toEqual({ ok: true });
    expect(await client.request(runner, ['frontmost'])).toEqual({ ok: true });
    expect(calls.filter((c) => c.includes('--server'))).toHaveLength(1);
    // The ready marker consumed line 1; offsets advance per request.
    const requestCalls = calls.filter((c) => c.includes('printf'));
    expect(requestCalls[0]).toContain('sed -n "2p"');
    expect(requestCalls[1]).toContain('sed -n "3p"');
    expect(requestPayload(requestCalls[0]).ops[0].line).toBe('probe');
  });

  it('serializes concurrent requests (one helper action at a time)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const { runner, calls } = makeRunner(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { stdout: '{"ok":true}' };
    });
    const client = new DarwinAxClient({ source: SOURCE });
    await Promise.all([
      client.request(runner, ['press', '1', '/0']),
      client.request(runner, ['press', '1', '/1']),
    ]);
    expect(maxInFlight).toBe(1);
    const ids = calls.filter((c) => c.includes('printf')).map((c) => requestPayload(c).id);
    expect(ids).toEqual([1, 2]);
  });

  it('merges several subcommands into one round trip', async () => {
    const { runner, calls } = makeRunner(() => ({
      stdout: JSON.stringify({ id: 1, results: [{ pid: 42 }, { idleSeconds: 9 }] }),
    }));
    const client = new DarwinAxClient({ source: SOURCE });
    const results = await client.requestBatch(runner, [['frontmost'], ['idle']]);
    expect(results).toEqual([{ pid: 42 }, { idleSeconds: 9 }]);
    expect(calls.filter((c) => c.includes('printf'))).toHaveLength(1);
  });

  it('restarts the helper after a request timeout and reports null', async () => {
    let failNext = true;
    const { runner, calls } = makeRunner(() => {
      if (failNext) {
        failNext = false;
        throw new Error('command timed out');
      }
      return { stdout: '{"ok":true}' };
    });
    const client = new DarwinAxClient({ source: SOURCE, initialRestartDelayMs: 1 });
    expect(await client.request(runner, ['probe'])).toBeNull();
    expect(await client.request(runner, ['probe'])).toEqual({ ok: true });
    // The failed helper was replaced: start ran twice.
    expect(calls.filter((c) => c.includes('--server'))).toHaveLength(2);
  });

  it('surfaces a COMPILE_FAILED start result instead of a silent null', async () => {
    const { runner } = makeRunner(
      () => ({}),
      () => ({
        stdout: '{"ok":false,"error":"COMPILE_FAILED"}',
      }),
    );
    const client = new DarwinAxClient({ source: SOURCE, initialRestartDelayMs: 1 });
    expect(await client.request(runner, ['probe'])).toEqual({ ok: false, error: 'COMPILE_FAILED' });
  });

  it('backs off after a failure (start is not retried immediately)', async () => {
    const startTimes: number[] = [];
    const { runner } = makeRunner(
      () => {
        throw new Error('boom');
      },
      () => {
        startTimes.push(Date.now());
        return { stdout: '{"ready":true}' };
      },
    );
    const client = new DarwinAxClient({
      source: SOURCE,
      initialRestartDelayMs: 30,
      maxRestartDelayMs: 30,
    });
    await client.request(runner, ['probe']);
    await client.request(runner, ['probe']);
    expect(startTimes).toHaveLength(2);
    expect(startTimes[1] - startTimes[0]).toBeGreaterThanOrEqual(25);
  });

  it('stops the helper and refuses further requests', async () => {
    const { runner, calls } = makeRunner(() => ({ stdout: '{"ok":true}' }));
    const client = new DarwinAxClient({ source: SOURCE });
    await client.request(runner, ['probe']);
    await client.stop(runner);
    expect(calls[calls.length - 1]).toContain('kill');
    const before = calls.length;
    expect(await client.request(runner, ['probe'])).toBeNull();
    expect(calls).toHaveLength(before);
  });

  it('treats a bare object as the first op of a batch (degraded helper)', async () => {
    const { runner } = makeRunner(() => ({ stdout: '{"ok":true}' }));
    const client = new DarwinAxClient({ source: SOURCE });
    expect(await client.requestBatch(runner, [['frontmost'], ['idle']])).toEqual([
      { ok: true },
      null,
    ]);
  });

  it('fails the start when the helper never reports ready (no response desync)', async () => {
    const { runner, calls } = makeRunner(
      () => ({ stdout: '{"ok":true}' }),
      () => ({
        stdout: '{"ok":true}',
      }),
    );
    const client = new DarwinAxClient({ source: SOURCE, initialRestartDelayMs: 1 });
    expect(await client.request(runner, ['probe'])).toEqual({ ok: false, error: 'START_FAILED' });
    // The request must not be sent into a response stream whose offset is unknown.
    expect(calls.some((c) => c.includes('printf'))).toBe(false);
  });

  it('detects an idle-exited helper from the crash marker and retries on a fresh one', async () => {
    let requests = 0;
    const { runner, calls } = makeRunner(() => {
      requests += 1;
      if (requests === 1) {
        return { stdout: '{"ok":false,"error":"SERVER_CRASHED"}' };
      }
      return { stdout: '{"ok":true}' };
    });
    const client = new DarwinAxClient({ source: SOURCE, initialRestartDelayMs: 1 });
    expect(await client.request(runner, ['probe'])).toEqual({ ok: true });
    // Two helper generations: the dead one was replaced before the retry.
    expect(calls.filter((c) => c.includes('--server'))).toHaveLength(2);
  });

  it('resets the response offset after a restart', async () => {
    let requests = 0;
    const { runner, calls } = makeRunner(() => {
      requests += 1;
      if (requests === 1) throw new Error('timed out');
      return { stdout: '{"ok":true}' };
    });
    const client = new DarwinAxClient({ source: SOURCE, initialRestartDelayMs: 1 });
    expect(await client.request(runner, ['probe'])).toBeNull();
    expect(await client.request(runner, ['probe'])).toEqual({ ok: true });
    const requestCalls = calls.filter((c) => c.includes('printf'));
    // Generation 1 consumed the ready line; generation 2 starts from the top
    // again (ready is line 1).
    expect(requestCalls[0]).toContain('sed -n "2p"');
    // A restart wipes the response file, so the offset starts over.
    expect(requestCalls[1]).toContain('sed -n "2p"');
  });

  it('stop waits for an in-flight request instead of killing the shared helper under it', async () => {
    let resolveRequest: (() => void) | undefined;
    const { runner, calls } = makeRunner(async (cmd) => {
      // Only the request round trip is held open; the stop command itself
      // must run as soon as the chain drains.
      if (cmd.includes('printf')) {
        await new Promise<void>((resolve) => {
          resolveRequest = resolve;
        });
      }
      return { stdout: '{"ok":true}' };
    });
    const client = new DarwinAxClient({ source: SOURCE });
    const inFlight = client.request(runner, ['probe']);
    while (!resolveRequest) await new Promise((resolve) => setTimeout(resolve, 1));
    const stopping = client.stop(runner);
    // stop is queued behind the in-flight request: no kill yet.
    expect(calls.some((c) => c.includes('kill "$(cat'))).toBe(false);
    resolveRequest?.();
    expect(await inFlight).toEqual({ ok: true });
    await stopping;
    expect(calls[calls.length - 1]).toContain('kill');
  });
});
