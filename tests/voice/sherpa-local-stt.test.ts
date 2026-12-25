import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SherpaLocalSTTProvider,
  validateSherpaLocalSTTConfig,
} from '../../src/media-providers/stt/adapters/sherpa-local.js';
import type { StreamingSTTSession } from '../../src/media-providers/stt/streaming.js';

interface Recorded {
  path: string;
  query: URLSearchParams;
  bytes: number;
}

interface TestServer {
  baseUrl: string;
  requests: Recorded[];
  close: () => Promise<void>;
}

const servers: TestServer[] = [];

async function startServer(
  handler?: (req: http.IncomingMessage, body: Buffer) => unknown,
): Promise<TestServer> {
  const requests: Recorded[] = [];
  let partialSeq = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://localhost');
      requests.push({ path: url.pathname, query: url.searchParams, bytes: body.length });
      if (handler) {
        const out = handler(req, body);
        if (out !== undefined) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(typeof out === 'string' ? out : JSON.stringify(out));
          return;
        }
      }
      if (url.pathname === '/stt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`sv-final-${body.length}`);
      } else if (url.pathname === '/stt/stream') {
        if (url.searchParams.get('drop') === '1') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ text: '', final: true, dropped: true }));
          return;
        }
        partialSeq += 1;
        const eof = url.searchParams.get('eof') === '1';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            text: eof ? 'stream-final-text' : `stream-partial-${partialSeq}`,
            final: eof,
          }),
        );
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const entry: TestServer = {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  servers.push(entry);
  return entry;
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.close();
});

function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 2000): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = (): void => {
      const value = probe();
      if (value !== undefined) {
        resolve(value);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`timed out waiting for ${label}`));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

function frame(bytes: number, fill = 1): Buffer {
  return Buffer.alloc(bytes, fill);
}

interface OpenedSession {
  session: StreamingSTTSession;
  partials: string[];
  finals: Array<{ text: string; utteranceId: string }>;
  errors: Error[];
}

async function openSession(
  baseUrl: string,
  config: Record<string, unknown> = {},
): Promise<OpenedSession> {
  const provider = new SherpaLocalSTTProvider({ provider: 'sherpa-local', baseUrl, ...config });
  const partials: string[] = [];
  const finals: Array<{ text: string; utteranceId: string }> = [];
  const errors: Error[] = [];
  const session = await provider.open(
    { model: 'sense-voice', sampleRate: 16000, channels: 1 },
    {
      onPartial: (text) => partials.push(text),
      onFinal: (text, meta) => finals.push({ text, utteranceId: meta.utteranceId }),
      onError: (err) => errors.push(err),
    },
  );
  return { session, partials, finals, errors };
}

