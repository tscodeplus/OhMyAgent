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
  });

  it('request command appends one JSON line and reads the next response line', () => {
    const paths = darwinAxPaths(SOURCE);
    const payload = JSON.stringify({
      id: 7,
      ops: [{ line: 'press 1 /0', argv: ['press', '1', '/0'] }],
    });
    const cmd = buildDarwinAxRequestCommand(paths, payload, 3);
    expect(cmd).toContain(`>> "${paths.request}"`);
    expect(cmd).toContain(`tail -n +4 -f "${paths.response}"`);
    expect(cmd).toContain('head -n 1');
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
    expect(requestCalls[0]).toContain('tail -n +2 -f');
    expect(requestCalls[1]).toContain('tail -n +3 -f');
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
});