describe('sherpa-local STT partial modes', () => {
  it('validates partialMode and finalFrom eagerly', () => {
    expect(() =>
      validateSherpaLocalSTTConfig({ provider: 'sherpa-local', partialMode: 'bogus' }),
    ).toThrow(/partialMode/);
    expect(() =>
      validateSherpaLocalSTTConfig({ provider: 'sherpa-local', finalFrom: 'bogus' }),
    ).toThrow(/finalFrom/);
    expect(() => validateSherpaLocalSTTConfig({ provider: 'sherpa-local' })).not.toThrow();
  });

  it('prefix mode emits SenseVoice partials and a final with an utterance id', async () => {
    const server = await startServer();
    const opened = await openSession(server.baseUrl, {
      partialMode: 'prefix',
      prefixPartialIntervalMs: 100,
    });
    const utteranceFrames = [frame(3200), frame(3200), frame(3200)];
    for (const f of utteranceFrames) opened.session.pushPcm(f);
    await waitFor('prefix partial', () =>
      opened.partials.length > 0 ? opened.partials[0] : undefined,
    );
    expect(opened.partials[0]).toMatch(/^sv-final-/);
    // Unchanged text keeps re-emitting (one heartbeat per tick) so the
    // session's speculative stability window can observe a stable partial.
    await waitFor('prefix heartbeat', () => (opened.partials.length >= 2 ? true : undefined));
    expect(opened.partials[1]).toBe(opened.partials[0]);
    opened.session.endUtterance();
    const final = await waitFor('final', () => opened.finals[0]);
    expect(final.text).toBe(`sv-final-${3200 * 3}`);
    expect(final.utteranceId).toMatch(/^sherpa-\d+-\d+$/);
    // Parentheses: prefix re-decode POSTed a growing prefix, then the final.
    const sttCalls = server.requests.filter((r) => r.path === '/stt');
    expect(sttCalls.length).toBeGreaterThanOrEqual(2);
    expect(sttCalls.at(-1)!.bytes).toBe(3200 * 3);
    expect(opened.errors).toEqual([]);
    await opened.session.close();
  });

  it('stream mode (two-pass) posts deltas to /stt/stream and takes the final from SenseVoice', async () => {
    const server = await startServer();
    const opened = await openSession(server.baseUrl, {
      partialMode: 'stream',
      streamPartialIntervalMs: 60,
      finalFrom: 'sensevoice',
    });
    opened.session.pushPcm(frame(3200));
    await waitFor('stream partial', () =>
      opened.partials.length > 0 ? opened.partials[0] : undefined,
    );
    expect(opened.partials[0]).toMatch(/^stream-partial-/);
    opened.session.pushPcm(frame(3200));
    opened.session.endUtterance();
    const final = await waitFor('final', () => opened.finals[0]);
    expect(final.text).toBe(`sv-final-${3200 * 2}`);
    const streamCalls = server.requests.filter((r) => r.path === '/stt/stream');
    expect(streamCalls.some((r) => r.query.get('eof') === '1')).toBe(true);
    expect(streamCalls[0]!.query.get('id')).toBe(final.utteranceId);
    expect(opened.errors).toEqual([]);
    await opened.session.close();
  });

  it('stream mode with finalFrom=stream uses the streaming final without a SenseVoice pass', async () => {
    const server = await startServer();
    const opened = await openSession(server.baseUrl, {
      partialMode: 'stream',
      streamPartialIntervalMs: 60,
      finalFrom: 'stream',
    });
    opened.session.pushPcm(frame(3200));
    opened.session.endUtterance();
    const final = await waitFor('final', () => opened.finals[0]);
    expect(final.text).toBe('stream-final-text');
    expect(server.requests.filter((r) => r.path === '/stt').length).toBe(0);
    expect(opened.errors).toEqual([]);
    await opened.session.close();
  });

  it('cancelUtterance drops the streaming session and emits no final', async () => {
    const server = await startServer();
    const opened = await openSession(server.baseUrl, {
      partialMode: 'stream',
      streamPartialIntervalMs: 60,
    });
    opened.session.pushPcm(frame(3200));
    await waitFor('stream partial', () =>
      opened.partials.length > 0 ? opened.partials[0] : undefined,
    );
    opened.session.cancelUtterance();
    await waitFor('drop request', () =>
      server.requests.find((r) => r.path === '/stt/stream' && r.query.get('drop') === '1'),
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(opened.finals).toEqual([]);
    await opened.session.close();
  });

  it('none mode sends only the final (no partial requests)', async () => {
    const server = await startServer();
    const opened = await openSession(server.baseUrl);
    opened.session.pushPcm(frame(3200));
    await new Promise((r) => setTimeout(r, 150));
    opened.session.endUtterance();
    const final = await waitFor('final', () => opened.finals[0]);
    expect(final.text).toBe('sv-final-3200');
    expect(server.requests.filter((r) => r.path === '/stt').length).toBe(1);
    expect(server.requests.filter((r) => r.path === '/stt/stream').length).toBe(0);
    expect(opened.partials).toEqual([]);
    await opened.session.close();
  });
});
